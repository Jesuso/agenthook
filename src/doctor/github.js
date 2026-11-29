// Doctor checks for GitHub App auth and per-run GitHub App tokens. Split out of
// src/commands/doctor.js (#907) — a pure move, no check changed.
import crypto from "node:crypto";
import { agentFor } from "../agents/index.js";
import { isAppAuth, normalizePem, createGithubAuth, mintInstallationToken } from "../github/auth.js";
/** @typedef {import('../types/doctor.js').Spawner} Spawner */
import { runTokenPermissions, revokeRunToken, originUrl } from "../github/run-token.js";
import { parseGithubRemote } from "../github/remote.js";
import { reposOf } from "../repos.js";
import { trackerCaps } from "../trackers/caps.js";
import { buildAgentEnv } from "../agent-env.js";
import { agentEnvSources } from "./isolation.js";

/** @typedef {import('../types/doctor.js').Check} Check */
/** @typedef {import('../types/doctor.js').Finding} Finding */

/** Can the agents' `gh` authenticate (#470)? Every non-local tracker's prompts open and review PRs
 * with `gh`, which reads GH_TOKEN / GITHUB_TOKEN or its own login — run `gh auth status` with the
 * env the profile's default agent would get. The receiver's own env never reaches the probe.
 * @param {Pick<import('../types/config.js').Config, 'agent'|'pipeline'|'provider'|'forge'|'agentEnvPassthrough'>} cfg
 * @param {{spawn: Spawner, onPath: (bin: string) => boolean, env?: Record<string, string|undefined>, platform?: string}} io
 * @returns {Finding[]} */
export function ghAuthLints(cfg, { spawn, onPath: have, env = process.env, platform = process.platform }) {
  if (!trackerCaps(cfg.provider).needsToken) return [];
  if (!have("gh")) return [{ level: "warn", label: "gh not on PATH", note: "agents open and review PRs with gh", fix: { manual: "install the GitHub CLI (https://cli.github.com)" } }];
  const { allowFor } = agentEnvSources(cfg);
  const agentEnv = buildAgentEnv({ source: env, allow: allowFor(agentFor(cfg).envPassthrough ?? []), platform });
  const r = spawn("gh", ["auth", "status"], { stdio: "ignore", env: agentEnv, timeout: 15000 });
  if (r.status === 0) return [];
  return [{ level: "warn", label: "gh is not authenticated for agents (they open and review PRs with gh)", fix: { manual: "add GH_TOKEN to agentEnvPassthrough (or set it in the step env), or run gh auth login" } }];
}
/** GitHub App auth preflight for one config block (`tracker` or `forge`), in place of the token
 * check: the private key parses, an installation token is fetchable (one live call), and — for
 * the tracker — `assigneeLogin` (the human the App acts for) is set. With `runTokenRepo`
 * ("owner/name", agent run tokens on, #474) it also mints a run token for the `implement`
 * permission set on that repo and revokes it at once (one more call each way).
 * @param {{auth?: import('../types/tracker.js').GithubAuthConfig, assigneeLogin?: string}} block
 * @param {'tracker'|'forge'} at @param {{fetch?: typeof fetch, runTokenRepo?: string|null}} [io] @returns {Promise<Check[]>} */
export async function githubAppChecks(block, at, { fetch: f, runTokenRepo } = {}) {
  const auth = /** @type {import('../types/tracker.js').GithubAuthConfig} */ (block.auth);
  /** @type {Check[]} */
  const out = [];
  let keyOk = false;
  let keyNote = "";
  try {
    crypto.createPrivateKey(normalizePem(auth.privateKey || ""));
    keyOk = true;
  } catch (e) {
    keyNote = e?.message ?? String(e);
  }
  out.push({ ok: keyOk, label: `${at} GitHub App private key parses (app ${auth.appId})`, note: keyNote, fix: { manual: `set ${at}.auth.privateKey to the App's PEM (a \${VAR} ref; literal \\n is fine) or ${at}.auth.privateKeyPath to the .pem file` } });
  if (keyOk) {
    let tokOk = false;
    let tokNote = "";
    try {
      await createGithubAuth(block, f ? { fetch: f } : {}).header();
      tokOk = true;
    } catch (e) {
      tokNote = e?.message ?? String(e);
    }
    out.push({ ok: tokOk, label: `${at} GitHub App installation token fetchable (installation ${auth.installationId})`, note: tokNote, fix: { manual: `check ${at}.auth.appId / installationId and that the App is installed on the repo/org (see docs/github-app.md)` } });
    if (tokOk && runTokenRepo) {
      const permissions = runTokenPermissions("implement");
      const writes = Object.keys(permissions).filter((k) => permissions[k] === "write");
      let runOk = false;
      let runNote = "";
      try {
        const { token } = await mintInstallationToken(auth, { repositories: [runTokenRepo.split("/")[1]], permissions }, f ? { fetch: f } : {});
        runOk = true;
        await revokeRunToken(token, f ? { fetch: f } : {});
      } catch (e) {
        runNote = e?.message ?? String(e);
      }
      out.push({ ok: runOk, label: `${at} GitHub App can mint agent run tokens (${writes.map((k) => `${k}:write`).join(", ")})`, note: runNote || runTokenRepo, fix: { manual: "grant the App Contents: Read & write and Pull requests: Read & write (docs/github-app.md#agent-run-tokens)" } });
    }
  }
  if (at === "tracker") {
    const login = typeof block.assigneeLogin === "string" ? block.assigneeLogin.trim() : "";
    out.push({ ok: !!login, label: `tracker.assigneeLogin set (the human the App acts for)`, note: login || "missing", fix: { manual: "set tracker.assigneeLogin to your GitHub login" } });
  }
  return out;
}
/** "owner/name" a GitHub config block names (`repository`, or `owner` + `repo`), else null.
 * @param {{repository?: string, owner?: string, repo?: string}|undefined} block */
export const blockRepo = (block) => (block?.repository ? String(block.repository) : block?.owner && block?.repo ? `${block.owner}/${block.repo}` : null);
/** Per-run GitHub App tokens (#474), from config alone (plus each repo's `origin`): an ℹ when
 * GitHub agents use a personal token (no App), a ⚠ when App auth is on but `githubRunToken` is
 * false, when a step `env` overrides the run token with GH_TOKEN/GITHUB_TOKEN, or when a repo's
 * `origin` isn't github.com under a GitHub tracker (its run tokens cover issues only).
 * @param {Pick<import('../types/config.js').Config, 'provider'|'providerConfig'|'forge'|'pipeline'|'githubRunToken'|'repos'|'repoPath'>} cfg
 * @param {{originRepo?: (repoPath: string) => string|null}} [io]
 * @returns {{ level: 'info'|'warn', label: string, note?: string }[]} */
export function runTokenLints(cfg, { originRepo = (p) => parseGithubRemote(originUrl(p)) } = {}) {
  const githubTracker = trackerCaps(cfg.provider).githubAuth;
  const githubForge = cfg.forge?.type === "github";
  if (!githubTracker && !githubForge) return [];
  const forgeApp = githubForge && isAppAuth(cfg.forge);
  if (!(githubTracker && isAppAuth(cfg.providerConfig)) && !forgeApp) {
    return [{ level: "info", label: "agents use your personal GitHub token (no GitHub App)", note: "an App gives each run a 1h token scoped to one repo: docs/github-app.md#agent-run-tokens" }];
  }
  if (cfg.githubRunToken === false) return [{ level: "warn", label: "agents use your own GitHub credentials, not a scoped run token", note: "githubRunToken is false under GitHub App auth" }];
  /** @type {{ level: 'info'|'warn', label: string, note?: string }[]} */
  const out = [];
  for (const s of cfg.pipeline ?? []) {
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN"]) if (s.env?.[name]) out.push({ level: "warn", label: `step "${s.id}" env ${name} overrides the per-run App token` });
  }
  // A github App forge falls back to its own repository, so only a tracker-only App is issues-only.
  if (githubTracker && !forgeApp) {
    for (const repo of reposOf(/** @type {import('../types/config.js').Config} */ (cfg))) {
      if (!originRepo(repo.path)) out.push({ level: "warn", label: `run tokens for "${repo.id}" cover issues only; pushes use your own git credentials`, note: "its origin is not a github.com remote" });
    }
  }
  return out;
}
/** Whether agents get per-run GitHub App tokens (#474): a GitHub tracker or forge on App auth, and
 * `githubRunToken` not false — the same condition runTokenLints uses. Pure.
 * @param {Pick<import('../types/config.js').Config, 'provider'|'providerConfig'|'forge'|'githubRunToken'>} cfg */
export const usesRunTokens = (cfg) =>
  cfg.githubRunToken !== false && ((trackerCaps(cfg.provider).githubAuth && isAppAuth(cfg.providerConfig)) || (cfg.forge?.type === "github" && isAppAuth(cfg.forge)));
