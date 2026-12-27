# Epics

## Key files

- `src/epics.js` — pure `epicStats` (progress by bucket, needs-you, velocity, ETA) joining an `Epic` + its `EpicTicket`s with `src/reader/rows.js` `TicketRow`s and `src/reader/stats.js` `readHistory`; `isNeedsYou` mirrors `ui/src/summary.ts`; `ticketBucket` is the per-ticket decision, `epicDetail` adds it per ticket,
  `localEpics` groups `refmeta.epic` for the UI's receiver-down fallback, `EPIC_REF_RE` guards refs before any tracker URL. No I/O.
- Assignee scoping (issue #923): `Epic.assignedToUs`/`hasAssignee` and `EpicTicket.assignedToUs` are
  booleans each adapter computes from its own `isOurs`/`issueIsOurs` against data it already fetches
  (no raw assignee id/login ever lands on these types, and no adapter makes an extra API call for
  this). `epicVisible(epic, tickets)` — true when the epic is ours, one of its tickets is ours, or
  it's unassigned with no tickets yet — filters the live list `src/ops.js`'s `epics` op builds; a
  hidden epic's `{ref}` detail 404s like an unknown ref. `epicStats`' `readyToClose` additionally
  requires the epic assigned to us, or unassigned with every ticket ours — a mixed epic owned by
  someone else is listed but never `readyToClose`. Both fail closed: a missing/false field never
  counts as ours, so an adapter that can't resolve its own identity (Asana `userGid` unset, GitHub
  login/Jira accountId lookup throws) shows no epic as `readyToClose`. With `tracker.assigneeFilter:
  false`, every adapter's `isOurs` already returns `true` unconditionally, so everything reads as
  ours and the list/gate are unchanged from before #923. `localEpics` (the receiver-down fallback)
  needs no filtering — it only ever holds refs this profile itself ran, and `live:false` already
  keeps it out of `readyToClose`.
- Each `EpicTicket` carries its own tracker web URL (`url`, null/absent when unknown) — never derived
  from the epic's URL. Each tracker's `mapEpicTickets`/`mapProjectEpicTickets` fills it from data its
  API already returns (Asana: `permalink_url`; GitHub: `html_url`; GitHub Projects v2: the sub-issue's
  `url`; Jira: `${baseUrl}/browse/${key}`). `localEpics` carries it through from `refmeta[ref].url`
  (dispatch records the tracker's `task.url` there per run). The UI (`ui/src/EpicPage.tsx`) links a
  ticket row straight off `t.url` through `safeUrl`.
- `ticketBucket` counts a ticket `done` only on the board's flag (ADR 0008): `completed`, a `done`
  row, or a history ending in a flag `board_done`. The pipeline's terminal stage (`pipeline_done`)
  is a handoff, never done, and a merged PR never is; PR facts only add
  Needs-you reasons (`TicketRow.prNeeds`).
- `src/epic-changed.js` — emits a read-only `{kind:'epic_changed', ref:<epic>}` signal outside the
  queue (GitHub only today — see [trackers.md](trackers.md)), dropping ops' epics cache.

See [trackers.md](trackers.md) for how Jira, GitHub, and GitHub Projects v2 each define an epic
and its tickets, and [agent-api-mcp.md](agent-api-mcp.md) for the `readEpics` live-then-local
fallback and the MCP `epics` tool.
