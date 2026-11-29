// Doctor checks for harness slot/reserve capacity, per-step agent lints, and hermes's isolated-
// home credentials. Split out of src/commands/doctor.js (#907) — a pure move, no check changed.
import path from "node:path";
import { agentFor } from "../agents/index.js";
import { hermesProviderInfo } from "../agents/hermes-home.js";
import { harnessesOf } from "../dispatch/harness.js";
import { exclusiveHarnesses } from "../engine/harnessing.js";

/** @typedef {import('../types/doctor.js').Finding} Finding */

/**
 * Per-harness slots (#632): an ℹ line per harness naming its `maxConcurrent` ("N slot(s)" or
 * "unbounded"), plus a ⚠ when every harness a step's `harness` list names has an explicit cap
 * and their caps sum to 0 — the step can never run. With `overrides` (overrides.json), an
 * overridden harness shows "N slots (override; config M)" and a global pause/max override gets an
 * ℹ line; a harness entry not in the config is flagged as dropped-on-boot. `[]` only with neither
 * `cfg.harnesses` nor a global override. Pure.
 * @param {Pick<import('../types/config.js').Config, 'harnesses'|'pipeline'|'maxConcurrent'>} cfg
 * @param {import('../types/config.js').Overrides} [overrides]
 * @returns {{ level: 'info'|'warn', label: string, note: string }[]} */
export function harnessSlotLints(cfg, overrides = {}) {
  /** @type {{ level: 'info'|'warn', label: string, note: string }[]} */
  const out = [];
  for (const [name, h] of Object.entries(cfg.harnesses ?? {})) {
    const config = h.maxConcurrent == null ? null : h.maxConcurrent;
    const ov = overrides.harnesses?.[name];
    const note = ov !== undefined ? `${ov} slots (override; config ${config == null ? "unbounded" : config})` : config == null ? "unbounded" : `${config} slot(s)`;
    out.push({ level: "info", label: `harness "${name}"`, note });
  }
  if (overrides.paused === true) out.push({ level: "info", label: "operator pause", note: "paused (override; unpause to clear)" });
  if (overrides.maxConcurrent !== undefined) out.push({ level: "info", label: "global maxConcurrent", note: `${overrides.maxConcurrent} (override; config ${cfg.maxConcurrent})` });
  if (cfg.harnesses) {
    for (const s of cfg.pipeline ?? []) {
      const names = harnessesOf(s);
      if (!names.length) continue;
      const caps = names.map((n) => (overrides.harnesses?.[n] !== undefined ? overrides.harnesses[n] : cfg.harnesses?.[n]?.maxConcurrent));
      if (caps.every((c) => c != null) && caps.reduce((a, b) => (a ?? 0) + (b ?? 0), 0) === 0) {
        out.push({ level: "warn", label: `step "${s.id}" harness slots`, note: `every harness it can use (${names.join(", ")}) is capped at 0 — this step can never run` });
      }
    }
  }
  for (const name of Object.keys(overrides.harnesses ?? {})) {
    if (!Object.hasOwn(cfg.harnesses ?? {}, name)) out.push({ level: "info", label: `override for harness "${name}"`, note: "not in the config — will be dropped on boot" });
  }
  // Reserve (#745): one ℹ line per exclusive harness naming its effective reserve, who it's kept
  // for, and the room a spilling step is left with; plus a no-effect note for a `reserve` set on
  // a non-exclusive or uncapped harness.
  const exclusive = exclusiveHarnesses(cfg);
  for (const [name, info] of Object.entries(exclusive)) {
    const owners = (cfg.pipeline ?? []).filter((s) => !s.manual && harnessesOf(s).length === 1 && harnessesOf(s)[0] === name).map((s) => s.id);
    const spillers = (cfg.pipeline ?? []).filter((s) => !s.manual && harnessesOf(s).length > 1 && harnessesOf(s).includes(name)).map((s) => s.id);
    const cap = overrides.harnesses?.[name] !== undefined ? overrides.harnesses[name] : cfg.harnesses?.[name]?.maxConcurrent;
    const room = cap == null ? "unbounded (no reserve effect)" : `at most ${Math.max(0, cap - info.reserve)}`;
    out.push({
      level: "info",
      label: `harness "${name}" reserve`,
      note: `${info.reserve} (${info.automatic ? "automatic" : "config"}), kept for ${owners.join(", ") || "its step"}${spillers.length ? `; ${spillers.join(", ")} may spill into ${room}` : ""}`,
    });
  }
  for (const [name, h] of Object.entries(cfg.harnesses ?? {})) {
    if (h.reserve == null) continue;
    if (!Object.hasOwn(exclusive, name)) out.push({ level: "info", label: `harness "${name}" reserve`, note: `reserve ${h.reserve} set but no step lists "${name}" as its only harness — no effect` });
    else if (h.maxConcurrent == null) out.push({ level: "info", label: `harness "${name}" reserve`, note: `reserve ${h.reserve} set but the harness is uncapped — no effect` });
  }
  return out;
}
/** Per-step agent lints that pass loadConfig yet weaken the pipeline. Pure (config only).
 * Today: a text-only agent (no structured stream — hermes) with `requireVerdict: false`
 * set explicitly, so a run that wrote no verdict file advances unchecked; and a step-level
 * `model` that a multi-harness list broadcasts to every harness lacking its own entry `model`.
 * @param {Pick<import('../types/config.js').Config, 'agent'|'pipeline'>} cfg
 * @returns {{ level: 'warn', label: string, note: string }[]} */
export function agentLints(cfg) {
  /** @type {{ level: 'warn', label: string, note: string }[]} */
  const out = [];
  for (const s of cfg.pipeline ?? []) {
    if (s.manual || s.requireVerdict !== false) continue;
    const d = agentFor(cfg, s).describe();
    if (d.stdout !== "text") continue;
    out.push({ level: "warn", label: `step "${s.id}" requires a verdict`, note: `${d.name} output is plain text — with requireVerdict:false a run that wrote no verdict file advances` });
  }
  for (const s of cfg.pipeline ?? []) {
    if (s.manual || !s.model || !Array.isArray(s.harness)) continue;
    const lacking = s.harness.filter((e) => typeof e === "string" || !e || e.model == null || e.model === "");
    if (lacking.length < 2) continue;
    out.push({ level: "warn", label: `step "${s.id}" model`, note: `model ${JSON.stringify(s.model)} is sent to every harness in its list (${harnessesOf(s).join(", ")}); set a model per entry ({ "name": …, "model": … }) or on each harness` });
  }
  return out;
}
/** Isolated hermes steps (the default) whose run would fail for want of credentials: the
 * source `config.yaml` an isolated home copies is missing, or the step's provider (step →
 * cfg.agentProvider → config.yaml `model.provider`) is not a local `providers:` entry.
 * Pure given `readFile` (returns the text, or null when missing); an undecidable provider
 * stays silent, like the run's own fail-open check.
 * @param {Pick<import('../types/config.js').Config, 'agent'|'pipeline'|'agentProvider'>} cfg
 * @param {{sourceHome: string, readFile: (file: string) => string|null}} io
 * @returns {{ level: 'warn', label: string, note: string }[]} */
export function hermesLints(cfg, { sourceHome, readFile }) {
  /** @type {{ level: 'warn', label: string, note: string }[]} */
  const out = [];
  const file = path.join(sourceHome, "config.yaml");
  /** @type {string|null|undefined} */
  let text;
  for (const s of cfg.pipeline ?? []) {
    if (s.manual || s.isolated === false || s.env?.HERMES_HOME || agentFor(cfg, s).describe().name !== "hermes") continue;
    if (text === undefined) text = readFile(file);
    const label = `step "${s.id}" isolated hermes home`;
    if (text === null) {
      out.push({ level: "warn", label, note: `${file} is missing — the run will fail; create it or set isolated:false` });
      continue;
    }
    const { effective, local } = hermesProviderInfo(text, s.provider ?? cfg.agentProvider);
    if (local === false) out.push({ level: "warn", label, note: `provider "${effective}" is not a local providers: entry in ${file} — an isolated run has no credentials; use a local provider or set isolated:false` });
  }
  return out;
}
/** A harness closed for quota (src/queue.js `cause:"quota"`) — expected, not a fault: an info line
 * per one, so `doctor` shows its reopen time unprompted. Pure.
 * @param {ReturnType<import('../heartbeat.js').readProfile>} profile
 * @returns {Finding[]} */
export function harnessQuotaLints(profile) {
  const harnesses = profile.up ? profile.heartbeat?.queue?.harnesses : undefined;
  if (!harnesses || typeof harnesses !== "object") return [];
  /** @type {Finding[]} */
  const out = [];
  for (const [name, h] of Object.entries(harnesses)) {
    if (!h || h.cause !== "quota") continue;
    const when = typeof h.until === "string" ? `back at ${String(h.until).slice(11, 16)}Z` : "until the window resets";
    out.push({ level: "info", label: `harness ${name} closed for quota`, note: `${when}${h.reason ? ` (${h.reason})` : ""}` });
  }
  return out;
}
