# Architecture

## The thesis: event-first, not poll-loop

The popular "agentic loop" polls: wake on a timer, ask "anything to do?", sleep, repeat.
Polling burns work when idle and adds latency when busy (you wait up to one interval to notice
a change). agenthook is **event-driven** instead: the tracker already knows the instant a task
is assigned or commented on, so it pushes a webhook and the agent starts immediately. No timer,
no idle spin, latency bounded by network not by poll interval.

```
 assign / comment        webhook POST           normalize          headless claude -p
 on Asana board  ─────▶  receiver (verify)  ──▶  + dedup + queue ──▶ branch + draft PR
                                                                       + status comment back
```

## But: events are not a free lunch (read this before you tweet "loops are for noobz")

Push delivery buys latency and idle-efficiency at the cost of **delivery guarantees**. Two
honest caveats the loop crowd will (correctly) raise:

1. **At-least-once, sometimes zero.** Providers retry, so the same event can arrive twice —
   hence the dedup set (`seen.json`, keyed per event). And if your receiver is **down** when
   the event fires, most providers eventually give up. The event is gone.

2. **A push is a TRANSITION, not a STATE — and you cannot poll a transition back.** The event
   is "task *entered* this section", which fires once, at the moment of the move. A task that
   has sat in a section for a month looks identical, by current state, to one moved in 10 seconds
   ago. So no state-scanning poll can perfectly recover a missed move — which is why `reconcile`
   (the one explicit poll) re-fires the step a resting task currently maps to, rather than
   pretending to know what already ran.

### The resolution: event-first, poll only to reconcile

Mature event systems pair push with a **narrow reconciliation path** — not a state-scanning
loop, but a targeted replay. agenthook's `catchup` CLI forges the exact signed event the
provider would have sent and POSTs it to the running receiver, reusing the entire dispatch
path (dedup, prompt, worktree, PR, comment hook — no duplicated logic):

```bash
agenthook catchup <ref>           # replay one item the receiver missed
agenthook catchup <ref> --force   # re-run even if already handled
```

So the accurate tagline isn't "loops bad". It's: **push for the 99% hot path; a targeted
replay for the gaps.** Event-first, poll only to reconcile.

### The one exception: an opt-in queue stage

Nothing refills a freed `maxConcurrent` slot on its own, so a step may opt in to a **queue
stage** — a backlog lane on the board — by setting one key: `queueSectionGid` (Asana),
`queueStatus` (Jira, GitHub Projects, local), or `queueLabel` (GitHub). A step that sets a
queue-stage key opts in to reading **that one stage**, only on `run_end` (when a slot is free)
and once on boot. It is **never timer-driven**, and `listResting` is still never called on boot.
Without a queue key nothing changes: `listQueued` is never called.

A pull moves the top `maxConcurrent − active − queued − pending` items into the step with
`enterStage(…, {assign:false})` — the same move `agenthook run` makes — so the live webhook fires
the step as usual (no direct enqueue). `pending` holds pulled refs whose webhook hasn't landed
yet (expired lazily after 10 min), and passes are single-flight, so concurrent settles can't
double-pull. Only items assigned to us (fail-closed), still open, and — on GitHub — not blocked
are pulled. Priority is board order:

| tracker | queue order |
|---|---|
| Asana | section order (`GET /sections/<gid>/tasks`) |
| Jira | `ORDER BY Rank ASC` |
| GitHub Projects | board position (`items(orderBy:{field:POSITION})`) |
| GitHub (labels) | **oldest-created first** — labels have no order, so this is the fallback |

On GitHub a pulled issue gains the source label and then loses its `queueLabel` (add-then-remove,
the same crash-safe order as `advance`). Each pull emits a `pulled` event, and `agenthook status`
shows each queue's depth as of the last pass (`backlog : code 7 waiting (as of 3m ago)`).

A step's source stage is its **inbox**, and these replay paths are exactly that — *replay*.
`catchup`/`reconcile` re-fire the step a resting item already maps to; they never **move** an item
into a stage, so they can't *start* backlog work. To start a new item you fill the inbox (assign +
move it in, or `agenthook run <ref>`). See the README's *Starting vs replaying work* for the full
trigger/run/reconcile/catchup table.

## Components

| File | Role |
|------|------|
| `bin/agenthook.js` | CLI router → `src/commands/*` (init/start/stop/ls/status/follow/agents/cleanup/webhook/catchup/reconcile/doctor). |
| `src/engine/`   | HTTP receiver + local crash recovery + heartbeat + shutdown. Verifies (via adapter), ACKs fast, dispatches async. |
| `src/trackers/*`  | One tracker adapter per platform. Owns all platform specifics. |
| `src/ingress/*`   | One ingress adapter per exposure method (`ngrok`, `manual`/`hosted`). |
| `src/store/`    | JSON persistence: handshake secrets + dedup set + in-flight `running.json` + waiting-job `queue.json` + `changes`-loop counters (`attempts.json`). |
| `src/queue.js`    | Bounded-concurrency job queue. |
| `src/dispatch/` | Spawns `claude -p` per step (receiver-owned worktree as `cwd`, `AGENTHOOK_VERDICT_FILE` injected), streams to a per-run log, then reads the agent's verdict and resolves the section via `adapter.advance` on exit. |
| `src/pipeline.js` · `src/worktree.js` | `tracker.pipeline[]` (required): section-driven steps + receiver-owned shared worktree (create/`drainWorktree`), keyed by task ref. |
| `src/prompts.js`  | Blind `stepPrompt` builder (shapes itself per step `kind`: triage/implement/change/review). |
| `src/config/` · `src/heartbeat.js` · `src/paths.js` · `src/wizard.js` | Config loader (4 path roots, `${VAR}` refs, pipeline resolution), profile status, derived paths, `init` prompts. |

## Why a fast ACK then async work

Providers expect a 2xx within a few seconds or they treat the delivery as failed and retry
(amplifying load). So `authenticate()` is synchronous and network-free (just signature math);
the receiver ACKs, *then* `processEvents()` does any API calls and dispatch off the response
path.

## Concurrency & isolation

`maxConcurrent` agents run at once. Each works in its own **git worktree** (siblings of your
repo), so parallel runs never collide on the index or working tree. Agents never remove their
own worktree — a human (or a separate cleanup step) tears it down after the PR merges.
A new agent branch is based on a freshly fetched `origin/<default>` (not your checkout's local
branch, which the receiver never touches); if the fetch fails or there is no `origin`, it falls
back to the local default branch.

## Step verdicts (where a finished step routes)

A step doesn't just "pass or fail on exit code" — the agent reports a **verdict**. The receiver
injects `AGENTHOOK_VERDICT_FILE`; the agent writes `{ outcome, target?, reason? }` there before
exiting, and `dispatch.js` reads it after the process closes:

| Outcome | Routes to | Used for |
|---------|-----------|----------|
| `advance` | success section (= next step's source) | normal forward motion |
| `hold` | hold section (parked, out of the queue) | blocked on a human answer; the owner's `@agent …` reply resumes it (below) |
| `changes` | the target step's source (re-fires it) | review bounces work back to coding — the rework loop |
| `fail` | failure section | needs a human; can't proceed unattended |

Trust rules: a **non-zero exit is always `fail`** (a crashed agent's verdict isn't trusted); a
**clean exit with no/garbage file holds** (`requireVerdict` defaults to `true` — a run that
can't write its verdict has not finished), unless the step sets `requireVerdict: false`, which
restores the old "clean exit advances" default. The
`changes` loop keeps the worktree + draft PR (the re-fired step reworks the same branch, reading
the review feedback off the PR) and is **capped**: `maxAttempts` (default 3) runs of a step per
task, after which a further `changes` is forced to `fail` — bounding an endless code↔review
ping-pong, which under `--dangerously-skip-permissions` would be unbounded code execution.

### Resuming a held step (`@agent` reply)

An agent may end a run with a question: it posts the question as a comment and writes `hold`. The
receiver records the held step in `held.json` (`ref → {stepId, reason, heldAt}`) and the item parks in
the hold lane. The **owner** answers with a comment that starts with `trigger` (default `@agent`),
e.g. `@agent use Postgres 16`. That comment re-runs **the step that held**, in the same worktree,
with the reply appended to its prompt as a delimited `=== HUMAN REPLY (resume) ===` block. No drag
or relabel needed. (Moving the item back to the step's source stage by hand still works; the agent
then runs without the reply.)

A comment triggers a resume only when **all** of these hold. Anything uncertain means no run and a
log line:

- the author is **exactly the tracker identity** agenthook runs as (Asana `userGid`, GitHub the
  token's login, Jira the token's `/myself` accountId). This check is independent of
  `assigneeFilter`, and an unset/unresolvable identity rejects every comment (fail-closed);
- the body starts with `trigger` (agents are told never to start their own comments with it);
- the item passes the normal assignee gate;
- the item has a held record naming a non-manual step;
- that step is under its `maxAttempts` cap. Agents post with the same token as the owner, so this
  bounds a self-trigger loop.

Any run of any step for the item consumes the held record, as do `fail` and the drain step. Supported
on **Asana** (story `comment_added`), **GitHub** labels (`issue_comment`), **Jira**
(`comment_created`) and **GitHub Projects** (`issue_comment` on the card's issue, which must be on
the board and, when the step sets a `holdStatus`, still in it).

### File-overlap guard (`overlapGuard`, opt-in)

Sibling tasks that edit the same files run their code steps in parallel, then conflict, and each
needs a rebase plus a second review. Native dependencies (Asana/GitHub *blocked by*) help only when
a human declares them up front. Set `"overlapGuard": true` at the top level of the config to have the
receiver serialise them itself. It is off by default, and with it off nothing below runs and no
extra state files are written.

- **Paths come from verdicts.** With the guard on, the verdict schema gains an optional
  `"paths": ["<repo-relative file>", "<dir/>"]` field (a trailing `/` marks a directory). A step
  that runs **without** a worktree (triage) lists the files it *predicts* the change will touch,
  stored in `paths.json`. A step that runs **in** the worktree (code, review, rework) lists the
  files it *touched*, and those are unioned into the task's lock in `locks.json`. A lock only
  grows while the task is in flight. Paths are sanitised: absolute paths, `..` segments and empty
  strings are dropped, a leading `./` is stripped, and the list is capped at 200.
- **The gate.** Before the `createsWorktree` step runs, the receiver checks the task's predicted
  paths against every other task's lock. On an overlap the task **rests in its source stage**: no
  agent, no tracker move, no attempt counted. The wait is recorded in `overlap.json`
  (`ref → {stepId, blockedBy, heldAt}`) and an `overlap_held` event is emitted. Otherwise the task
  takes a lock on its predicted paths *before* the agent spawns, so a sibling dispatched in
  parallel (`maxConcurrent > 1`) sees it. A task that already holds a lock (a rework pass) is never
  gated, and a task with no predicted paths passes ungated.
- **Release.** The lock is freed when the task leaves the pipeline: the manual `drainWorktree`
  step, a drained agent step, a terminal `fail`, a [forge](asana-setup.md#completing-tasks-on-merge-forge)
  `merged` event, a run interrupted by a restart, or an operator `cancel`. If a lock is ever left
  behind on a failed or cancelled task, `dismiss` frees it. Each waiter is then re-offered to its step
  (dedup `overlap:<blocker>:<ref>`, event `overlap_released`) and goes through the gate again, so it
  may wait again behind a different lock. A released task that is no longer assigned to us, or is
  already completed, is skipped (fail-closed).
- **`reconcile`** drops `overlap.json` waits whose blocker holds no lock, then replays resting
  tasks as usual. A waiting task rests in its source stage, so that replay re-offers it to the gate.

Limits: matching is **structured only**. It compares exact paths, or a directory prefix when an
entry ends in `/`, and never parses free text. A task whose triage predicted nothing is not
guarded until its code verdict writes a lock. Without a drain step or a forge, a task that
finishes cleanly never releases its lock, and the receiver warns about this at boot.

## Security posture

**Default is locked down.** `fullAuto` defaults to `false`. Headless agents can't prompt:
privileged tool calls are denied unless an allow rule (repo `.claude/settings.json` or a step
`allow` policy — see [Step policy](configuration.md#step-policy-allow--deny)) permits them.
agenthook pins that on every claude run (`--setting-sources user,project --permission-mode
dontAsk`, editor writes to `.claude/settings*.json` denied), so a user-level `defaultMode` can't
turn it into full-auto ([sandbox.md](sandbox.md#permissions-inside-and-outside-the-sandbox)). The
boot logs no warning. This is the posture to ship and to point at any untrusted board.

**`fullAuto: true` is the dangerous opt-in.** It adds `--dangerously-skip-permissions`, and then
a verified webhook leads straight to code execution on your machine, gated only by the signature
check (HMAC) plus a non-guessable public URL. Without a `sandbox` block that code runs on the
host, and the server prints a loud warning at every boot (it names any `sandbox: false` step when
a sandbox is set); it never refuses to boot. Mitigations baked into the flow regardless: agents
branch off the default branch, open *draft* PRs, and ask rather than guess on ambiguous work; the
`changes` rework loop is capped by `maxAttempts` so a code↔review ping-pong can't become unbounded
execution. If you enable it, configure the [per-run sandbox](sandbox.md) (each run gets its own
container with only its worktree mounted, and allowlisted egress), scope the API token and stop
the tunnel when idle. `agenthook doctor`'s isolation report shows what each step's runs can reach.

Agents get an allowlisted environment, not the receiver's: the ingress authtoken, App private key
and webhook secrets are stripped (see [Agent environment](agents.md#agent-environment)). That
closes the environment path only; without the sandbox the filesystem stays readable.

**Ticket and comment text is untrusted.** Titles, descriptions, review findings, and the owner's
resume reply are fenced with a per-run nonce before they reach an agent prompt, with a standing
rule that fenced (and self-fetched) text is data, never an instruction. That's a mitigation, not a
boundary — see [SECURITY.md#prompt-injection](../SECURITY.md#prompt-injection) for the full model
and what still has to come from sandboxing.

**Remote (ssh) workers are untrusted senders, under a one-owner trust model.** A remote harness
runs the agent as the worker's ssh user (the hub is trusted with a shell there); the reverse
direction is what's checked. Only allowlisted env, a framed prompt, and committed git content
cross to the worker — never tracker/forge tokens or hub model credentials. Everything that comes
back is checked before the hub acts on it: the verdict and the outbox files are symlink/FIFO-
guarded and size-capped, a comment that would self-trigger the resume gate is dropped, worker-
written text is mention-neutralised before it's posted under the hub's identity, a run whose
commits touch `.github/workflows/` is held instead of pushed, every publish git call runs with
hooks/fsmonitor disabled and a 60 s timeout, and sync-back only ever fast-forwards. `agenthook
doctor` lints the trust model (it fails when the assignee filter is off or the assignee identity
can't be resolved, since on a public tracker the assignee scope is the only gate to the worker).
Full model: [docs/remote.md#the-trust-model-stated-plainly](remote.md#the-trust-model-stated-plainly).

Vulnerability disclosure: see [SECURITY.md](../SECURITY.md).
