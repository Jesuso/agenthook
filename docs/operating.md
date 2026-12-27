# Starting work and operating agents

## Starting vs replaying work

A step's **source stage** — its label (GitHub), section (Asana), or status (Jira) — is its
**inbox**. Forward motion is event-driven: an item **entering** a source stage fires that step.
Nothing in agenthook moves an item *into* an inbox on its own — `catchup`/`reconcile` only
**replay** items already resting in one. To *start* new work, you put it in the inbox.

| Action | What it does | When you reach for it |
|--------|--------------|-----------------------|
| **trigger** (live) | a label/section/status move into a source stage fires that step | the hot path — you, or a prior step's `advance`, move an item in |
| **`run <ref>`** | inject a *new* item: assign it to you + move it into a step's source stage | start a backlog item that has never entered the pipeline ([#11](https://github.com/Jesuso/agenthook/issues/11)) |
| **`reconcile`** | replay *every* item currently resting in a source stage (the one explicit poll) | recover items that entered while the server was down |
| **`catchup <ref>`** | replay *one* such resting item | recover a single missed item |

`reconcile`/`catchup` are **downtime replay only**: they re-fire the step a resting item already
maps to — they never move an item into a stage. If an item isn't in any source stage there's
nothing to replay; use `run` (or move it in by hand) to start it.

**Start a new item.** There's no event for a backlog item *until* it enters a step's source
stage. `run` assigns it to you (fail-closed scoping) and moves it in; the live webhook then fires
the step normally:

```bash
agenthook run <ref>             # assign + enter the FIRST step's source stage (alias: kick)
agenthook run <ref> review      # target a named step's source stage
agenthook run <ref> --no-assign # skip the assign (only if it's already assigned to you)
```

If no server is up, the item just rests in the stage; `agenthook reconcile` picks it up once
it's running.

**Replay a missed item.** Webhooks are push-only and fire on a *transition* (an item moving into a
stage), not a state — so a move missed while the receiver was down can't be recovered by polling
alone. Replay it explicitly through the running server:

```bash
agenthook catchup <ref>           # forge + POST the exact signed event for one resting item
agenthook catchup <ref> --force   # re-run even if already handled
agenthook reconcile               # re-fire every item resting in a source stage (the one explicit poll)
```

## Operating running agents

Each run is a plain agent OS process (`claude -p`, or the step's [agent](agents.md): Cursor's
`agent -p`, `hermes chat`, `opencode run`) working in its own git worktree.

```bash
agenthook agents [name]           # list running agents (pid, runtime, ref, live token tally); no secrets needed
agenthook follow [session-id] [--repo <id>]  # tail a live agent read-only (no second process)
agenthook usage                   # per-run token & cost table (--ref <n>, --day, --week)
agenthook cleanup                 # dry run: which worktrees are done and safe to remove
agenthook cleanup --apply         #   remove them (add --force for dirty ones)
```

Every `claude -p` run's token counts and cost are captured to `usage.jsonl` and surfaced by
`agenthook usage` (with `--day`/`--week` rollups) plus token/cost columns on `agents`, `status`,
and `ls`. See [Token & cost tracking](usage.md).

**Run control from a shell** — the same ops the dashboard and the MCP tools use, against a live
receiver (profile picked by `--config`, as for `pause`; `--json` on every one):

```bash
agenthook cancel <ref>               # abandon a running/queued/held task (to the failure lane)
agenthook release <ref> [comment…]   # answer a held task and re-run its step
agenthook dismiss <ref>              # mark a failed/cancelled task or PR row dismissed (no board change)
agenthook retry <ref>                # re-run a failed task's failed step
agenthook pull                       # pull the backlog (queue stage) into free slots
agenthook harness-reset <name>       # reset a harness's health breaker
agenthook set-concurrency <n|reset>  # alias of `concurrency` (also takes --reset, --json)
```

Agents never remove their own worktrees (INSTRUCTIONS §7); `cleanup` is the one place that
does, and only once the PR is merged/closed or the tracker item is completed.

### Claude quota readout and pacing

Every `claude -p` run reports how much of the Claude subscription quota is used — the 5-hour and
the 7-day (weekly) windows, each with its reset time. After each Claude run the receiver keeps the
latest reading in `~/.agenthook/<name>/quota.json` (Cursor, Hermes and OpenCode report no quota
and never write it). Because it is its own file, the readout works with the receiver **down** too:

- `agenthook status` prints `quota   : weekly 66% · resets in 2d 4h · 5h 8% (as of 3m ago)`;
- the MCP `status` / `tick` tools carry `quota` (`{sevenDay?, fiveHour?: {utilization, resetsAt}, asOf}`,
  utilization 0–1);
- `ah ui` shows it on the profile's Overview and in the top bar inside a profile.

The "as of" age is the time since the last Claude run; a window whose reset has passed reads as
`reset` (its old number no longer applies).

**Pacing (opt-in, default off).** Set a [`quota`](configuration.md#configuration) threshold and the
receiver stops *starting* new runs once a reading is at or above it — `{"quota": {"pauseAboveSevenDay": 0.9}}`
pauses at 90 % weekly use. Running agents always finish; webhooks still queue (as with
`pause`). It resumes by itself at that window's reset (one timer at the reset time — no polling),
or at once when a newer reading is below the threshold. Each pause/resume emits `quota_pause` /
`quota_resume`, is audited to `control-audit.jsonl` (actor `quota`), and shows as a `paced` line
in `agenthook status`, `quotaPaused` in MCP `status` (`slots.free` reads 0) and a **quota paused**
badge in `ah ui`. On boot the receiver re-checks the saved reading before it admits any work.

Your own pause/resume always wins:

- **pause** (MCP / `ah ui`) during a quota pause: the reset does not resume the queue — your `resume` does.
- **resume** during a quota pause: lifts it now and holds the pacer off, until each overridden
  window's own reset, for every window at/above its threshold in the latest reading at that moment
  (not just the one that tripped the pause) — another high reading in an overridden window does
  not pause again before its reset, but a window that was below its threshold at resume time still
  pauses when it later crosses it. Restarting the receiver drops this override.
- A pending restart or decommission keeps the queue paused even when the quota resets.

## Watching from a terminal: `agenthook top`

`agenthook top` is a lean second view of a profile for servers and split panes: the needs-you
items and the running agents in one glance. The [web UI](web-ui.md) stays the full view — `top`
is the one to keep open next to a working session. It reads local state only: no tracker or
forge calls and no polling — redraws come from the profile's event bus, and the elapsed times
are repainted once a second from the cached data.

### The four ways to run it

```bash
agenthook top [name]    # the full-screen live view of one profile
agenthook top --lines 4 # a strip of at most N lines, repainted in place (N is a whole number ≥ 2)
agenthook top --all     # one block per profile — or: agenthook top a b for a named set
agenthook top --once    # one snapshot, then exit
```

- The strip (`--lines N`) is the split-pane form: it repaints its N lines in place on the normal
  screen (no alternate screen), so the pane keeps its scrollback below it.
- In the all-profiles view, profiles that need you come first, then running-only profiles, then
  the rest; a down profile shows its needs-you rows only (its header line alone when it has
  none).
- Piping or otherwise capturing the output (non-TTY stdout) behaves like `--once`, and `--all`
  and `--lines N` both combine with `--once`.

### What a row shows

Line 0 is the header: `<profile> up|down · agents <active>/<max or ?> · <N> queued · <M> needs
you`. Then one row per item — `MARKER id step age title`, the title cut to fit — in the order
`HELD`, then `FAIL`, then `PR`, then `RUN`:

```text
dev up · agents 1/4 · 2 queued · 2 needs you
  HELD #139 review 25m Ship the new settings screen
  FAIL #137 code 47m Fix the export button alignment
  RUN #142 code 6m Add retry for webhook delivery
  2 queued
```

In the full and `--once` views, queued work is a count line at the bottom when there is any;
in the strip it stays in the header, and rows that don't fit are replaced by a trailing
`  +K more · A needs you · B running` line:

```text
dev up · agents 1/4 · 2 queued · 2 needs you
  HELD #139 review 25m Ship the new settings screen
  +2 more · 1 needs you · 1 running
```

The all-profiles view is one such block per profile:

```text
dev up · agents 1/4 · 2 queued · 2 needs you
  HELD #139 review 25m Ship the new settings screen
  FAIL #137 code 47m Fix the export button alignment
  RUN #142 code 6m Add retry for webhook delivery
  2 queued
qa up · agents 1/2 · 0 queued · 0 needs you
  RUN #88 verify 10m Regression pass for the login flow
web down · agents 0/? · 0 queued · 0 needs you
```

A row deliberately leaves out cost, model and harness — the glance stays one line. For those,
use `agenthook agents` (live token tally) or `agenthook usage` (per-run tokens and cost);
in the full-screen view the detail line under the selected row also names the running row's
harness and model.

### Keys (full-screen view)

| Key | Effect |
|-----|--------|
| `j` / `k` or `↓` / `↑` | move the selection (clamped at both ends — no wrap) |
| `Enter` | on a `RUN` row: follow that run's log — the screen shows it with `following <ref> <step> — q/Ctrl-C back to top`, and it ends on the run's `run_end` or on `q`/Ctrl-C, which goes back to top without quitting. On a `HELD`, `FAIL` or `PR` row: show the one-line next action — reply `@agent <answer>` on the ticket (or release it in `agenthook ui`), `agenthook run <ref> <step> --force`, or `agenthook recheck <ref>` (the PR URL at wide widths) |
| `?` | show or hide the key help: `j/k ↑/↓ move · Enter follow (running) / hint · ? help · q quit` |
| `q` / Ctrl-C | quit |

The strip has no keys but `q`/Ctrl-C to quit.

**Split-pane recipe.** Split the terminal in two: `agenthook top --lines 4` in the top pane
and the working session (shell, `agenthook follow`, an editor) in the bottom one — the strip
stays in place while the session scrolls.

## Event-driven delivery loop

Drive one or more profiles off the event bus instead of polling the board. The loop:

1. One `agenthook tick [--json]` (MCP `tick`) for a baseline: slots, running, queue, held, board,
   PRs, and a `cursor`.
2. One background `agenthook watch --cursor <c> --event <list> --timeout <long, e.g. 1800> --json`
   (MCP `events {cursor, waitS, types}`) as the wait. It blocks (`fs.watch`-driven, no polling)
   until a matching event lands, or the timeout expires. MCP callers cap `waitS` at 120s, so re-arm
   at least that often.
3. On exit 0: act per event (table below), then re-arm `watch` with the printed `cursor`.
4. On exit 2 (timeout): treat it as a **heartbeat** — re-`tick`, then re-arm `watch` from the new
   cursor.

Run **one** watch per supervisor — never two at once against the same profile(s). `watch` is a
byte-offset reader of the append-only `events.jsonl`, so two readers would each see every event,
not half; the real risk is two supervisors **both acting** on the same event (a double merge, a
double `run`). Watching many profiles? Use a single `--all` (or multi-name) watch; its cursor is a
JSON object `{stateKey: offset}` — pass it back whole.

**Streaming instead of re-arming.** `agenthook watch --follow [--all|name…] [--event <list>]
[--heartbeat 300]` (alias `--stream`) stays attached and prints one JSON object per line, so a
harness monitor/tail tool can consume it with no re-arm gap: each event line is
`{...event, cursor}` (plus `profile` and an object cursor in multi-profile mode), where `cursor`
resumes exactly after that event; `--heartbeat <s>` adds `{"e":"heartbeat","cursor":…}` lines
while quiet. The stream ends with `{"e":"watch_end","cursor":…}` — exit 0 on SIGTERM/SIGINT, 2
(with `"timedOut":true`) when the total `--timeout` runs out, 1 if every watched profile
disappears. To restart, pass the last line's `cursor` back as `--cursor`.

### Event → action

See [events.md](events.md) for every field; this just says what to do.

| event | action |
|---|---|
| `pipeline_done` | PR is ready — check CI/merge state, merge if policy allows |
| `ci_green` | mergeable — merge if policy allows |
| `ci_red` | look at `action`: `rerun`/`bounced`/`deferred` handle themselves; `skipped` may need you |
| `merged` | release the ref's dependents (see epics, below) |
| `blocked` | answer with `@agent` on the ticket, or `release` |
| `failed` | inspect the run log, then `retry` (the dashboard's **Re-run**) or `dismiss` |
| `move_refused` | ticket is stuck in its stage — fix ownership/assignment, or move it by hand |
| `overlap_held` | wait for `overlap_released`, or reprioritise the blocker; if the blocker rests failed or cancelled, `dismiss` it to free its lock |
| `epic_changed` | re-read `epics` — the cached read was dropped |

`epic_changed` is **hidden by default** (like `coalesced`/`digest_start`/`digest_end`/`summary_end`) — name it
explicitly in `--event`/`types` or you won't see it.

### What the bus can't see

No event exists for: a PR on a branch that isn't `agent/<ref>`, an issue that was never labeled
into a stage (or isn't assigned to the token owner), or anything that happened while the receiver
was down (`events.jsonl` isn't written; `watch` still runs but stays silent — it just never wakes).
The long `--timeout` heartbeat covers the receiver-was-briefly-down case by re-`tick`ing
periodically regardless; after real downtime, run `agenthook reconcile` once to replay items
resting in a source stage.

### The forge

`merged`, `ci_green`, and `ci_red` come only from a configured [forge](configuration.md#forge-optional--what-happened-to-the-code)
— without one the bus has no merge/CI awareness and you must poll PR state via `tick`/`prs`
instead. `agenthook init` offers the forge block on every init (default yes when the tracker is
GitHub or the origin remote is github.com); `agenthook doctor` warns when a GitHub tracker has no
forge configured.

### Multiple profiles

`agenthook tick --all` / `agenthook watch --all` (or list several names) fan the loop out to every
profile at once: the cursor is `{stateKey: offset}`, and every event carries a `profile` field so
you know which one fired.

### Epic-ordered batches

A ticket's `merged` event is the trigger to `run` its dependents next. Use the MCP `epics` tool
(or `tick {epics:true}`) to see an epic's tickets, their stage, and which ones are waiting on the
one that just merged — see [agent-guide.md](agent-guide.md) for the shapes.
