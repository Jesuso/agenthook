// Crash-recovery gates (#919): whether an orphaned run's own verdict file can be trusted and
// applied instead of failing it blind. Pure — no mutation beyond the pre-existing
// guardSandboxVerdict() cleanup of an untrusted sandbox verdict, which recoverInterrupted already
// relied on before this file existed. Never calls sandboxVerdictPathFor()/executor.paths(): both
// `rmSync` the verdict dir, which would destroy the very verdict being read.
import fs from "node:fs";
import path from "node:path";
import { parseVerdict, guardSandboxVerdict, isNoValidVerdict } from "./verdict.js";
import { findStep } from "../pipeline.js";

/**
 * @typedef {object} ReapResult
 * @property {string[]} containers
 * @property {string[]} networks
 * @property {string[]} runs  distinct `"<ref>/<step>"` values read off the removed containers' labels
 * @property {number} unattributed  count of reaped containers whose ref/step labels could not be read
 */

/**
 * Whether `info` (a running.json record whose receiver died) left behind a verdict fresh and
 * complete enough to apply instead of failing the step. Every gate below must pass; the first
 * one that doesn't returns `{reason}` instead of `{verdict, file}`.
 * @param {import('../types/state.js').RunningInfo} info
 * @param {string} ref
 * @param {{dataDir: string, reap: ReapResult|null, isAlive: (pid: number) => boolean, hasSandbox: boolean, hasSsh: boolean, cfg?: import('../types/config.js').Config}} o
 * @returns {{verdict: import('../types/pipeline.js').Verdict, file: string}|{reason: string}}
 */
export function recoverableVerdict(info, ref, { dataDir, reap, isAlive, hasSandbox, hasSsh, cfg }) {
  if (!info.pid) return { reason: "no pid recorded" };
  if (isAlive(info.pid)) return { reason: "pid still alive" };

  const executor = info.executor;
  if (executor === "ssh" || info.host) return { reason: "ssh/remote run — no hub verdict, outbox never published" };
  if (executor === "sandbox") {
    if (!reap) return { reason: "sandbox reap did not run — the container may have been cut short" };
    if (reap.unattributed > 0) return { reason: "sandbox reap had unattributed container(s)" };
    if (reap.runs.includes(`${ref}/${info.stepId}`)) return { reason: "this run's sandbox container was reaped" };
  } else if (executor === undefined) {
    // A running.json record written before #919: treat as host only when the profile could
    // not possibly have routed it elsewhere.
    if (hasSandbox || hasSsh) return { reason: "no executor recorded, and the profile has a sandbox/ssh harness" };
  } else if (executor !== "host") {
    return { reason: `unknown executor "${executor}"` };
  }

  const safeRef = String(ref).replace(/[^A-Za-z0-9_.-]/g, "_");
  const file =
    executor === "sandbox"
      ? path.join(dataDir, "verdicts", `run-${safeRef}-${info.stepId}`, "verdict.json")
      : path.join(dataDir, "verdicts", `${safeRef}-${info.stepId}.json`);

  /** @type {import('node:fs').Stats} */
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { reason: "no verdict file" };
  }
  if (!(stat.mtimeMs > Date.parse(info.startedAt))) return { reason: "stale (verdict not written after the run started)" };

  if (executor === "sandbox") guardSandboxVerdict(file);

  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { reason: "no verdict file" };
  }
  const verdict = parseVerdict(0, text, { requireVerdict: true });
  if (isNoValidVerdict(verdict)) return { reason: "unparseable or invalid-outcome verdict" };
  // #710: a clean exit's "advance" is normally vetoed by the step's gate (e.g. `npm test`)
  // before it ever reaches finishStep. A recovered run never runs that gate (no worktree/CI
  // invocation to redo blind), so an "advance" verdict on a gated step cannot be trusted here —
  // only fail/hold/changes, which never reach the gate on a normal exit either, can apply.
  if (verdict.outcome === "advance" && cfg && findStep(cfg, info.stepId)?.gate) {
    return { reason: "step has a gate — not run for a recovered verdict" };
  }
  return { verdict, file };
}
