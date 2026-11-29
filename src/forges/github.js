// GitHub forge adapter — the PR side of the pipeline. A tracker says where work comes
// from; a forge says what happened to the code. This one listens for a merged pull
// request on a receiver-made `agent/<ref>` branch and emits a `merge` job, which
// dispatch bridges to a board that can't hear merges ("move the task to done + mark it
// completed"); a same-repo github tracker whose PR says `Closes #<ref>` closes itself.
// It also listens for a red Actions `workflow_run` on such a branch and emits a `ci`
// job, which dispatch turns into "re-run the failed jobs once, then bounce to code".
//
// Implements the Forge contract (src/types/forge.js):
//   describe()                 -> { name, agentEnv }
//   authenticate(ctx)          -> {type:'accept'} | {type:'reject'}   (sync, no network)
//   processEvents(ctx)         -> [job]   (merge + ci jobs, plus pr_push signals for forge.autoMerge)
//   registerWebhook(publicUrl) -> create the repo `pull_request`+`workflow_run` hook (best-effort)
//   unregisterWebhooks()       -> delete this forge's own hook only (by stored id or its own URL)
//   prHead / rerunFailedJobs / failedLogTail / prComment -> the red-CI calls dispatch makes
//   enableAutoMerge(n, {method}) -> draft → ready, then GitHub auto-merge (opt-in forge.autoMerge)
//   disableAutoMerge(n)        -> turn auto-merge off again (the task bounced back after approval)
//   runCredentials(o)          -> a per-run App token for one agent run (App auth only, #474)
//
// GitHub specifics:
//   - Path: `/forge` (NOT ending in `/github`, so a github-tracker profile on the same
//     repo — whose hook scrub deletes every `/github` hook — never deletes ours).
//   - Signed with `x-hub-signature-256`, like the github tracker. The secret is an
//     explicit forge.webhookSecret or one agenthook generates + persists. ALWAYS
//     verified: there is no `webhookSecret:false` opt-out here.
//   - Branch → ref: agent branches are `agent/<safeRef(ref)>` (src/worktree.js), and
//     safeRef keeps Asana gids / Jira keys / issue numbers intact, so the ref is the
//     head branch minus `agent/`. No PR-body fallback.
//   - Red CI: only a completed `failure`/`timed_out` run on an `agent/<ref>` branch of
//     THIS repo (a fork's same-named branch is ignored). CI log text goes to a PR
//     comment only — never into a job, a finding or a prompt (the PR head controls it).
//   - Token: `admin:repo_hook` (classic) or Webhooks: Read & write (fine-grained); red
//     CI also needs `repo` (classic) or Actions + Pull requests: Read & write. Or a
//     GitHub App (`auth: {type: "app", …}`, src/github/auth.js; see docs/github-app.md).
import crypto from "node:crypto";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { verifyHubSignature } from "../hmac.js";
import { createGithubAuth, githubFetch } from "../github/auth.js";
import { githubRunCredentials, originUrl } from "../github/run-token.js";
import { parseGithubRemote } from "../github/remote.js";
import { trackerCaps } from "../trackers/index.js";
import { DEFAULT_BRANCH_PREFIX, HOST_GIT_TIMEOUT_MS, gitArgv } from "../worktree.js";

const pexecFile = promisify(execFile);

/** A failed git call's error → the reason string a caller reports (#829): a timeout kill
 * (Node's `timeout` sends SIGKILL and normally captures no stderr) says so; anything else is
 * the trimmed stderr (or the error message). Pure.
 * @param {{killed?: boolean, signal?: string|null, stderr?: unknown, message?: string}|null|undefined} e
 * @param {number} [timeoutMs]  the timeout the call ran with (HOST_GIT_TIMEOUT_MS by default)
 * @returns {string} */
export function describeGitRunError(e, timeoutMs = HOST_GIT_TIMEOUT_MS) {
  const timedOut = e?.killed === true && e?.signal === "SIGKILL" && !(e?.stderr && String(e.stderr).trim());
  return timedOut ? `timed out after ${Math.round(timeoutMs / 100) / 10}s` : String(e?.stderr ?? e?.message ?? "").trim();
}

/** The spawn options of every publish git call (#829): capped like every other hub git call —
 * a stalled fetch/push must FAIL the step after 60s (killed), never hold the run slot open.
 * The token rides in the env (publishGitEnv), never in the argv these options apply to. */
export const PUBLISH_GIT_RUN_OPTS = Object.freeze({ maxBuffer: 32 * 1024 * 1024, timeout: HOST_GIT_TIMEOUT_MS, killSignal: "SIGKILL" });

export const FORGE_PATH = "/forge";
const SECRET_KEY = "forge:github:webhookSecret";
// Conclusions that count as red. `cancelled` (superseded push, human stop) does not.
const RED = new Set(["failure", "timed_out"]);
// For the read-only PR roll-up (`listAgentPrs`) a cancelled / startup-failed / action-required run is
// also not green. (RED stays narrower: it decides when the receiver itself reacts to red CI.)
const FAILING = new Set([...RED, "cancelled", "startup_failure", "action_required"]);
const LOG_TAIL_LINES = 60;
const LOG_TAIL_MAX = 6000;

/** The task ref an agent branch belongs to (`<prefix>123` → `123`), or null for any
 * other branch. @param {string|null|undefined} branch @param {string} [prefix] @returns {string|null} */
export function refFromBranch(branch, prefix = DEFAULT_BRANCH_PREFIX) {
  if (typeof branch !== "string" || !branch.startsWith(prefix)) return null;
  const ref = branch.slice(prefix.length);
  return ref || null;
}

// GitHub's closing keywords, then `#<n>` or `<owner>/<repo>#<n>` (https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue).
const CLOSES_RE = /\b(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)(?::\s*|\s+)(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/gi;

/** Does this merged PR close issue `ref` of `repository` by itself? True when it merged into
 * the default branch and its body names the issue after a GitHub closing keyword (`Closes #12`,
 * `fixes: owner/repo#12`; `#12` never matches `#123`). Pure.
 * @param {{body?: string|null, baseRef?: string|null, defaultBranch?: string|null}} pr
 * @param {string} ref  the task ref (an issue number)
 * @param {string} repository  "owner/name" the issue lives in
 * @returns {boolean} */
export function prClosesIssue({ body, baseRef, defaultBranch }, ref, repository) {
  if (typeof body !== "string" || !body || !baseRef || baseRef !== defaultBranch) return false;
  const repoLc = String(repository).toLowerCase();
  for (const m of body.matchAll(CLOSES_RE)) {
    if (m[2] === String(ref) && (!m[1] || m[1].toLowerCase() === repoLc)) return true;
  }
  return false;
}

/** What `init` should offer for the forge question: default yes when the tracker
 * is already `github` (reuse its repo) or the repo's remote is github.com (parse
 * it); default no (and no repository) otherwise. Kept as an explicit "github" check
 * (#892) rather than `trackerCaps().githubAuth` — a `github-projects` board also has
 * `githubAuth: true`, but its `repository` is only a hint it may span several repos,
 * never a guarantee the forge should default to reusing it.
 * @param {{trackerType?: string, trackerRepository?: string, remoteUrl?: string}} opts
 * @returns {{defaultYes: boolean, repository: string|null}} */
export function forgeOffer({ trackerType, trackerRepository, remoteUrl } = {}) {
  if (trackerType === "github" && trackerRepository) return { defaultYes: true, repository: trackerRepository };
  const parsed = parseGithubRemote(remoteUrl);
  return parsed ? { defaultYes: true, repository: parsed } : { defaultYes: false, repository: null };
}

/** `manual` step ids in a pipeline — the only candidates for `completeOnMerge`.
 * @param {import('../types/pipeline.js').Step[]|undefined|null} pipeline @returns {string[]} */
export function mergeStepCandidates(pipeline) {
  return (pipeline || []).filter((s) => s && s.manual).map((s) => s.id);
}

/** The forge config block `init` writes: just enough to make the forge work. `auth` (the
 * tracker's GitHub App block, reused) replaces the token.
 * @param {{repository: string, tokenEnv?: string, auth?: import('../types/tracker.js').GithubAuthConfig}} opts
 * @returns {import('../types/forge.js').ForgeConfig} */
export function forgeBlock({ repository, tokenEnv, auth }) {
  if (auth) return { type: "github", repository, auth };
  return { type: "github", repository, token: `\${${tokenEnv}}` };
}

/** Wrap untrusted log text in a `~` fence longer than any `~` run inside it, so
 * nothing in the log can close the fence early. @param {string} text */
export function fenceLog(text) {
  const longest = Math.max(0, ...(text.match(/~+/g) || []).map((m) => m.length));
  const f = "~".repeat(Math.max(3, longest + 1));
  return `${f}\n${text.replace(/\n$/, "")}\n${f}`;
}

/** Does this request path belong to the forge? Tolerates a trailing slash.
 * @param {string} pathname */
export const isForgePath = (pathname) => pathname === FORGE_PATH || pathname === `${FORGE_PATH}/`;

/** Receiver env vars an agent gets with this forge (#470): `gh` (the agent's PR client) reads GH_TOKEN, then GITHUB_TOKEN. */
export const GITHUB_FORGE_AGENT_ENV = /** @type {string[]} */ (["GH_TOKEN", "GITHUB_TOKEN"]);
/** What a sandboxed run needs to push and run `gh`: git over HTTPS, the API, release/asset uploads and raw content. */
export const githubForgeEgressHosts = () => ["github.com", "api.github.com", "uploads.github.com", "*.githubusercontent.com"];

/** The issue repo to fall back to for run-token scoping (#474) when the task URL itself isn't a
 * GitHub issue/PR URL: the tracker's literal `repository` field only — never
 * `trackerCaps().repository`'s owner/repo fallback, which a `github-projects` board also gets but
 * whose `repository` is only a hint it may not even live in; scoping a token to an inferred repo
 * the issue may not be in would widen the run's access beyond what the issue needs (#892).
 * @param {string} provider @param {{repository?: string}|undefined} tracker @returns {string|null} */
export function issueRepoForRunToken(provider, tracker) {
  return trackerCaps(provider).githubAuth ? (tracker?.repository ?? null) : null;
}

/** @type {import('../types/forge.js').ForgeFactory} */
export function createGithubForge(cfg, store, /** @type {{publishGitTimeoutMs?: number}|undefined} */ opts = {}) {
  const fc = cfg.forge || /** @type {import('../types/forge.js').ForgeConfig} */ ({ type: "github" });
  const prefix = cfg.branchPrefix || DEFAULT_BRANCH_PREFIX;
  const auth = createGithubAuth(fc); // a token, or a GitHub App's installation token
  const [owner, repo] = fc.repository ? String(fc.repository).split("/") : [fc.owner, fc.repo];
  // A github tracker on this same repo closes the issue itself when the PR says `Closes #<ref>`
  // (#588): the merge job then carries `boardCloses` and dispatch doesn't bridge it. Kept as an
  // explicit "github" check (#892) rather than trackerCaps().repository — a github-projects
  // board can span several repos, so its `repository` is only a hint (used for run-token
  // scoping below), never a guarantee this issue lives in the forge's repo.
  const tc = cfg.tracker;
  const issueRepo = cfg.provider === "github" ? (tc?.repository ?? (tc?.owner && tc?.repo ? `${tc.owner}/${tc.repo}` : null)) : null;
  const sameRepoTracker = !!issueRepo && String(issueRepo).toLowerCase() === `${owner}/${repo}`.toLowerCase();
  /** @param {any} p a PR object (webhook or list response) @param {string} ref @param {string} [fallbackDefault] */
  const boardCloses = (p, ref, fallbackDefault) =>
    sameRepoTracker &&
    prClosesIssue({ body: p?.body, baseRef: p?.base?.ref, defaultBranch: p?.base?.repo?.default_branch ?? fallbackDefault }, ref, `${owner}/${repo}`);
  /** @param {string} p @param {RequestInit} [init] */
  const api = (p, init = {}) =>
    githubFetch(auth, `https://api.github.com${p}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
        ...(init.headers || {}),
      },
    });
  /** One GraphQL call; throws on a non-2xx or a GraphQL `errors` reply (their messages joined).
   * @param {string} query @param {Record<string, unknown>} variables @returns {Promise<any>} */
  const graphql = async (query, variables) => {
    const res = await api("/graphql", { method: "POST", body: JSON.stringify({ query, variables }) });
    /** @type {any} */
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`GitHub GraphQL ${res.status}${body?.message ? `: ${body.message}` : ""}`);
    if (Array.isArray(body?.errors) && body.errors.length) throw new Error(body.errors.map((/** @type {any} */ x) => x?.message ?? "error").join("; "));
    return body?.data;
  };
  // External API payloads are untyped until an adapter maps them — parse as any.
  /** @param {Response} res @returns {Promise<any>} */
  const json = (res) => res.json();
  const repoPath = () => `/repos/${owner}/${repo}`;
  /** @param {string|string[]|undefined} h */
  const header = (h) => (Array.isArray(h) ? h[0] : h) || "";
  const HOOK_ID_KEY = `forge:github:hookId:${owner}/${repo}`;

  // Snapshot the previous public URL at construction time — by the time registerWebhook
  // runs, public_url.txt already holds the NEW url (engine.js/webhook.js write it first).
  let prevTarget = "";
  if (cfg.publicUrlFile) {
    try {
      const prevUrl = fs.readFileSync(cfg.publicUrlFile, "utf8").trim().replace(/\/$/, "");
      if (prevUrl) prevTarget = `${prevUrl}${FORGE_PATH}`;
    } catch {
      // no previous URL on first boot — fine
    }
  }

  // Explicit forge.webhookSecret wins; otherwise generate one and persist it.
  function webhookSecret() {
    if (typeof fc.webhookSecret === "string" && fc.webhookSecret) return fc.webhookSecret;
    let s = store.getSecret(SECRET_KEY);
    if (!s) {
      s = crypto.randomBytes(32).toString("hex");
      store.setSecret(SECRET_KEY, s);
    }
    return s;
  }

  /** @param {string} target */
  function printManualSetup(target) {
    console.warn(
      `[forge] could not manage the GitHub webhook on ${owner}/${repo} — create it by hand:\n` +
        `  Settings → Webhooks → Add webhook\n` +
        `    Payload URL:  ${target}\n` +
        `    Content type: application/json\n` +
        `    Secret:       ${webhookSecret()}\n` +
        `    Events:       "Let me select individual events" → Pull requests, Workflow runs\n` +
        (auth.app
          ? `  (auto-create needs the GitHub App's Webhooks: Read & write repository permission)`
          : `  (auto-create needs admin:repo_hook (classic) or Webhooks: Read & write (fine-grained))`),
    );
  }

  /** Delete only THIS profile's forge hook — never another profile's `/forge` hook on
   * the same repo. A hook is ours when its id matches the one we persisted on create,
   * or its URL matches our previous URL (pre-change legacy hooks), or (registerWebhook
   * only) it matches the `target` about to be created (same-URL restart dedup).
   * @param {string} [target] @returns {Promise<boolean>} false when listing isn't allowed */
  async function deleteOurHooks(target) {
    const res = await api(`${repoPath()}/hooks?per_page=100`);
    if (res.status === 403 || res.status === 404) return false;
    if (!res.ok) throw new Error(`list hooks ${res.status}`);
    const storedId = store.getSecret(HOOK_ID_KEY);
    for (const h of (await json(res)) || []) {
      const url = (h?.config?.url || "").replace(/\/$/, "");
      if (!url.endsWith(FORGE_PATH)) continue;
      const ours = String(h.id) === storedId || (!!prevTarget && url === prevTarget) || (!!target && url === target);
      if (!ours) continue;
      await api(`${repoPath()}/hooks/${h.id}`, { method: "DELETE" });
      console.log(`  deleted forge webhook ${h.id} -> ${url}`);
    }
    store.setSecret(HOOK_ID_KEY, "");
    return true;
  }

  /** A red Actions run on one of this repo's agent branches → one `ci` job; a green one →
   * one `ci_green` job (a candidate: dispatch-side `ciGreen` re-reads the roll-up and emits only
   * when every check is done). Everything else (cancelled/in-progress, a non-agent or fork
   * branch, the matching flag off) → [].
   * @param {any} ev @returns {import('../types/pipeline.js').Job[]} */
  function ciJobs(ev) {
    const run = ev?.workflow_run;
    const green = ev?.action === "completed" && run?.conclusion === "success";
    if (green ? fc.greenCi === false : fc.redCi === false) return [];
    if (ev?.action !== "completed" || !(green || RED.has(run?.conclusion))) {
      console.log(`[forge] ignore workflow_run ${run?.id ?? "?"} (${ev?.action}${run?.conclusion ? `, ${run.conclusion}` : ""})`);
      return [];
    }
    const ref = refFromBranch(run?.head_branch, prefix);
    if (!ref) {
      console.log(`[forge] ignore red run ${run?.id} — head "${run?.head_branch}" is not a ${JSON.stringify(prefix)} branch`);
      return [];
    }
    const from = String(run?.head_repository?.full_name || "");
    if (from.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
      console.log(`[forge] ignore red run ${run.id} on ${run.head_branch} — from ${from || "?"}, not ${owner}/${repo}`);
      return [];
    }
    const attempt = Number(run.run_attempt) || 1;
    const payload = { runId: run.id, attempt, headSha: run.head_sha, prNumber: run.pull_requests?.[0]?.number ?? null, url: run.html_url };
    if (green) {
      console.log(`[forge] green CI run ${run.id} on ${run.head_branch} → ci_green candidate ${ref}`);
      return [{ kind: "ci_green", ref, stepId: "", dedupKey: `cigreen:${ref}:${run.head_sha}`, ci: payload }];
    }
    console.log(`[forge] red CI run ${run.id} attempt ${attempt} on ${run.head_branch} → ci ${ref}`);
    return [
      {
        kind: "ci",
        ref,
        stepId: "",
        dedupKey: `ci:${run.id}:${attempt}`,
        ci: payload,
      },
    ];
  }

  /** CI roll-up for a head SHA + the PR's mergeability. Shared by `listAgentPrs` and `ciStatus`.
   * @param {number} number @param {string} sha
   * @returns {Promise<{mergeable: boolean|null, mergeState: string|null, ci: import('../types/forge.js').AgentPr['ci']}>} */
  async function prStatus(number, sha) {
    // Detail (mergeable is only on the single-PR endpoint) + check runs, in parallel.
    /** @type {() => Promise<any>} */
    const detail = () => api(`${repoPath()}/pulls/${number}`).then((r) => (r.ok ? json(r) : {})).catch(() => ({}));
    // GitHub computes mergeability lazily: the first read of a fresh/just-pushed PR says null /
    // "unknown". One short retry so that transient value is not cached as the answer.
    const settled = async () => {
      const first = await detail();
      if (first.mergeable !== null && first.mergeable !== undefined) return first;
      await new Promise((r) => setTimeout(r, 1500));
      return detail();
    };
    /** @type {[any, any]} */
    const [d, c] = await Promise.all([
      settled(),
      api(`${repoPath()}/commits/${sha}/check-runs?per_page=100`).then((r) => (r.ok ? json(r) : null)).catch(() => null),
    ]);
    const runs = /** @type {any[]} */ (c?.check_runs || []);
    /** @type {'success'|'failure'|'pending'|'none'|'unknown'} */
    let ci = "none";
    if (c === null) ci = "unknown"; // the call failed — do not read that as "no CI"
    else if (runs.length) {
      if (runs.some((r) => FAILING.has(r.conclusion))) ci = "failure";
      else if (runs.some((r) => r.status !== "completed")) ci = "pending";
      else ci = "success";
    }
    return {
      mergeable: typeof d.mergeable === "boolean" ? d.mergeable : null,
      mergeState: typeof d.mergeable_state === "string" ? d.mergeable_state : null,
      ci,
    };
  }

  // Under App auth each agent run gets its own scoped token (#474). The code repo is the routed
  // checkout's `origin` (else this forge's repository); the issue repo the task URL's (else a
  // GitHub tracker's repository).
  const forgeRepo = owner && repo ? `${owner}/${repo}` : null;
  const trackerRepo = issueRepoForRunToken(cfg.provider, cfg.tracker);
  const runCredentials = githubRunCredentials(fc, cfg, { codeRepo: (p) => parseGithubRemote(originUrl(p)) ?? forgeRepo, issueRepo: trackerRepo });

  // --- Outbox publishing (#825) — hub-side, under the forge's own credentials: a remote
  // run's agent never holds them, so the hub pushes the branch and opens the draft PR.

  /** git env for `publishBranch`: the token ONLY in the environment (a GIT_CONFIG env var →
   * `http.extraheader`), never in argv; inherited github.com credential helpers reset; SSH
   * github remotes rewritten to HTTPS so the push authenticates with the token, not the
   * operator's SSH key; no prompts. Same pattern as runGitEnv (src/github/run-token.js).
   * @param {string} token @returns {Record<string, string>} */
  const publishGitEnv = (token) => {
    const pairs = [
      ["credential.https://github.com.helper", ""],
      ["http.https://github.com/.extraheader", `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`],
      ["url.https://github.com/.insteadOf", "git@github.com:"],
      ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
    ];
    /** @type {Record<string, string>} */
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: String(pairs.length) };
    pairs.forEach(([k, v], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = k;
      env[`GIT_CONFIG_VALUE_${i}`] = v;
    });
    return env;
  };
  // The repo's default branch, memoised per forge instance (publishBranch + openPr both want it).
  /** @type {Promise<string>|null} */
  let defaultBranchPromise = null;
  /** @returns {Promise<string>} */
  const defaultBranch = () =>
    (defaultBranchPromise ??=
    api(repoPath()).then(async (res) => {
      if (!res.ok) throw new Error(`GitHub repo ${res.status}`);
      const r = await json(res);
      return String(r?.default_branch || "main");
    }));

  // Push a remote run's branch (hub-side outbox, #825). The range is
  // `origin/<branch>..HEAD` when the branch already exists on the remote (a rework run), else
  // `origin/<base>..HEAD` (`base` defaults to the repo's default branch). Any commit in the
  // range touching `.github/workflows/` — including a merge whose resolution adds one, which
  // only `-m`/the net diff see — → the push is REFUSED and
  // `{workflow: <first touched path>, viaMerge?: true}` comes back instead (the caller holds
  // the ticket for human review; `viaMerge` — #829 — marks a file the range touches ONLY via a
  // merge, so the held reason doesn't blame a plain commit). An empty range (nothing new) →
  // `{pushed: []}`. A push refusal or a timed-out fetch/push (60s, like every other hub git
  // call) throws with the first line of git's stderr or the timeout line.
  /** @param {{worktree: string, branch: string, base?: string}} o */
  async function publishBranch({ worktree, branch, base }) {
    const env = publishGitEnv(await auth.token());
    /** Run a git call; non-zero exit resolves as {ok:false} with the trimmed stderr (a fetch
     * of a not-yet-pushed branch failing is expected, not an error). Bounded like every other
     * hub git call (a stalled fetch/push must fail the step, not hang the slot). `opts` carries
     * a test-only timeout override (the default is HOST_GIT_TIMEOUT_MS, like every hub git call). */
    const run = async (/** @type {string[]} */ args) => {
      try {
        const out = await pexecFile("git", gitArgv(cfg, worktree, args), { ...PUBLISH_GIT_RUN_OPTS, timeout: opts?.publishGitTimeoutMs ?? PUBLISH_GIT_RUN_OPTS.timeout, env });
        return { ok: true, out: String(out.stdout ?? "").trim() };
      } catch (e) {
        return { ok: false, out: describeGitRunError(e, opts?.publishGitTimeoutMs ?? PUBLISH_GIT_RUN_OPTS.timeout) };
      }
    };
    // FETCH_HEAD is this process's transient ref: fetch whichever side of the range we don't
    // know yet and measure against it. A push never rewrites local refs.
    const remoteBranch = await run(["ls-remote", "--heads", "origin", branch]);
    if (remoteBranch.ok && remoteBranch.out.length > 0) {
      const f = await run(["fetch", "origin", branch]);
      if (!f.ok) throw new Error(`fetch ${branch}: ${f.out.split("\n")[0] || "git fetch failed"}`);
    } else {
      const b = base ?? (await defaultBranch());
      const f = await run(["fetch", "origin", b]);
      if (!f.ok) throw new Error(`fetch ${b}: ${f.out.split("\n")[0] || "git fetch failed"}`);
    }
    // The workflow guard: any commit in the range touching .github/workflows/ refuses the push
    // — a remote agent can propose CI changes, but only a human pushes them. `-m` diffs each
    // merge commit against its parents (a plain `git log` prints NOTHING for a merge, so an
    // untrusted worker could otherwise smuggle a workflow file in through a merge resolution);
    // the net FETCH_HEAD...HEAD diff is the second net (a commit that added and later removed
    // the file shows in `-m`, not in the net).
    const logRes = await run(["log", "-m", "--name-only", "--format=", "FETCH_HEAD..HEAD", "--", ".github/workflows/"]);
    if (!logRes.ok) throw new Error(`git log FETCH_HEAD..HEAD: ${logRes.out.split("\n")[0] || "git log failed"}`);
    // The same list restricted to the run's own commits: `--first-parent --no-merges` keeps only
    // the run's first-parent commits — so a workflow commit that landed on the DEFAULT branch
    // and merely got MERGED into the range (the rework case) does NOT count as the run's own
    // CI change (#829). A path missing from this list but present in the `-m` list came in only
    // through a merge — the hold reason must say so.
    const logNoMergeRes = await run(["log", "--first-parent", "--no-merges", "--name-only", "--format=", "FETCH_HEAD..HEAD", "--", ".github/workflows/"]);
    if (!logNoMergeRes.ok) throw new Error(`git log FETCH_HEAD..HEAD: ${logNoMergeRes.out.split("\n")[0] || "git log failed"}`);
    const diffRes = await run(["diff", "--name-only", "FETCH_HEAD...HEAD", "--", ".github/workflows/"]);
    if (!diffRes.ok) throw new Error(`git diff FETCH_HEAD...HEAD: ${diffRes.out.split("\n")[0] || "git diff failed"}`);
    /** @type {string[]} */
    const nonMerge = [];
    for (const line of logNoMergeRes.out.split("\n")) {
      const p = line.trim();
      if (p && !nonMerge.includes(p)) nonMerge.push(p);
    }
    /** @type {string[]} */
    const touched = [];
    for (const out of [logRes.out, diffRes.out]) {
      for (const line of out.split("\n")) {
        const p = line.trim();
        if (p && !touched.includes(p)) touched.push(p);
      }
    }
    if (touched.length) return { workflow: touched[0], viaMerge: !nonMerge.includes(touched[0]) };
    const count = await run(["rev-list", "--count", "FETCH_HEAD..HEAD"]);
    if (!count.ok) throw new Error(`git rev-list: ${count.out.split("\n")[0] || "git rev-list failed"}`);
    if (count.out === "0") return { pushed: [] };
    const push = await run(["push", "--no-force", "origin", `HEAD:${branch}`]);
    if (!push.ok) {
      const first = push.out.split("\n").find((l) => l.trim().length > 0) || "git push failed";
      throw new Error(`push ${branch}: ${first}`);
    }
    return { pushed: [`origin/${branch}`] };
  }

  // Open the DRAFT PR for a published branch (hub-side outbox, #825). An already-open PR on
  // the same head is reused — `{created:false}` (a rework run reuses the original PR, never a
  // second). `title`/`body` are outbox text: caps + shape already enforced at read time
  // (src/dispatch/outbox.js), posted verbatim against the repo's default branch.
  /** @param {{branch: string, title: string, body: string}} o @returns {Promise<{number: number, created: boolean}>} */
  async function openPr({ branch, title, body }) {
    const head = `${owner}:${branch}`;
    const listRes = await api(`${repoPath()}/pulls?state=open&head=${encodeURIComponent(head)}`);
    if (!listRes.ok) throw new Error(`list PRs ${listRes.status}`);
    const list = (await json(listRes)) || [];
    /** @type {Array<{ state?: string, head?: { ref?: string }, number?: number }>} */
    const pulls = Array.isArray(list) ? list : [];
    const hit = pulls.find((p) => p?.state === "open" && p?.head?.ref === branch);
    if (hit) return { number: /** @type {number} */ (hit.number), created: false };
    const res = await api(`${repoPath()}/pulls`, {
      method: "POST",
      body: JSON.stringify({ title, body, head, base: await defaultBranch(), draft: true }),
    });
    const pr = await json(res);
    if (!res.ok) throw new Error(`open PR ${res.status}${typeof pr?.message === "string" ? `: ${pr.message}` : ""}`);
    return { number: /** @type {number} */ (pr.number), created: true };
  }

  // Ask GitHub's OWN renderer which mentions in `text` are live (hub-side outbox, #829 redesign):
  // our own mention-breaking (neutralizeMentions/breakAllMentions, src/dispatch/outbox.js) can
  // disagree with GitHub's Markdown engine about what counts as code — this call settles it
  // instead of trying to out-guess the renderer. `POST /markdown` never notifies anyone (it's a
  // render-only preview endpoint). Bounded to 10s; a non-2xx, a timeout, or an unparseable
  // response all THROW — the caller treats a throw as "assume live, fail closed".
  /** @param {string} text @returns {Promise<string[]>} lowercase user/team logins the rendered HTML would notify */
  async function liveMentions(text) {
    const res = await api("/markdown", {
      method: "POST",
      body: JSON.stringify({ text, mode: "gfm", context: `${owner}/${repo}` }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`render markdown ${res.status}`);
    const html = await res.text();
    /** @type {Set<string>} */
    const logins = new Set();
    for (const m of html.matchAll(/<a\b([^>]*)>([^<]*)<\/a>/g)) {
      const cls = /class="([^"]*)"/.exec(m[1])?.[1] ?? "";
      if (!/\b(?:user|team)-mention\b/.test(cls)) continue;
      const login = m[2].trim().replace(/^@/, "").toLowerCase();
      if (login) logins.add(login);
    }
    return [...logins];
  }

  return {
    describe: () => ({ name: "github", agentEnv: GITHUB_FORGE_AGENT_ENV, egressHosts: githubForgeEgressHosts() }),
    runCredentials,
    publishBranch,
    openPr,
    liveMentions,

    // No handshake and no opt-out: a missing/bad signature is always a reject.
    authenticate({ rawBody, headers }) {
      if (!verifyHubSignature(webhookSecret(), rawBody, headers["x-hub-signature-256"])) {
        console.warn("[forge] reject: bad/absent x-hub-signature-256");
        return { type: "reject" };
      }
      return { type: "accept" };
    },

    // Only a merged `pull_request` or a red `workflow_run` on an `agent/<ref>` branch
    // becomes a job. `ping` (sent on hook create) and every other event is ACKed and ignored.
    async processEvents({ headers, rawBody }) {
      const event = header(headers["x-github-event"]).toLowerCase();
      if (event === "ping") return [];
      if (event !== "pull_request" && event !== "workflow_run") {
        console.log(`[forge] ignore event "${event || "?"}"`);
        return [];
      }
      let ev;
      try {
        ev = JSON.parse(rawBody);
      } catch (e) {
        console.error("[forge] parse", e instanceof Error ? e.message : e);
        return [];
      }
      if (event === "workflow_run") return ciJobs(ev);
      const pr = ev?.pull_request;
      // forge.autoMerge: a new commit on an agent PR that has auto-merge on → `pr_push` signal
      // (src/auto-merge.js createPrPushGuard turns it off when the approval was for an older head).
      if (ev?.action === "synchronize") {
        const pushRef = cfg.forge?.autoMerge && pr?.auto_merge ? refFromBranch(pr?.head?.ref, prefix) : null;
        if (!pushRef || pr.head?.repo?.full_name?.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) return [];
        console.log(`[forge] PR #${pr.number} new head ${String(pr.head.sha).slice(0, 7)} with auto-merge on → pr_push ${pushRef}`);
        return [{ kind: "pr_push", ref: pushRef, stepId: "", dedupKey: `prpush:${pr.number}:${pr.head.sha}`, push: { prNumber: pr.number, headSha: String(pr.head.sha) } }];
      }
      if (ev?.action !== "closed" || pr?.merged !== true) {
        console.log(`[forge] ignore PR #${pr?.number ?? "?"} (${ev?.action}${ev?.action === "closed" ? ", not merged" : ""})`);
        return [];
      }
      const ref = refFromBranch(pr?.head?.ref, prefix);
      if (!ref) {
        console.log(`[forge] ignore merged PR #${pr?.number} — head "${pr?.head?.ref}" is not a ${JSON.stringify(prefix)} branch`);
        return [];
      }
      const step = cfg.pipeline?.find((s) => s.completeOnMerge);
      const closes = boardCloses(pr, ref, ev?.repository?.default_branch);
      console.log(`[forge] PR #${pr.number} merged (${pr.head.ref}) → ${closes ? `GitHub closes #${ref} itself` : `complete ${ref}`}`);
      return [{ kind: "merge", ref, stepId: step?.id || "", dedupKey: `merged:${pr.number}`, ...(closes ? { boardCloses: true } : {}) }];
    },

    // Scrub our old hooks, then create one on `pull_request` + `workflow_run`. A 403/404 (token lacks
    // hook scope) prints the manual setup instead of failing boot.
    async registerWebhook(publicUrl) {
      const target = `${publicUrl.replace(/\/$/, "")}${FORGE_PATH}`;
      if (!(await deleteOurHooks(target))) {
        printManualSetup(target);
        return;
      }
      const res = await api(`${repoPath()}/hooks`, {
        method: "POST",
        body: JSON.stringify({
          name: "web",
          active: true,
          events: ["pull_request", "workflow_run"],
          config: { url: target, content_type: "json", insecure_ssl: "0", secret: webhookSecret() },
        }),
      });
      if (res.status === 403 || res.status === 404) {
        printManualSetup(target);
        return;
      }
      const body = await json(res);
      if (!res.ok) throw new Error(`GitHub create forge hook ${res.status}: ${JSON.stringify(body)}`);
      store.setSecret(HOOK_ID_KEY, String(body.id));
      console.log(`Forge webhook created: id=${body.id} active=${body.active} -> ${target}`);
    },

    async unregisterWebhooks() {
      if (!(await deleteOurHooks())) console.warn(`[forge] cannot list hooks on ${owner}/${repo} (403/404) — remove the /forge hook by hand`);
    },

    // Open PRs on this repo's receiver-made `agent/<ref>` branches, with a CI roll-up and
    // mergeability (read-only; backs the MCP `prs` tool). Paged (up to 5 x 100 open PRs).
    // CI is conservative for a supervisor that decides merges: anything not clearly green is
    // not `success` — `failure` covers failed / timed-out / cancelled / startup-failure /
    // action-required runs, and `unknown` means the check-runs call itself failed.
    async listAgentPrs() {
      /** @type {any[]} */
      let all = [];
      for (let page = 1; page <= 5; page++) {
        const res = await api(`${repoPath()}/pulls?state=open&per_page=100&page=${page}`);
        if (!res.ok) throw new Error(`list PRs ${res.status}`);
        const batch = (await json(res)) || [];
        all = all.concat(batch);
        if (batch.length < 100) break;
      }
      const prs = all.filter(
        (/** @type {any} */ p) =>
          refFromBranch(p.head?.ref, prefix) && p.head?.repo?.full_name?.toLowerCase() === `${owner}/${repo}`.toLowerCase(),
      );
      return Promise.all(
        prs.map(async (/** @type {any} */ p) => {
          const { mergeable, mergeState, ci } = await prStatus(p.number, p.head.sha);
          return {
            number: p.number,
            ref: /** @type {string} */ (refFromBranch(p.head.ref, prefix)),
            title: String(p.title ?? ""),
            url: String(p.html_url ?? ""),
            draft: !!p.draft,
            mergeable,
            mergeState,
            ci,
            updatedAt: String(p.updated_at ?? ""),
            ...(p.auto_merge ? { autoMerge: true } : {}),
          };
        }),
      );
    },
    // Agent-branch PRs merged after `since` (backs the explicit merge catch-up — reconcile /
    // reconcile-on-boot only). Closed PRs by most recently updated, paged until a page reaches
    // one updated before `since` (merged_at <= updated_at, so nothing older can qualify); up to
    // 5 x 100. Same branch rule (and `boardCloses` rule) as the live `merged` webhook.
    async listMergedAgentPrs(since) {
      const sinceMs = Date.parse(since);
      /** @type {import('../types/forge.js').MergedAgentPr[]} */
      const out = [];
      for (let page = 1; page <= 5; page++) {
        const res = await api(`${repoPath()}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`);
        if (!res.ok) throw new Error(`list closed PRs ${res.status}`);
        const batch = (await json(res)) || [];
        for (const p of batch) {
          const ref = refFromBranch(p.head?.ref, prefix);
          if (!(ref && p.merged_at && Date.parse(p.merged_at) > sinceMs)) continue;
          out.push({ pr: p.number, ref, mergedAt: String(p.merged_at), ...(boardCloses(p, ref) ? { boardCloses: true } : {}) });
        }
        if (batch.length < 100 || batch.some((/** @type {any} */ p) => Date.parse(p.updated_at) < sinceMs)) break;
      }
      return out;
    },
    // One known PR's state by number, whatever its branch (backs the `prs` op learning that a
    // recorded PR left `open` without the merge hook firing).
    async prState(prNumber) {
      const res = await api(`${repoPath()}/pulls/${prNumber}`);
      if (!res.ok) throw new Error(`get PR #${prNumber} ${res.status}`);
      const pr = await json(res);
      return pr?.merged_at ? "merged" : pr?.state === "closed" ? "closed" : "open";
    },
    // Roll-up for one PR head (backs the `ci_green` event; same logic as `prs`).
    ciStatus: (prNumber, sha) => prStatus(prNumber, sha),
    // The open-or-not PR for a ref's agent branch and its current head sha. By number
    // when the run names one, else the open PR whose head is `<owner>:agent/<ref>`.
    async prHead(prNumber, ref) {
      const branch = `${prefix}${ref}`;
      let pr;
      if (prNumber) {
        const res = await api(`${repoPath()}/pulls/${prNumber}`);
        if (!res.ok) throw new Error(`get PR #${prNumber} ${res.status}`);
        pr = await json(res);
      } else {
        const res = await api(`${repoPath()}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=open`);
        if (!res.ok) throw new Error(`list PRs for ${branch} ${res.status}`);
        pr = ((await json(res)) || [])[0];
      }
      // Fail closed: a PR whose head isn't this repo's agent branch is not ours to act on.
      if (!pr || pr.head?.ref !== branch || pr.head?.repo?.full_name?.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) return null;
      return { number: pr.number, sha: pr.head.sha, open: pr.state === "open" };
    },

    // Opt-in auto-merge (`forge.autoMerge`, src/auto-merge.js): what `gh pr ready` + `gh pr merge
    // --auto` do, over the API. Draft → ready first (GitHub refuses auto-merge on a draft), then
    // enablePullRequestAutoMerge. Both are GraphQL-only. Idempotent: an already-enabled request,
    // or a PR no longer open, is reported, not redone. When GitHub says there is nothing to wait
    // for (no pending required checks: "clean status"), it merges directly, like `gh` does.
    // Fail closed: only this repo's own agent-branch PRs.
    async enableAutoMerge(prNumber, { method, expectedSha }) {
      const res = await api(`${repoPath()}/pulls/${prNumber}`);
      if (!res.ok) throw new Error(`get PR #${prNumber} ${res.status}`);
      const pr = await json(res);
      if (!refFromBranch(pr?.head?.ref, prefix) || pr.head?.repo?.full_name?.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
        throw new Error(`PR #${prNumber} is not an agent PR of ${owner}/${repo}`);
      }
      if (pr.merged_at) return { status: "merged", readied: false };
      if (pr.state !== "open") return { status: "closed", readied: false };
      // Pinned to the approved head: a commit pushed since then was never judged.
      if (pr.head?.sha !== expectedSha) return { status: "moved", readied: false, headSha: String(pr.head?.sha ?? "") };
      if (pr.auto_merge) return { status: "already", readied: false };
      const id = String(pr.node_id);
      let readied = false;
      if (pr.draft) {
        await graphql(`mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { isDraft } } }`, { id });
        readied = true;
      }
      try {
        await graphql(
          `mutation($id: ID!, $method: PullRequestMergeMethod!, $sha: GitObjectID!) { enablePullRequestAutoMerge(input: {pullRequestId: $id, mergeMethod: $method, expectedHeadOid: $sha}) { pullRequest { number } } }`,
          { id, method: method.toUpperCase(), sha: expectedSha },
        );
        return { status: "enabled", readied };
      } catch (e) {
        if (/already enabled/i.test(e.message)) return { status: "already", readied };
        if (!/\b(clean|has_hooks) status\b/i.test(e.message)) throw e;
      }
      const m = await api(`${repoPath()}/pulls/${prNumber}/merge`, { method: "PUT", body: JSON.stringify({ merge_method: method, sha: expectedSha }) });
      if (!m.ok) throw new Error(`merge PR #${prNumber} ${m.status}: ${String((await json(m).catch(() => ({})))?.message ?? "").slice(0, 120)}`);
      return { status: "merged_now", readied };
    },

    // The opposite of enableAutoMerge, for a task bounced back after approval: turn GitHub
    // auto-merge off on this repo's agent PR so a rework push can't merge on the old approval.
    async disableAutoMerge(prNumber) {
      const res = await api(`${repoPath()}/pulls/${prNumber}`);
      if (!res.ok) throw new Error(`get PR #${prNumber} ${res.status}`);
      const pr = await json(res);
      if (!refFromBranch(pr?.head?.ref, prefix) || pr.head?.repo?.full_name?.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
        throw new Error(`PR #${prNumber} is not an agent PR of ${owner}/${repo}`);
      }
      if (pr.merged_at) return { status: "merged" };
      if (pr.state !== "open") return { status: "closed" };
      if (!pr.auto_merge) return { status: "off" };
      await graphql(`mutation($id: ID!) { disablePullRequestAutoMerge(input: {pullRequestId: $id}) { pullRequest { number } } }`, { id: String(pr.node_id) });
      return { status: "disabled" };
    },

    async rerunFailedJobs(runId) {
      const res = await api(`${repoPath()}/actions/runs/${runId}/rerun-failed-jobs`, { method: "POST" });
      if (!res.ok) throw new Error(`rerun-failed-jobs ${runId} ${res.status}`);
    },

    // Last LOG_TAIL_LINES lines of each failed job's log (fetch follows the redirect to
    // the log blob), capped at LOG_TAIL_MAX chars. Best-effort: any error → "".
    async failedLogTail(runId, attempt) {
      try {
        const res = await api(`${repoPath()}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`);
        if (!res.ok) throw new Error(`list jobs ${res.status}`);
        const failed = ((await json(res))?.jobs || []).filter((/** @type {any} */ j) => j?.conclusion === "failure");
        /** @type {string[]} */
        const parts = [];
        for (const j of failed) {
          const log = await api(`${repoPath()}/actions/jobs/${j.id}/logs`);
          if (!log.ok) continue;
          const lines = (await log.text()).replace(/\n$/, "").split("\n");
          parts.push(`--- ${j.name ?? j.id} ---\n${lines.slice(-LOG_TAIL_LINES).join("\n")}`);
        }
        const out = parts.join("\n\n");
        return out.length > LOG_TAIL_MAX ? `…\n${out.slice(-LOG_TAIL_MAX)}` : out;
      } catch (e) {
        console.warn(`[forge] log tail for run ${runId} failed: ${e.message}`);
        return "";
      }
    },

    // `body` is receiver-written; `log` (untrusted) is fenced so it renders inert.
    async prComment(prNumber, body, log) {
      const text = log ? `${body}\n\n${fenceLog(log)}` : body;
      const res = await api(`${repoPath()}/issues/${prNumber}/comments`, { method: "POST", body: JSON.stringify({ body: text }) });
      if (!res.ok) throw new Error(`comment on PR #${prNumber} ${res.status}`);
    },

    // `agenthook init` discovery: offer the forge, default yes when the tracker is
    // already github or the repo's remote is github.com (both are `answers._forgeOffer`,
    // computed by init before calling this). A `completeOnMerge` pick only appears
    // when the generated pipeline has a manual step to put it on (init's optional done step).
    /** @param {Record<string,any>} answers */
    wizardSteps: (answers) => {
      const offer = /** @type {{defaultYes:boolean, repository:string|null}} */ (answers._forgeOffer || { defaultYes: false, repository: null });
      const candidates = /** @type {string[]} */ (answers._mergeStepCandidates || []);
      return [
        { key: "_useForge", message: "Track merges and CI with the GitHub forge?", type: "confirm", default: offer.defaultYes },
        {
          key: "repository",
          message: "Repository whose PRs complete tasks",
          default: offer.repository || "",
          when: (a) => !!a._useForge,
          validate: (v) => (/^[^/\s]+\/[^/\s]+$/.test(v) ? true : "use owner/name"),
        },
        {
          key: "tokenEnv",
          message: "Env var holding the GitHub token",
          default: answers._defaultTokenEnv || "GITHUB_TOKEN",
          // The tracker's GitHub App auth (`_appAuth`) is reused, so no token is asked.
          when: (a) => !!a._useForge && !a._appAuth,
        },
        {
          key: "_completeOnMerge",
          message: "Step to complete on PR merge",
          type: "select",
          when: (a) => !!a._useForge && candidates.length > 0,
          default: candidates[candidates.length - 1],
          choices: candidates.map((id) => ({ title: id, value: id })),
        },
      ];
    },
  };
}
