// Doctor checks for harness/agent binaries, remote harnesses, and LAN/OpenCode baseURL
// lints. See also harness-slots.js (slots, reserve, hermes, per-step agent lints). Split
// out of src/commands/doctor.js (#907) — a pure move, no check changed.
import fs from "node:fs";
import net from "node:net";
import { agentFor } from "../agents/index.js";
import { DEFAULT_AGENT } from "../shared/agent-names.js";
import { isSandboxed } from "../sandbox/names.js";
import { egressPolicy, parseRule } from "../sandbox/egress.js";
import { isPrivateAddress } from "../sandbox/egress-proxy.mjs";
import { harnessesOf, resolveHarness } from "../dispatch/harness.js";
import { remoteProbeArgv, shQuote } from "../dispatch/executor-ssh.js";
import { trackerCaps } from "../trackers/caps.js";
import { isAppAuth } from "../github/auth.js";

/** @typedef {import('../types/doctor.js').Check} Check */
/** @typedef {import('../types/doctor.js').Finding} Finding */

/** The distinct agent binaries the pipeline spawns ON THE HOST, resolved exactly like dispatch
 * (`step.bin || agent.defaults.bin || cfg.claudeBin`) for every non-manual step, each with
 * its agent and the step ids that use it — doctor checks each is on PATH. A sandboxed step's
 * binary resolves inside the image instead (sandboxChecks). Pure.
 * @param {Pick<import('../types/config.js').Config, 'claudeBin'|'agent'|'pipeline'|'sandbox'|'harnesses'>} cfg
 * @returns {{ bin: string, agent: string, steps: string[] }[]} */
export function agentBinChecks(cfg) {
  /** @type {Map<string, { bin: string, agent: string, steps: string[] }>} */
  const byKey = new Map();
  for (const s of cfg.pipeline ?? []) {
    if (s.manual || isSandboxed(cfg, s)) continue;
    // A step routed only through remote harness(es) resolves its binary on the WORKER, not the
    // host — checked instead by remoteHarnessChecks. A step mixing a local harness still needs
    // the host check (it can still land there).
    const names = harnessesOf(s);
    if (names.length && names.every((n) => cfg.harnesses?.[n]?.remote)) continue;
    const agent = agentFor(cfg, s);
    const bin = s.bin || agent.defaults.bin || cfg.claudeBin;
    const name = agent.describe().name;
    const key = `${name}\0${bin}`;
    const group = byKey.get(key) ?? { bin, agent: name, steps: [] };
    group.steps.push(s.id);
    byKey.set(key, group);
  }
  return [...byKey.values()];
}
/** Named harness binaries doctor must check on the host (#632): every `harnesses.<name>` with
 * its own `bin`, or whose `agent` differs from the profile's, resolved exactly like dispatch
 * (`h.bin || agent.defaults.bin || cfg.claudeBin`) — a harness that only inherits the profile's
 * agent/bin is already covered by agentBinChecks. A harness only routed through sandboxed steps
 * resolves its binary inside the image instead (like agentBinChecks skips those steps), so it's
 * excluded unless at least one non-manual, unsandboxed step also routes through it. A remote
 * (`h.remote`) harness's bin runs on the worker, not the host — remoteHarnessChecks checks that. Pure.
 * @param {Pick<import('../types/config.js').Config, 'claudeBin'|'agent'|'harnesses'|'pipeline'|'sandbox'>} cfg
 * @returns {{ name: string, bin: string }[]} */
export function harnessBinChecks(cfg) {
  const hostRouted = new Set((cfg.pipeline ?? []).filter((s) => !s.manual && !isSandboxed(cfg, s)).flatMap(harnessesOf));
  /** @type {{ name: string, bin: string }[]} */
  const out = [];
  for (const [name, h] of Object.entries(cfg.harnesses ?? {})) {
    if (!hostRouted.has(name)) continue;
    if (h.remote) continue; // its bin runs on the worker — remoteHarnessChecks checks that instead
    if (!h.bin && (!h.agent || h.agent === (cfg.agent ?? DEFAULT_AGENT))) continue;
    const agent = agentFor(cfg, { agent: h.agent });
    out.push({ name, bin: h.bin || agent.defaults.bin || cfg.claudeBin });
  }
  return out;
}
/** Timeout for one ssh probe to a remote harness's worker (#691) — network, so more generous than
 * a local check, but short enough that an unreachable worker doesn't stall the rest of `doctor`. */
const REMOTE_PROBE_TIMEOUT_MS = 10_000;
/** The worker-side credential probe (#691): echoes only WHICH source was found (never a value) —
 * an env var, the credentials file, or `apiKeyHelper` in settings.json — exit 1 when none is. */
const REMOTE_CREDENTIAL_PROBE = [
  "for v in ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN; do",
  '  eval "val=\\$$v"',
  '  if [ -n "$val" ]; then echo "env:$v"; exit 0; fi',
  "done",
  '[ -s "$HOME/.claude/.credentials.json" ] && { echo "file:~/.claude/.credentials.json"; exit 0; }',
  'grep -q apiKeyHelper "$HOME/.claude/settings.json" 2>/dev/null && { echo "apiKeyHelper:~/.claude/settings.json"; exit 0; }',
  "exit 1",
].join("\n");
/** doctor's preflight for every `harnesses.<name>.remote` (#691): reachability, git, the agent
 * bin (+ its version), a writable `workDir`, and (warn-only, no tokens spent) whether a
 * credential source is visible on the worker. Each probe runs through `io.run("ssh", …)` with
 * the SAME argv the ssh executor itself would build (`remoteProbeArgv`) — never a copy of the
 * ssh command. An unreachable worker reports one ✗ and skips the rest of that harness's probes,
 * rather than cascading failures from a host that was never going to answer.
 * @param {Pick<import('../types/config.js').Config, 'harnesses'|'agent'>} cfg
 * @param {{run: import('../types/ingress.js').IngressRun}} io
 * @returns {Promise<Check[]>} */
export async function remoteHarnessChecks(cfg, { run }) {
  /** @type {Check[]} */
  const out = [];
  for (const [name, h] of Object.entries(cfg.harnesses ?? {})) {
    if (!h.remote) continue;
    const remote = h.remote;
    const label = (/** @type {string} */ what) => `remote harness "${name}" ${what}`;
    /** @param {string} script */
    const probe = (script) =>
      run("ssh", remoteProbeArgv(remote, script), { timeoutMs: REMOTE_PROBE_TIMEOUT_MS }).catch((e) => ({ code: 1, stdout: "", stderr: e.message }));

    const reach = await probe("true");
    if (reach.code !== 0) {
      const firstLine = (reach.stderr || reach.stdout || "").trim().split("\n")[0] || `ssh exited ${reach.code}`;
      out.push({
        ok: false,
        label: label("is reachable"),
        note: firstLine,
        fix: { manual: `check ssh access to ${remote.host} (e.g. ssh-copy-id${remote.port ? ` -p ${remote.port}` : ""} ${remote.user ? `${remote.user}@` : ""}${remote.host}), host/user/port/identityFile in the config, or run ssh -v yourself` },
      });
      continue; // the rest would just be the same unreachable host failing again
    }
    out.push({ ok: true, label: label("is reachable") });

    const git = await probe("command -v git");
    out.push({ ok: git.code === 0, label: label("has git"), note: git.code === 0 ? "" : "not found on the worker", fix: { manual: "install git on the worker" } });

    // The harness's own resolved agent (#739) — its default bin, not a hard-coded "claude".
    const agent = agentFor(cfg, { agent: h.agent });
    const agentName = agent.describe().name;
    const bin = remote.bin || agent.defaults.bin || DEFAULT_AGENT;
    const binCheck = await probe(`command -v ${shQuote(bin)}`);
    if (binCheck.code !== 0) {
      const fix = agentName === "opencode"
        ? `install opencode on the worker — see https://opencode.ai — or set harnesses.${name}.remote.bin to its path there`
        : agentName === "pi"
          ? `install pi on the worker (npm i -g @earendil-works/pi-coding-agent) — or set harnesses.${name}.remote.bin to its path there`
          : `install ${bin} on the worker, or set harnesses.${name}.remote.bin to its path there`;
      out.push({ ok: false, label: label(`has agent bin ${JSON.stringify(bin)}`), note: "not found on the worker", fix: { manual: fix } });
    } else {
      const ver = await probe(`${shQuote(bin)} --version`);
      out.push({ ok: true, label: label(`has agent bin ${JSON.stringify(bin)}`), note: (ver.stdout || "").trim().split("\n")[0] });
    }

    const wd = await probe(`mkdir -p ${shQuote(remote.workDir)} && test -w ${shQuote(remote.workDir)}`);
    out.push({ ok: wd.code === 0, label: label(`workDir writable: ${remote.workDir}`), note: wd.code === 0 ? "" : "could not create it or it isn't writable", fix: { manual: `make ${remote.workDir} on the worker writable by ${remote.user || "the ssh user"}` } });

    // The credential probe is claude-specific (ANTHROPIC_*/~/.claude) — an opencode harness's
    // endpoint and credentials are the worker's own OpenCode config's business, not doctor's.
    if (agentName !== "claude") continue;
    const cred = await probe(REMOTE_CREDENTIAL_PROBE);
    if (cred.code === 0) out.push({ ok: true, label: label("has agent credentials"), note: (cred.stdout || "").trim() });
    else {
      out.push({
        ok: true,
        warn: true,
        label: label("has agent credentials"),
        note: "no ANTHROPIC_API_KEY/ANTHROPIC_AUTH_TOKEN/CLAUDE_CODE_OAUTH_TOKEN, no ~/.claude/.credentials.json, no apiKeyHelper — Bedrock/Vertex and other setups are also possible",
        fix: { manual: `log claude in on the worker, or set an API key there with a spend cap` },
      });
    }
  }
  return out;
}
/** Trust-model lint for remote (ssh) harnesses under a NON-LOCAL tracker (#829): the worker
 * runs ticket text with its own model credentials, and the fail-closed assignee scope is the
 * only gate between a stranger's ticket and code execution on the worker. Pure — config only,
 * no ssh probes, no network:
 *  - `tracker.assigneeFilter: false` ⇒ FAIL: any ticket on the tracker runs on the worker;
 *  - App auth without `tracker.assigneeLogin` ⇒ FAIL: no identity is resolvable from the
 *    config — the fail-closed scope refuses everything, so the pipeline never runs;
 *  - otherwise one WARN naming the remote harness(es) and the identity that is the only gate;
 *  - plus one WARN per step whose harness list is remote-only (no non-remote fallback; no
 *    isolation on the worker; the agent runs as the worker's ssh user).
 * `[]` for the local tracker or a config without remote harnesses.
 * @param {Pick<import('../types/config.js').Config, 'provider'|'providerConfig'|'harnesses'|'pipeline'>} cfg
 * @returns {Finding[]} */
export function remoteTrustLints(cfg) {
  if (!trackerCaps(cfg.provider).needsToken) return [];
  const pc = cfg.providerConfig ?? {};
  /** @type {{ name: string, user?: string, host: string }[]} */
  const remotes = [];
  for (const [name, h] of Object.entries(cfg.harnesses ?? {})) {
    if (h.remote) remotes.push({ name, user: h.remote.user, host: h.remote.host });
  }
  if (!remotes.length) return [];
  const who = remotes.map((r) => `"${r.name}"`).join(", ");
  /** @type {Finding[]} */
  const out = [];
  const assigneeLogin = typeof pc.assigneeLogin === "string" && pc.assigneeLogin ? pc.assigneeLogin : null;
  if (pc.assigneeFilter === false) {
    out.push({
      level: "fail",
      label: `remote harness ${who} under a ${cfg.provider} tracker — assignee filter is OFF`,
      note: "ANY ticket on the tracker runs on the worker with the worker's own model credentials",
      fix: { manual: 'set "assigneeFilter": true in the config (or remove it — true is the default)' },
    });
  } else if (!assigneeLogin && isAppAuth(pc)) {
    out.push({
      level: "fail",
      label: `remote harness ${who} — no assignee identity resolvable from the config`,
      note: "App auth without tracker.assigneeLogin: the fail-closed scope has no identity to match, so EVERY ticket is refused and the pipeline never runs",
      fix: { manual: 'set "assigneeLogin" in the config to the account tickets get assigned to' },
    });
  } else {
    const gate = assigneeLogin ? `tickets assigned to ${JSON.stringify(assigneeLogin)}` : "tickets assigned to the tracker token's own login (looked up at runtime)";
    out.push({
      level: "warn",
      label: `remote harness ${who}: ticket text runs on the worker`,
      note: `the worker executes ticket text with its own model credentials and no isolation — ${gate} is the only gate on a public tracker (assignee scope)`,
    });
  }
  const remoteNames = new Set(remotes.map((r) => r.name));
  for (const s of cfg.pipeline ?? []) {
    if (s.manual) continue;
    const names = harnessesOf(s);
    if (!names.length || !names.every((n) => remoteNames.has(n))) continue;
    // The ssh user of THIS step's harness(es) only — not of every remote harness in the config.
    const user = names
      .map((n) => {
        const r = remotes.find((x) => x.name === n);
        return r?.user || `the ssh default user for ${r?.host ?? n}`;
      })
      .join("/");
    out.push({
      level: "warn",
      label: `step "${s.id}" runs only on remote harness ${names.map((n) => `"${n}"`).join(", ")}`,
      note: `no non-remote fallback and no isolation — the agent runs on the worker as ${user}, executing ticket text with its own credentials`,
    });
  }
  return out;
}
/** The host/port a URL's hostname names, lower-cased and bracket-stripped (IPv6); undefined
 * for an unparseable URL. Port defaults 80 (http) / 443 (https) when the URL names none.
 * @param {string|undefined} url @returns {{host: string, port: number}|undefined} */
function hostPort(url) {
  try {
    const u = new URL(String(url));
    if (!u.hostname) return undefined;
    const host = u.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
    const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
    return { host, port };
  } catch {
    return undefined;
  }
}
/** @param {string} ip */
const isLoopbackIp = (ip) => (net.isIPv4(ip) ? ip.startsWith("127.") : ip === "::1" || ip === "0:0:0:0:0:0:0:1");
/** Whether `host` is loopback, some other private address, or unclassifiable without DNS
 * (not an IP literal and not "localhost" — doctor never resolves a name). Pure.
 * @param {string} host @returns {'loopback'|'private'|undefined} */
function classifyHost(host) {
  if (host === "localhost" || host.endsWith(".localhost")) return "loopback";
  if (!net.isIP(host)) return undefined;
  if (isLoopbackIp(host)) return "loopback";
  return isPrivateAddress(host) ? "private" : undefined;
}
/** Whether an `allow` list already carries a `host:port!private` rule for this exact host/port
 * (never a wildcard — a sandboxed LAN endpoint is pinned to one address). `@preset` entries are
 * never host:port rules, so they're skipped rather than passed to parseRule. Pure.
 * @param {string[]} allow @param {string} host @param {number} port @returns {boolean} */
function allowsPrivateRule(allow, host, port) {
  return allow.some((entry) => {
    if (entry.startsWith("@")) return false;
    try {
      const r = parseRule(entry);
      return r.allowPrivate && !r.wildcard && r.host === host && r.port === port;
    } catch {
      return false;
    }
  });
}
/**
 * LAN model endpoints behind the sandbox (#632): a harness's or a step's own
 * `env.ANTHROPIC_BASE_URL` naming a loopback address can never reach the host from inside the
 * container ("localhost" there is the container itself); naming any other private address
 * (RFC1918, link-local, ULA, …) needs an explicit `host:port!private` rule in the effective
 * egress allowlist, or the proxy refuses it. A hostname DNS would be needed to classify is
 * skipped. Only harnesses/steps a sandboxed step actually uses are checked; `[]` without
 * `cfg.harnesses` (doctor stays silent on a profile that doesn't use them) or `cfg.sandbox`.
 * Pure (config only).
 * @param {import('../types/config.js').Config} cfg
 * @returns {{ level: 'warn', label: string, note: string }[]} */
export function harnessLanLints(cfg) {
  if (!cfg.harnesses || !cfg.sandbox) return [];
  /** @type {{ level: 'warn', label: string, note: string }[]} */
  const out = [];
  const steps = (cfg.pipeline ?? []).filter((s) => !s.manual && isSandboxed(cfg, s));
  /** @param {string} label @param {string|undefined} url @param {{host: string, port: number}} hp */
  const loopback = (label, url, hp) =>
    out.push({ level: "warn", label: `${label}: ANTHROPIC_BASE_URL ${url} is loopback`, note: `inside the sandbox "${hp.host}" is the container itself, not this host — use the host's LAN IP (and allow it with !private)` });
  /** @param {string} label @param {string|undefined} url @param {{host: string, port: number}} hp */
  const private_ = (label, url, hp) => {
    const host = hp.host.includes(":") ? `[${hp.host}]` : hp.host;
    out.push({ level: "warn", label: `${label}: ANTHROPIC_BASE_URL ${url} is a private address`, note: `sandboxed runs need "${host}:${hp.port}!private" in sandbox.egress.allow` });
  };

  for (const [name, h] of Object.entries(cfg.harnesses)) {
    const url = h.env?.ANTHROPIC_BASE_URL;
    const hp = hostPort(url);
    if (!hp) continue;
    const kind = classifyHost(hp.host);
    if (!kind) continue;
    const routed = steps.filter((s) => harnessesOf(s).includes(name) && !s.env?.ANTHROPIC_BASE_URL);
    if (!routed.length) continue;
    if (kind === "loopback") loopback(`harness "${name}"`, url, hp);
    else {
      for (const s of routed) {
        const policy = egressPolicy(cfg, s);
        if (policy.mode === "allowlist" && !allowsPrivateRule(policy.allow, hp.host, hp.port)) {
          private_(`harness "${name}"`, url, hp);
          break;
        }
      }
    }
  }
  // A step's own loopback ANTHROPIC_BASE_URL is already flagged by egressLints — only the
  // private-address case (no equivalent there) is this function's to report for steps.
  for (const s of steps) {
    const url = s.env?.ANTHROPIC_BASE_URL;
    const hp = hostPort(url);
    if (!hp) continue;
    if (classifyHost(hp.host) !== "private") continue;
    const policy = egressPolicy(cfg, s);
    if (policy.mode === "allowlist" && !allowsPrivateRule(policy.allow, hp.host, hp.port)) private_(`step "${s.id}"`, url, hp);
  }
  return out;
}
/** Read + JSON-parse an opencodeConfig; `{error}` (never throws) on an unreadable or invalid
 * file, else `{parsed}` (JSON.parse's own return type). Shared by opencodeConfigLints and
 * opencodeEffortLints.
 * @param {string} configPath @param {(path: string) => string} read */
function readOpencodeJson(configPath, read) {
  /** @type {string} */
  let raw;
  try {
    raw = read(configPath);
  } catch (e) {
    return { parsed: undefined, error: `unreadable: ${e.message}` };
  }
  try {
    return { parsed: JSON.parse(raw), error: undefined };
  } catch (e) {
    return { parsed: undefined, error: `invalid JSON: ${e.message}` };
  }
}
/**
 * OpenCode provider baseURL lints (#647), parallel to harnessLanLints: for each sandboxed,
 * non-manual step and each harness it routes through, the effective `opencodeConfig` (the
 * step's own, else the harness's) is read and parsed, and each `provider.*.options.baseURL`
 * gets the same loopback / private-without-`!private` warnings as a harness's/step's
 * `ANTHROPIC_BASE_URL`. An unreadable or invalid file warns with the error instead of throwing.
 * `[]` without `cfg.sandbox`. Pure given `read`.
 * @param {import('../types/config.js').Config} cfg
 * @param {{read?: (path: string) => string}} [io]
 * @returns {{ level: 'warn', label: string, note: string }[]} */
export function opencodeConfigLints(cfg, { read = (p) => fs.readFileSync(p, "utf8") } = {}) {
  if (!cfg.sandbox) return [];
  /** @type {{ level: 'warn', label: string, note: string }[]} */
  const out = [];
  const steps = (cfg.pipeline ?? []).filter((s) => !s.manual && isSandboxed(cfg, s));
  /** @type {Set<string>} one check per distinct (step, harness, path) */
  const seen = new Set();
  for (const s of steps) {
    const names = harnessesOf(s).length ? harnessesOf(s) : [undefined];
    for (const name of names) {
      const configPath = s.opencodeConfig ?? (name ? cfg.harnesses?.[name]?.opencodeConfig : undefined);
      if (!configPath) continue;
      const key = `${s.id}\0${name ?? ""}\0${configPath}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const label = `opencodeConfig ${configPath}`;
      const { parsed, error } = readOpencodeJson(configPath, read);
      if (error) {
        out.push({ level: "warn", label, note: error });
        continue;
      }
      const providers = parsed && typeof parsed === "object" ? parsed.provider : undefined;
      if (!providers || typeof providers !== "object") continue;
      const policy = egressPolicy(cfg, s);
      for (const [id, p] of Object.entries(providers)) {
        const url = /** @type {any} */ (p)?.options?.baseURL;
        const hp = hostPort(url);
        if (!hp) continue;
        const kind = classifyHost(hp.host);
        if (!kind) continue;
        const pLabel = `${label}: provider ${JSON.stringify(id)} baseURL ${url}`;
        if (kind === "loopback") {
          out.push({ level: "warn", label: pLabel, note: `inside the sandbox "${hp.host}" is the container itself, not this host — use the host's LAN IP (and allow it with !private)` });
        } else if (policy.mode === "allowlist" && !allowsPrivateRule(policy.allow, hp.host, hp.port)) {
          const host = hp.host.includes(":") ? `[${hp.host}]` : hp.host;
          out.push({ level: "warn", label: pLabel, note: `sandboxed runs need "${host}:${hp.port}!private" in sandbox.egress.allow` });
        }
      }
    }
  }
  return out;
}
/**
 * OpenCode effort lints (#731): a sandboxed, non-manual opencode step's `effort` only reaches
 * the model when the step's effective `opencodeConfig` declares a matching `variants` entry on
 * that model — OpenCode maps `--variant <effort>` through
 * `provider.<id>.models.<model>.variants[effort]`, and with no entry it has nothing to resolve.
 * For each (model, effort) pair the step's base/`lite`/each `escalate` tier could produce, when
 * the model is declared in the config and lacks that variant (or it's `disabled: true`), emit
 * one info line. Silently skipped: a model not declared in the config (built-in catalogs may
 * define variants OpenCode already knows), a non-opencode step, a pair missing a model or
 * effort, or a config that's unreadable/invalid (`opencodeConfigLints` already warns about
 * that). `[]` without `cfg.sandbox`. Pure given `read`.
 * @param {import('../types/config.js').Config} cfg
 * @param {{read?: (path: string) => string}} [io]
 * @returns {{ level: 'info', label: string, note: string }[]} */
export function opencodeEffortLints(cfg, { read = (p) => fs.readFileSync(p, "utf8") } = {}) {
  if (!cfg.sandbox) return [];
  /** @type {{ level: 'info', label: string, note: string }[]} */
  const out = [];
  const steps = (cfg.pipeline ?? []).filter((s) => !s.manual && isSandboxed(cfg, s));
  /** @type {Set<string>} one line per distinct (step, harness, model, effort) */
  const seen = new Set();
  for (const s of steps) {
    const names = harnessesOf(s).length ? harnessesOf(s) : [undefined];
    for (const name of names) {
      const { step: eff } = resolveHarness(cfg, s, name);
      if ((eff.agent ?? cfg.agent) !== "opencode" || !eff.opencodeConfig) continue;
      /** @type {{model?: string, effort?: string}[]} */
      const pairs = [{ model: eff.model, effort: eff.effort }];
      if (eff.lite) pairs.push({ model: eff.lite.model ?? eff.model, effort: eff.lite.effort ?? eff.effort });
      for (const esc of Object.values(eff.escalate ?? {})) pairs.push({ model: esc.model ?? eff.model, effort: esc.effort ?? eff.effort });
      if (!pairs.some((p) => p.model && p.effort)) continue;

      const { parsed, error } = readOpencodeJson(eff.opencodeConfig, read);
      if (error) continue;
      const providers = parsed && typeof parsed === "object" ? parsed.provider : undefined;
      if (!providers || typeof providers !== "object") continue;

      for (const { model, effort } of pairs) {
        if (!model || !effort || !model.includes("/")) continue;
        const key = `${s.id}\0${name ?? ""}\0${model}\0${effort}`;
        if (seen.has(key)) continue;
        const idx = model.indexOf("/");
        const providerId = model.slice(0, idx);
        const modelId = model.slice(idx + 1);
        const modelCfg = providers[providerId]?.models?.[modelId];
        if (!modelCfg) continue;
        const variant = modelCfg.variants?.[effort];
        if (variant && !variant.disabled) continue;
        seen.add(key);
        const label = `step ${JSON.stringify(s.id)}${name ? ` on ${JSON.stringify(name)}` : ""}: effort ${JSON.stringify(effort)}`;
        out.push({ level: "info", label, note: `opencodeConfig ${eff.opencodeConfig} declares no ${JSON.stringify(effort)} variant for ${model} — OpenCode will not send a reasoning effort` });
      }
    }
  }
  return out;
}
