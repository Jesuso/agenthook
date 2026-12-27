# Configuration and ingress

## Ingress (how the webhook reaches you)

Set by `ingress.type` in the config; the server owns its lifecycle (brings the tunnel up on
`start`, tears it down on `stop`).

- **`ngrok`** — managed tunnel, URL rotates each boot (so agenthook scrubs + re-registers the
  webhook on every `start`). A reserved `domain` makes it stable. Needs `NGROK_AUTHTOKEN`.
- **`cloudflared`** — managed Cloudflare Tunnel, one `cloudflared` process per profile (no shared
  local API, so parallel profiles don't collide). Two modes:
  - **quick** (leave `tunnel` / `hostname` blank) — no Cloudflare account; a
    `https://<random>.trycloudflare.com` URL that rotates each boot (scrub + re-register on every
    `start`, like ngrok). Quick tunnels refuse to start when `~/.cloudflared/config.yml` exists —
    move it aside or use a named tunnel. Because the hostname is brand new each boot, `up()`
    doesn't return it until it's queried against public DNS resolvers and actually resolves, so the
    tracker's webhook handshake doesn't hit it too early — bounded by the same startup timeout. If
    those public resolvers can't be reached at all (e.g. outbound DNS is blocked), it gives up on
    verifying after a few tries and returns the URL anyway rather than failing boot.
  - **named** (`ingress.tunnel` = tunnel name or UUID, `ingress.hostname` = its public hostname) —
    a stable `https://<hostname>`, so no re-register churn. Creating the tunnel and its DNS route is
    yours to do once:
    ```bash
    cloudflared tunnel login
    cloudflared tunnel create agenthook
    cloudflared tunnel route dns agenthook hook.example.com
    ```
    then set `"ingress": { "type": "cloudflared", "tunnel": "agenthook", "hostname": "hook.example.com" }`.

  The binary comes from `CLOUDFLARED` or `PATH` (`brew install cloudflared`, `winget install --id
  Cloudflare.cloudflared`, or Cloudflare's apt repo). Its output goes to `<stateDir>/logs/cloudflared.log`;
  `start` fails if the tunnel isn't connected within 30s.
- **`tailscale`** — Tailscale Funnel on this machine's stable `https://<machine>.<tailnet>.ts.net`
  hostname; no third-party tunnel, no re-register churn. No options: each profile is mounted at its
  own path, `https://<machine>.<tailnet>.ts.net/<stateKey>` (`stateKey` = `stateId ?? name`), so
  parallel profiles share the hostname without colliding. Tailscale strips that prefix before
  proxying, so the receiver still sees `/`, `/forge`, … Funnel serves on port 443.

  `start` checks `tailscale status --json` before touching Funnel and fails with the fix when:
  - the node isn't logged in (`tailscale up`);
  - HTTPS certificates are off for the tailnet (enable HTTPS on the
    [admin console DNS page](https://login.tailscale.com/admin/dns));
  - Funnel isn't allowed for this node (add the `funnel` node attribute to the tailnet policy, see
    [Tailscale Funnel](https://tailscale.com/kb/1223/funnel)).

  On Linux, a non-root user needs `sudo tailscale set --operator=$USER` once to change the serve
  config. `start` runs `tailscale funnel --bg --set-path /<stateKey> http://127.0.0.1:<port>`;
  `stop` runs `tailscale funnel --set-path /<stateKey> off` and leaves every other serve/funnel path
  alone. A crashed receiver leaves its mount in place; the next `start` simply re-sets it. The
  binary comes from `TAILSCALE` or `PATH` (macOS App Store app:
  `TAILSCALE=/Applications/Tailscale.app/Contents/MacOS/Tailscale`); each CLI call is bounded at 30s.
- **`hosted`** (alias `manual`) — you front the receiver (`127.0.0.1:<port>`) with anything
  giving a stable HTTPS URL (Caddy, Cloudflare Tunnel, a load balancer) and set
  `ingress.url`. Stable URL → no re-register churn. Best for parallel/production.

## Configuration

`agenthook.config.json` holds non-secret wiring + `${ENV}` secret refs. State (dedup set,
handshake secrets, pid, logs, heartbeat) lives centrally in `~/.agenthook/<stateId ?? name>/`.

| Field | Meaning |
|-------|---------|
| `name` | Profile name; keys the state dir unless `stateId` is set. Must be unique across running profiles. |
| `stateId` | Optional stable state key (`[A-Za-z0-9._-]+`): the state dir is `~/.agenthook/<stateId>`, so `name` can be relabelled without moving state (`agenthook rename <new>`; `--move` moves the dir too and drops it). Renaming a profile *without* it makes `start` refuse (its config already owns another state dir — see `profile.json` there) rather than silently start on an empty dir. |
| `repoPath` | The repo agents work in (worktrees are siblings). Relative paths resolve against the config. |
| `branchPrefix` | Optional, default `agent/`. Prefix for every receiver-made branch. Two profiles pointed at the same repo (e.g. a GitHub-tracker profile and a local-board profile) need a **distinct** `branchPrefix` each, or the second reuses the first's branches — and also a distinct `worktreePrefix` (the default worktree directory is shared too; `agenthook doctor` warns about both). Changing the prefix on a profile with in-flight branches orphans them: their PRs are no longer recognised as agent PRs. |
| `port` | Local receiver port. Distinct per parallel profile. |
| `trigger` | Comment prefix reserved for agent-authored comments (default `@agent`). |
| `maxConcurrent` | How many agents run at once (each in its own worktree). |
| `overlapGuard` | **Off by default.** `true` holds a task's worktree step while the files its triage predicted overlap files another in-flight agent task has locked; it is released when that task drains, fails, or merges. See [File-overlap guard](architecture.md#file-overlap-guard-overlapguard-opt-in). |
| `ui` | Optional profile identity for `ah ui`: `{ "color": "teal", "emoji": "🚀" }`. `color` is one of `sky`, `indigo`, `violet`, `pink`, `teal`, `cyan`, `slate`, `stone`; `emoji` comes from a curated list (the config editor's Appearance picker). Unset values are derived from the state key, so profiles are distinct without any config. Shown after the receiver restarts. |
| `language` | Optional BCP-47 tag (e.g. `es`, `pt-BR`). When set, agents write human-facing text — the verdict `reason`/`summary.plain`, tracker comments, held-ticket questions, and the Digest — in that language. Code, commits, PR titles/bodies, review findings, branch names and identifiers are unaffected. Unset (default) = today's behaviour, no instruction. Not the same as the web UI's display language, which is per browser and never written to config. |
| `digest` | Optional settings for the web UI's on-demand "Catch me up" summary: `{ "soul": "./SOUL.md", "access": "snapshot", "model": "…", "maxBudgetUsd": 0.5 }`. `soul` (default `SOUL.md` beside the config) is a markdown file describing what matters to you and how the digest should sound; edit it in the Instructions tab. The digest agent only reads a snapshot the receiver builds (no tools, no board access), runs outside the agent slots, and is never started automatically. |
| `energy` | Optional measured electricity for steps that set `"energy": true`: `{ "usdPerKwh": 0.15, "source": { "type": "hwmon", "name": "amdgpu" } }`. `source.type` is `hwmon` (sysfs, by node name), `command` (`cmd` prints watts) or `watts` (a constant). Shown as `energy $x (y Wh)` beside cost, never added to it. See [Local models → Energy](local-models.md#energy). |
| `pricing` | Optional API-equivalent rates ($ per million tokens) for estimating runs whose agent reports no dollars: `{ "qwen3.8*": { "input": 2, "output": 10, "cacheRead": 0.2 } }`. Keys are model names or `*` globs (case-insensitive; exact beats glob, longer glob beats shorter) and override the built-in Claude table. `input`/`output` are required; `cacheRead`/`cacheWrite` default to 0.1× / 1.25× `input`. Estimates show as `~$x est.`, apart from reported cost; an unmapped model gets none. See [Agents](agents.md#estimated-cost-estusd). |
| `quota` | Optional, default off. Claude quota pacing: `{ "pauseAboveSevenDay": 0.9, "pauseAboveFiveHour": 0.95 }`, each a utilization fraction in (0, 1]. A key you leave out never pauses. **Without `harnesses`**: a reading at/above a threshold pauses the whole receiver — new runs stop starting (running agents finish) until that window resets. **With `harnesses`**: a reading closes only the harnesses that share the run's subscription until the window's `resetsAt`, and other harnesses keep starting runs. The *shared group* is every harness whose effective agent is `claude` and whose `env` sets none of `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` / `CLAUDE_CODE_OAUTH_TOKEN`, plus the unharnessed `claude` steps (no `harness`, no such key in `step.env`); a `claude` harness with any of those vars closes alone, and non-claude harnesses never report readings. See [Claude quota](operating.md#claude-quota-readout-and-pacing). |
| `agent` | The coding-agent CLI steps run: `claude` (default), `cursor`, `hermes` or `opencode`. A step's own `agent` overrides it. See [Agents](agents.md). |
| `agentEnvPassthrough` | Optional. Extra receiver env var names agents also get, each a `NAME` or a `PREFIX*`: `["AWS_*", "OPENAI_API_KEY"]`. Everything outside the [agent env allowlist](agents.md#agent-environment) is stripped; `["*"]` restores the 0.9 behaviour (agents inherit everything — `doctor` warns). `agenthook doctor` lists what is stripped and what your agents likely need. |
| `githubRunToken` | Optional, default `true`. Only acts under [GitHub App auth](github-app.md) (tracker or forge): each agent run gets its own 1-hour installation token, scoped to the run's repo and to what the step kind needs, refreshed while the run lasts and revoked when it ends ([agent run tokens](github-app.md#agent-run-tokens)). `false` = agents get your own `GITHUB_TOKEN` / `gh auth` through the env allowlist. |
| `fullAuto` | **Off by default.** `true` adds `--dangerously-skip-permissions` to `claude -p` (code exec from a webhook, on the host unless `sandbox` is set — see the warning above). `false` (default): headless agents can't prompt: privileged tool calls are denied unless an allow rule (repo `.claude/settings.json` or a step `allow` policy) permits them. Claude runs are pinned (`--setting-sources user,project --permission-mode dontAsk`), so a `defaultMode` in `~/.claude/settings.json` doesn't apply ([permissions](sandbox.md#permissions-inside-and-outside-the-sandbox)). |
| `attribution` | Optional, `claude` only; other agents ignore it. Unset (default): follow your own `~/.claude/settings.json` — a host run already reads it (the `user` setting source); a sandboxed run gets just its `attribution`/`includeCoAuthoredBy` keys seeded into the per-run HOME, since a sandboxed run otherwise starts with an empty one and never sees your preference. `false`: always off, host and sandboxed alike (`claude -p --settings '{"attribution":{"commit":"","pr":""},"includeCoAuthoredBy":false}'`). `true`: leave the CLI's own default alone — nothing added, nothing seeded. |
| `tracker` | `{ type, token, …, pipeline: [...] }` — `type` is `asana`, `jira`, `github` (labels), `github-projects` (Projects v2 board columns), or `linear` (a team's workflow states — see [linear-setup.md](linear-setup.md)); `pipeline` is the ordered steps (required). Per-step keys, including `requireVerdict`, `verdictRepairs`, `deduceVerdict`, `gate` and `gateTimeoutMinutes`, are documented in [getting-started.md](getting-started.md#4-map-your-sections-to-steps--the-part-that-actually-matters). To run some steps on a local model (per-step `bin`/`env`/`model`), see [Mixed pipelines / local models](local-models.md). Per-step `allow`/`deny` policies: see [Step policy](#step-policy-allow--deny) below. |
| `ingress` | `{ type, … }` — `ngrok` / `cloudflared` / `tailscale` / `hosted`; type-specific options. |
| `sandbox` | Optional per-run container: `{ "type": "docker" \| "podman", "image"?, "memory"?, "cpus"?, "egress"?, "services"? }`. Each agent run gets its own container with only its worktree mounted; boot is refused when the runtime or image is missing. A step sets `"sandbox": false` to run on the host. Only `claude` steps are supported. See [Sandboxed runs](sandbox.md#quick-start). |
| `sandbox.egress` | The sandboxed runs' network: `{ "mode": "allowlist" \| "none" \| "open", "allow"?: [...], "deny"?: [...] }`. `allowlist` (the default) lets a run reach only the model API, the forge, the tracker API, the origin host and `allow` (rules like `host`, `*.domain`, `host:port`, or presets `@npm` `@yarn` `@pypi` `@crates` `@go` `@rubygems` `@maven`); `deny` drops a default. A step's `egress` overrides `mode` and adds to `allow`/`deny`. See [Egress](sandbox.md#egress). |
| `sandbox.services` | Optional catalog of throwaway service containers (a database, a cache) a sandboxed run can get beside the agent: `{ "<name>": { "image", "env"?, "wait"?, "agentEnv"?, "memory"?, "cpus"? } }`, keyed by the DNS-label hostname the agent reaches it at. A step opts in with its own `"services": ["<name>", …]` (at most 8). Needs a profile `sandbox`; images must be pinned (never pulled for you). See [Services](sandbox.md#services). |

See [`agenthook.config.example.json`](../agenthook.config.example.json) for a fully-commented
template and [`.env.example`](../.env.example) for the env vars each tracker/ingress needs.

**Environment precedence.** A `${VAR}` in the config resolves shell-exported first, then
`<configDir>/.env`, then `<cwd>/.env`. A `${VAR}` inside a `//` comment key is neither expanded nor required. `restart` re-reads `.env`: an edited value takes effect on
the next restart, no `stop` + `start` needed (the receiver tracks which vars came from a `.env`
file and strips only those from a restart's env, so a genuinely shell-exported var is never
touched). Before a `restart` is accepted, the config is re-validated against the env the
respawn will actually see — the stripped env plus a fresh read of the `.env` files, without
touching the running process's own environment. A var that was removed from `.env` but is
still referenced by the config therefore refuses the restart (nothing is paused), instead of
letting the fresh process fail to boot. A receiver installed as a systemd unit (`agenthook service install`) already restarts
into a fresh process on every `restart`, so this needs no extra step there.

The `ah ui` config editor (below) has a form for every key above, including `repos`. Edit Raw
when you want to share a whole block, keep a `//` comment key, set a key the forms don't know
about yet, or fix invalid JSON — the forms refuse to touch anything they can't parse.

### Step policy (`allow` / `deny`)

A pipeline step can state what its agent needs. Both keys are optional, and neither is valid on a
`manual` step:

```jsonc
"allow": { "commands": ["git", "gh pr", "npm test"], "paths": ["src/**", "test/**"] },
"deny":  { "commands": ["curl", "wget"],            "paths": [".github/workflows/**", ".env*"] }
```

- `allow.commands`: the only commands the agent may run. Each entry is a command **prefix** with
  a word-boundary match (`"npm test"` covers `npm test` and `npm test -- foo`).
- `allow.paths`: where the agent may **write**, as gitignore-style globs relative to the run's
  cwd (the worktree; on a no-worktree step a snapshot of the default branch, or the main checkout
  with `liveCheckout: true` or when the snapshot can't be created). Reads inside the cwd stay
  allowed. With no `allow.paths`, only the verdict file is writable, which suits a reviewer.
- `deny.commands`: commands the agent may never run. `deny.paths`: globs it may never read or
  write.

Entries can't contain a newline, `(`, `)` or `,`. Paths must stay cwd-relative: no leading `/`
or `~`, no drive letter, no `..` segment.

For claude, `allow` runs the step with `--permission-mode dontAsk --allowedTools …` and drops
`--dangerously-skip-permissions` even under `fullAuto` (allow rules do nothing in bypass mode),
so `allow` narrows a `fullAuto` profile for that step. `deny` adds `--disallowedTools …`, which
holds in every mode, bypass included. `agenthook doctor` prints each step's effective rules.

**What it does and doesn't buy you.** Without the [sandbox](sandbox.md), a command allowlist is
advisory against a determined injected agent. An allowed `npm test` runs whatever `package.json`
says, and an allowed `node`, `python`, `make` or `npx` runs anything; `sh -c 'curl …'` or an
absolute `/usr/bin/curl` doesn't match a `curl` rule. Path rules cover the agent's file tools,
not a subprocess that opens files itself. The policy closes the easy paths and makes the step's
intent explicit; the structural boundary is the sandbox. `doctor` warns about each of these.

`allow` is also not the *only* source of allow rules. Claude Code unions `--allowedTools` with the
`permissions.allow` rules from the settings it loads. Every pinned claude run (any step with
`allow`, and every non-`fullAuto` step) passes `--setting-sources user,project`: it reads
`~/.claude/settings.json` and the repo's `.claude/settings.json` (and the repo `CLAUDE.md`), never
`.claude/settings.local.json`, and its `--disallowedTools` denies editor writes to both
`.claude/settings.json` and `.claude/settings.local.json` in the worktree, so a run can't widen a
later run of the same ticket through its file tools. Allow rules in your **user** settings still
apply to every pinned step, and `agenthook doctor` ⚠ flags a broad one (`Bash`, `Edit(*)`, …). An
allowed Bash interpreter can still write the repo file, so treat a `.claude/` change in an agent PR
as a red flag ([sandbox.md](sandbox.md#what-it-does-not-protect)).

| Agent | `allow` / `deny` |
|-------|------------------|
| `claude` | enforced through its permission flags |
| `cursor`, `opencode`, `hermes` | not supported: the run is refused (`failed`, "… cannot enforce step "<id>" allow policy — the run is refused rather than run unrestricted") and `doctor` reports ✗ |

## Forge (optional — what happened to the code)

A tracker says where work comes from; a forge says what happened to the code (a PR merged, CI
went red). It's optional: no `forge` block = no PR awareness, nothing else changes. There are
two forges, `github` and `gitlab` (see [GitLab forge setup](gitlab.md)):

```json
"forge": { "type": "github", "repository": "owner/name", "token": "${GITHUB_TOKEN}" }
"forge": { "type": "gitlab", "project": "group/sub/project", "token": "${GITLAB_TOKEN}" }
```

- `repository` (github) / `project` (gitlab) is **required** — the forge never falls back to the
  tracker's repo. A self-managed GitLab also sets `baseUrl` (default `https://gitlab.com`).
- `completeOnMerge` lives on a **manual pipeline step**, not here (`Step.completeOnMerge`). It is
  the bridge for boards that can't hear merges: a merged PR moves the task into that step, which
  then marks it complete. No candidate step → a merge still drains the worktree and cleans up, it
  just doesn't mark the tracker item done. A merge the bridge couldn't deliver shows in Needs-you
  as "PR merged — close the ticket".
- `boardClosesOnMerge` (default `false`): the board closes its own tickets when a PR merges (e.g.
  Jira/Linear with a GitHub/GitLab integration), so agenthook doesn't carry the merge to it — every
  merge only drains the worktree and cleans up. A `github` tracker needs no key: a PR into the
  default branch whose body says `Closes #<issue>` is left to GitHub automatically. A task that is
  already completed is never bridged either.
- `redCi` / `greenCi` / `ciTarget` keep their defaults (react to red CI, emit a `ci_green`
  signal, bounce red CI to the `createsWorktree` step) unless overridden.
- `autoMerge` (github only, off by default) — see [Auto-merge on review approval](#auto-merge-on-review-approval-forgeautomerge).

### Auto-merge on review approval (`forge.autoMerge`)

Opt-in. When the approving step (by default the review) advances a PR whose risk tier you allow, the receiver does what an
operator would do by hand (`gh pr ready <n>` then `gh pr merge <n> --auto --squash`): it marks the
PR ready for review if it is a draft, then enables GitHub auto-merge, so GitHub merges it once the
required checks pass.

```json
"forge": {
  "type": "github",
  "repository": "owner/name",
  "token": "${GITHUB_TOKEN}",
  "autoMerge": { "tiers": ["low", "medium"], "method": "squash" }
}
```

- `tiers` (required): the `summary.tier` values that may auto-merge (compared case-insensitively).
  The tier is whatever your step instructions ask the agent to write, e.g.
  `"summary": {"tier": "low", "plain": "…"}`. A verdict with no tier never auto-merges.
- `method`: `squash` (default), `merge` or `rebase`.
- `step`: the step whose `advance` triggers it. Any non-manual step. Default: the pipeline's
  **last** `kind: "review"` step. Config validation fails when there is none and `step` is unset.
- `tierFrom`: the step whose verdict carries the tier. Default: `step` itself. Set it when the
  trigger is a later step that doesn't judge risk (e.g. `"step": "qa", "tierFrom": "review"`): the
  tier is read from that step's stored summary, which must be an `advance`. It must not run after
  `step`, and (with either setting) the tier step must run after the step that creates the worktree:
  a triage tier would approve code nobody looked at, and the step that writes the code can't judge it.

**Only the commit that was judged can merge.** When the tier step starts, the receiver records the
PR's head commit. Auto-merge is enabled pinned to that commit (`expectedHeadOid`); if the PR has
moved on by then (the approving step itself committed, or anyone pushed), nothing merges and the
receiver emits `auto_merge_skipped` with the two SHAs. No PR when the tier step started (so no
recorded head) is also a skip.

It runs only when `step`'s final outcome is `advance` and the board move succeeded. `hold`,
`changes`, `fail`, a red-CI bounce that turned the `advance` into `changes`, or a refused move (the
task is not ours) never auto-merge. When `step` advances but the tier doesn't qualify (missing,
outside `tiers`, or `tierFrom` has no approving verdict), nothing merges and the receiver emits
`auto_merge_skipped {tier?, reason}`, so a misconfigured tier is visible. It is idempotent: a PR
that already has auto-merge on, or is already merged or closed, is left alone.

**It comes off again when the approved code changes or is rejected.** While the PR is open:

- any later `changes` or `fail` on the task — a step's verdict, a red-CI bounce, an operator
  `cancel`, or a restart that fails an interrupted run — disables auto-merge **before** the task
  moves. If GitHub refuses the disable, a `changes` becomes a `hold` instead (no rework fires
  while auto-merge may still be on); release it once auto-merge is off.
- a new commit pushed to the PR after approval (from a later step, a person, anything) disables
  it as soon as GitHub's `pull_request` webhook arrives. Auto-merge someone else turned on is left
  alone.

Each emits `auto_merge_disabled {pr, reason}`, and the next approval turns it on again. `hold`
leaves it on. When the PR had already merged, the event carries `tooLate: true`: the rejected code
is on the base branch and needs a person. Not supported together with multi-repo `repos` routing
yet (config validation refuses it).

A failure (the repo doesn't allow auto-merge, the token lacks permission, a network error) never
fails the step or blocks the pipeline: the receiver logs it and emits `auto_merge_failed {pr?,
tier?, reason}`. Nothing else changes, except that a draft already marked ready stays ready.
Success emits `auto_merge_enabled {pr, tier, method, readied?, mergedNow?}`
(`ah watch --event auto_merge_enabled,auto_merge_failed,auto_merge_skipped,auto_merge_disabled`),
and the PR shows `auto-merge` in `ah tick` and `autoMerge: true` in `prs`.

#### Approve with follow-up checks

Some acceptance criteria can only be verified once the change is live: a production metric, a log
line, a third-party callback. Without this, a reviewer has to `hold` those PRs for a human yes. It
can instead approve with the checks attached:

```json
{ "outcome": "advance", "summary": { "tier": "low" }, "followUp": ["signup errors stay at 0 for an hour once live"] }
```

- **Allowed tier.** If the tier is in `forge.autoMerge.tiers` (or `low`/`medium` when
  `forge.autoMerge` is not set), it is an ordinary approval. The task advances and auto-merge runs
  as usual. The checks are recorded on the ref and a `followup_pending` event is emitted.
  `status.followUp` / `ah tick` and `agenthook followup [list]` show them until someone runs
  `agenthook followup done <ref>` (MCP: `followup_done`).
- **When they are due.** agenthook never sees a deploy; the last thing it observes is the merge.
  When the PR merges, `followup_due {n, detail, pr?}` fires for the ref, and `ah watch
  --actionable` wakes for it. With no `forge` configured there is no merge event, so
  `followup_due` fires at approval instead. Nothing expires a record: it stays, with `since`,
  until `followup done`.
- **Any other tier, or none.** The verdict becomes a `hold` whose reason names the checks, so a
  risky change still waits for a human.
- **Withdrawn approval.** A later `changes` or `fail` drops the recorded checks, and so does the
  same step approving again without any.
- **One tier per ticket.** The tier is read exactly as auto-merge reads it: the approving step's
  own `summary.tier` only when that step is the tier source (`forge.autoMerge.tierFrom` unset, or
  equal to it), else the stored `tierFrom` summary. A reviewer cannot re-rate a triage-`high`
  ticket `low` to get the checks recorded.
- **Text only.** The checks are agent-written text: they are shown, never fed back into a prompt
  (at most 10, 300 characters each).

The review instructions decide when to use it. The examples under `examples/*/INSTRUCTIONS_REVIEW.md`
show the wording.

Where to put the approval is your call. Two common shapes:

- **Merge at review, then keep going.** `triage → code → review → qa` with the default `step`
  (review). The PR merges once its checks pass, and `qa` runs on the merged code (e.g. it files
  follow-up tickets). A `changes` from `qa`, or a commit it pushes, that arrives *before* the merge
  turns auto-merge off; after the merge there is nothing left to stop (`tooLate`).
- **Merge after the last gate.** `"step": "qa", "tierFrom": "review"`: the review judges the risk,
  and the merge waits until `qa` advances too.

Setup on GitHub:

- Enable **Settings → General → Allow auto-merge** on the repo. Without it every attempt is an
  `auto_merge_failed`.
- Auto-merge waits for **required** status checks (branch protection or a ruleset). When GitHub
  reports nothing to wait for (the PR is already in a clean state), the receiver merges it right
  away, like `gh pr merge --auto` does. Without required checks that means the PR merges as soon as
  review approves, so require your CI checks first.
- The token needs Pull requests: Read & write and Contents: Read & write (classic: `repo`); a GitHub
  App needs the same repository permissions.
- GitHub does not delete the head branch after an auto-merge; turn on **Automatically delete head
  branches** if you want that.
- The receiver reads `forge.autoMerge` at start: restart it after changing the block.

`agenthook init` offers to write this block (defaulting to yes when the tracker is `github` or
the repo's `origin` remote is a github.com URL; a GitLab `origin` offers the `gitlab` forge
instead); `agenthook doctor` warns when a `github` tracker has no forge configured, or a `gitlab`
forge is missing its project or token.
