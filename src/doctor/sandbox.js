// Doctor checks for the sandbox preflight and egress allowlist lints. Split out of
// src/commands/doctor.js (#907) — a pure move, no check changed.
import path from "node:path";
import { onPath } from "../exec.js";
import { agentFor } from "../agents/index.js";
import { isSandboxed } from "../sandbox/names.js";
import { DEFAULT_IMAGE, serviceImageRemedy } from "../sandbox/image.js";
import { sandboxRuntimeChecks, buildImage } from "../sandbox/readiness.js";
import { serviceImages } from "../sandbox/container.js";
import { sandboxCredentialProblem } from "../agents/claude.js";
import { agentSpawnEnv } from "../dispatch/spawn.js";
import { inferredForgeEgressHosts } from "../dispatch/sandbox.js";
import { agentEnvAllow, buildAgentEnv } from "../agent-env.js";
import { TRACKERS } from "../trackers/index.js";
import { FORGES } from "../forges/index.js";
import { egressPolicy, egressRules, needsEgressProxy } from "../sandbox/egress.js";

/** @typedef {import('../types/doctor.js').Check} Check */

/**
 * The per-run sandbox preflight (only with a `sandbox` block): the runtime CLI on PATH and
 * reachable, the image present (fix: build the default recipe), every service image present
 * (fix: pull it — never done for you), and per sandboxed step an agent that supports the
 * sandbox, claude's credential var, a binary that resolves inside the image, and its services.
 * @param {import('../types/config.js').Config} cfg
 * @param {{run: import('../types/ingress.js').IngressRun, has?: (bin: string) => boolean, build?: (bin: string, args: string[], dockerfile: string) => { status: number|null }}} io
 * @returns {Promise<Check[]>}
 */
export async function sandboxChecks(cfg, { run, has = onPath, build = buildImage }) {
  if (!cfg.sandbox) return [];
  const image = cfg.sandbox.image || DEFAULT_IMAGE;
  // The egress proxy runs the built-in image, so an allowlist profile with a custom image needs both.
  const images = [image, ...(needsEgressProxy(cfg) ? [DEFAULT_IMAGE] : [])];
  const out = await sandboxRuntimeChecks({ type: cfg.sandbox.type, image }, { run, has, build, images });
  // The first two checks are the runtime's (binary, `info`); a ✗ there stops the preflight.
  if (out.slice(0, 2).some((c) => !c.ok)) return out;
  const bin = process.env[cfg.sandbox.type.toUpperCase()] || cfg.sandbox.type;
  for (const img of serviceImages(cfg)) {
    if (images.includes(img)) continue;
    const r = await run(bin, ["image", "inspect", img], { timeoutMs: 30_000 }).catch((e) => ({ code: 1, stdout: "", stderr: e.message }));
    out.push({ ok: r.code === 0, label: `sandbox service image present: ${img}`, note: r.code === 0 ? "" : "missing", fix: { manual: serviceImageRemedy(cfg.sandbox.type, img) } });
  }
  for (const s of cfg.pipeline ?? []) {
    if (s.manual || !isSandboxed(cfg, s)) continue;
    if (s.services?.length) out.push({ ok: true, info: true, label: `step "${s.id}" services: ${s.services.join(", ")}` });
    const agent = agentFor(cfg, s);
    const name = agent.describe().name;
    if (!agent.sandbox) {
      out.push({ ok: false, label: `step "${s.id}" (${name}) can run sandboxed`, note: `${name} does not support the sandbox yet — its runs are refused`, fix: { manual: `set "sandbox": false on step "${s.id}" to run it on the host, or use the claude agent` } });
      continue;
    }
    if (name === "claude") {
      const problem = sandboxCredentialProblem(agentSpawnEnv({ cfg, agent, agentEnv: agent.env?.({ cfg, step: s }), env: s.env }));
      out.push({ ok: !problem, label: `step "${s.id}" has a claude credential for the sandbox`, note: problem ? "no CLAUDE_CODE_OAUTH_TOKEN / ANTHROPIC_API_KEY / …" : "", fix: { manual: problem ?? "" } });
    }
    const stepBin = s.bin || agent.defaults.bin || cfg.claudeBin;
    if (path.isAbsolute(stepBin)) {
      out.push({ ok: true, warn: true, label: `step "${s.id}" agent binary is a host path: ${stepBin}`, note: "a sandboxed run resolves it inside the image — likely exit 127; use a name on the image's PATH" });
    }
  }
  return out;
}
/** Lockfiles at a repo root → the registry preset its agents likely need. */
const LOCKFILE_PRESETS = /** @type {[RegExp, string][]} */ ([
  [/^(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml)$/, "@npm"],
  [/^yarn\.lock$/, "@yarn"],
  [/^(poetry\.lock|requirements.*\.txt|uv\.lock|pyproject\.toml)$/, "@pypi"],
  [/^Cargo\.lock$/, "@crates"],
  [/^go\.sum$/, "@go"],
  [/^Gemfile\.lock$/, "@rubygems"],
  [/^(pom\.xml|build\.gradle.*)$/, "@maven"],
]);
/** @param {string|undefined} url */
function isLoopbackUrl(url) {
  try {
    const h = new URL(String(url)).hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
    return h === "localhost" || h.endsWith(".localhost") || /^127\./.test(h) || h === "::1";
  } catch {
    return false;
  }
}
/**
 * Egress lints for a sandboxed profile (#473): ⚠ an `open` mode (profile or step), ⚠ a loopback
 * ANTHROPIC_BASE_URL a container can't reach, ℹ a registry preset a repo-root lockfile suggests
 * (when a sandboxed allowlist step lacks it), and ℹ each sandboxed step's effective policy.
 * Pure given `files` (the repo root listing) and `env` (the receiver env agents draw from).
 * @param {import('../types/config.js').Config} cfg
 * @param {{files?: string[], env?: Record<string, string|undefined>, origins?: string[]}} [io]  `origins`: the repos' origin URLs (a profile with no forge block infers its forge hosts from them, as dispatch does)
 * @returns {{ level: 'info'|'warn', label: string, note?: string }[]} */
export function egressLints(cfg, { files = [], env = process.env, origins = [] } = {}) {
  if (!cfg.sandbox) return [];
  /** @type {{ level: 'info'|'warn', label: string, note?: string }[]} */
  const out = [];
  const exfil = "sandboxed runs can reach any host — an injected agent can exfiltrate the worktree and its env";
  if (cfg.sandbox.egress?.mode === "open") out.push({ level: "warn", label: `sandbox egress mode is "open"`, note: exfil });
  const steps = (cfg.pipeline ?? []).filter((s) => !s.manual && isSandboxed(cfg, s));
  for (const s of steps) if (s.egress?.mode === "open") out.push({ level: "warn", label: `step "${s.id}" egress mode is "open"`, note: exfil });

  const tracker = TRACKERS[cfg.provider]?.agentEnv ?? [];
  const forge = cfg.forge ? (FORGES[cfg.forge.type]?.agentEnv ?? []) : [];
  /** @type {Map<string, string[]>} */
  const loopback = new Map();
  for (const s of steps) {
    const agent = agentFor(cfg, s);
    const allow = agentEnvAllow({ agent: agent.envPassthrough, tracker, forge, operator: cfg.agentEnvPassthrough });
    const spawnEnv = buildAgentEnv({ source: env, allow, layers: [agent.env?.({ cfg, step: s }), s.env] });
    const base = spawnEnv.ANTHROPIC_BASE_URL;
    if (agent.describe().name === "claude" && base && isLoopbackUrl(base)) loopback.set(base, [...(loopback.get(base) ?? []), s.id]);
    const policy = egressPolicy(cfg, s);
    if (policy.mode !== "allowlist") {
      if (policy.mode === "none") out.push({ level: "info", label: `step "${s.id}" egress: none`, note: "no network at all" });
      continue;
    }
    try {
      const rules = egressRules({
        agentHosts: agent.egressHosts?.(spawnEnv, { step: s }) ?? [],
        trackerHosts: TRACKERS[cfg.provider]?.egressHosts(cfg.providerConfig) ?? [],
        forgeHosts: cfg.forge ? (FORGES[cfg.forge.type]?.egressHosts(cfg.forge) ?? []) : origins.flatMap(inferredForgeEgressHosts),
        allow: policy.allow,
        deny: policy.deny,
      });
      out.push({ level: "info", label: `step "${s.id}" egress allowlist`, note: `${rules.join(", ")} + the repo's origin host` });
    } catch (e) {
      out.push({ level: "warn", label: `step "${s.id}" egress allowlist`, note: e.message });
    }
  }
  for (const [url, ids] of loopback) {
    out.push({ level: "warn", label: `ANTHROPIC_BASE_URL is loopback (steps: ${ids.join(", ")})`, note: `the sandbox cannot reach ${url}; use a host-reachable address (host.docker.internal / host.containers.internal) and allow it` });
  }
  const allowSteps = steps.filter((s) => egressPolicy(cfg, s).mode === "allowlist");
  /** @type {Map<string, string[]>} */
  const hints = new Map();
  for (const f of files) {
    const preset = LOCKFILE_PRESETS.find(([re]) => re.test(f))?.[1];
    if (preset && allowSteps.some((s) => !egressPolicy(cfg, s).allow.includes(preset))) hints.set(preset, [...(hints.get(preset) ?? []), f]);
  }
  for (const [preset, found] of hints) {
    out.push({ level: "info", label: `egress: ${found.join(", ")} found — registries are not allowed by default`, note: `add "${preset}" to sandbox.egress.allow (or a step's egress.allow) if agents install packages` });
  }
  return out;
}
