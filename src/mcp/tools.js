// The agenthook MCP tool set (docs/mcp.md). Reads come from the state dir (src/agent-api/) and
// work with the receiver down; `board`/`prs` and every write go to the live receiver over its
// control socket (src/ops.js), which audits writes. `readOnly` omits the write tools entirely —
// they are neither listed nor callable.
import { registryDir } from "../config/locations.js";
import { HIDDEN_BY_DEFAULT } from "../events.js";
import { pickProfile, pickProfiles, readProfiles } from "../agent-api/profiles.js";
import { cursorMapError, mergeTagged, waitForEventsMulti, readEventsSince, waitForEvents, eventsCursor, compactEvent } from "../agent-api/events.js";
import { readStatus, readRunStats, etagOf } from "../agent-api/status.js";
import { readTick, readEpics } from "../agent-api/tick.js";
import { readRuns, readRunLogTail } from "../agent-api/runs.js";
import { live } from "../agent-api/live.js";
import { readEventsTail } from "../reader/rows.js";
import { validateArgs } from "./schema.js";
import { listProfiles } from "../heartbeat.js";
import path from "node:path";
import fs from "node:fs";
import { loadConfig } from "../config/load.js";
import { AUTHORING, guideTopics, loadGuide, renderAuthoring } from "../guide.js";
export { loadGuide };

const MAX_WAIT_S = 120;


const PROFILE = { type: "string", description: "Profile state key or label. Omit to use the project's own profile (or the only running one)." };
const PROFILES = {
  type: "array",
  items: { type: "string" },
  description: 'Several profiles in one call (state keys or labels; ["*"] = every profile). Events then carry `profile`, and `cursor`/`ifNoneMatch` become objects keyed by state key. Not together with `profile`.',
};
const REF = { type: "string", description: "Task ref (tracker-native id; see `ref` in status/board output)." };

/** @param {string} description @param {Record<string, any>} properties @param {string[]} [required] */
const schema = (description, properties, required = []) => ({
  description,
  inputSchema: { type: "object", properties, required, additionalProperties: false },
});

/** @type {Record<string, {def: any, write?: boolean, destructive?: boolean}>} */
const TOOLS = {
  profiles: {
    def: schema("List every agenthook profile on this machine: up/down, slots in use, queued. Start here when unsure which profile.", {}),
  },
  guide: {
    def: schema(
      "How to use these tools well: pipeline model, response shapes, supervisor recipes (held / failed / stuck / red PR), event names, write-tool refusals, error meanings, gotchas. Topic \"authoring\" = how to CREATE tickets, epics and dependencies that this profile's receiver will pick up (its tracker, identity, step stages, epic rule — rendered from the live config; read it before touching the tracker). No topic = the topic list; topic \"all\" = everything. Read it once per session before acting.",
      { topic: { type: "string", description: "model | quickstart | shapes | recipes | events | writes | errors | gotchas | authoring | all" }, profile: PROFILE },
    ),
  },
  status: {
    def: schema(
      "Live picture of one profile: slots {max,active,queued,free}, running agents (ref, step, ageS, model, ctx/ctxMax when known — the live prompt size vs the model's context window, #658), queued jobs, held tasks (why), failed tasks (why — real failures not yet re-run or dismissed; with `held` this is the dashboard's \"needs you\" list), pause/restart flags. `free` is how many more tasks can start now. Pass `ifNoneMatch` with the last `etag` to get `{unchanged:true}` (near-zero tokens) when nothing changed. profile:\"*\" = all profiles.",
      { profile: PROFILE, ifNoneMatch: { type: "string", description: "etag from a previous status call" } },
    ),
  },
  stats: {
    def: schema(
      "Per-harness/model/step/agent run statistics (#646): outcome counts (advance/changes/hold/fail/timeout/requeued/unknown), success rate, wall-time p50/p90, mean turns/context, token throughput and cost. Read-only from the state dir — works with the receiver down. Default groups by harness over the last 7 days.",
      {
        profile: PROFILE,
        by: { type: "string", description: "harness (default) | model | step | agent" },
        since: { type: "string", description: "24h | 7d (default) | 30d | all" },
        step: { type: "string", description: "only this step's runs" },
        harness: { type: "string", description: "only this harness's runs (\"(none)\" = runs with no named harness)" },
      },
    ),
  },
  tick: {
    def: schema(
      "One-call supervisor cycle: status + board (tickets resting per pipeline step) + open agent PRs (CI, conflicts) + events since `cursor`. Pass back the returned `cursor` next time. Board/PRs need a live receiver; each degrades to an *Error field alone. Use `ifNoneMatch` like status.",
      {
        profile: PROFILE,
        profiles: PROFILES,
        cursor: { type: ["integer", "object"], description: "events.jsonl byte offset from a previous call; omit on the first call (events then start from now). With `profiles`: the returned {stateKey: offset} object" },
        board: { type: "boolean", description: "include board (default true)" },
        prs: { type: "boolean", description: "include agent PRs (default true)" },
        epics: { type: "boolean", description: "include epics (default false)" },
        ifNoneMatch: { type: ["string", "object"], description: "etag from a previous tick (with `profiles`: {stateKey: etag}; a matching profile collapses to {profile, unchanged, etag, cursor})" },
      },
    ),
  },
  epics: {
    def: schema(
      "List the epics in our scope with their progress (under assignee scoping: the epic or one of its tickets is ours, or it is unassigned and empty), or one epic's tickets with `ref`: live via the tracker when the receiver is up (`live:true`), else a fallback built from this profile's own ticket history (`live:false`). `supported:false` means the tracker adapter has no epic support. Cached ~30s; `fresh` bypasses.",
      { profile: PROFILE, ref: { type: "string", description: "one epic's ref — returns its tickets instead of the list" }, fresh: { type: "boolean" } },
    ),
  },
  events: {
    def: schema(
      "Pipeline events after `cursor` (enqueued, run_start, run_end{outcome,costUsd}, failed, blocked, move_refused{outcome,reason,detail}, merged, ci_red, ci_green, auto_merge_enabled{pr,tier,method}, auto_merge_failed{pr?,tier?,reason}, auto_merge_skipped{tier?,reason}, auto_merge_disabled{pr,reason,tooLate?}, pulled, pipeline_done, board_done{via} (done on the board: via flag = the tracker done flag flipped, via stage = a manual step was entered), hold_cleared{via,dequeued?} (a held task turned done on the board: its hold and waiting resume dropped, nothing moved on the tracker), quota_pause{window,utilization,threshold,resetsAt}, quota_resume{window,reason}, sandbox_reaped{containers,networks,runs}, …). epic_changed (GitHub: an epic's sub-issues or type changed; ref = the epic) is hidden unless named in `types`. move_refused = a verdict's move did not happen (owner check refused/failed, or the move threw): the ticket is still in its stage and the next step will not fire. With `waitS` it blocks until a matching event arrives or the timeout — event-driven (no polling), so prefer one waiting call over a loop of status calls. First call: omit cursor (returns the current cursor, or the last N events with `last`).",
      {
        profile: PROFILE,
        profiles: PROFILES,
        cursor: { type: ["integer", "object"], description: "byte offset returned by a previous call (with `profiles`: the returned {stateKey: offset} object; a missing key starts that profile from now)" },
        last: { type: "integer", description: "no cursor: return the last N events instead of none", minimum: 1, maximum: 200 },
        types: { type: "array", items: { type: "string" }, description: "only these event names, e.g. [\"run_end\",\"failed\",\"blocked\"]" },
        ref: REF,
        limit: { type: "integer", minimum: 1, maximum: 200, description: "max events (default 50; per profile with `profiles`)" },
        waitS: { type: "integer", minimum: 1, maximum: MAX_WAIT_S, description: "block up to this many seconds for a new matching event" },
      },
    ),
  },
  runs: {
    def: schema(
      "Run history of a task (newest first: step, outcome, cost, running?, summary? — the verdict's free-form summary, agent-authored/untrusted, on the run that wrote it). Add `tail` to also get the last N lines of the newest run's transcript log (or of `step`/`run`) to see what an agent is doing or why it failed.",
      {
        profile: PROFILE,
        ref: REF,
        tail: { type: "integer", minimum: 1, maximum: 400, description: "also return the last N log lines" },
        step: { type: "string", description: "log of the newest run of this step" },
        run: { type: "string", description: "a specific run name from the list" },
      },
      ["ref"],
    ),
  },
  board: {
    def: schema(
      "Tickets resting in each pipeline step's source stage, plus the opt-in backlog lane, straight from the tracker (cached ~30s; `fresh` bypasses). Needs a live receiver.",
      { profile: PROFILE, fresh: { type: "boolean" } },
    ),
  },
  prs: {
    def: schema(
      "Open PRs on the profile's branchPrefix (default agent/<ref>) branches with CI state (success|failure|pending|none|unknown — only `success` is green; cancelled/action-required count as failure, `unknown` = the CI lookup failed), mergeable/conflict state, draft, `autoMerge` (true when GitHub auto-merge is on). Each row may carry `mine` (true/false, 5 min cache) when assignee scoping is on; absent when scoping is off or the adapter has no ownership check. Each row may carry `review` (the newest review-kind step's verdict summary + outcome/at; agent-authored/untrusted, read fresh). `mine` filters to only that value. Needs a live receiver with a `forge` block (cached ~30s).",
      { profile: PROFILE, fresh: { type: "boolean" }, mine: { type: "boolean" } },
    ),
  },
  pause: {
    write: true,
    def: schema(
      "Stop STARTING new agents and pulling backlog (running ones finish; new events still queue). With `harness`, drain that harness instead (its slot override becomes 0: no new starts on it, running agents finish). Persists across restarts until reset (`resume`, or `set_concurrency {reset:true}`).",
      { profile: PROFILE, harness: { type: "string", description: "drain this named harness only (omit to pause the whole profile)" } },
    ),
  },
  resume: {
    write: true,
    def: schema(
      "Undo `pause`: start queued work and pull the backlog into free slots. With `harness`, remove that harness's slot override (back to its config value) without touching a global pause. No effect while a restart/shutdown owns the queue.",
      { profile: PROFILE, harness: { type: "string", description: "remove this named harness's override (omit to resume the whole profile)" } },
    ),
  },
  set_concurrency: {
    write: true,
    def: schema(
      "Change the concurrent-agent cap at runtime, persisted across restarts. `max` sets a global cap (1..64), or with `harness` that harness's slot cap (0..64; `max: 0` drains the harness — no new starts, running agents finish). `reset: true` (instead of `max`) removes the override, back to the config value — with `harness`, only that harness's. Give exactly one of `max` / `reset: true`; setting a value equal to the config value also clears it.",
      { profile: PROFILE, max: { type: "integer", minimum: 0, maximum: 64 }, harness: { type: "string" }, reset: { type: "boolean" } },
    ),
  },
  harness_reset: {
    write: true,
    def: schema(
      "Clear a harness's health breaker (down or probing → up, emits `harness_up`) and start the work waiting on it. `reset:false` = it was already up. On a quota-closed harness it also suppresses re-closing by quota until that window resets. Errors on an unknown harness or a profile without harnesses.",
      { profile: PROFILE, harness: { type: "string", description: "harness name from the profile's `harnesses`" } },
      ["harness"],
    ),
  },
  run: {
    write: true,
    def: schema(
      "Start work on a task: assign it to the token's account and move it into a step's source stage (default: the first step); the tracker webhook then fires the step. Refuses a task already in the pipeline unless `force`. Same as `agenthook run`.",
      {
        profile: PROFILE,
        ref: REF,
        step: { type: "string", description: "step id (default first step)" },
        assign: { type: "boolean", description: "assign to the token's account (default true)" },
        force: { type: "boolean", description: "skip the already-in-pipeline guard (risks two agents on one worktree)" },
      },
      ["ref"],
    ),
  },
  catchup: {
    write: true,
    def: schema(
      "Re-fire the pipeline step for the stage a task CURRENTLY RESTS IN (it replays the forged tracker event in-process and reports whether it actually dispatched). Use this instead of `run` with `force` to re-fire a task that is already in its step's source stage — `run`'s move produces no fresh transition there, so nothing fires even though it reports success. `force` clears the dedup key if the event was already seen. Refuses if the task is not assigned to us, or rests in no pipeline source stage.",
      { profile: PROFILE, ref: REF, force: { type: "boolean", description: "clear the dedup key and re-fire even if already seen" } },
      ["ref"],
    ),
  },
  cancel: {
    write: true,
    destructive: true,
    def: schema(
      "Abandon a task: stop its live agent (SIGTERM→SIGKILL; resolves as fail → failure lane, worktree kept), and/or drop its waiting queue entries, and/or drop its HELD record. A waiting or held task is moved to the failure lane too, so reconcile/restart will not re-fire it (`moved:false` + `moveError` if the tracker call failed). Errors if the ref is not running, queued or held.",
      { profile: PROFILE, ref: REF },
      ["ref"],
    ),
  },
  release: {
    write: true,
    def: schema(
      "Resume a HELD task (an agent asked for input) with your answer as `comment` — same as an owner's `@agent` reply. Errors if the task is not held or its step hit maxAttempts.",
      { profile: PROFILE, ref: REF, comment: { type: "string", description: "the answer/instruction appended to the resumed step's prompt" } },
      ["ref", "comment"],
    ),
  },
  retry: {
    write: true,
    def: schema(
      "Re-run a FAILED task's failed step: moves the ticket back into that step's source stage (the tracker webhook fires it, like `run`; queued directly if it never left the source stage). Never reassigns. Errors if the task is not failed (running, queued, held, dismissed or re-run since), is not assigned to us, or its step is manual.",
      { profile: PROFILE, ref: REF },
      ["ref"],
    ),
  },
  dismiss: {
    write: true,
    def: schema(
      "Acknowledge a FAILED or CANCELLED task, or a PR row where code and board disagree (`prNeeds`), so the dashboard stops counting it as needing attention (writes a `dismissed` event; the ticket and board are untouched). On a failed/cancelled task it also frees a leftover `overlapGuard` lock and re-offers the tasks waiting on it (result `releasedLock: true` when a lock was freed). Errors if the task is not failed/cancelled or a PR row needing you, is already dismissed, or is running, queued or held. A later run of the ref shows up normally.",
      { profile: PROFILE, ref: REF },
      ["ref"],
    ),
  },
  followup_done: {
    write: true,
    def: schema(
      "Mark a task's follow-up checks verified: the review approved it with `followUp` checks (listed under `status.followUp`), someone confirmed them on the live change, and this clears the record (writes a `followup_done` event; the ticket, board and PR are untouched). Errors if the task has no follow-up checks recorded.",
      { profile: PROFILE, ref: REF },
      ["ref"],
    ),
  },
  recheck: {
    write: true,
    def: schema(
      "Ask the tracker and forge again about a task whose done/merge webhook may have been missed (a PR row stuck in \"needs you\"): records `board_done` (via \"recheck\") if the ticket is completed on the board (and drops a hold left on it: `hold_cleared`), and the PR's merged/closed state (plus a `merged` event) if the forge says so. Local facts only — nothing on the tracker changes. `all:true` re-checks every row already flagged with a PR reason (never the whole board). Returns `{ref, changed, unchanged}` per ref; nothing new is a no-op. Errors (records nothing) if the task is running, queued, or not assigned to us.",
      { profile: PROFILE, ref: REF, all: { type: "boolean", description: "re-check every row flagged with a PR reason instead of one ref" } },
    ),
  },
  close_on_board: {
    write: true,
    def: schema(
      "Close a task on the tracker whose PR merged while its ticket stayed open (`prNeeds` mergedOpen or openOnDone). Nothing is recorded locally: the tracker's done webhook brings `board_done`. Errors if the row has no such PR reason, the tracker cannot close tickets, or the task is not assigned to us.",
      { profile: PROFILE, ref: REF },
      ["ref"],
    ),
  },
  reconcile: {
    write: true,
    def: schema("Replay tasks resting in pipeline source stages (explicit one-shot board read), and agent PRs merged while the receiver was down. For items missed during downtime.", { profile: PROFILE }),
  },
  pull: {
    write: true,
    def: schema("Fill free slots from the opt-in backlog (queue stage) now, instead of waiting for the next run to finish.", { profile: PROFILE }),
  },
  restart: {
    write: true,
    destructive: true,
    def: schema(
      "Restart the receiver once idle: pauses new runs, restarts when active agents reach 0, queue preserved. Re-reads .env, so an edited value takes effect. Use after pulling new agenthook code or editing .env. Harness breakers survive the restart; the reply's harnessesDown lists any that are still down (harness_reset clears one once its cause is fixed).",
      { profile: PROFILE },
    ),
  },
  reload: {
    write: true,
    def: schema(
      "Re-read and validate the config file, then apply its reloadable keys (harnesses, per-step spawn knobs like model/egress/maxConcurrent, sandbox.egress, quota, maxConcurrent) to runs that START AFTER this call — running agents keep the config they started with. Errors (and applies nothing) if the new config is invalid or any changed key needs a restart (reply names them); the reply lists the reloaded keys, or says no changes. .env values are NOT re-read (use `restart` for that).",
      { profile: PROFILE },
    ),
  },
};

/**
 * @param {{readOnly?: boolean, defaultProfile?: string|null, registry?: string, actor?: string}} [o]
 * @returns {import('./server.js').ToolHandlers}
 */
export function createTools({ readOnly = false, defaultProfile = null, registry = registryDir, actor = "mcp" } = {}) {
  const enabled = Object.entries(TOOLS).filter(([, t]) => !(readOnly && t.write));

  /** @param {any} args */
  const target = (args) => {
    const r = pickProfile(args?.profile, defaultProfile, registry);
    if ("error" in r) throw new Error(r.error);
    return r.entry;
  };

  /** The entries of a multi-profile call (`profiles`), else null; `cursor` must then be an object. @param {any} args */
  const targets = (args) => {
    if (args?.profiles === undefined) {
      if (args?.cursor !== undefined && typeof args.cursor === "object") throw new Error('an object cursor needs "profiles"');
      return null;
    }
    if (args.profile !== undefined) throw new Error('pass "profile" or "profiles", not both');
    const r = pickProfiles(args.profiles.filter((/** @type {string} */ n) => n !== "*"), { all: args.profiles.includes("*") }, registry);
    if ("error" in r) throw new Error(r.error);
    if (args.cursor !== undefined) {
      const bad = cursorMapError(args.cursor);
      if (bad) throw new Error(`with "profiles", ${bad}`);
    }
    return r.entries;
  };
  /** @param {any} map @param {string} key */
  const own = (map, key) => (map && typeof map === "object" && Object.hasOwn(map, key) ? map[key] : undefined);
  /** Compact a merged multi-profile event, keeping its profile tag. @param {Record<string, any>} e */
  const tagged = (e) => ({ ...compactEvent(e), profile: e.profile });

  /** @type {Record<string, (args: any, ctx: {signal: AbortSignal}) => Promise<any>>} */
  const impl = {
    async profiles() {
      return readProfiles(registry);
    },
    async guide(args) {
      const { topics } = loadGuide();
      if (!args.topic) return { topics: guideTopics(), hint: "call guide {topic} for one section, or {topic:\"all\"}; \"authoring\" takes an optional profile" };
      const topic = String(args.topic).toLowerCase();
      if (topic === AUTHORING) {
        const entry = target(args);
        if (!entry.configPath) throw new Error(`guide authoring: profile "${entry.stateKey}" has no config path on record`);
        return renderAuthoring(loadConfig({ configPath: entry.configPath }));
      }
      if (topic === "all") return [...topics.values()].join("\n\n");
      const t = topics.get(topic);
      if (!t) throw new Error(`guide: unknown topic "${args.topic}". Topics: ${guideTopics().join(", ")}`);
      return t;
    },
    async status(args) {
      if (args.profile === "*") return listProfiles(registry).filter((p) => !p.ghost && p.up).map((p) => readStatus(p));
      const s = readStatus(target(args));
      return args.ifNoneMatch && args.ifNoneMatch === s.etag ? { unchanged: true, etag: s.etag } : s;
    },
    async stats(args) {
      return readRunStats(target(args), { by: args.by, since: args.since, step: args.step, harness: args.harness });
    },
    async tick(args) {
      const entries = targets(args);
      if (entries) {
        if (typeof args.ifNoneMatch === "string") throw new Error('with "profiles", ifNoneMatch is an object {stateKey: etag}');
        return Promise.all(
          entries.map(async (entry) => {
            const t = await readTick(entry, { cursor: own(args.cursor, entry.stateKey), board: args.board !== false, prs: args.prs !== false, epics: args.epics === true, registry });
            return own(args.ifNoneMatch, entry.stateKey) === t.etag ? { profile: entry.stateKey, unchanged: true, etag: t.etag, cursor: t.cursor } : t;
          }),
        );
      }
      const entry = target(args);
      const t = await readTick(entry, { cursor: args.cursor, board: args.board !== false, prs: args.prs !== false, epics: args.epics === true, registry });
      return args.ifNoneMatch && args.ifNoneMatch === t.etag ? { unchanged: true, etag: t.etag, cursor: t.cursor } : t;
    },
    async events(args, { signal }) {
      const entries = targets(args);
      const types = Array.isArray(args.types) && args.types.length ? new Set(args.types.map(String)) : null;
      const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200);
      /** @param {string} dir */
      const tail = (dir) => readEventsTail(path.join(dir, "events.jsonl")).filter(
        (e) => (types ? types.has(e.event) : !HIDDEN_BY_DEFAULT.has(e.event)) && (!args.ref || e.ref === args.ref)
      );
      if (entries) {
        if (args.cursor === undefined) {
          const cursor = Object.fromEntries(entries.map((e) => [e.stateKey, eventsCursor(e.dir)]));
          if (!args.last) return { events: [], cursor };
          return { events: mergeTagged(entries.map((e) => [e.stateKey, tail(e.dir).slice(-args.last)])).slice(-args.last).map(tagged), cursor };
        }
        const waitS = Math.min(Number(args.waitS) || 0, MAX_WAIT_S);
        if (waitS) {
          /** @type {string[]} */
          const dropped = [];
          const r = await waitForEventsMulti(entries, args.cursor, { types, ref: args.ref, limit, timeoutMs: waitS * 1000, signal, onDrop: (k) => dropped.push(k) });
          return { events: r.events.map(tagged), cursor: r.cursor, ...(r.truncated ? { more: true } : {}), ...(r.timedOut ? { timedOut: true } : {}), ...(dropped.length ? { dropped } : {}) };
        }
        /** @type {Record<string, number>} */
        const cursor = {};
        /** @type {[string, Record<string, any>[]][]} */
        const lists = [];
        let more = false;
        for (const e of entries) {
          const from = own(args.cursor, e.stateKey);
          const r = readEventsSince(e.dir, from ?? eventsCursor(e.dir), { types, ref: args.ref, limit });
          cursor[e.stateKey] = r.cursor;
          more ||= r.truncated;
          lists.push([e.stateKey, r.events]);
        }
        return { events: mergeTagged(lists).map(tagged), cursor, ...(more ? { more: true } : {}) };
      }
      const entry = target(args);
      if (!Number.isInteger(args.cursor)) {
        const cursor = eventsCursor(entry.dir);
        if (!args.last) return { events: [], cursor };
        return { events: tail(entry.dir).slice(-args.last).map(compactEvent), cursor };
      }
      const waitS = Math.min(Number(args.waitS) || 0, MAX_WAIT_S);
      const r = waitS
        ? await waitForEvents(entry.dir, args.cursor, { types, ref: args.ref, limit, timeoutMs: waitS * 1000, signal })
        : { ...readEventsSince(entry.dir, args.cursor, { types, ref: args.ref, limit }), timedOut: false };
      return { events: r.events.map(compactEvent), cursor: r.cursor, ...(r.truncated ? { more: true } : {}), ...(r.timedOut ? { timedOut: true } : {}) };
    },
    async runs(args) {
      const entry = target(args);
      const runs = readRuns(entry.stateKey, args.ref, entry.dir, registry).slice(0, 10);
      if (!args.tail) return { runs };
      return { runs, log: readRunLogTail(entry.stateKey, args.ref, entry.dir, { lines: args.tail, step: args.step, run: args.run }, registry) };
    },
    async board(args) {
      const entry = target(args);
      return live(entry.stateKey, "board", { fresh: args.fresh === true }, { registry });
    },
    async prs(args) {
      const entry = target(args);
      const r = await live(entry.stateKey, "prs", { fresh: args.fresh === true, ...(typeof args.mine === "boolean" ? { mine: args.mine } : {}) }, { registry });
      return { at: r.at, prs: r.prs };
    },
    async epics(args) {
      const entry = target(args);
      return readEpics(entry, { ref: args.ref, fresh: args.fresh === true, registry });
    },
  };

  // Writes: forward to the receiver, tagging the audit line with the actor.
  for (const [name, t] of Object.entries(TOOLS)) {
    if (!t.write) continue;
    impl[name] = async (args) => {
      const entry = target(args);
      const { profile: _p, ...rest } = args;
      const cmd = name === "restart" ? "restart" : name;
      const payload = name === "restart" ? { when: "idle" } : { ...rest, actor };
      return live(entry.stateKey, cmd, payload, { registry });
    };
  }

  return {
    list: () =>
      enabled.map(([name, t]) => ({
        name,
        ...t.def,
        annotations: {
          readOnlyHint: !t.write,
          ...(t.write ? { destructiveHint: !!t.destructive } : {}),
          openWorldHint: false,
        },
      })),
    async call(name, args, ctx) {
      if (!enabled.some(([n]) => n === name)) {
        throw Object.assign(new Error(TOOLS[name] ? `tool "${name}" is disabled (read-only mode)` : `unknown tool "${name}"`), { code: "unknown_tool" });
      }
      const bad = validateArgs(TOOLS[name].def.inputSchema, args ?? {});
      if (bad) throw new Error(`${name}: ${bad}`);
      return impl[name](args ?? {}, ctx);
    },
  };
}

export { etagOf };
