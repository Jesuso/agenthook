// Append-only lifecycle event stream: one JSON line per pipeline transition,
// written to <dataDir>/events.jsonl. Best-effort — a failed write warns and
// continues; the event log is observability, never control.
import fs from "node:fs";
import path from "node:path";

/** The `failed` reason for an operator `cancel` — readers (the dashboard) tell it apart from a crash. */
export const CANCELLED_REASON = "cancelled by operator";

/** Event names omitted by default from `ah events`/`ah watch`/the MCP `events` tool/the UI feed
 * unless explicitly requested — still written to events.jsonl. */
export const HIDDEN_BY_DEFAULT = new Set(["coalesced", "digest_start", "digest_end", "summary_end", "epic_changed"]);

/**
 * Create an event emitter that appends to `<dataDir>/events.jsonl`.
 * Every call is synchronous (appendFileSync) and best-effort: exceptions
 * are caught and logged as warnings so a write failure never breaks the pipeline.
 *
 * Event shape: `{ ts, event, ref, step, ...fields }`
 *   ts    — ISO timestamp
 *   event — one of: enqueued | run_start | run_end | pipeline_done | board_done | blocked | failed | merged | pulled | ci_red | ci_green
 *           | auto_merge_enabled | auto_merge_failed | auto_merge_skipped | auto_merge_disabled (opt-in forge.autoMerge,
 *             src/auto-merge.js. enabled: `pr`, `tier`, `method`, `readied?`, `mergedNow?`; failed: `pr?`, `tier?`, `reason`;
 *             skipped: `tier?`, `reason` (the approving step advanced without an allowed tier, or the PR head
 *             moved since the tier step saw it); disabled: `pr`, `reason`, `tooLate?` (a bounce or a new commit
 *             turned it off; tooLate = the PR had already merged); step = the approving step, the step the task
 *             left, or "" for a new commit)
 *           (board_done: the ticket is done on the board — signal only, nothing runs or moves. `via` = "flag"
 *             (the tracker's own done flag flipped on a ticket of ours — GitHub close, Asana complete, Jira
 *             done-category status, Linear completed/canceled state; step "", src/board-done.js) or "stage" (it
 *             entered a manual step's source stage, with or without `drainWorktree`; step = that step, plus
 *             `name`, `url`; src/dispatch/step.js) or "recheck" (an operator `recheck`, or the merge catch-up, asked
 *             the tracker after the done webhook was missed and found the ticket completed; step "", src/recheck.js).
 *             A `pipeline_done` on the same entry is unchanged)
 *           | hold_cleared (a held ticket turned done on the board: its held record and waiting pipeline jobs were
 *             dropped, no tracker write; `via` = "board_done", `dequeued?` = the dropped jobs' steps; step = the held
 *             step; src/board-done.js `clearHoldOnDone`, from the done webhook, `recheck` or the merge catch-up)
 *           (merged: the forge saw the ref's PR merge — `name`, `url`; `via: "recheck"` when a `recheck` asked the
 *             forge after the webhook was missed instead (step "", no merge bridge ran))
 *           (enqueued: `kind?` = the job's kind ("pipeline" when omitted) — a CI/merge job's enqueue
 *             does not start an agent, so readers (src/reader/rows.js `buildRows`) must not treat it as a
 *             re-run of the ref's last pipeline step;
 *           run_end: `outcome`, `costUsd?`; a local-model run — step `bin` or a non-Claude model — has
 *             `unpriced: true` and no `costUsd`, so it adds nothing to any reported spend sum. `costBasis?` =
 *             reported | rate-table; `estUsd?` = an API-equivalent rate-table estimate (src/shared/pricing.js), never
 *             summed into `costUsd`; when the agent returned a result, also `model?`, `input`, `output`,
 *             `cacheRead`, `cacheCreate` so readers can price it, plus `turns?`, `firstContext?`,
 *             `peakContext?`, `lastContext?` (#645) when the agent's parser saw at least one turn
 *             (claude/opencode today; absent on cursor/hermes), plus `compactions?` (#657) under
 *             the same guard — context compactions the parser saw; a step with `energy: true` adds
 *             `energyKwh?`, `energyUsd?`, `energySource?` — measured electricity (src/shared/energy.js), never
 *             summed into `costUsd`/`estUsd`; `repaired?: true|false` only when a verdict-repair turn ran
 *             (#677, see `verdict_repair` below) — the sums above already include every repair turn's usage;
 *             `gate?: "pass"|"fail"` only when the step's `gate` ran at least once (#710, see `gate_pass`/
 *             `gate_fail` below) — its repair turns' usage is summed in too)
 *           | coalesced (a duplicate webhook for a ref+step already queued/running was dropped; not in
 *             the sinks' default set, and hidden by default in `ah events`/`ah watch`/the MCP `events`
 *             tool/the UI feed — see HIDDEN_BY_DEFAULT)
 *           | verdict_repair (a clean exit with no valid verdict got one receiver-driven repair turn — the
 *             same agent session resumed with a fixed prompt — before a human is involved (#677); `turns` =
 *             how many ran (up to the step's `verdictRepairs`, default 1); `result` = "repaired" (the last
 *             turn wrote a valid verdict) or "still_missing" (it never did — the run then holds exactly like
 *             an unrepaired one, with the reason naming the repair attempt); fires right before `run_end`)
 *           | verdict_missing (a clean exit with a missing/unparseable/unrecognized verdict file (after any
 *             verdict-repair turns), right before the hold it forces; `reason` = "no valid verdict", or the
 *             question form `no verdict: the agent ended by asking a question instead of acting: "<line>"`
 *             when the run's last line is a question, each with an optional ` (after N repair turn(s))` suffix
 *             when a repair ran and still found nothing; a `blocked` event follows)
 *           | gate_pass | gate_fail (a step's `gate` (#710) ran after an advance — agent-written, repaired, or
 *             deduced — and before the move; `exitCode`, `durationMs`; `gate_fail` also has `timedOut: true` when
 *             the gate was killed past `gateTimeoutMinutes`. A `gate_fail` can be followed by one more agent turn
 *             (a repair, the same session when possible) and another `gate_pass`/`gate_fail`; exhausting the
 *             step's `maxAttempts` with the gate still failing holds the task instead — see `run_end.gate` below)
 *           | move_refused (a verdict's move did not happen — the adapter refused it or threw; `outcome` = the
 *             refused verdict, `reason` = not_ours | owner_check_failed | move_error, `detail` = the error message)
 *           | dismissed (operator `dismiss`: a failed/cancelled ticket, or a PR row's `prNeeds`, was acknowledged until the
 *             ref's next re-run; not in the sinks' default set)
 *           | digest_start | digest_end (an on-demand Digest ran, src/digest.js; ref/step ""; `digest_end` has `outcome` ok|fail, `lang`, `costUsd` or `reason`; hidden by default, not in the sinks' default set)
 *           | summary_end (a ticket summary ran — never on a cache hit, src/summarize.js; ref/step ""; `outcome` ok|fail, `lang`, `costUsd` or `reason`; hidden by default, not in the sinks' default set)
 *           | overlap_held | overlap_released (overlapGuard; not in the sinks' default set)
 *           | epic_skipped (a pipeline job reached an item that is an epic; no agent ran, nothing moved; `name`, `url`)
 *           | epic_changed (the tracker delivered an epic-structure change — GitHub: a sub-issue added/removed, an issue
 *             typed/untyped; Jira: a child's parent changed, an issue created/deleted under an epic, an epic created/retyped; `ref` = the epic, step ""; signal only, src/epic-changed.js; hidden by default, not in the sinks' default set)
 *           | quota_pause | quota_resume (the opt-in Claude quota pacer, src/shared/quota.js; ref/step ""; `quota_pause` has
 *             `window`, `utilization`, `threshold`, `resetsAt`, `quota_resume` has `window`, `reason` reset|below|operator;
 *             not in the sinks' default set)
 *           | restart_requested | restarting (control-socket restart; ref/step ""; not in the sinks' default set)
 *           | decommission_requested | decommissioning (control-socket decommission; ref/step ""; not in the sinks' default set)
 *           | config_reloaded (control-socket/CLI `reload`, #725: the config was re-read, validated and its reloadable
 *             keys applied to runs that start after; ref/step ""; `changed` = the reloaded dotted key paths; not in the sinks' default set)
 *           | sandbox_reaped (boot reaped a dead receiver's leftover sandbox containers/networks; ref/step ""; `containers`,
 *             `networks` (counts), `runs` (the distinct "<ref>/<step>" values the removed containers' labels named, best-effort,
 *             may be empty); not in the sinks' default set)
 *           | snapshot_stale_base (#925: a no-worktree step's read-only default-branch snapshot could not be based on a
 *             freshly fetched origin/<default> — offline, auth, timeout, no origin, missing remote ref — so it ran from
 *             the local default branch; if the snapshot worktree itself failed to create it ran in the live checkout
 *             (`base` "repoPath"); `base`, `sha`, `reason`; the step itself is never held or failed for it)
 *   ref   — task ref (provider-native id)
 *   step  — pipeline step id
 *
 * @param {string} dataDir  profile data directory (~/.agenthook/<name>/)
 * @param {(ev: Record<string, any>) => void} [onEvent]  optional fan-out (sinks), called after the append; its throws are swallowed
 * @returns {(event: string, ref: string, step: string, extra?: Record<string, any>) => void}
 */
export function createEmitter(dataDir, onEvent) {
  const eventsFile = path.join(dataDir, "events.jsonl");
  return function emit(event, ref, step, extra) {
    let obj;
    try {
      obj = { ts: new Date().toISOString(), event, ref, step, ...extra };
      fs.appendFileSync(eventsFile, JSON.stringify(obj) + "\n");
    } catch (e) {
      console.warn(`[events] failed to write "${event}" for ${ref}/${step}:`, e.message);
    }
    if (!onEvent || !obj) return;
    try {
      onEvent(obj);
    } catch (e) {
      console.warn(`[events] onEvent failed for "${event}" ${ref}/${step}:`, e.message);
    }
  };
}

/**
 * Report a verdict's move that did not happen (the adapter's `advance` threw), so a supervisor
 * watching events doesn't wait on a next step that will never fire. A `MoveRefusedError`
 * (code "move_refused") carries its own reason; anything else is "move_error".
 * @param {((event: string, ref: string, step: string, extra?: Record<string, any>) => void) | undefined} emit
 * @param {string} ref @param {string} stepId @param {string} outcome  the refused verdict outcome
 * @param {any} err
 */
export function reportMoveFailure(emit, ref, stepId, outcome, err) {
  const reason = err?.code === "move_refused" && err.reason ? err.reason : "move_error";
  emit?.("move_refused", ref, stepId, { outcome, reason, detail: String(err?.message ?? err).slice(0, 200) });
}
