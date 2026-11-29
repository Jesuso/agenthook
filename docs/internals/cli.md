# CLI commands

Everything is one CLI: `bin/agenthook.js` (the `agenthook` bin). During development run it via
`node bin/agenthook.js <cmd>`. Each command auto-discovers `./agenthook.config.json` (walking up
from cwd); `--config <path>` selects one explicitly.

```bash
node bin/agenthook.js init               # interactive scaffold of agenthook.config.json (cwd); asks local board (default) or tracker — `--remote` goes straight to the tracker wizard, no terminal + no flag is an error
node bin/agenthook.js init --local [--yes] [--full-auto] [--name <n>] [--port <n>]  # zero-setup local-board profile in this git repo (no token/tunnel); port auto-picks from 4123, skipping ports listening or claimed by another registered profile
node bin/agenthook.js start [--detach]   # ingress up → register webhook → serve (server owns ingress) (alias: serve)
node bin/agenthook.js stop [--keep-hooks]# SIGTERM the receiver; also deletes its webhooks
node bin/agenthook.js service install|uninstall|status [name] [--dry-run] [--no-enable] [--stop]  # Linux: systemd --user unit running `start` (src/service.js); enable only, never sudo/linger
node bin/agenthook.js rename <newName> [--move]  # relabel (inserts stateId); --move also moves the state dir (at idle if running)
node bin/agenthook.js restart            # restart the running receiver once idle
node bin/agenthook.js pause [--harness <name>]  # pause the profile (persists across restarts); --harness drains one harness (0 slots)
node bin/agenthook.js unpause [--harness <name>]  # clear the pause / a harness's drain (the MCP `resume` op)
node bin/agenthook.js concurrency <n|reset> [--reset] [--harness <name>] [--json]  # set (or reset) the global cap / a harness's slots, persisted until reset (alias: set-concurrency)
node bin/agenthook.js cancel <ref>            # abandon a running/queued/held task (the MCP `cancel` op; a failed failure-lane move prints a second line, exit stays 0)
node bin/agenthook.js release <ref> [comment…]  # answer a held task and re-run its step (the MCP `release` op; the comment is optional)
node bin/agenthook.js dismiss <ref>           # mark a failed/cancelled task or PR row dismissed (the MCP `dismiss` op; no board change)
node bin/agenthook.js retry <ref>             # re-run a failed task's failed step (the MCP `retry` op)
node bin/agenthook.js pull                    # pull the backlog (queue stage) into free slots (the MCP `pull` op)
node bin/agenthook.js harness-reset <name>    # reset a harness's health breaker (the MCP `harness_reset` op)
node bin/agenthook.js reload            # re-read + validate the config and apply its reloadable keys (harnesses, step spawn knobs, egress, caps, quota) to runs that start after — no restart
node bin/agenthook.js remove <name|key> [--purge] [--yes] [--keep-hooks]  # retire a profile: archive ~/.agenthook/<key>/ to ~/.agenthook-archive/ (running: decommission at idle; --purge = delete permanently, stopped only)
node bin/agenthook.js ls                 # table of ALL profiles under ~/.agenthook + live status
node bin/agenthook.js status [name]      # one profile in detail (url, queue, recent runs)
node bin/agenthook.js follow [session]   # tail a live agent transcript read-only; a remote-harness run's transcript lives on its worker and is streamed read-only over the executor's no-pty ssh (`-T`, never `-A`) — nothing is pulled or copied locally (an in-flight remote run of an agent that keeps no transcript, e.g. opencode, follows its HUB run log instead — nothing on the worker to stream; #830)
node bin/agenthook.js resume [ref [session]]  # last N runs / a ref's sessions / print|--exec claude --resume; a remote-harness session (listed as `id @host`) is resumed on the WORKER: a no-pty probe checks its dir first (`syncAfter` removes it after every run — gone ⇒ re-run the step or `git worktree add` on the worker, and never sync back), present ⇒ `ssh -t` (the only tty variant, `sshInteractiveArgv`) into it with `--exec` or just prints the command; the step's env is NEVER forwarded (a step env set on the hub is only warned about)
node bin/agenthook.js agents [--all]     # running agent runs (this profile; --all = every profile)
node bin/agenthook.js cleanup [--apply [--force]]  # tear down done agent worktrees
node bin/agenthook.js register <url>     # manual webhook create (hosted/static URL)
node bin/agenthook.js unregister         # delete this profile's webhooks
node bin/agenthook.js catchup <ref> [--force]  # replay one missed item through the live server
node bin/agenthook.js reconcile          # replay tasks resting in pipeline sections + PRs merged while down (explicit poll)
node bin/agenthook.js recheck <ref>|--all  # re-ask tracker/forge about a Needs-you PR row (--all: every flagged row), over control.sock
node bin/agenthook.js ticket add "<title>" [--body <t>|--file <p>] [--step <id>] [--blocked-by <ref,ref>]  # local profiles: add a ticket (receiver up → `ticket_add` op over control.sock); --blocked-by rests it until those refs reach done
node bin/agenthook.js ticket ls [--json] # local profiles: the board (ref, stage, title, running/held/blocked-by marks)
node bin/agenthook.js doctor             # preflight: token resolves, repo is git, port free, named harnesses' binaries/LAN endpoints/slots, …
node bin/agenthook.js doctor --fix [--dry-run]  # apply the safe local fixes (state-dir perms, stale pidfile/control.sock, missing instruction files, UI bundle, worktree base, `git worktree prune`), then re-check; --dry-run only plans
node bin/agenthook.js alias [--remove]   # opt-in `ah` short command (symlink beside the agenthook bin)
node bin/agenthook.js ui [--port 4180] [--no-open]  # local read-only web dashboard (127.0.0.1, token→cookie; no config)
node bin/agenthook.js mcp [--read-only]  # MCP server (stdio, all profiles) for external agents — docs/mcp.md
node bin/agenthook.js tick [name…|--all] [--json]  # one-call status+board+PRs+events digest (same payload as the MCP `tick`; ≥2 names/--all = per-profile array)
node bin/agenthook.js top [name…|--all] [--lines N]  # live terminal glance: header + needs-you (held/failed/PR) + running, from local state only (no board/PR reads); redraws on the event bus (no polling), 1 s elapsed-time repaints, follows terminal resize; full mode: j/k/↑/↓ select a row (the > prefix, a detail line — id/ref, step, and harness/model for a running row), Enter follows a running row's run log (the dashboard pauses; q/Ctrl-C or the run's run_end bring it back) or shows a one-line act-on hint for held/failed/PR rows, ? toggles a short key help; q/Ctrl-C quits; --once (or a non-TTY stdout) prints one snapshot and exits; --lines N (whole number ≥ 2) = a fixed N-line strip repainted in place on the normal screen — no alternate screen, needs-you first, `+K more` overflow line, and no keys but q/Ctrl-C — for a split terminal pane; --all / ≥2 names = every selected profile in one view, one block per profile (src/top.js `renderAll`): needs-you profiles first, then running-only, then the rest (stable inside a group), a down profile shows its needs-you rows only (header alone when it has none), and at a short height idle blocks collapse to their header before trailing blocks are replaced by a `+K more profiles` line; the live loop's one wait per round is a single `waitForEventsMulti` over every profile, and Enter follows the row's own profile (src/top-loop.js, src/top.js, src/commands/top.js, src/commands/follow.js `tailFile`)
node bin/agenthook.js digest [name] [--json]  # write + print a profile's Digest in-process (no receiver needed)
node bin/agenthook.js guide [topic]       # the agent guide from a shell (docs/agent-guide.md by `##` topic); `authoring` is rendered from this profile's config (src/guide.js)
node bin/agenthook.js skill install [--agent a,b|all] [--repo [path]] [--dry-run]  # one canonical copy of skills/agenthook (global, or --repo; default this profile's repoPath) plus a symlink for each requested agent that doesn't read .agents/skills natively at that scope (today: claude, hermes at both scopes, plus cursor, gemini globally only — a copy on win32 if the symlink fails); stamps the version
node bin/agenthook.js skill ls            # canonical copy + its version, one line per link (doctor warns when the canonical/fallback copy is older than the package, or a pre-upgrade per-agent copy is left over)
node bin/agenthook.js watch [name…|--all] [--event a,b] [--cursor <n|json>] [--timeout s]  # block until the next event (exit 2 on timeout; ≥2 names/--all = first event from any, object cursor)
node bin/agenthook.js watch [name…|--all] --follow [--heartbeat s] [--timeout s]  # stream: one JSON line per event + its exact resume cursor, optional heartbeat lines, final {"e":"watch_end"} (exit 0 on SIGTERM/SIGINT, 2 on total --timeout)
node bin/agenthook.js watch [name…|--all] --actionable [--follow] [--liveness s] [--wake a,b] [--quiet a,b] [--timeout s]  # wake only for events that need someone (src/actionable.js) + followup_due + daemon_down; --wake/--quiet add to/drop from that list; the rest rides along as a summary (counts + refs), also on the timeout
node bin/agenthook.js usage [--ref <n>] [--day|--week] [--limit <n>]  # per-run token/cost records from usage.jsonl (src/commands/usage.js)
node bin/agenthook.js stats [--by harness|model|step|agent] [--since 24h|7d|30d|all] [--step <id>] [--harness <n>] [--json]  # per-harness/model/step/agent run outcomes, wall time, context and cost (#646; src/stats.js + src/commands/stats.js)

npm run typecheck                         # tsc --noEmit over the JSDoc types (no build)
npm test                                  # node:test suites in test/ (units + test/e2e.test.js: real receiver, local tracker, stub agent)
node --check bin/agenthook.js src/**/*.js # syntax check
npm run typecheck:test                    # tsc over test/** (tsconfig.test.json); CI runs it non-blocking for now (#711)
```

`npm test` also runs `test/any-ratchet.test.js`, a ratchet on explicit `any` tokens (JSDoc in
`src/`, TS in `ui/src/`) against `test/any-baseline.json` — the count may only go down.

No build step, no bundler — plain Node ESM (`"type": "module"`, Node ≥ 22). The code ships as JS
and runs unbuilt; TypeScript is used **only as a checker** via JSDoc + `checkJs` (`tsconfig.json`,
`noEmit`). Tests use the built-in `node:test` runner (zero deps); `test/e2e.test.js`
boots a real receiver (`agenthook start`, child process) against a `local` tracker and a stub agent
(`test/fixtures/stub-agent.mjs`, a step `bin` — never a model) and drives the happy / changes-cap /
hold / crash loops end to end; paths that need a webhook tracker or real `claude -p` are still
validated by manual smoke tests. CI
(`.github/workflows/ci.yml`) runs typecheck + tests + `node --check` on Node 22 & 24. There is no
lint config.

## Key files

- `bin/agenthook.js` — CLI router. Parses argv (global `--config`) and dispatches to `src/commands/*`.
- `src/commands/*.js` — one file per subcommand (init/start/stop/ls/status/follow/resume/agents/cleanup/
  webhook/catchup/reconcile/doctor/alias/pause). These replace the old bash `scripts/`.
  `src/commands/doctor.js` is just the `doctor()` entry point (load config, run `--fix`, print the
  report); the checks themselves live in `src/doctor/`, split by domain — one file per subsystem
  (harness binaries, harness slots, isolation/agent-env, sandbox/egress, GitHub App auth, project/
  multi-repo shape, process/pidfile/control-socket), plus `src/doctor/run.js` for the runner
  (`runChecks`), `--fix` (`applyFixes`) and the report printer (`report`).
  `reconcile` and `run` are thin CLI entries over core logic: `reconcile` calls `runReconcile`/
  `runMergeCatchup` in `src/reconcile.js`; `run`'s entry guard is `entryBlock` in `src/pipeline.js`.
  `pause`/`unpause`/`concurrency` (`src/commands/pause.js`) send the `pause`/`resume`/`set_concurrency`
  ops over the control socket; the CLI uses `unpause` (not `resume`) because `agenthook resume`
  already means agent-session resume. `set-concurrency` is an alias of `concurrency`. The run-control
  ops — `cancel`/`release`/`dismiss`/`retry`/`pull`/`harness-reset` (`src/commands/control-ops.js`) —
  are the same thin front-end over the same socket, with the MCP path's per-op timeouts
  (`liveTimeoutMs`, `src/agent-api/`) instead of the 5 s override default, and `--json` in all of them. `reload` (`src/commands/reload.js`) sends the `reload` op the
  same way (with a longer timeout for the optional sandbox image check) and prints the reloaded keys.
- `src/sessions.js` — ref → worktree → Claude transcript dir resolution, plus `recentRuns` (last-N
  from the per-run logs) and `listSessions` (every session a ref has, each labelled with its pipeline
  step by correlating the session's first-message time to the nearest run-log start). Backs `resume`.
  Note: a ref's transcripts live under `mangle(worktreePath(cfg, ref))` (agent cwd = worktree), **not**
  the repo mangle `follow` uses; a ref has one session per step run (code, review, …). A usage record
  of a REMOTE-harness run additionally carries `host` + `remoteCwd` (the worker's host + launch cwd,
  `src/dispatch/finish.js`) and is listed even though claude keeps its transcripts locally — the
  session is tagged `remote: {harness, host, cwd}` and lives on the worker (`resume` handles it,
  #830); older records have neither field and say so instead of guessing.
