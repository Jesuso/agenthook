// doctor's runner: runChecks assembles every check (delegating to the per-domain modules
// in src/doctor/), plus --fix and the report printer. Split out of
// src/commands/doctor.js (#907) — a pure move, no check changed.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { claimedPorts, portInUse } from "../port.js";
import { execRun, onPath } from "../exec.js";
import { reposOf, primaryRepo } from "../repos.js";
import { listWorktrees } from "../worktree.js";
import { readProfile, isAlive } from "../heartbeat.js";
import { createStore } from "../store/index.js";
import { registeredProfiles } from "../profile.js";
import { systemdScopeAvailable, classifyCgroup } from "../respawn.js";
import { hermesSourceHome } from "../agents/hermes-home.js";
import { uiBundleState } from "../ui-bundle.js";
import { isAppAuth } from "../github/auth.js";
import { originUrl } from "../github/run-token.js";
import { parseGithubRemote } from "../github/remote.js";
import { isSandboxed } from "../sandbox/names.js";
import { hostGitFacts } from "../dispatch/sandbox.js";
import { TRACKERS } from "../trackers/index.js";
import { trackerCaps } from "../trackers/caps.js";
import { FORGES } from "../forges/index.js";
import { createIngress } from "../ingress/index.js";
import { installedSkills, packageVersion } from "../skill-install.js";
import { agentBinChecks, harnessBinChecks, remoteHarnessChecks, remoteTrustLints, harnessLanLints, opencodeConfigLints, opencodeEffortLints } from "./harness.js";
import { agentLints, harnessSlotLints, harnessQuotaLints, hermesLints } from "./harness-slots.js";
import { policyLints, agentEnvLints, isolationReport, tokenVar, readUserClaudeSettings, readGitInsteadOf } from "./isolation.js";
import { ghAuthLints, githubAppChecks, blockRepo, runTokenLints, usesRunTokens } from "./github.js";
import { repoLints, legacyOrphans, instructionLints, forgeLints, ingressLivenessLints, sharedRepoLint, uiBundleLints, skillLints, worktreeLints, unfilledBindings } from "./project.js";
import { stateDirLints, pidfileLints, probeSocket, controlSockLints, portCheck, claimedPortLint } from "./process.js";
import { sandboxChecks, egressLints } from "./sandbox.js";

/** @typedef {import('../types/doctor.js').Fix} Fix */
/** @typedef {import('../types/doctor.js').Check} Check */
/** @typedef {import('../types/doctor.js').Finding} Finding */
/** @typedef {import('../types/doctor.js').Spawner} Spawner */

const UI_SRC_DIR = fileURLToPath(new URL("../../ui/src/", import.meta.url));
const UI_DIST_DIR = fileURLToPath(new URL("../../ui/dist/", import.meta.url));
/** Doctor's side-effecting probes, overridable for tests.
 * @typedef {{
 *   onPath?: (bin: string) => boolean,
 *   portInUse?: (port: number) => Promise<boolean>,
 *   isAlive?: (pid: number) => boolean,
 *   probe?: (sock: string) => Promise<'open'|'dead'|'unknown'>,
 *   spawn?: Spawner,
 *   listWorktrees?: (cfg: import("../types/config.js").Config, repoPath: string) => { path: string, branch: string, prunable?: boolean }[],
 *   uiBundle?: () => {state: 'no-src'|'missing'|'stale'|'fresh', newest?: string},
 *   skills?: (repoPath: string) => ReturnType<typeof installedSkills>,
 *   platform?: string,
 *   fetch?: typeof fetch,
 *   run?: import('../types/ingress.js').IngressRun,
 *   build?: (bin: string, args: string[], dockerfile: string) => { status: number|null },
 *   env?: Record<string, string|undefined>,
 *   userClaudeSettings?: any,
 *   claimedPorts?: (opts?: { exclude?: { stateKey?: string, configPath?: string } }) => { port: number, stateKey: string, name: string }[],
 *   registeredProfiles?: (opts?: { exclude?: { stateKey?: string, configPath?: string } }) => { name: string, repoPaths: string[], branchPrefix: string, worktreeDirs: string[] }[],
 * }} DoctorIo */
/** Run every check against a loaded config; prints nothing.
 * @param {import('../types/config.js').Config} cfg @param {DoctorIo} [io] @returns {Promise<Check[]>} */
export async function runChecks(cfg, io = {}) {
  const {
    onPath: have = onPath,
    portInUse: busyPort = portInUse,
    isAlive: alive = isAlive,
    probe = probeSocket,
    spawn = spawnSync,
    listWorktrees: list = listWorktrees,
    uiBundle = () => uiBundleState({ srcDir: UI_SRC_DIR, distDir: UI_DIST_DIR }),
    skills = (repoPath) => installedSkills({ repoPath }),
    platform = process.platform,
    fetch: f,
    run = execRun,
    build,
    env = process.env,
    userClaudeSettings = readUserClaudeSettings(),
    claimedPorts: claimedPortsFn = claimedPorts,
    registeredProfiles: registeredProfilesFn = registeredProfiles,
  } = io;
  /** @type {Check[]} */
  const checks = [];
  /** @param {boolean} ok @param {string} label @param {string} [note] @param {Fix} [fix] */
  const add = (ok, label, note, fix) => checks.push({ ok, label, note, fix });
  /** A ⚠ line: shown, but not counted as a problem. @param {string} label @param {string} [note] @param {Fix} [fix] */
  const warn = (label, note, fix) => checks.push({ ok: true, warn: true, label, note, fix });
  /** An ℹ line: informational only, never carries a fix. @param {string} label @param {string} [note] */
  const info = (label, note) => checks.push({ ok: true, info: true, label, note });
  /** @param {Finding} f */
  const finding = (f) => (f.level === "fail" ? add(false, f.label, f.note, f.fix) : f.level === "info" ? info(f.label, f.note) : warn(f.label, f.note, f.fix));

  add(true, `config loaded: ${cfg.configPath}`);
  if (fs.existsSync(cfg.stateDir)) add(true, `profile "${cfg.name}" — state ${cfg.stateDir}`);
  else info(`profile "${cfg.name}" — state dir not created yet (profile never started)`, cfg.stateDir);
  stateDirLints(cfg, { platform }).forEach(finding);
  pidfileLints(cfg, { isAlive: alive }).forEach(finding);
  (await controlSockLints(cfg, { isAlive: alive, probe, platform })).forEach(finding);

  const profile = readProfile(cfg.stateKey);

  if (!trackerCaps(cfg.provider).needsToken) info("no token needed for this tracker");
  else if (isAppAuth(cfg.providerConfig)) {
    const runTokenRepo = cfg.githubRunToken !== false ? (blockRepo(cfg.providerConfig) ?? parseGithubRemote(originUrl(primaryRepo(cfg).path))) : null;
    checks.push(...(await githubAppChecks(cfg.providerConfig, "tracker", { fetch: f, runTokenRepo })));
  }
  else {
    const v = tokenVar(cfg.configPath);
    add(!!cfg.providerConfig.token, `tracker token resolved (${cfg.provider})`, cfg.providerConfig.token ? "" : "empty — check the ${ENV} ref", { manual: v ? `set ${v} in .env (or the env), then re-run doctor` : "set tracker.token to a ${VAR} ref, set that VAR in .env (or the env), then re-run doctor" });
  }

  for (const repo of reposOf(cfg)) {
    const isGit = fs.existsSync(path.join(repo.path, ".git"));
    const label = cfg.multiRepo ? `repo "${repo.id}" is a git repo: ${repo.path}` : `repoPath is a git repo: ${repo.path}`;
    add(isGit, label, isGit ? "" : "no .git found", { manual: `point ${cfg.multiRepo ? `repo "${repo.id}"'s path` : "repoPath"} at a git checkout (or \`git init\` it)` });
  }
  for (const l of repoLints(cfg)) {
    if (l.level === "fail") add(false, l.label, l.note, { manual: "set tracker.routeField in the config to the field that names each ticket's repo" });
    else warn(l.label, l.note);
  }
  if (cfg.multiRepo) {
    for (const repo of reposOf(cfg)) {
      /** @type {string[]} */
      let paths;
      try {
        paths = list(cfg, repo.path).map((w) => w.path);
      } catch {
        continue; // not a git repo — already flagged above
      }
      const orphans = legacyOrphans(cfg, repo, paths);
      if (orphans.length) warn(`legacy worktrees in "${repo.id}"`, `${orphans.join(", ")} — pre-repos layout; finish or drain them, then \`agenthook cleanup\``);
    }
  }
  instructionLints(cfg).forEach(finding);

  const binChecks = agentBinChecks(cfg);
  for (const { bin, agent, steps } of binChecks) {
    const label = `${agent} binary on PATH: ${bin} (steps: ${steps.join(", ")})`;
    if (agent === "pi") {
      // pi's version is the first `--version` stdout line (it prints a banner); the injectable
      // runner keeps tests from spawning a real `pi`. Missing bin → the npm install hint.
      if (!have(bin)) {
        add(false, label, "not found", { manual: "npm i -g @earendil-works/pi-coding-agent (or set the step/harness bin)" });
        continue;
      }
      const ver = await run(bin, ["--version"], { timeoutMs: 5000 }).catch(() => null);
      const line = (ver?.stdout || "").trim().split("\n")[0];
      add(true, label, line || "on PATH");
      continue;
    }
    add(have(bin), label, undefined, { manual: `install ${bin} or put it on PATH` });
  }
  // No step spawns claudeBin, but the on-demand Digest still does — missing it is a warning only.
  if (!binChecks.some((c) => c.bin === cfg.claudeBin) && !have(cfg.claudeBin)) {
    warn(`claude binary on PATH: ${cfg.claudeBin}`, "not found — no step uses it, but the Digest does");
  }
  for (const { name, bin } of harnessBinChecks(cfg)) {
    add(have(bin), `harness "${name}" binary ${JSON.stringify(bin)}`, have(bin) ? "" : "not found", { manual: `install ${bin} or put it on PATH` });
  }
  checks.push(...(await remoteHarnessChecks(cfg, { run })));
  remoteTrustLints(cfg).forEach(finding);
  for (const l of agentLints(cfg)) warn(l.label, l.note);
  policyLints(cfg).forEach(finding);
  for (const l of agentEnvLints(cfg, { env, platform })) l.level === "info" ? info(l.label, l.note) : warn(l.label, l.note, l.fix);
  ghAuthLints(cfg, { spawn, onPath: have, env, platform }).forEach(finding);
  const readFile = (/** @type {string} */ f) => {
    try {
      return fs.readFileSync(f, "utf8");
    } catch {
      return null;
    }
  };
  for (const l of hermesLints(cfg, { sourceHome: hermesSourceHome(), readFile })) warn(l.label, l.note);

  for (const c of createIngress(cfg, { has: have }).checks?.() ?? []) add(c.ok, c.label, c.note, { manual: c.manual });
  ingressLivenessLints(profile).forEach(finding);
  harnessQuotaLints(profile).forEach(finding);
  checks.push(...(await sandboxChecks(cfg, { run, has: have, build })));
  const rootFiles = (/** @type {string} */ dir) => {
    try {
      return fs.readdirSync(dir);
    } catch {
      return [];
    }
  };
  const files = [...new Set(reposOf(cfg).flatMap((r) => rootFiles(r.path)))];
  const origins = cfg.sandbox && !cfg.forge ? reposOf(cfg).flatMap((r) => hostGitFacts(r.path).originUrl ?? []) : [];
  for (const l of egressLints(cfg, { files, env, origins })) l.level === "info" ? info(l.label, l.note) : warn(l.label, l.note);
  for (const l of harnessLanLints(cfg)) warn(l.label, l.note);
  for (const l of opencodeConfigLints(cfg)) warn(l.label, l.note);
  for (const l of opencodeEffortLints(cfg)) info(l.label, l.note);
  for (const l of harnessSlotLints(cfg, createStore(cfg.dataDir).getOverrides())) l.level === "info" ? info(l.label, l.note) : warn(l.label, l.note);

  const busy = await busyPort(cfg.port);
  const pc = portCheck({ port: cfg.port, busy, profile: { up: profile.up, pid: profile.pid, heartbeatPort: profile.heartbeat?.port } });
  if (pc.level === "info") info(pc.label, pc.note);
  else add(pc.level === "ok", pc.label, pc.note, { manual: `stop whatever listens on port ${cfg.port}, or set a different "port" in the config` });
  claimedPortLint(cfg.port, claimedPortsFn({ exclude: { stateKey: cfg.stateKey } })).forEach(finding);
  sharedRepoLint(cfg, registeredProfilesFn({ exclude: { stateKey: cfg.stateKey } })).forEach(finding);

  const unfilled = unfilledBindings(cfg.pipeline);
  add(!unfilled.length, "pipeline bindings filled", unfilled.length ? `unfilled/placeholder: ${unfilled.join(", ")}` : "", { manual: `fill ${unfilled.join(", ")} in the config with real tracker stages` });

  for (const l of forgeLints(cfg)) warn(l.label, l.note);
  if (cfg.forge?.type === "github" && isAppAuth(cfg.forge)) checks.push(...(await githubAppChecks(cfg.forge, "forge", { fetch: f, runTokenRepo: cfg.githubRunToken !== false ? blockRepo(cfg.forge) : null })));
  for (const l of runTokenLints(cfg)) l.level === "info" ? info(l.label, l.note) : warn(l.label, l.note);
  // The global force-SSH rules only matter when a run token is used on the host: read them then.
  const gitInsteadOf = usesRunTokens(cfg) && (cfg.pipeline ?? []).some((s) => !s.manual && !isSandboxed(cfg, s)) ? readGitInsteadOf(spawn) : "";
  isolationReport(cfg, { userClaudeSettings, gitInsteadOf }).forEach(finding);

  uiBundleLints(uiBundle(), { installDir: cfg.installDir, spawn }).forEach(finding);
  skillLints(skills(cfg.repoPath), packageVersion()).forEach(finding);
  worktreeLints(cfg, { listWorktrees: list, spawn }).forEach(finding);

  if (platform === "linux") {
    const scopeOn = systemdScopeAvailable();
    info(`start --detach will use a systemd user scope: ${scopeOn}`, process.env.AGENTHOOK_NO_SYSTEMD_SCOPE === "1" ? "AGENTHOOK_NO_SYSTEMD_SCOPE=1 disables it" : "");
    if (profile.up) {
      try {
        const { scope, terminal } = classifyCgroup(fs.readFileSync(`/proc/${profile.pid}/cgroup`, "utf8"));
        if (scope) {
          info(`scope: ${scope}`);
          if (terminal) warn("receiver scope", "will die with this terminal — restart it with `agenthook restart` or `start --detach` (now scope-escaping)");
        }
      } catch {
        /* /proc unreadable — not fatal */
      }
    }
  }
  return checks;
}
/** A ✗ or ⚠ check (ℹ and ✓ lines are never problems). @param {Check} c */
const isProblem = (c) => !c.info && (!c.ok || !!c.warn);
/** @param {Fix|undefined} fix @returns {fix is { describe: string, apply: () => void|Promise<void> }} */
const autoFix = (fix) => !!fix && "apply" in fix;
/** How many ✗/⚠ checks `--fix` can repair. @param {Check[]} checks */
export const fixableCount = (checks) => checks.filter((c) => isProblem(c) && autoFix(c.fix)).length;
/** Apply (or under `dryRun`, plan) every problem's fix in check order, one line each:
 * `fixed:`, `would fix:`, or `can't fix:` (manual-only, or `apply` threw — never aborts the rest).
 * @param {Check[]} checks @param {{dryRun?: boolean, log?: (line: string) => void}} [opts]
 * @returns {Promise<string[]>} the printed lines */
export async function applyFixes(checks, { dryRun = false, log = console.log } = {}) {
  /** @type {string[]} */
  const lines = [];
  /** @param {string} l */
  const say = (l) => (lines.push(l), log(l));
  for (const c of checks) {
    if (!isProblem(c) || !c.fix) continue;
    const fix = c.fix;
    if (!autoFix(fix)) say(`can't fix: ${c.label} — ${"manual" in fix ? fix.manual : ""}`);
    else if (dryRun) say(`would fix: ${c.label} — ${fix.describe}`);
    else {
      try {
        await fix.apply();
        say(`fixed: ${c.label}`);
      } catch (e) {
        say(`can't fix: ${c.label} — ${e?.message ?? e}`);
      }
    }
  }
  return lines;
}
/** Print the ✓/✗/⚠/ℹ report and summary; returns the ✗ count.
 * @param {Check[]} checks @param {{hint?: boolean, log?: (line: string) => void}} [opts] */
export function report(checks, { hint = true, log = console.log } = {}) {
  let bad = 0;
  let warned = 0;
  for (const c of checks) {
    log(`${c.info ? "ℹ" : c.warn ? "⚠" : c.ok ? "✓" : "✗"} ${c.label}${c.note ? `  — ${c.note}` : ""}`);
    if (!c.ok) bad++;
    if (c.warn) warned++;
  }
  log(bad ? `\n${bad} problem(s) found.` : warned ? `\nno problems; ${warned} warning(s).` : `\nall good.`);
  const n = fixableCount(checks);
  if (hint && n) log(`${n} can be fixed with \`agenthook doctor --fix\``);
  return bad;
}
