// What a sandboxed run gets, decided here (dispatch) and not in src/sandbox/ (which only runs
// it): the mounts, the env split between the container and the runtime client, and the git
// config that lets the container commit and push with no ~/.gitconfig, SSH agent or helper.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { HOST_GIT_SAFE } from "../worktree.js";
import { FORGES } from "../forges/index.js";

/** The registered forge descriptor's sandbox git facts for `kind`, or undefined for an
 * unregistered/unknown forge name. @param {string|undefined} kind */
const sandboxGitOf = (kind) => (kind ? FORGES[kind]?.sandboxGit : undefined);

/** Read a small agent-writable metadata file without trusting its type: a FIFO would block the
 * event loop on open, a symlink would point the host elsewhere, a huge file would be slurped.
 * @param {string} file @returns {string|undefined}  undefined unless a regular file ≤ 4 KiB */
function readSmallFile(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 4096) return undefined;
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** True when `p` exists and is a real directory (not a symlink to one). @param {string} p */
function isRealDir(p) {
  try {
    return fs.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The git dirs a sandboxed run mounts, derived from the TRUSTED side only. `commonDir` (the
 * shared objects/refs/config) is always the main checkout's own `<repo>/.git`, which no
 * sandboxed run can write: a mount source must never come from a file a container could have
 * edited, or run N's agent would pick what run N+1 bind-mounts (e.g. `gitdir: /home/<op>`).
 * For a worktree `cwd`, its agent-writable `.git` file and the admin dir's `commondir` are
 * then only CHECKED: `.git` must be a regular file naming a direct child of
 * `<common>/worktrees/`, whose `commondir` resolves back to the same common dir. Any mismatch
 * throws — the run is refused, never mounted elsewhere.
 * @param {string} repoPath  the main checkout @param {string} cwd  the run's cwd (a worktree or `repoPath`)
 * @returns {{gitDir: string, commonDir: string}}
 */
export function trustedGitDirs(repoPath, cwd) {
  const commonDir = path.join(repoPath, ".git");
  if (!isRealDir(commonDir)) throw new Error(`${commonDir} is not a directory — a sandboxed run needs repoPath to be a plain git checkout`);
  if (path.resolve(cwd) === path.resolve(repoPath)) return { gitDir: commonDir, commonDir };
  const bad = new Error(`worktree git metadata does not point into ${commonDir}`);
  const realCommon = fs.realpathSync(commonDir);
  const worktrees = path.join(commonDir, "worktrees");
  if (!isRealDir(worktrees)) throw bad;
  const m = /^gitdir:\s*(.+)$/m.exec(readSmallFile(path.join(cwd, ".git")) ?? "");
  if (!m) throw bad;
  const gitDir = path.resolve(cwd, m[1].trim());
  if (!isRealDir(gitDir) || path.dirname(fs.realpathSync(gitDir)) !== path.join(realCommon, "worktrees")) throw bad;
  const common = readSmallFile(path.join(gitDir, "commondir"))?.trim();
  if (!common) throw bad;
  const named = path.resolve(gitDir, common);
  if (!isRealDir(named) || fs.realpathSync(named) !== realCommon) throw bad;
  return { gitDir, commonDir };
}

/**
 * The bind mounts of a sandboxed run, in order. A worktree step gets its worktree and the
 * repo's common git dir read-write (committing writes objects, refs and the worktree's admin
 * dir), with `<common>/config` and `<common>/hooks` overlaid read-only: the host's own git runs
 * against that dir, so an agent-written `core.fsmonitor`/`core.sshCommand`/alias/filter or hook
 * would hand code execution back to the host. `hooks` is created (empty) first when missing, so
 * the agent can't create it. A no-worktree step (triage) gets its snapshot of the default branch
 * (or the main checkout, with `liveCheckout`) and the git dir read-only. Then the per-run verdict dir (rw) and the agent's own mounts. Creates `hooks`;
 * throws when `config`/`hooks` is not a regular file/real dir (e.g. a planted symlink). The
 * run-credentials dir (#474, `credsMount`) is mounted read-only next to `agentMounts`: it is a
 * receiver-owned dir under `dataDir`, never a path derived from anything agent-writable, so a
 * refreshed token (an atomic rename on the host) is visible inside the container at the same
 * path (`GH_CONFIG_DIR`). `masks` (from `checkoutMasks`) hide the main checkout's gitignored
 * files from a run in it: the checkout is the operator's, so it holds `.env` and the
 * profile config, which a fresh worktree never does.
 * @param {{cwd: string, hasWorktree: boolean, verdictDir: string, gitCommonDir?: string, agentMounts?: import('../types/sandbox.js').SandboxMount[], credsMount?: string, masks?: import('../types/sandbox.js').SandboxMount[]}} o
 * @returns {import('../types/sandbox.js').SandboxMount[]}
 */
export function sandboxMounts({ cwd, hasWorktree, verdictDir, gitCommonDir, agentMounts = [], credsMount, masks = [] }) {
  /** @type {import('../types/sandbox.js').SandboxMount[]} */
  const mounts = [{ path: cwd, ro: !hasWorktree }];
  if (!hasWorktree) mounts.push(...masks);
  if (gitCommonDir) {
    mounts.push({ path: gitCommonDir, ro: !hasWorktree });
    if (hasWorktree) {
      // Both overlays must be what they claim: a symlink planted by an earlier run would make
      // the runtime bind its target instead.
      const config = path.join(gitCommonDir, "config");
      if (fs.existsSync(config) || isSymlink(config)) {
        if (!fs.lstatSync(config).isFile()) throw new Error(`${config} is not a regular file`);
        mounts.push({ path: config, ro: true });
      }
      const hooks = path.join(gitCommonDir, "hooks");
      if (!isSymlink(hooks)) fs.mkdirSync(hooks, { recursive: true });
      if (!isRealDir(hooks)) throw new Error(`${hooks} is not a directory`);
      mounts.push({ path: hooks, ro: true });
    }
  }
  mounts.push({ path: verdictDir }, ...agentMounts);
  if (credsMount) mounts.push({ path: credsMount, ro: true });
  return mounts;
}

/** @param {string} p */
function isSymlink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

const HOST_ONLY = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "PWD", "OLDPWD", "TMPDIR", "SSH_AUTH_SOCK", "DISPLAY", "WAYLAND_DISPLAY", "NODE_OPTIONS"]);
const HOST_ONLY_PREFIXES = ["TERM", "XDG_", "DBUS_", "DOCKER_", "CONTAINER_", "CONTAINERS_", "PODMAN_", "npm_"];

/** The env a container gets: the run's env minus host-only keys (paths, sockets, the session,
 * the runtime's own config). Pure. @param {Record<string, string|undefined>} env @returns {Record<string, string>} */
export function containerEnv(env) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || HOST_ONLY.has(k) || HOST_ONLY_PREFIXES.some((p) => k.startsWith(p))) continue;
    out[k] = v;
  }
  return out;
}

const RUNTIME_KEYS = new Set(["PATH", "HOME", "USER", "XDG_RUNTIME_DIR"]);
const RUNTIME_PREFIXES = ["DOCKER_", "CONTAINER_", "CONTAINERS_"];

/** The env the runtime CLIENT needs from the receiver's own env to find and reach its daemon
 * (rootless podman needs XDG_RUNTIME_DIR). Pure. @param {Record<string, string|undefined>} env @returns {Record<string, string>} */
export function runtimeEnv(env) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && (RUNTIME_KEYS.has(k) || RUNTIME_PREFIXES.some((p) => k.startsWith(p)))) out[k] = v;
  }
  return out;
}

/** The host of a git remote or base URL (`git@h:o/r`, `ssh://git@h:22/o/r`, `https://h/o/r`). Pure.
 * @param {string|undefined} url @returns {string|undefined} */
export function hostOf(url) {
  if (!url) return undefined;
  const scp = /^[^@/\s]+@([^:/\s]+):/.exec(url);
  if (scp) return scp[1];
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

/** The git host and forge kind a run talks to: the configured forge's, else inferred from the
 * origin (each registered forge's `sandboxGit.inferFromHost`, in registry order). Pure.
 * @param {{originUrl?: string, forgeType?: string, forgeBaseUrl?: string}} o
 * @returns {{host?: string, kind?: string}} */
export function forgeOf({ originUrl, forgeType, forgeBaseUrl }) {
  const fixedHost = sandboxGitOf(forgeType)?.fixedHost;
  const host = fixedHost ?? hostOf(forgeBaseUrl) ?? hostOf(originUrl);
  if (forgeType) return { host, kind: forgeType };
  const kind = host ? Object.keys(FORGES).find((k) => FORGES[k].sandboxGit.inferFromHost(host)) : undefined;
  return { host, kind };
}

/** The forge egress hosts for a profile with no `forge` block, inferred from the origin like
 * gitSandboxEnv's credential helper: the prompts still run `gh pr …` against a github origin,
 * so `api.github.com` must be reachable. [] for an origin with no known forge. Pure.
 * @param {string|undefined} originUrl @returns {string[]} */
export function inferredForgeEgressHosts(originUrl) {
  const { host, kind } = forgeOf({ originUrl });
  if (!host || !kind) return [];
  const fc = FORGES[kind]?.sandboxGit.inferFromHost(host);
  return fc ? FORGES[kind].egressHosts(fc) : [];
}

/**
 * Git config for a container with no ~/.gitconfig, as GIT_CONFIG_COUNT/KEY_n/VALUE_n env (names
 * only reach argv): an SSH `origin` rewritten to HTTPS, a credential helper from the forge's
 * token in the env (github: `gh auth git-credential` over GH_TOKEN/GITHUB_TOKEN; gitlab:
 * GITLAB_TOKEN), `safe.directory=*`, `push.default=current` (the read-only `.git/config` can't
 * save an upstream, so `git push -u` records none; a bare `git push` still pushes the branch to
 * its own name), and the host's commit identity. `skipHostAuth` omits the
 * insteadOf/credential-helper pairs: a per-run GitHub App token (#474) already supplies them
 * via its own `GH_CONFIG_DIR`-backed env (`runGitEnv`), and setting both would double the
 * GIT_CONFIG_COUNT indices — merge with `mergeGitConfigEnv` instead. `skipHostAuth` only applies
 * when the resolved host is github.com — a run token (#474) never covers another forge's host, so
 * skipping there would leave that host's push credentials dropped with nothing to replace them.
 * Pure.
 * @param {{originUrl?: string, forgeType?: string, forgeBaseUrl?: string, author?: {name?: string, email?: string}, skipHostAuth?: boolean}} o
 * @returns {Record<string, string>}
 */
export function gitSandboxEnv({ originUrl, forgeType, forgeBaseUrl, author, skipHostAuth = false }) {
  const { host, kind } = forgeOf({ originUrl, forgeType, forgeBaseUrl });
  /** @type {[string, string][]} */
  const pairs = [];
  if (host && !(skipHostAuth && host === "github.com")) {
    pairs.push([`url.https://${host}/.insteadOf`, `git@${host}:`], [`url.https://${host}/.insteadOf`, `ssh://git@${host}/`]);
    const helper = sandboxGitOf(kind)?.credentialHelper;
    if (helper) pairs.push([`credential.https://${host}.helper`, helper]);
  }
  pairs.push(["safe.directory", "*"]);
  pairs.push(["push.default", "current"]);
  /** @type {Record<string, string>} */
  const env = { GIT_CONFIG_COUNT: String(pairs.length) };
  pairs.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  if (author?.name) env.GIT_AUTHOR_NAME = env.GIT_COMMITTER_NAME = author.name;
  if (author?.email) env.GIT_AUTHOR_EMAIL = env.GIT_COMMITTER_EMAIL = author.email;
  return env;
}

/** Concatenate several `GIT_CONFIG_COUNT`/`KEY_n`/`VALUE_n` env objects into one, re-indexed in
 * argument order, so a per-run token's git config (#474) and the sandbox's own (`gitSandboxEnv`)
 * never collide on the same index. Non-GIT_CONFIG_* keys are shallow-merged, later wins. Pure.
 * @param {...(Record<string, string>|undefined)} envs
 * @returns {Record<string, string>} */
export function mergeGitConfigEnv(...envs) {
  /** @type {[string, string][]} */
  const pairs = [];
  /** @type {Record<string, string>} */
  const rest = {};
  for (const env of envs) {
    if (!env) continue;
    const count = Number(env.GIT_CONFIG_COUNT ?? 0);
    for (let i = 0; i < count; i++) pairs.push([env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]);
    for (const [k, v] of Object.entries(env)) {
      if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(k)) continue;
      rest[k] = v;
    }
  }
  /** @type {Record<string, string>} */
  const out = { ...rest, GIT_CONFIG_COUNT: String(pairs.length) };
  pairs.forEach(([k, v], i) => {
    out[`GIT_CONFIG_KEY_${i}`] = k;
    out[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return out;
}

/** Cap on one host git read at run start: a FIFO the agent planted in the common git dir must
 * fail the read, not hang the receiver (see HOST_GIT_TIMEOUT_MS). */
export const HOST_GIT_READ_TIMEOUT_MS = 10_000;

/** One host git read against a repo a sandbox can write (hardened and time-capped; "" when unset,
 * failing or timed out).
 * @param {string} repo @param {string[]} args @param {number} timeoutMs */
function hostGit(repo, args, timeoutMs) {
  try {
    return execFileSync("git", [...HOST_GIT_SAFE, "-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: timeoutMs, killSignal: "SIGKILL" }).trim();
  } catch {
    return "";
  }
}

/** At most this many paths are masked; a checkout with more refuses the run (fail closed). */
export const MAX_CHECKOUT_MASKS = 500;

/**
 * The masks a no-worktree run's read-only checkout mount needs: every gitignored path git
 * reports (`--directory` collapses an ignored dir to one entry) plus `extra` (the profile's
 * config and its `.env`, which may sit in the checkout without being ignored), each existing
 * one under `cwd`. A file is overlaid with /dev/null, a dir with an empty read-only tmpfs.
 * Symlinks are skipped: their targets outside the mounts aren't reachable anyway, and one
 * pointing inside is masked at its own path. Throws when git can't list them or there are
 * more than MAX_CHECKOUT_MASKS — the run is refused rather than started with secrets visible.
 * @param {string} cwd @param {{extra?: (string|undefined)[], timeoutMs?: number}} [o]
 * @returns {import('../types/sandbox.js').SandboxMount[]}
 */
export function checkoutMasks(cwd, { extra = [], timeoutMs = HOST_GIT_READ_TIMEOUT_MS } = {}) {
  let out;
  try {
    out = execFileSync("git", [...HOST_GIT_SAFE, "-C", cwd, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 });
  } catch (e) {
    const why = (e.stderr ? String(e.stderr) : e.message).trim().split("\n")[0];
    throw new Error(`sandbox: could not list ${cwd}'s gitignored files to hide them (${why})`);
  }
  const root = path.resolve(cwd);
  const under = (/** @type {string} */ p) => p.startsWith(root + path.sep);
  const paths = new Set(out.split("\0").filter(Boolean).map((r) => path.join(root, r.replace(/\/$/, ""))));
  for (const p of extra) if (p) paths.add(path.resolve(p));
  /** @type {import('../types/sandbox.js').SandboxMount[]} */
  const masks = [];
  for (const p of [...paths].sort()) {
    if (!under(p)) continue;
    let st;
    try {
      st = fs.lstatSync(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    masks.push({ path: p, mask: st.isDirectory() ? "dir" : "file" });
  }
  if (masks.length > MAX_CHECKOUT_MASKS) throw new Error(`sandbox: ${cwd} has ${masks.length} gitignored paths to hide (max ${MAX_CHECKOUT_MASKS}) — clean the checkout or give the step a worktree`);
  return masks;
}

/** The host side of `gitSandboxEnv`: the repo's origin URL and commit identity, read once per run.
 * @param {string} repo @param {{timeoutMs?: number}} [o]
 * @returns {{originUrl?: string, author: {name?: string, email?: string}}} */
export function hostGitFacts(repo, { timeoutMs = HOST_GIT_READ_TIMEOUT_MS } = {}) {
  return {
    originUrl: hostGit(repo, ["remote", "get-url", "origin"], timeoutMs) || undefined,
    author: { name: hostGit(repo, ["config", "user.name"], timeoutMs) || undefined, email: hostGit(repo, ["config", "user.email"], timeoutMs) || undefined },
  };
}
