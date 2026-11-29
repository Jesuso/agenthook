// Doctor checks for the isolation report, agent env/policy lints, and git/credential helpers
// they share. Split out of src/commands/doctor.js (#907) — a pure move, no check changed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentFor } from "../agents/index.js";
import { isSandboxed } from "../sandbox/names.js";
import { DEFAULT_IMAGE } from "../sandbox/image.js";
import { claudePermissionArgs, claudePolicyArgs } from "../agents/claude.js";
import { agentEnvAllow, envNameMatches, looksSecret, strippedNames } from "../agent-env.js";
import { TRACKERS } from "../trackers/index.js";
import { trackerCaps } from "../trackers/caps.js";
import { FORGES } from "../forges/index.js";
import { RUN_TOKEN_STRIP } from "../github/run-token.js";
import { usesRunTokens } from "./github.js";

/** @typedef {import('../types/doctor.js').Fix} Fix */
/** @typedef {import('../types/doctor.js').Finding} Finding */
/** @typedef {import('../types/doctor.js').Spawner} Spawner */

/** First words of an `allow.commands` entry that run arbitrary code (interpreters, shells, build
 * tools, wrappers): allowing one makes the allowlist advisory. */
const CODE_RUNNERS = new Set(["node", "python", "python3", "sh", "bash", "zsh", "npx", "npm", "pnpm", "yarn", "bun", "deno", "make", "perl", "ruby", "env", "xargs", "eval", "docker"]);
/** Per-step `allow`/`deny` policy lints (#475). Pure (config only). ✗ a policy the step's agent
 * can't enforce (its runs are refused); ⚠ an allowed command that runs arbitrary code, an allow
 * policy outside the sandbox, an implement/worktree step whose allowlist lacks git (or gh with a
 * forge) the prompt asks for; ℹ the effective claude permission tail (claudePermissionArgs).
 * @param {Pick<import('../types/config.js').Config, 'agent'|'pipeline'|'sandbox'|'forge'|'fullAuto'>} cfg
 * @returns {{ level: 'fail'|'warn'|'info', label: string, note: string }[]} */
export function policyLints(cfg) {
  /** @type {{ level: 'fail'|'warn'|'info', label: string, note: string }[]} */
  const out = [];
  /** @param {import('../types/pipeline.js').Step} s */
  const rules = (s) => claudePermissionArgs({ fullAuto: cfg.fullAuto, allow: s.allow, deny: s.deny, cwd: "/<cwd>", verdictFile: "/<verdictFile>" }).join(" ");
  for (const s of cfg.pipeline ?? []) {
    if (s.manual || (!s.allow && !s.deny)) continue;
    const d = agentFor(cfg, s).describe();
    const unenforced = /** @type {const} */ (["allow", "deny"]).filter((k) => s[k] && !d.policy?.[k]);
    for (const k of unenforced) {
      out.push({ level: "fail", label: `step "${s.id}" ${k} policy`, note: `${d.name} cannot enforce it — runs of this step are refused; use agent "claude" or remove the policy` });
    }
    if (!s.allow) {
      if (!unenforced.length) out.push({ level: "info", label: `step "${s.id}" claude rules`, note: rules(s) });
      continue;
    }
    const label = `step "${s.id}" allow policy`;
    const cmds = s.allow.commands ?? [];
    for (const c of cmds) {
      if (CODE_RUNNERS.has(c) || CODE_RUNNERS.has(c.split(/\s+/)[0]) || c.startsWith("git -c")) {
        out.push({ level: "warn", label, note: `"${c}" lets the agent run arbitrary code — the allowlist is advisory for this step` });
      }
    }
    if (!isSandboxed(cfg, s)) {
      out.push({ level: "warn", label, note: "without a sandbox the allow policy is advisory against an injected agent (sh -c, absolute paths and interpreters bypass it); path limits are only structural inside the sandbox" });
    }
    if (s.createsWorktree || (s.kind ?? "implement") === "implement") {
      const covers = (/** @type {string} */ tool) => cmds.some((c) => c === tool || c.startsWith(`${tool} `));
      const missing = ["git", ...(cfg.forge ? ["gh"] : [])].filter((t) => !covers(t));
      for (const t of missing) out.push({ level: "warn", label, note: `allow.commands has no "${t}" entry — the prompt asks for it` });
    }
    if (!unenforced.length) out.push({ level: "info", label: `step "${s.id}" claude rules`, note: rules(s) });
  }
  return out;
}
/** The agent env allowlist's pattern sources for this profile (#470), each tagged for doctor's
 * lines: the tracker prompt's, the forge's, the operator's, and each agent the pipeline spawns.
 * @param {Pick<import('../types/config.js').Config, 'agent'|'pipeline'|'provider'|'forge'|'agentEnvPassthrough'>} cfg */
export function agentEnvSources(cfg) {
  const tracker = TRACKERS[cfg.provider]?.agentEnv ?? [];
  const forge = cfg.forge ? (FORGES[cfg.forge.type]?.agentEnv ?? []) : [];
  const operator = cfg.agentEnvPassthrough ?? [];
  /** @type {Map<string, {name: string, envPassthrough: string[], steps: import('../types/pipeline.js').Step[]}>} */
  const agents = new Map();
  const steps = (cfg.pipeline ?? []).filter((s) => !s.manual);
  for (const s of steps.length ? steps : [undefined]) {
    const a = agentFor(cfg, s);
    const name = a.describe().name;
    const g = agents.get(name) ?? { name, envPassthrough: a.envPassthrough ?? [], steps: [] };
    if (s) g.steps.push(s);
    agents.set(name, g);
  }
  /** The allowlist one agent's runs get. @param {string[]} agentPatterns */
  const allowFor = (agentPatterns) => agentEnvAllow({ agent: agentPatterns, tracker, forge, operator });
  return { tracker, forge, operator, agents: [...agents.values()], allowFor };
}
/** Agent env lints (#470), names only — never values. The migration view (receiver credentials
 * no longer passed), the credentials agents still get and why, a `"*"` passthrough, and the
 * variables a run likely needs but loses: Bedrock/Vertex for claude, provider keys for opencode
 * or a non-isolated hermes, a tracker token the prompt names under a different variable, git's
 * own settings. Pure given `env` (and the config file `tokenVar` reads).
 * @param {Pick<import('../types/config.js').Config, 'agent'|'pipeline'|'provider'|'forge'|'providerConfig'|'agentEnvPassthrough'|'configPath'|'githubRunToken'>} cfg
 * @param {{env?: Record<string, string|undefined>, platform?: string}} [io]
 * @returns {{ level: 'info'|'warn', label: string, note?: string, fix?: Fix }[]} */
export function agentEnvLints(cfg, { env = process.env, platform = process.platform } = {}) {
  /** @type {{ level: 'info'|'warn', label: string, note?: string, fix?: Fix }[]} */
  const out = [];
  const { tracker, forge, operator, agents, allowFor } = agentEnvSources(cfg);
  const set = Object.keys(env).filter((k) => env[k] !== undefined);
  const stripFor = (/** @type {string[]} */ agentPatterns) => strippedNames({ source: env, allow: allowFor(agentPatterns), platform });
  // A name stripped for every agent the pipeline spawns.
  const stripped = agents.map((a) => new Set(stripFor(a.envPassthrough))).reduce((acc, s2) => new Set([...acc].filter((n) => s2.has(n))));
  const passthroughFix = (/** @type {string[]} */ names) => ({ manual: `add ${names.join(", ")} to agentEnvPassthrough in the config (or set them in the step's env)` });

  if (operator.includes("*")) {
    const secrets = set.filter(looksSecret).sort();
    out.push({ level: "warn", label: `agent env: agentEnvPassthrough is "*"`, note: `agents inherit the receiver's whole environment${secrets.length ? `, including ${secrets.join(", ")}` : ""}`, fix: { manual: `list only the names agents need in agentEnvPassthrough` } });
  } else {
    // Run tokens replace the receiver's GitHub credentials: RUN_TOKEN_STRIP names that the
    // allowlist keeps are still never passed, for the same reason buildAgentEnv drops them.
    const runStrip = usesRunTokens(cfg) ? RUN_TOKEN_STRIP : [];
    const replaced = set.filter((k) => looksSecret(k) && !stripped.has(k) && envNameMatches(k, runStrip, platform)).sort();
    const gone = [...stripped].filter(looksSecret).sort();
    if (gone.length || replaced.length) out.push({ level: "info", label: "agent env: not passed to agents", note: [...gone, ...replaced.map((k) => `${k} (replaced by the per-run GitHub App token)`)].sort().join(", ") });
    /** @type {[string, readonly string[]][]} */
    const sources = [
      ["tracker prompt", tracker],
      [`forge (${cfg.forge?.type === "github" ? "gh" : cfg.forge?.type})`, forge],
      ...agents.map((a) => /** @type {[string, readonly string[]]} */ ([a.name, a.envPassthrough])),
      ["agentEnvPassthrough", operator],
    ];
    const kept = set
      .filter((k) => looksSecret(k) && !stripped.has(k) && !envNameMatches(k, runStrip, platform))
      .sort()
      .map((k) => `${k} (${sources.filter(([, p]) => envNameMatches(k, p, platform)).map(([src]) => src).join(", ") || "allowlist"})`);
    if (kept.length) out.push({ level: "info", label: "agent env: credentials agents still get", note: kept.join(", ") });
  }

  const truthy = (/** @type {string} */ k) => !!env[k] && env[k] !== "0" && env[k]?.toLowerCase() !== "false";
  const claude = agents.find((a) => a.name === "claude");
  if (claude) {
    const lost = new Set(stripFor(claude.envPassthrough));
    if (truthy("CLAUDE_CODE_USE_BEDROCK")) {
      const aws = [...lost].filter((n) => n.startsWith("AWS_"));
      if (aws.length) out.push({ level: "warn", label: "agent env: claude on Bedrock loses AWS credentials", note: `stripped: ${aws.join(", ")}`, fix: passthroughFix(["AWS_*"]) });
    }
    if (truthy("CLAUDE_CODE_USE_VERTEX")) {
      const gcp = ["GOOGLE_APPLICATION_CREDENTIALS", "CLOUD_ML_REGION", "GOOGLE_CLOUD_PROJECT"].filter((n) => lost.has(n));
      if (gcp.length) out.push({ level: "warn", label: "agent env: claude on Vertex loses its Google settings", note: `stripped: ${gcp.join(", ")}`, fix: passthroughFix(gcp) });
    }
  }
  for (const a of agents) {
    if (a.name !== "opencode" && !(a.name === "hermes" && a.steps.some((s) => s.isolated === false))) continue;
    const keys = stripFor(a.envPassthrough).filter((n) => /_API_KEY$/.test(n));
    if (keys.length) out.push({ level: "warn", label: `agent env: ${a.name} provider keys stripped`, note: `${a.name} may read provider keys from env: ${keys.join(", ")}; add the ones it uses to agentEnvPassthrough`, fix: passthroughFix(keys) });
  }

  const v = trackerCaps(cfg.provider).needsToken ? tokenVar(cfg.configPath) : null;
  for (const name of tracker) {
    if (v && v !== name && env[name] === undefined) {
      out.push({ level: "warn", label: `agent env: tracker token is \${${v}} but the prompt tells agents to use $${name}, which is unset`, note: "agents can't comment", fix: { manual: `also set ${name} in .env (or set it in each step's env: {"${name}": "\${${v}}"})` } });
    }
  }

  const git = [...stripped].filter((n) => n === "GIT_SSH_COMMAND" || n === "GIT_ASKPASS" || n.startsWith("GIT_CONFIG_"));
  if (git.length) out.push({ level: "warn", label: "agent env: git in the agent loses its settings", note: `git in the agent loses ${git.join(", ")}`, fix: passthroughFix(git) });
  return out;
}
/** The git `url.<base>.insteadof` rules that rewrite https://github.com/ to SSH ("force SSH"):
 * a run token's HTTPS push then goes out over SSH with the operator's key. `text` is the stdout of
 * `git config --global --get-regexp '^url\..*\.insteadof$'` (`url.<base>.insteadof <value>` per
 * line, key case-insensitive). Returns the matched keys. Pure.
 * @param {string} text @returns {string[]} */
export function parseForceSshRewrites(text) {
  /** @type {string[]} */
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    const m = /^url\.(.+)\.insteadof\s+(\S+)$/i.exec(line.trim());
    if (!m) continue;
    const [, base, value] = m;
    const v = value.toLowerCase();
    if (!(v === "https://github.com" || v.startsWith("https://github.com/"))) continue;
    if (base.toLowerCase().startsWith("git@github.com:") || base.toLowerCase().startsWith("ssh://")) out.push(`url.${base}.insteadof`);
  }
  return out;
}
/** The fullAuto:false migration line (CHANGELOG, doctor). */
const PINNED_MIGRATION = 'to let a non-fullAuto step edit files, allow it explicitly: "permissions": {"allow": ["Edit", "Bash(npm test)"]} in the repo\'s .claude/settings.json, or a step allow policy (docs/configuration.md)';
/** A `permissions.allow` rule that grants a whole tool: a bare tool name, or `<Tool>(*)` / `(**)` / `(//**)`. */
const BROAD_RULE = /^(Bash|Edit|Write|MultiEdit|NotebookEdit)(\((\*|\*\*|\/\/\*\*)\))?$/;
/** How many rules claudePolicyArgs emits for a policy (flags and the mode value left out). @param {string[]} args */
const ruleCount = (args) => args.filter((a) => !a.startsWith("--") && a !== "dontAsk").length;
/**
 * The isolation report (#476): one view of what a run can reach — sandbox, env, egress,
 * credentials, each step's permission mode, prompt fencing. Rows are ℹ or ⚠, never ✗ (fullAuto
 * without a sandbox is warn-only). Pure given `userClaudeSettings` (parsed ~/.claude/settings.json,
 * or null) and `gitInsteadOf` (the global `url.*.insteadof` rules, or "").
 * @param {import('../types/config.js').Config} cfg
 * @param {{userClaudeSettings?: any, gitInsteadOf?: string, user?: string}} [io]
 * @returns {{ level: 'info'|'warn', label: string, note: string }[]} */
export function isolationReport(cfg, { userClaudeSettings = null, gitInsteadOf = "", user = os.userInfo().username } = {}) {
  /** @type {{ level: 'info'|'warn', label: string, note: string }[]} */
  const out = [];
  /** @param {'info'|'warn'} level @param {string} what @param {string} note */
  const row = (level, what, note) => out.push({ level, label: `isolation · ${what}`, note });
  const steps = (cfg.pipeline ?? []).filter((s) => !s.manual);
  const onHost = steps.filter((s) => !isSandboxed(cfg, s)).map((s) => s.id);

  row("info", "sandbox", cfg.sandbox ? `${cfg.sandbox.type}, image ${cfg.sandbox.image ?? DEFAULT_IMAGE}` : "none (agents run on this host)");
  if (cfg.fullAuto && !cfg.sandbox) row("warn", "sandbox", `fullAuto without a sandbox — a verified webhook runs code on this host as ${user}; see docs/sandbox.md`);
  if (cfg.fullAuto && cfg.sandbox) for (const id of onHost) row("warn", "sandbox", `step "${id}" runs on the host under fullAuto`);

  const passthrough = cfg.agentEnvPassthrough ?? [];
  if (passthrough.includes("*")) row(cfg.fullAuto ? "warn" : "info", "env", `not stripped — agents inherit the receiver's full env ("*")`);
  else row("info", "env", `stripped; passes through ${passthrough.length ? passthrough.join(", ") : "nothing extra"}`);

  if (!cfg.sandbox) row("info", "egress", "n/a (no sandbox — the host's network)");
  else {
    const mode = cfg.sandbox.egress?.mode ?? "allowlist";
    const overrides = steps.filter((s) => isSandboxed(cfg, s) && s.egress?.mode).map((s) => `${s.id}=${s.egress?.mode}`);
    row("info", "egress", `${mode === "allowlist" ? `allowlist (defaults + ${cfg.sandbox.egress?.allow?.length ?? 0} extra)` : mode}${overrides.length ? `; step overrides: ${overrides.join(", ")}` : ""}`);
  }

  const runTokens = usesRunTokens(cfg);
  const envPassthrough = cfg.agentEnvPassthrough ?? [];
  const ghTokenPassthrough = envNameMatches("GH_TOKEN", envPassthrough) || envNameMatches("GITHUB_TOKEN", envPassthrough);
  const ghTokenStepEnv = steps.some((s) => s.env && ("GH_TOKEN" in s.env || "GITHUB_TOKEN" in s.env));
  const noCredentials =
    !runTokens &&
    !(TRACKERS[cfg.provider]?.agentEnv ?? []).length &&
    !cfg.forge &&
    !ghTokenPassthrough &&
    !ghTokenStepEnv;
  if (runTokens && !onHost.length) row("info", "credentials", "per-run GitHub App token (1h, repo-scoped)");
  else if (runTokens) row("warn", "credentials", `step(s) ${onHost.join(", ")}: scoped run token given, but the host gh login and ~/.ssh stay readable`);
  else if (noCredentials) row("info", "credentials", `none (${cfg.provider} tracker, no forge)`);
  else row(cfg.fullAuto ? "warn" : "info", "credentials", "your own token (tracker/forge token or gh login) — usable until you revoke it");
  const forceSsh = runTokens && onHost.length ? parseForceSshRewrites(gitInsteadOf) : [];
  if (forceSsh.length) row("warn", "credentials", `host git config rewrites https://github.com/ to SSH (${forceSsh.join(", ")}) — run pushes use your SSH key; remove the rule or enable the sandbox`);

  let claudeSteps = 0;
  let pinned = 0;
  for (const s of steps) {
    const name = agentFor(cfg, s).describe().name;
    const deny = s.deny ? `, deny policy (${ruleCount(claudePolicyArgs({ deny: s.deny, cwd: "/<cwd>" }))} rules)` : "";
    let mode;
    if (name !== "claude") mode = cfg.fullAuto ? "skip-permissions (fullAuto)" : "agent CLI default";
    else {
      claudeSteps++;
      if (cfg.fullAuto && !s.allow) mode = `skip-permissions (fullAuto)${deny}`;
      else {
        pinned++;
        mode = s.allow ? `allow policy (dontAsk, ${ruleCount(claudePolicyArgs({ allow: s.allow, cwd: "/<cwd>" }))} rules)${deny}` : `dontAsk (pinned; repo/user allow rules apply)${deny}`;
      }
    }
    row("info", "permissions", `step "${s.id}" (${name}): ${mode}`);
  }
  const defaultMode = userClaudeSettings?.permissions?.defaultMode;
  if (claudeSteps && typeof defaultMode === "string" && defaultMode) {
    const ignored = `~/.claude/settings.json defaultMode "${defaultMode}" is ignored — agenthook pins the mode`;
    if (defaultMode === "acceptEdits") row("warn", "permissions", `${ignored}; ${PINNED_MIGRATION}`);
    else row("info", "permissions", ignored);
  }
  const userAllow = userClaudeSettings?.permissions?.allow;
  if (pinned && Array.isArray(userAllow)) {
    for (const r of userAllow) {
      if (typeof r === "string" && BROAD_RULE.test(r.trim())) row("warn", "permissions", `~/.claude/settings.json allows "${r}" — it widens every pinned claude step (allow policies included)`);
    }
  }

  row("info", "untrusted input", "ticket/comment text is fenced as data (SECURITY.md#prompt-injection) — a mitigation, not a boundary");
  return out;
}
/** The env var the raw config's `tracker.token` references (`${VAR}`), for the remedy text.
 * @param {string} configPath @returns {string|null} */
export function tokenVar(configPath) {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return /\$\{(\w+)\}/.exec(String(raw?.tracker?.token ?? raw?.token ?? ""))?.[1] ?? null;
  } catch {
    return null;
  }
}
/** Parsed ~/.claude/settings.json, or null (missing/unreadable). Read only, never written. */
export function readUserClaudeSettings() {
  try {
    return JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude", "settings.json"), "utf8"));
  } catch {
    return null;
  }
}
/** The global git `url.*.insteadof` rules (`git config --get-regexp` stdout), "" on any failure. @param {Spawner} spawn */
export function readGitInsteadOf(spawn) {
  try {
    const r = spawn("git", ["config", "--global", "--get-regexp", "^url\\..*\\.insteadof$"], { stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 5000 });
    return r.status === 0 && typeof r.stdout === "string" ? r.stdout : "";
  } catch {
    return "";
  }
}
