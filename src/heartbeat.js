// Per-profile heartbeat: each running server writes a small JSON status into its
// central state dir (~/.agenthook/<name>/heartbeat.json) so `agenthook ls`/`status`
// can report every profile without touching the live process. Liveness is the
// pidfile pid being alive; the heartbeat carries the rest (port, url, queue, …).
import fs from "node:fs";
import path from "node:path";
import { registryDir } from "./config/locations.js";
import { isFreshStateDir, readMarker } from "./profile.js";
import { reposOf } from "./repos.js";
import { trackerCaps } from "./trackers/caps.js";

/** @param {number} pid */
export function isAlive(pid) {
  if (!pid || Number.isNaN(pid)) return false;
  try {
    process.kill(pid, 0); // signal 0 = existence check, no actual signal
    return true;
  } catch (e) {
    return e.code === "EPERM"; // exists but not ours
  }
}

/** "owner/name" from a block's `repository`, else `owner` + `repo`. @param {any} b */
const repoOf = (b) => (b?.repository ? String(b.repository) : b?.owner && b?.repo ? `${b.owner}/${b.repo}` : null);

/**
 * The GitHub repository a profile's PRs live in — the forge's, else the tracker's (when it
 * declares one), so a config-less reader (`ah ui`) can build PR links.
 * @param {import('./types/config.js').Config} cfg
 * @returns {string|null}
 */
export function repositoryOf(cfg) {
  const fromForge = repoOf(cfg.forge);
  if (fromForge) return fromForge;
  return trackerCaps(cfg.provider).repository(cfg.providerConfig);
}

/**
 * The write allowlist for the v2 instructions editor (`PUT /api/instructions`): every
 * standing-instructions file the pipeline actually reads, grouped by role. Precedence
 * when one path serves several roles is step > default > repo — first occurrence wins
 * the scope, later roles only add their ids. Pure (no fs); paths are already absolute
 * from config.js, `path.resolve` is defensive for hand-built test fixtures.
 * @param {import('./types/config.js').Config} cfg
 * @returns {{ path: string, scope: 'step'|'default'|'repo'|'soul', ids: string[] }[]}
 */
export function instructionTargets(cfg) {
  /** @type {Map<string, { path: string, scope: 'step'|'default'|'repo'|'soul', ids: string[] }>} */
  const byPath = new Map();
  /** @param {string} p @param {'step'|'default'|'repo'|'soul'} scope @param {string} id */
  const add = (p, scope, id) => {
    const resolved = path.resolve(p);
    const existing = byPath.get(resolved);
    if (existing) {
      if (!existing.ids.includes(id)) existing.ids.push(id);
    } else {
      byPath.set(resolved, { path: resolved, scope, ids: [id] });
    }
  };

  const steps = (cfg.pipeline || []).filter((s) => !s.manual);
  for (const step of steps) {
    if (step.instructionsFile) add(step.instructionsFile, "step", step.id);
  }
  for (const step of steps) {
    if (!step.instructionsFile) add(cfg.instructionsFile, "default", step.id);
  }
  for (const repo of reposOf(cfg)) {
    if (repo.instructionsFile) add(repo.instructionsFile, "repo", repo.id);
  }

  if (cfg.digest?.soul) add(cfg.digest.soul, "soul", "digest");

  return [...byPath.values()];
}

/**
 * Warn (once per call) about every configured standing-instructions file that cannot be
 * read — a step/repo scope always, the default scope only when `cfg.instructionsFileSet`
 * (an implicit default that's simply absent is normal, not a misconfiguration). Those steps
 * will be held by the dispatch gate (src/dispatch/run-gates.js), not run with no instructions
 * (#918). Never exits or throws — called at boot and after a successful config reload.
 * @param {import('./types/config.js').Config} cfg
 */
export function warnMissingInstructions(cfg) {
  /** @type {ReturnType<typeof instructionTargets>} */
  let targets;
  try {
    targets = instructionTargets(cfg);
  } catch {
    return; // a hand-built cfg (e.g. a test fixture) missing instructionsFile — never throw
  }
  for (const t of targets) {
    if (t.scope === "soul") continue;
    if (t.scope === "default" && !cfg.instructionsFileSet) continue;
    try {
      fs.readFileSync(t.path, "utf8");
    } catch {
      const who = t.scope === "repo" ? `repo(s) ${t.ids.join(", ")}` : `step(s) ${t.ids.join(", ")}`;
      console.warn(`[instructions] missing ${t.path} — ${who} will be held until it exists`);
    }
  }
}

/**
 * A heartbeat writer bound to one config. Holds the merged record in memory and
 * flushes the whole thing on every update.
 * @param {import('./types/config.js').Config} cfg
 */
export function createHeartbeat(cfg) {
  /** @type {Record<string, any>} */
  let state = {
    name: cfg.name,
    stateKey: cfg.stateKey,
    pid: process.pid,
    port: cfg.port,
    url: null,
    tracker: cfg.provider,
    ingress: cfg.ingress?.type || "manual",
    fullAuto: !!cfg.fullAuto,
    // The per-run sandbox backend (null = agents run on this host); `status` prints it.
    sandbox: cfg.sandbox?.type ?? null,
    // The configured identity (src/shared/identity.js); the UI derives the rest from the state key.
    forge: cfg.forge?.type ?? null,
    ui: cfg.ui ? { color: cfg.ui.color ?? null, emoji: cfg.ui.emoji ?? null } : null,
    // The `pricing` overrides (src/shared/pricing.js), so `ah ls`/`ah ui` re-price without loading a config.
    pricing: cfg.pricing ?? null,
    maxConcurrent: cfg.maxConcurrent,
    repoPath: cfg.repoPath,
    configPath: cfg.configPath,
    instructions: instructionTargets(cfg),
    repos: reposOf(cfg).map((r) => ({ id: r.id, path: r.path })),
    repository: repositoryOf(cfg),
    // The steps a local-board ticket can start at (the UI's "New ticket" picker); local only.
    ...(!trackerCaps(cfg.provider).needsToken
      ? { ticketSteps: (cfg.pipeline || []).filter((s) => !s.manual && typeof s.sourceStatus === "string" && s.sourceStatus).map((s) => s.id) }
      : {}),
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    queue: { active: 0, queued: 0 },
    lastEvent: null,
  };

  const flush = () => {
    state.updatedAt = new Date().toISOString();
    try {
      fs.writeFileSync(cfg.heartbeatFile, JSON.stringify(state, null, 2));
    } catch {
      /* state dir may be gone during shutdown */
    }
  };

  flush();
  return {
    /** @param {Record<string, any>} partial */
    update(partial) {
      state = { ...state, ...partial };
      flush();
    },
    clear() {
      try {
        fs.rmSync(cfg.heartbeatFile, { force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

/** @param {any} v */
const isoOrNull = (v) => (typeof v === "string" && v && !Number.isNaN(Date.parse(v)) ? v : null);

/** A file's mtime as ISO, or null when absent. @param {string} f */
function mtimeIso(f) {
  try {
    return fs.statSync(f).mtime.toISOString();
  } catch {
    return null;
  }
}

/**
 * Where a profile comes from and when it was last alive, from its state dir alone (a stopped
 * receiver deletes heartbeat.json, so profile.json is the main source). Shared by readProfile
 * and the `ah ui` watcher.
 * - `configPath`: profile.json's, else the heartbeat's, else null.
 * - `createdAt`: profile.json's, else the dir's birthtime (mtime where birthtime is unsupported).
 * - `lastSeenAt`: the heartbeat's `updatedAt`, else the later of profile.json's `updatedAt` (last
 *   boot) and events.jsonl's mtime, else null.
 * - `ghost`: no marker, no heartbeat, and nothing but an empty `logs/` — a dir some command made by
 *   reading a config, where no receiver ever ran. A legacy pre-marker dir holding state is not one.
 * - `configMissing`: `configPath` is set but the file is gone.
 * - `provider`: the marker's `provider` (the tracker, known even while the profile is stopped).
 * @param {string} dir @param {any} heartbeat parsed heartbeat.json, or null
 * @param {any} [marker] parsed profile.json (default: read it)
 * @returns {{ configPath: string|null, createdAt: string|null, lastSeenAt: string|null, ghost: boolean, configMissing: boolean, provider: string|null }}
 */
export function profileMeta(dir, heartbeat, marker = readMarker(dir)) {
  const m = marker && typeof marker === "object" ? marker : null;
  const hb = heartbeat && typeof heartbeat === "object" ? heartbeat : null;
  const configPath = [m?.configPath, hb?.configPath].find((c) => typeof c === "string" && c) ?? null;
  /** @type {fs.Stats|null} */
  let st = null;
  try {
    st = fs.statSync(dir);
  } catch {
    /* no state dir */
  }
  const t = st && (st.birthtimeMs > 0 ? st.birthtime : st.mtime);
  const born = t instanceof Date && !Number.isNaN(t.getTime()) ? t.toISOString() : null;
  const createdAt = isoOrNull(m?.createdAt) ?? born;
  let lastSeenAt = isoOrNull(hb?.updatedAt);
  if (!lastSeenAt) {
    const seen = [isoOrNull(m?.updatedAt), mtimeIso(path.join(dir, "events.jsonl"))].filter((t) => t !== null);
    lastSeenAt = seen.sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;
  }
  return {
    configPath,
    createdAt,
    lastSeenAt,
    ghost: !!st && !m && !hb && isFreshStateDir(dir),
    configMissing: configPath !== null && !fs.existsSync(configPath),
    provider: typeof m?.provider === "string" ? m.provider : null,
  };
}

/**
 * Read one profile's heartbeat + liveness. `stateKey` is the state-dir name (the stable id);
 * `name` is the label — the heartbeat's `name`, else profile.json's, else the dir name (a
 * legacy/unmarked dir). Also carries profileMeta's `configPath`/`createdAt`/`lastSeenAt`/`ghost`/
 * `configMissing`. `registry` is overridable for tests.
 * @param {string} stateKey @param {string} [registry]
 */
export function readProfile(stateKey, registry = registryDir) {
  const dir = path.join(registry, stateKey);
  const hbFile = path.join(dir, "heartbeat.json");
  const pidFile = path.join(dir, "server.pid");
  /** @type {any} */
  let hb = null;
  try {
    hb = JSON.parse(fs.readFileSync(hbFile, "utf8"));
  } catch {
    /* no heartbeat */
  }
  let pid = 0;
  try {
    pid = Number(fs.readFileSync(pidFile, "utf8").trim());
  } catch {
    /* no pidfile */
  }
  const marker = readMarker(dir);
  const label = [hb?.name, marker?.name].find((n) => typeof n === "string" && n);
  return { stateKey, name: label || stateKey, dir, pid, up: isAlive(pid), heartbeat: hb, ...profileMeta(dir, hb, marker) };
}

/** List every profile that has a state dir under ~/.agenthook, sorted by state key. @param {string} [registry] */
export function listProfiles(registry = registryDir) {
  /** @type {string[]} */
  let names = [];
  try {
    names = fs
      .readdirSync(registry, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    /* registry not created yet */
  }
  return names.sort().map((n) => readProfile(n, registry));
}

/**
 * Look a profile up by state key or label. A state key match wins (keys are unique and
 * stable); else a unique label match; a label shared by ≥2 profiles throws; none → null.
 * @param {string} nameOrKey @param {string} [registry]
 */
export function resolveProfile(nameOrKey, registry = registryDir) {
  const all = listProfiles(registry);
  const byKey = all.find((p) => p.stateKey === nameOrKey);
  if (byKey) return byKey;
  const byLabel = all.filter((p) => p.name === nameOrKey);
  if (byLabel.length > 1) {
    throw new Error(
      `profile label "${nameOrKey}" is ambiguous — matches state keys ${byLabel.map((p) => p.stateKey).join(", ")}; pass the state key instead`,
    );
  }
  return byLabel[0] ?? null;
}
