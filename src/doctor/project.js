// Doctor checks for the pipeline/multi-repo project shape: unfilled bindings, repo/forge
// routing, instructions, worktrees, skills, and the UI bundle.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { AGENT_DIRS, installSkillInto } from "../skill-install.js";
import { worktreeDir } from "../paths.js";
import { reposOf, defaultRepo } from "../repos.js";
import { listWorktrees, DEFAULT_BRANCH_PREFIX } from "../worktree.js";
import { instructionTargets } from "../heartbeat.js";
import { trackerCaps } from "../trackers/caps.js";

/** @typedef {import('../types/doctor.js').Fix} Fix */
/** @typedef {import('../types/doctor.js').Finding} Finding */
/** @typedef {import('../types/doctor.js').Spawner} Spawner */

/** Pipeline step bindings (the source-, success-, failure-, hold-prefixed keys)
 * left empty or still an `init` `TODO_*` placeholder. These pass every other
 * check yet match no incoming event, so the receiver silently does nothing — the
 * common first-run trap. Returns `step.id.key` per offender (absent optional
 * bindings are fine).
 * @param {import('../types/pipeline.js').Step[]|null} pipeline */
export function unfilledBindings(pipeline) {
  /** @type {string[]} */
  const out = [];
  for (const step of pipeline || []) {
    for (const [k, v] of Object.entries(step)) {
      if (/^(source|success|failure|hold)/.test(k) && typeof v === "string" && (v.trim() === "" || v.startsWith("TODO_"))) {
        out.push(`${step.id}.${k}`);
      }
    }
  }
  return out;
}
/** Pre-`repos` worktrees (`<base>/<safeRef>`, depth 1 under the repo's worktree base).
 * Multi-repo paths nest one level deeper (`<base>/<repo.id>/<ref>`), so these are
 * orphans left from before `repos` was declared.
 * @param {import('../types/config.js').Config} cfg @param {import('../types/config.js').RepoConfig} repo
 * @param {string[]} worktreePaths  e.g. listWorktrees(repo.path).map((w) => w.path) */
export function legacyOrphans(cfg, repo, worktreePaths) {
  if (!cfg.multiRepo) return [];
  const base = worktreeDir(cfg, repo);
  return worktreePaths.filter((p) => path.dirname(p) === base);
}
/** Multi-repo routing lints that pass loadConfig yet leave tickets unroutable or
 * unparkable. Pure (config only). Empty for single-repo profiles.
 * @param {import('../types/config.js').Config} cfg
 * @returns {{ level: 'fail'|'warn', label: string, note?: string }[]} problems only */
export function repoLints(cfg) {
  /** @type {{ level: 'fail'|'warn', label: string, note?: string }[]} */
  const out = [];
  if (!cfg.multiRepo) return out;
  const repos = reposOf(cfg);
  if (repos.length > 1 && !cfg.providerConfig?.routeField) {
    out.push({ level: "fail", label: "tracker.routeField set", note: `${repos.length} repos but no routeField — nothing can ever route` });
  }
  if (!defaultRepo(cfg)) {
    out.push({ level: "warn", label: "a default repo is set", note: "none — every unrouted ticket will HOLD (mark one repo default:true)" });
  }
  const noHold = (cfg.pipeline || [])
    .filter((s) => !s.manual && !Object.entries(s).some(([k, v]) => k.startsWith("hold") && typeof v === "string" && v.trim()))
    .map((s) => s.id);
  if (noHold.length) {
    out.push({ level: "warn", label: "steps have a hold binding", note: `${noHold.join(", ")} — routing errors have nowhere to park` });
  }
  return out;
}
/** Warn when a `github` tracker has no forge block — merge/CI events never arrive
 * and the event-driven loop quietly falls back to polling — or when a `gitlab` forge
 * block is missing what it needs. Pure (config only).
 * @param {import('../types/config.js').Config} cfg
 * @returns {{level: 'warn', label: string, note: string}[]} */
export function forgeLints(cfg) {
  if (cfg.forge?.type === "gitlab") return gitlabForgeLints(cfg.forge);
  // Uses authoritativeRepository (#897), true only for the label-driven github tracker — not
  // github-projects (Status-field driven; no such warning).
  if (!trackerCaps(cfg.provider).authoritativeRepository(cfg.providerConfig) || cfg.forge) return [];
  return [{ level: "warn", label: "forge configured", note: "no forge block — merge/CI events will not arrive" }];
}
/** A `gitlab` forge needs a `group/project` path, a token, and an http(s) base URL. Pure.
 * @param {import('../types/forge.js').ForgeConfig} fc
 * @returns {{level: 'warn', label: string, note: string}[]} */
function gitlabForgeLints(fc) {
  /** @type {{level: 'warn', label: string, note: string}[]} */
  const out = [];
  const project = typeof fc.project === "string" ? fc.project.trim() : "";
  if (!project.includes("/")) {
    out.push({ level: "warn", label: "forge.project set", note: project ? `"${project}" is not group/project` : "gitlab forge has no forge.project (group/sub/project)" });
  }
  const token = typeof fc.token === "string" ? fc.token.trim() : "";
  if (!token || /\$\{[^}]*\}/.test(token)) {
    out.push({ level: "warn", label: "forge.token set", note: "gitlab forge token is empty or unresolved — set it (e.g. ${GITLAB_TOKEN})" });
  }
  if (fc.baseUrl != null && !/^https?:\/\/[^/\s]+/.test(String(fc.baseUrl))) {
    out.push({ level: "warn", label: "forge.baseUrl is an http(s) URL", note: `"${fc.baseUrl}"` });
  }
  return out;
}
/** A managed tunnel that died after boot: `status` already shows DOWN, but this is the only place
 * it shows up unprompted. Pure. @param {ReturnType<import('../heartbeat.js').readProfile>} profile
 * @returns {Finding[]} */
export function ingressLivenessLints(profile) {
  const down = profile.up && profile.heartbeat?.ingressDown;
  if (!down) return [];
  return [
    {
      level: "warn",
      label: "ingress tunnel is down",
      note: `${profile.heartbeat.ingress} ${down.reason} at ${down.at}; webhooks can't reach this receiver`,
      fix: { manual: "run `agenthook restart`" },
    },
  ];
}
/** A ⚠ for each other registered profile sharing a repo with this one: one naming it when they'd
 * also reuse the same branch (same effective `branchPrefix`), another when they'd also reuse the
 * same worktree directory (same effective worktree base) — a distinct `branchPrefix` alone isn't
 * enough, since `ensureWorktree` returns an existing worktree dir without checking its branch. Pure.
 * @param {import('../types/config.js').Config} cfg
 * @param {{ name: string, repoPaths: string[], branchPrefix: string, worktreeDirs: string[] }[]} others
 * @returns {Finding[]} */
export function sharedRepoLint(cfg, others) {
  const ourPrefix = cfg.branchPrefix || DEFAULT_BRANCH_PREFIX;
  const ours = reposOf(cfg);
  const ourRepoPaths = ours.map((r) => path.resolve(r.path));
  const ourWorktreeDirs = ours.map((r) => worktreeDir(cfg, r));
  /** @type {Finding[]} */
  const out = [];
  for (const other of others) {
    if (!other.repoPaths.some((p) => ourRepoPaths.includes(p))) continue;
    if (other.branchPrefix === ourPrefix) {
      out.push({
        level: "warn",
        label: `shares a repo with profile "${other.name}", same branch prefix "${ourPrefix}"`,
        note: "receiver-made branches would collide",
        fix: { manual: `set a different "branchPrefix" in the config` },
      });
    }
    if (other.worktreeDirs.some((d) => ourWorktreeDirs.includes(d))) {
      out.push({
        level: "warn",
        label: `shares a repo with profile "${other.name}", same worktree directory`,
        note: "ensureWorktree would reuse the other profile's worktree",
        fix: { manual: `set a different "worktreePrefix" in the config` },
      });
    }
  }
  return out;
}
/** Step/default/repo instruction files that don't exist — a run reads them as "" and goes
 * with no standing instructions, silently. The fix copies the packaged template in, never
 * overwriting (`wx`; EEXIST counts as fixed). The Digest's SOUL file is out of scope.
 * @param {import('../types/config.js').Config} cfg @returns {Finding[]} */
export function instructionLints(cfg) {
  const template = path.join(cfg.installDir, "INSTRUCTIONS.example.md");
  /** @type {Finding[]} */
  const out = [];
  for (const t of instructionTargets(cfg)) {
    if (t.scope === "soul" || fs.existsSync(t.path)) continue;
    // Configured (step/repo, or the default when instructionsFileSet) → the #918 dispatch
    // gate holds the step instead of running it; the implicit default still runs empty.
    const configured = t.scope === "repo" || t.scope === "step" || cfg.instructionsFileSet;
    out.push({
      level: "warn", // a warning, not a ✗: configs that ran this way before must not start failing doctor
      label: `instructions file exists: ${t.path}`,
      note: configured
        ? `missing — ${t.scope === "repo" ? "repo" : "step"} ${t.ids.join(", ")} will be held until it exists`
        : `missing — ${t.scope === "repo" ? "repo" : "step"} ${t.ids.join(", ")} would run with empty standing instructions`,
      fix: {
        describe: `create ${t.path} from INSTRUCTIONS.example.md`,
        apply: () => {
          const text = fs.readFileSync(template);
          fs.mkdirSync(path.dirname(t.path), { recursive: true });
          try {
            fs.writeFileSync(t.path, text, { flag: "wx" });
          } catch (e) {
            if (e.code !== "EEXIST") throw e;
          }
        },
      },
    });
  }
  return out;
}
/** The existing UI-bundle warning (checkout only — an npm install is `no-src`), with
 * `npm run build:ui` in the install dir as its fix.
 * @param {{state: string, newest?: string}} bundle @param {{installDir: string, spawn?: Spawner}} io
 * @returns {Finding[]} */
export function uiBundleLints(bundle, { installDir, spawn = spawnSync }) {
  /** @type {Fix} */
  const fix = {
    describe: `run \`npm run build:ui\` in ${installDir}`,
    apply: () => {
      const r = spawn("npm", ["run", "build:ui"], { cwd: installDir, stdio: "inherit" });
      if (r.status !== 0) throw new Error(`run \`npm run build:ui\` in ${installDir}`);
    },
  };
  if (bundle.state === "missing") return [{ level: "warn", label: "UI bundle built", note: "ui/dist missing — run `npm run build:ui`", fix }];
  if (bundle.state === "stale") return [{ level: "warn", label: "UI bundle up to date", note: `${bundle.newest} is newer than ui/dist — run \`npm run build:ui\``, fix }];
  return [];
}
/**
 * Installed copies of the portable agent skill (skills/agenthook) older than this package: a stale
 * skill teaches agents yesterday's commands. A link row (`linkTo`) is skipped — its version
 * tracks the canonical copy, which gets its own row and warning. A row for a native agent's own
 * (or legacy) dir is a leftover duplicate from before the symlink layout: its fix removes it
 * rather than reinstalling, since that agent reads the canonical copy natively. Warn + fix. Pure
 * over `rows`.
 * @param {{agent: string, scope: string, dir: string, version: string, linkTo?: string}[]} rows @param {string} version
 * @param {{reinstall?: (dir: string) => void, remove?: (dir: string) => void}} [io]
 * @returns {Finding[]}
 */
export function skillLints(
  rows,
  version,
  { reinstall = (dir) => installSkillInto(dir, version), remove = (dir) => fs.rmSync(dir, { recursive: true, force: true }) } = {},
) {
  return rows
    .filter((r) => !r.linkTo && r.version !== version)
    .map((r) => {
      const legacy = r.agent !== "agents" && AGENT_DIRS[r.agent]?.native[/** @type {'repo'|'global'} */ (r.scope)];
      return /** @type {Finding} */ (
        legacy
          ? {
              level: "warn",
              label: `agent skill up to date (${r.agent}, ${r.scope})`,
              note: `${r.dir} is a stale/duplicate copy — ${r.agent} reads the canonical .agents/skills copy natively — run \`agenthook skill install\``,
              fix: { describe: `remove the stale copy at ${r.dir}`, apply: () => remove(r.dir) },
            }
          : {
              level: "warn",
              label: `agent skill up to date (${r.agent}, ${r.scope})`,
              note: `${r.dir} is ${r.version}; this agenthook is ${version} — run \`agenthook skill install\``,
              fix: { describe: `reinstall the agent skill into ${r.dir}`, apply: () => reinstall(r.dir) },
            }
      );
    });
}
/** Per git repo: a missing worktree base (fix: create it), and worktrees git reports as
 * prunable under that base (fix: `git worktree prune`, which only drops git's admin entries
 * for already-deleted dirs — branches and commits stay). Repos without `.git` are skipped
 * (doctor already fails them).
 * @param {import('../types/config.js').Config} cfg
 * @param {{listWorktrees?: (cfg: import("../types/config.js").Config, repoPath: string) => { path: string, prunable?: boolean }[], spawn?: Spawner}} [io]
 * @returns {Finding[]} */
export function worktreeLints(cfg, { listWorktrees: list = listWorktrees, spawn = spawnSync } = {}) {
  /** @type {Finding[]} */
  const out = [];
  const seenBase = new Set();
  for (const repo of reposOf(cfg)) {
    if (!fs.existsSync(path.join(repo.path, ".git"))) continue;
    const base = worktreeDir(cfg, repo);
    const who = cfg.multiRepo ? ` for "${repo.id}"` : "";
    if (!seenBase.has(base) && !fs.existsSync(base)) {
      out.push({ level: "warn", label: `worktree base exists${who}: ${base}`, note: "missing", fix: { describe: `mkdir -p ${base}`, apply: () => void fs.mkdirSync(base, { recursive: true }) } });
    }
    seenBase.add(base);
    /** @type {string[]} */
    let prunable;
    try {
      prunable = list(cfg, repo.path)
        .filter((w) => w.prunable && w.path.startsWith(base + path.sep))
        .map((w) => w.path);
    } catch {
      continue;
    }
    if (!prunable.length) continue;
    const argv = ["-C", repo.path, "worktree", "prune"];
    out.push({
      level: "warn",
      label: `prunable worktrees${who}`,
      note: `${prunable.join(", ")} — dir gone, git still lists it`,
      fix: {
        describe: `git ${argv.join(" ")}`,
        apply: () => {
          const r = spawn("git", argv, { stdio: "ignore" });
          if (r.status !== 0) throw new Error(`\`git ${argv.join(" ")}\` exited ${r.status}`);
        },
      },
    });
  }
  return out;
}
