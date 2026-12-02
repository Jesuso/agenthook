// Spawns the step's headless agent (`claude -p` by default — see src/agents/) for one
// pipeline step, streams output to a per-run log, and resolves the step's section
// transition on exit. Provider-blind: section gids and the move itself live behind the
// adapter (advance()); the agent CLI lives behind its agent adapter.
//
// The receiver OWNS the worktree: the step that sets createsWorktree gets one made
// (shared by task ref across all its steps, cwd = it); drainWorktree removes it.
import { createEnergySampler } from "../energy-sampler.js";
import { KILL_GRACE_MS, createSpawn, verdictPathFor, sandboxVerdictPathFor } from "./spawn.js";
import { FINALIZE_TIMEOUT_MS, createUsage } from "./usage.js";
import { createVerdictOps } from "./verdict.js";
import { createRouting } from "./routing.js";
import { createMerge } from "./merge.js";
import { createCi } from "./ci.js";
import { createFinish } from "./finish.js";
import { createStep } from "./step.js";
import { createExecutors } from "./executor.js";
import { findStep, DEFAULT_MAX_MINUTES } from "../pipeline.js";
import { resolveHarness } from "./harness.js";
import { getAgent } from "../agents/index.js";
import { worktreePath, branchName } from "../worktree.js";
import fs from "node:fs";

/**
 * @param {import('../types/config.js').Config} cfg
 * @param {import('../types/tracker.js').Adapter} adapter
 * @param {Set<import('node:child_process').ChildProcess>} [children]  live `claude -p` procs, for force-kill on shutdown
 * @param {import('../types/state.js').Store} [store]  for in-flight (crash-recovery) records
 * @param {(event: string, ref: string, step: string, extra?: Record<string, any>) => void} [emit]  lifecycle event emitter (best-effort)
 * @param {import('../types/forge.js').Forge|null} [forge]  optional; `ci` jobs call its CI methods
 * @param {(blocker: string) => void} [releaseOverlap]  overlapGuard: clear `blocker`'s lock and re-intake the refs waiting on it (engine-owned)
 * @param {import('./context.js').DispatchOpts} [opts]
 *   test hooks: SIGTERM→SIGKILL grace for a timed-out agent, the post-exit usage-export bound, the energy sampler;
 *   onQuota: the subscription-quota reading a run's agent reported (claude only), stamped with `asOf`, plus the
 *   run's `{harness, stepId}` for attribution — the engine persists it and feeds the pacer (or per-harness closure);
 *   sandbox: the profile's sandbox (src/sandbox/; unset = every run on the host)
 */
export function createDispatcher(cfg, adapter, children, store, emit, forge, releaseOverlap, opts = {}) {
  const killGraceMs = opts.killGraceMs ?? KILL_GRACE_MS;
  const finalizeTimeoutMs = opts.finalizeTimeoutMs ?? FINALIZE_TIMEOUT_MS;
  // Energy (#396): one sampler for every opted-in run, so overlapping runs split the machine's
  // power by time share instead of each counting all of it. Absent without a profile `energy`.
  const energySampler = opts.energySampler ?? (cfg.energy ? createEnergySampler({ source: cfg.energy.source }) : null);
  const meta = adapter.describe();
  // Refs with a pipeline job in runClaude (spawn through advance). A red-CI bounce for a
  // busy ref is parked (store.setCiRed) instead of racing that job's own advance.
  /** @type {Set<string>} */
  const busy = new Set();
  // Operator cancel (MCP/control `cancel`): live agent pid per ref, and the refs asked to stop.
  // A cancelled run always resolves as `fail` ("cancelled by operator"), like a timeout kill.
  /** @type {Map<string, number>} */
  const pids = new Map();
  /** @type {Set<string>} */
  const cancelled = new Set();
  // Refs between runClaude() starting and the agent being spawned (fetch, routing, worktree):
  // the only window in which a cancel has no pid yet but can still stop the run. After the
  // agent exits (verdict, advance) a cancel is too late and must say so.
  /** @type {Set<string>} */
  const preSpawn = new Set();
  /** @type {Map<string, NodeJS.Timeout>} */
  const killTimers = new Map();
  const sandbox = opts.sandbox ?? null;
  // The executor axis (#682): built once per dispatcher from the profile's sandbox, unless the
  // engine already built one (and passed it via opts, so boot/teardown share the same instance).
  const executors = opts.executors ?? createExecutors({ cfg, sandbox, spawnPaths: { verdictPathFor: (stepId, ref) => verdictPathFor(cfg, stepId, ref), sandboxVerdictPathFor: (stepId, ref) => sandboxVerdictPathFor(cfg, stepId, ref) } });
  /** @type {Map<string, import('../types/sandbox.js').ExecutorRun>} */
  const executorRuns = new Map();

  /** @type {import('./context.js').DispatchState} */
  const state = { cfg, adapter, children, store, emit, forge, releaseOverlap, opts, meta, energySampler, killGraceMs, finalizeTimeoutMs, busy, pids, cancelled, preSpawn, killTimers, sandbox, executors, executorRuns };
  const base = { ...state, ...createRouting(state), ...createSpawn(state), ...createUsage(state), ...createVerdictOps(state) };
  const { runMerge } = createMerge(base);
  const { bounceCi, runCi } = createCi(base);
  const finish = createFinish(base);
  const { runStep } = createStep({ ...base, ...finish });
  const { killNow } = base;

  /** @param {import('../types/pipeline.js').Job} job */
  async function runClaude(job) {
    if (job.kind === "merge") return runMerge(job);
    if (job.kind === "ci") return runCi(job);
    busy.add(job.ref);
    preSpawn.add(job.ref);
    /** @type {{name?: string, url?: string}} */
    let info = {};
    try {
      info = await runStep(job);
      return info;
    } finally {
      // A red-CI bounce parked after this run's verdict was read: apply it now, from
      // wherever the task landed. Sync with the delete, so a concurrent runCi either
      // sees this ref busy (and parks) or finds this take already done (and bounces).
      busy.delete(job.ref);
      preSpawn.delete(job.ref);
      cancelled.delete(job.ref); // a cancel flagged before a spawn that never happened (held, skipped)
      const late = store?.takeCiRed(job.ref);
      if (late) await bounceCi(job.ref, late, info);
    }
  }

  /**
   * Stop the live agent for `ref` (SIGTERM, then SIGKILL after the grace). The run then resolves
   * as `fail` ("cancelled by operator"). False when no agent is running for the ref.
   * @param {string} ref
   */
  runClaude.cancel = (ref) => {
    const pid = pids.get(ref);
    if (!pid) {
      // Between runClaude() and the spawn (fetch, routing, worktree): flag it; onPid kills at birth.
      if (!preSpawn.has(ref)) return false;
      cancelled.add(ref);
      return true;
    }
    cancelled.add(ref);
    if (!killNow(ref, pid)) {
      cancelled.delete(ref);
      return false;
    }
    return true;
  };

  /**
   * Crash recovery (#919): apply an orphaned run's own verdict — already validated fresh and
   * complete by `recoverableVerdict` (src/dispatch/recover.js) — through the normal post-exit
   * path (`finishStep`) instead of failing the step blind. Builds a synthetic `StepRun`; no
   * agent is spawned, no result was captured.
   * @param {string} ref
   * @param {import('../types/state.js').RunningInfo} info
   * @param {string} verdictFile  the path `recoverableVerdict` already confirmed holds a fresh, valid verdict
   */
  runClaude.recover = async (ref, info, verdictFile) => {
    const step = findStep(cfg, info.stepId);
    if (!step) throw new Error(`unknown pipeline step "${info.stepId}" (recover)`);
    const { step: spawnStep, harness } = resolveHarness(cfg, step, info.harness);
    const harnessField = cfg.harnesses ? { harness } : {};
    const agent = getAgent(info.agent);
    const repo = base.stickyRepo(ref);
    const hasWorktree = !!info.worktree && fs.existsSync(info.worktree);
    const worktree = worktreePath(cfg, ref, repo);
    const branch = hasWorktree ? branchName(ref, cfg.branchPrefix) : undefined;
    const refmeta = store?.getRefMeta(ref);
    /** @type {import('../types/tracker.js').Task} */
    const task = { ref, name: refmeta?.title ?? ref, url: refmeta?.url ?? "", completed: false, assignedToUs: true, ...(refmeta?.displayId ? { displayId: refmeta.displayId } : {}) };
    const logPath = base.logPathFor(step.id, ref);
    try {
      fs.writeFileSync(logPath, `# ${ref}\n`);
      fs.appendFileSync(logPath, `[agenthook] recovered: the receiver restarted mid-run; pid ${info.pid} was no longer alive, and its own verdict file was fresh and complete — applying it instead of failing the step.\n`);
    } catch (e) {
      console.error(`[recover] log write failed for ${ref}:`, e.message);
    }
    const pending = store?.getFindings(ref);
    const findings = pending && pending.target === step.id ? pending : undefined;
    /** @type {import('./finish.js').StepRun} */
    const run = {
      step,
      spawnStep,
      harnessField,
      task,
      repo,
      hasWorktree,
      verdictFile,
      findings,
      logPath,
      model: info.model ?? undefined,
      startedAt: info.startedAt,
      maxMinutes: step.maxMinutes ?? DEFAULT_MAX_MINUTES,
      agent,
      refused: undefined,
      agentEnv: undefined,
      energyRun: null,
      code: 0,
      result: null,
      quota: null,
      timedOut: undefined,
      sandboxed: info.executor === "sandbox",
      remote: false,
      headSha: null,
      recovered: true,
      ...(hasWorktree ? { hubWorktree: worktree, branch } : {}),
    };
    return finish.finishStep({ kind: "pipeline", ref, stepId: step.id, dedupKey: `step:${step.id}:${ref}` }, run);
  };

  return runClaude;
}
