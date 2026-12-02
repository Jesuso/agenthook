// Crash bookkeeping and LOCAL recovery: the fatal-crash record, crash recovery from
// running.json (never a board poll), the overlapGuard releaser and the `step:` dedup release.
import { isStateDedupKey } from "../store/index.js";
import { reportMoveFailure } from "../events.js";
import { disableAutoMergeOnBounce } from "../auto-merge.js";
import { recoverableVerdict } from "../dispatch/recover.js";
import { isAlive } from "../heartbeat.js";

/**
 * Pure record builder for a fatal crash — unit-testable without touching disk/process.
 * @param {string} kind  "uncaughtException" | "unhandledRejection"
 * @param {unknown} err
 * @param {string[]} runningRefs  refs mid-step at the moment of the crash (store.listRunning() keys)
 */
export function crashRecord(kind, err, runningRefs) {
  const e = err instanceof Error ? err : new Error(String(err));
  return {
    at: new Date().toISOString(),
    pid: process.pid,
    kind,
    message: e.message,
    stack: e.stack,
    running: runningRefs,
  };
}

/**
 * Wrap a job runner so a `step:` dedup key is released when the job settles
 * (resolve or reject). Other keys stay in `seen`.
 * @param {(job: import('../types/pipeline.js').Job) => Promise<any>} run
 * @param {{reloadSeen: () => void, unmarkSeen: (key: string) => void}} store
 */
export function releaseOnSettle(run, store) {
  return async (/** @type {import('../types/pipeline.js').Job} */ job) => {
    try {
      return await run(job);
    } finally {
      if (isStateDedupKey(job.dedupKey)) {
        store.reloadSeen(); // seen is edited out-of-band (catchup)
        store.unmarkSeen(job.dedupKey);
      }
    }
  };
}

/**
 * The overlapGuard release (see src/overlap.js): `blocker` left the pipeline, so clear
 * its lock and re-intake every ref waiting on it. The dedup key is `overlap:<blocker>:<ref>`;
 * intake is forced because the overlap.json entry — cleared just before — is the one-shot
 * guard (the same pair can wait again after a later lock). A released job re-runs the gate
 * and may be re-held behind a different lock.
 * @param {import('../types/state.js').Store} store
 * @param {(jobs: import('../types/pipeline.js').Job[], opts?: {force?: boolean}) => void} intake
 * @param {(event: string, ref: string, step: string, extra?: Record<string, any>) => void} [emit]
 * @returns {(blocker: string) => void}
 */
export function createOverlapReleaser(store, intake, emit) {
  return (blocker) => {
    store.clearLock(blocker);
    const waiting = store.listOverlap();
    for (const ref of Object.keys(waiting)) {
      const { stepId, blockedBy } = waiting[ref];
      if (blockedBy !== blocker) continue;
      store.clearOverlap(ref);
      console.log(`[overlap] ${blocker} released — re-offering ${ref} to step ${stepId}`);
      emit?.("overlap_released", ref, stepId, { blockedBy: blocker });
      intake([{ kind: "pipeline", ref, stepId, dedupKey: `overlap:${blocker}:${ref}` }], { force: true });
    }
  };
}

/**
 * Crash recovery from LOCAL state only — never a board poll. A restart orphans any
 * in-flight `claude -p` (queued-but-unstarted jobs survive in queue.json, see
 * restoreQueued); running.json is the record of what was mid-step. Re-running blind is
 * unsafe (implement isn't idempotent), so the default is still to resolve each as a failed
 * run → the adapter moves it to its failure lane for a human. The one exception (#919): when
 * the orphaned agent kept going after the receiver died and left behind its OWN verdict,
 * fresh and complete, applying it is safe — `recoverOpts.recover` runs it through the normal
 * post-exit path instead. Catching tasks that *arrived* during downtime is the explicit
 * `reconcile` command's job, not boot's.
 * @param {import('../types/state.js').Store} store
 * @param {import('../types/tracker.js').Adapter} adapter
 * @param {(event: string, ref: string, step: string, extra?: Record<string, any>) => void} emit
 * @param {(blocker: string) => void} [releaseOverlap]  overlapGuard: a fail frees the ref's lock
 * @param {{cfg?: import('../types/config.js').Config, forge?: import('../types/forge.js').Forge|null}} [am]  forge.autoMerge: a fail turns it off
 * @param {{reap?: import('../dispatch/recover.js').ReapResult|null, recover?: (ref: string, info: import('../types/state.js').RunningInfo, verdictFile: string) => Promise<unknown>, isAlive?: (pid: number) => boolean, hasSandbox?: boolean, hasSsh?: boolean}} [recoverOpts]
 *   `reap` = this boot's sandbox reap result (null = no sandbox, or the reap itself failed);
 *   `recover` = the dispatcher's `runClaude.recover` hook (absent in a test that only wants the fail path);
 *   `hasSandbox`/`hasSsh` = whether the profile could have routed a pre-#919 record (no `executor` field)
 *   somewhere other than the host.
 */
export async function recoverInterrupted(store, adapter, emit, releaseOverlap, am = {}, recoverOpts = {}) {
  const { reap = null, recover, isAlive: isAliveFn = isAlive, hasSandbox = false, hasSsh = false } = recoverOpts;
  const running = store.listRunning();
  const refs = Object.keys(running);
  if (!refs.length) return;
  console.log(`[recover] ${refs.length} step(s) interrupted by restart`);
  for (const ref of refs) {
    const info = running[ref];
    const { stepId } = info;
    const gate = recoverableVerdict(info, ref, { dataDir: am.cfg?.dataDir ?? "", reap, isAlive: isAliveFn, hasSandbox, hasSsh, cfg: am.cfg });
    let applied = false;
    if ("verdict" in gate && recover) {
      try {
        await recover(ref, info, gate.file);
        console.log(`[recover] ${ref} (${stepId}) applied the orphaned run's ${gate.verdict.outcome} verdict`);
        store.unmarkSeen(`step:${stepId}:${ref}`);
        applied = true;
      } catch (e) {
        console.error(`[recover] ${ref} (${stepId}) failed to apply the recovered verdict, falling back to fail:`, e.message);
      }
    } else if ("reason" in gate) {
      console.log(`[recover] ${ref} (${stepId}): not applying verdict — ${gate.reason}`);
    }
    if (applied) continue;
    emit("failed", ref, stepId, { reason: "interrupted by restart" });
    // A fail is a bounce too: an approved PR must not merge while its task sits in the failure lane.
    if (am.cfg?.forge?.autoMerge) await disableAutoMergeOnBounce({ forge: am.forge, store, emit }, ref, stepId, "interrupted by restart");
    try {
      await adapter.advance?.(ref, stepId, { outcome: "fail", reason: "interrupted by restart" });
    } catch (e) {
      console.error(`[recover] advance ${ref} (${stepId}) failed:`, e.message);
      reportMoveFailure(emit, ref, stepId, "fail", e);
    }
    store.clearRunning(ref);
    store.clearAttempts(ref);
    store.clearSummaries(ref); // like a terminal fail in dispatch: no stale approval outlives it
    store.unmarkSeen(`step:${stepId}:${ref}`);
    if (releaseOverlap) {
      store.clearPredictedPaths(ref);
      releaseOverlap(ref);
    }
  }
}
