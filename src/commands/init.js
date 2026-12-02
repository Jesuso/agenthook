// `agenthook init` — interactive scaffold of agenthook.config.json in the current
// dir (tsconfig-style). The provider-specific questions come from each adapter's
// wizardSteps() hook, which may hit the tracker API to let you PICK a workspace /
// project / repo instead of pasting gids. Secrets are written as ${ENV} refs so the
// file stays shareable; the live token (read from that env var now) powers discovery.
import { detectAgents } from "../skill-install.js";
import { installSkill } from "./skill.js";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { runWizard } from "../wizard.js";
import { TRACKERS, createAdapter } from "../trackers/index.js";
import { trackerCaps } from "../trackers/caps.js";
import { INGRESS } from "../ingress/index.js";
import { FORGES } from "../forges/index.js";
import { mergeStepCandidates } from "../forges/common.js";
import { installAh } from "./alias.js";
import { start } from "./start.js";
import { claimedPorts, formatSkipped, pickPort, portInUse } from "../port.js";
import { registryDir, installDir, resolvePath } from "../config/locations.js";
import { loadEnv } from "../config/env.js";
import { tildify } from "../profile.js";

/** @type {Record<string, string>} */
const DEFAULT_TOKEN_ENV = { asana: "ASANA_TOKEN", jira: "JIRA_API_TOKEN", github: "GITHUB_TOKEN", "github-projects": "GITHUB_TOKEN", linear: "LINEAR_API_KEY" };

// A starter pipeline: one coding step. When the tracker adapter can discover the
// real stages (the common path — see each adapter's wizardSteps + pipelineBindings),
// init writes a working binding and there is nothing to edit. The PLACEHOLDER below
// is the FALLBACK for an adapter that can't discover (or a project with no stages):
// the config is unusable until these are real (loadConfig requires a pipeline), so
// init writes the skeleton + prints a TODO rather than a config that silently does
// nothing. The binding fields differ per tracker — Asana sections, Jira statuses,
// GitHub labels — so the placeholder is shaped to match.
const base = { id: "code", kind: "implement", createsWorktree: true, instructionsFile: "./INSTRUCTIONS_CODE.md" };
/** @type {Record<string, any[]>} */
const PLACEHOLDER_PIPELINES = {
  asana: [{ ...base, sourceSectionGid: "TODO_SOURCE_SECTION_GID", successSectionGid: "TODO_REVIEW_SECTION_GID", failureSectionGid: "TODO_BLOCKED_SECTION_GID" }],
  jira: [{ ...base, sourceStatus: "TODO_SOURCE_STATUS", successStatus: "TODO_REVIEW_STATUS", failureStatus: "TODO_BLOCKED_STATUS" }],
  github: [{ ...base, sourceLabel: "TODO_SOURCE_LABEL", successLabel: "TODO_REVIEW_LABEL", failureLabel: "TODO_BLOCKED_LABEL" }],
  "github-projects": [{ ...base, sourceStatus: "TODO_SOURCE_STATUS", successStatus: "TODO_REVIEW_STATUS", failureStatus: "TODO_BLOCKED_STATUS" }],
  linear: [{ ...base, sourceStatus: "TODO_SOURCE_STATE", successStatus: "TODO_REVIEW_STATE", failureStatus: "TODO_BLOCKED_STATE" }],
};

/** Create every `instructionsFile` the just-written config references that doesn't already
 * exist beside it, seeded from the packaged `INSTRUCTIONS.example.md` (same source
 * `doctor --fix` uses for a missing file, so there is one starter-content template). Never
 * overwrites an existing file (`wx`; EEXIST counts as already there). Without this, since #918
 * holds a step whose configured instructionsFile is missing, the first ticket of a fresh
 * `init` on a real tracker would hold immediately. Returns the relative paths created.
 * @param {{instructionsFile?: string}[]} pipeline @param {string} configDir @returns {string[]} */
export function createInstructionFiles(pipeline, configDir) {
  const template = path.join(installDir, "INSTRUCTIONS.example.md");
  const created = [];
  const paths = /** @type {string[]} */ ([...new Set(pipeline.map((s) => s.instructionsFile).filter(Boolean))]);
  for (const p of paths) {
    const abs = resolvePath(p, configDir);
    if (fs.existsSync(abs)) continue;
    const text = fs.readFileSync(template);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    try {
      fs.writeFileSync(abs, text, { flag: "wx" });
      created.push(path.relative(configDir, abs));
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  return created;
}

/** The minimal GitHub App permissions per surface (docs/github-app.md), printed when `init`
 * sets up App auth. Events arrive through the repo/org hooks agenthook creates, so the App's
 * own webhook stays inactive. */
export const GITHUB_APP_PERMISSIONS = {
  github: ["Repository: Metadata (read), Issues (read & write), Webhooks (read & write)"],
  "github-projects": [
    "Organization: Projects (read & write), Webhooks (read & write)",
    "Repository: Metadata (read), Issues (read & write)",
    "Org-owned projects only — GitHub sends Projects v2 item events for organization projects only",
  ],
  forge: ["Repository: Metadata (read), Pull requests (read), Checks (read), Actions (read & write), Issues (write), Webhooks (read & write)"],
};

/** The lines `init` prints for an App: the permissions to grant for this tracker (+ the forge's)
 * and the inactive-webhook note. Pure. @param {string} trackerType @param {{forge?: boolean}} [o] */
export function githubAppPermissionLines(trackerType, { forge = false } = {}) {
  const perms = [...(GITHUB_APP_PERMISSIONS[/** @type {"github"|"github-projects"} */ (trackerType)] || []), ...(forge ? GITHUB_APP_PERMISSIONS.forge : [])];
  return [
    `GitHub App permissions to grant (${trackerType}${forge ? " + forge" : ""}):`,
    ...perms.map((p) => `  - ${p}`),
    `Leave the App's own webhook INACTIVE — agenthook creates the repo/org hooks itself.`,
  ];
}

/** The `tracker.auth` / `forge.auth` block for the App answers: an UPPER_CASE answer is the env
 * var holding the PEM (written as a ${VAR} ref), anything else a path to the .pem file. Pure.
 * @param {{appId: string, installationId: string, privateKey: string}} ans
 * @returns {import('../types/tracker.js').GithubAuthConfig} */
export function githubAppAuthBlock({ appId, installationId, privateKey }) {
  const key = String(privateKey).trim();
  return /^[A-Z][A-Z0-9_]*$/.test(key) ? { type: "app", appId, installationId, privateKey: `\${${key}}` } : { type: "app", appId, installationId, privateKeyPath: key };
}

/** Which forge `init` offers, by the origin remote: the first non-default forge whose
 * `detect` matches it, else the registry's default forge (github). Pure.
 * @param {{remoteUrl?: string, trackerType?: string, trackerRepository?: string}} opts
 * @returns {{key: string, offer: Record<string, any>}} */
export function initForge(opts = {}) {
  let defaultKey = "";
  for (const [key, descriptor] of Object.entries(FORGES)) {
    if (descriptor.init.isDefault) {
      defaultKey = key;
      continue;
    }
    if (descriptor.init.detect?.(opts.remoteUrl)) return { key, offer: descriptor.init.offer(opts) };
  }
  return { key: defaultKey, offer: FORGES[defaultKey].init.offer(opts) };
}

/** The forge config block `init` writes from that forge's wizard answers. Pure.
 * @param {string} key @param {Record<string, any>} ans
 * @returns {import('../types/forge.js').ForgeConfig} */
export function initForgeBlock(key, ans) {
  return FORGES[key].init.block(ans);
}

/** Turn collected answers into a config block: `<x>Env` answers become "${VAL}" refs.
 * @param {string} type @param {Record<string,any>} ans */
function blockFromAnswers(type, ans) {
  /** @type {Record<string, any>} */
  const block = { type };
  for (const [k, v] of Object.entries(ans)) {
    if (v === "" || v == null) continue;
    if (k.startsWith("_")) continue; // wizard-internal (e.g. pipeline stage picks) — not a tracker field
    if (k.endsWith("Env")) block[k.slice(0, -3)] = `\${${v}}`;
    else block[k] = v;
  }
  return block;
}

/** @param {string} base the branch agent worktrees start from */
const LOCAL_CODE_INSTRUCTIONS = (base) => `# Standing instructions — \`code\` step

You are an autonomous coding agent working in an isolated git worktree of this repo, on its own
branch (started from \`${base}\`). The task is appended below the \`=== TICKET ===\` marker.

- Make the smallest change that does what the task asks. Match the surrounding code's style.
- Stay in scope: don't reformat, rename or "tidy" unrelated code.
- If the repo has tests, run them and make them pass.
- Never create or edit files under \`.git/\`, and never fake a hook's result. If a commit hook
  fails on something unrelated to your change, \`hold\` with the failing command instead of
  working around it.
- Commit your work on this branch with a clear message. Don't push and don't open a PR — the
  branch is the deliverable.
- If the task is unclear or unsafe to do unattended, write a \`hold\` verdict with your question
  instead of guessing.
`;

/** @param {string} base the branch agent worktrees start from */
const LOCAL_REVIEW_INSTRUCTIONS = (base) => `# Standing instructions — \`review\` step

You review a change another agent made in this worktree. The task is appended below the
\`=== TICKET ===\` marker.

- Read everything the branch adds over its base: \`git log --oneline ${base}..HEAD\` and
  \`git diff ${base}...HEAD\`, plus \`git diff\` for anything left uncommitted.
- Check the change does what the task asks, stays in scope, and doesn't break anything. If the
  repo has tests, run them.
- For each new or changed test, name the production change that would make it fail. A test that
  can't fail when the change it claims to cover is reverted is a BLOCKING finding, never a minor
  note.
- Check every acceptance criterion in the task. If any is unmet and it's fixable in code, report
  it as a \`changes\` finding naming the criterion. If only a human can satisfy it (prod access,
  credentials, a measurement you can't run), use \`hold\` and name the criterion and who can
  satisfy it.
- Don't edit code. Report problems as a \`changes\` verdict with concrete findings; a correct,
  safe change with every acceptance criterion met \`advance\`s.
`;

/**
 * The `init --local` scaffold, pure: a local-tracker profile (code → review → done, no token,
 * no tunnel) plus its two starter instruction files (paths relative to the config's dir).
 * @param {{repoRoot: string, name: string, port: number, fullAuto: boolean, base?: string}} o
 * @returns {{config: Record<string, any>, files: Record<string, string>}}
 */
export function localScaffold({ repoRoot, name, port, fullAuto, base = "main" }) {
  const lanes = { failureStatus: "blocked", holdStatus: "held" };
  return {
    config: {
      name,
      repoPath: repoRoot,
      maxConcurrent: 2,
      port,
      fullAuto,
      claudeBin: "claude",
      // Nothing calls this URL (the local tracker registers no webhook); it only satisfies manual.up().
      ingress: { type: "manual", url: `http://127.0.0.1:${port}` },
      tracker: {
        type: "local",
        pipeline: [
          { id: "code", kind: "implement", sourceStatus: "code", successStatus: "review", ...lanes, createsWorktree: true, instructionsFile: "./INSTRUCTIONS_CODE.md" },
          { id: "review", kind: "review", sourceStatus: "review", successStatus: "done", ...lanes, instructionsFile: "./INSTRUCTIONS_REVIEW.md" },
          { id: "done", manual: true, sourceStatus: "done", drainWorktree: true },
        ],
      },
    },
    files: { "INSTRUCTIONS_CODE.md": LOCAL_CODE_INSTRUCTIONS(base), "INSTRUCTIONS_REVIEW.md": LOCAL_REVIEW_INSTRUCTIONS(base) },
  };
}

/** Which tracker the type question defaults to: the first (in `types`' order) whose default
 * token env var is already set in `env`; with none set, the first entry. Pure.
 * @param {string[]} types @param {Record<string, string|undefined>} env */
export function preselectTracker(types, env) {
  return types.find((t) => DEFAULT_TOKEN_ENV[t] && env[DEFAULT_TOKEN_ENV[t]]) || types[0];
}

/** A tracker choice's title: the type name, plus which env var already holds a token when one
 * does. Pure. @param {string} type @param {Record<string, string|undefined>} env */
export function trackerChoiceTitle(type, env) {
  const v = DEFAULT_TOKEN_ENV[type];
  return v && env[v] ? `${type}  (${v} found)` : type;
}

/** The message `init` prints when a tracker token (or App key) is missing: names the variable
 * and where init looked for it. Nothing has been written at this point. Pure.
 * @param {string} varName @param {string} envPath */
export function missingTokenMessage(varName, envPath) {
  return `${varName} is not set. init looked in the shell environment and in ${envPath} — neither has it.\nNothing has been written yet.`;
}

/** A profile name from free text: [A-Za-z0-9._-] only. @param {string} raw */
export function sanitizeName(raw) {
  return String(raw).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "local";
}

/** A PEM file's text, or "" when unreadable. @param {string} file */
function readPem(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** @param {string} cwd @param {string[]} gitArgs @returns {string|null} */
function gitOut(cwd, gitArgs) {
  try {
    return execFileSync("git", gitArgs, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

/**
 * Give a repo with no HEAD an empty first commit, leaving the index and working tree alone:
 * `git commit --allow-empty` would also commit whatever is staged. @param {string} repoRoot
 */
function firstEmptyCommit(repoRoot) {
  try {
    /** @type {import("node:child_process").ExecFileSyncOptionsWithStringEncoding} */
    const o = { cwd: repoRoot, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] };
    const tree = execFileSync("git", ["mktree"], { ...o, input: "" }).trim();
    const commit = execFileSync("git", ["commit-tree", tree, "-m", "Initial commit"], { ...o, input: "" }).trim();
    execFileSync("git", ["update-ref", "HEAD", commit], o);
    return true;
  } catch {
    return false;
  }
}

/**
 * `agenthook init --local`: a zero-setup profile on the local tracker — no tracker token, ingress
 * or forge wizard. One summary confirmation (--yes skips it) and a separate fullAuto question that
 * defaults to Yes when a person answers it: nothing outside this machine can reach a local board,
 * and without it the first ticket cannot edit a file. Unattended (--yes) it stays off unless
 * --full-auto is passed, so a script or an agent never grants it on the user's behalf.
 * Interactively it then offers the agent skill and to start the receiver.
 * @param {any} args @param {string} out
 * @param {{inUse?: (port: number) => Promise<boolean>, boot?: (args: any) => Promise<void>}} [opts] test seams: the port probe, `start`
 */
async function initLocal(args, out, { inUse = portInUse, boot = start } = {}) {
  // Agents work in git worktrees, which need a repository with a HEAD. A person gets offered
  // both (a new folder is the common first try); unattended, the error names the exact commands.
  const hint = 'init --local needs a git repository with a commit — run: git init && git commit --allow-empty -m "Initial commit"';
  let repoRoot = gitOut(process.cwd(), ["rev-parse", "--show-toplevel"]);
  const hasHead = () => !!repoRoot && gitOut(repoRoot, ["rev-parse", "--verify", "HEAD"]) != null;
  if (!hasHead()) {
    if (args.yes) throw new Error(hint); // the CLI exits 1
    const what = repoRoot ? `${repoRoot} has no commits yet. Create an empty first commit` : `${process.cwd()} is not a git repository. Create one here, with an empty first commit`;
    const { git } = await runWizard([{ key: "git", message: `${what}?`, type: "confirm", default: true }]);
    if (!git) throw new Error(hint);
    if (!repoRoot) {
      execFileSync("git", ["init", "-q"], { cwd: process.cwd(), stdio: "ignore" });
      repoRoot = gitOut(process.cwd(), ["rev-parse", "--show-toplevel"]);
    }
    if (!repoRoot || !firstEmptyCommit(repoRoot)) {
      throw new Error(`could not create the first commit (is git's user.name / user.email set?) — ${hint}`);
    }
  }
  repoRoot = /** @type {string} */ (repoRoot);
  const base = gitOut(repoRoot, ["rev-parse", "--abbrev-ref", "origin/HEAD"])?.replace(/^origin\//, "") || gitOut(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]) || "main";
  const name = sanitizeName(typeof args.name === "string" ? args.name : path.basename(repoRoot));
  // A --force rewrite of this same profile (or re-running --local over it) must not see its
  // own port as claimed — exclude by state key (= name here, no stateId in localScaffold) and
  // by config path.
  const claimed = claimedPorts({ exclude: { stateKey: name, configPath: out } });

  /** @type {number} */
  let port;
  /** @type {{ from: number, to: number, reason: string }[]} */
  let skipped = [];
  if ("port" in args) {
    const raw = String(args.port ?? "");
    const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`invalid --port "${args.port ?? ""}" — expected an integer 1-65535`);
    if (await inUse(n)) throw new Error(`port ${n} is already in use`);
    const claimant = claimed.find((c) => c.port === n);
    if (claimant) throw new Error(`port ${n} is claimed by profile "${claimant.name}" — pick another with --port <n>`);
    port = n;
  } else {
    ({ port, skipped } = await pickPort(4123, { claimed, inUse }));
  }

  console.log(`\nagenthook init --local`);
  console.log(`  repo    ${repoRoot}`);
  console.log(`  name    ${name}  (state dir ${tildify(path.join(registryDir, name))})`);
  console.log(`  port    ${port}${skipped.length ? `  (${formatSkipped(skipped)})` : ""}`);
  console.log(`  steps   code → review → done  (local board, no token, no tunnel)`);
  console.log(`  config  ${out}`);
  if (!args.yes) {
    const { ok } = await runWizard([{ key: "ok", message: "Write this profile?", type: "confirm", default: true }]);
    if (!ok) return console.log("aborted — nothing written.");
  }
  let fullAuto = args["full-auto"] === true;
  if (!fullAuto && !args.yes) {
    ({ fullAuto } = await runWizard([
      {
        key: "fullAuto",
        message:
          "Let agents edit files and run commands without asking (fullAuto)?\n" +
          "  Needed for the code step to change anything. Agents run UNSANDBOXED as you, on tickets only you\n" +
          "  can add to this local board. Answer n to keep permission prompts on (docs/sandbox.md)",
        type: "confirm",
        default: true,
      },
    ]));
  }

  const { config, files } = localScaffold({ repoRoot, name, port, fullAuto: !!fullAuto, base });
  fs.writeFileSync(out, JSON.stringify(config, null, 2) + "\n");
  console.log(`\nwrote ${out}`);
  for (const [file, text] of Object.entries(files)) {
    const p = path.join(path.dirname(out), file);
    if (fs.existsSync(p)) console.log(`kept existing ${p}`);
    else {
      fs.writeFileSync(p, text);
      console.log(`wrote ${p}`);
    }
  }
  if (!config.fullAuto) {
    console.warn(
      `\n[warn] fullAuto is off: the code step can't edit files unless this repo's .claude/settings.json ` +
        `allows Edit/Write/Bash, or you re-run \`agenthook init --local --force --full-auto\` (see docs/sandbox.md).`,
    );
  }
  let started = false;
  if (!args.yes) {
    // Same offers the tracker wizard makes, plus the boot: everything short of the first ticket.
    const { skill: wantSkill } = await runWizard([{ key: "skill", message: `Install the agenthook agent skill into ${repoRoot} (.agents/skills + detected agents)?`, type: "confirm", default: true }]);
    if (wantSkill) {
      const agents = [...new Set(["agents", ...detectAgents()])];
      for (const r of installSkill(agents, { repoPath: repoRoot })) console.log(`  ${r.result.padEnd(9)} ${r.kind.padEnd(6)} ${r.dir}${r.target ? ` -> ${r.target}` : ""}`);
    }
    const { go } = await runWizard([{ key: "go", message: "Start the receiver now (in the background)?", type: "confirm", default: true }]);
    if (go) {
      try {
        await boot({ config: out, detach: true });
        started = true;
      } catch (e) {
        console.warn(`\n[warn] could not start the receiver: ${e.message}`);
      }
    }
  }
  console.log(`\nNext:`);
  if (!started) console.log(`  agenthook start --detach           # boot the receiver`);
  console.log(`  agenthook ticket add "<what to do>" # the code step fires at once`);
  console.log(`  agenthook ui                       # watch it (or: agenthook events --follow)`);
  console.log(`  git log -p HEAD..agent/<ref>       # the result, once it reaches done`);
}

/**
 * Which scaffold `init` runs: the local board (`--local`), the tracker wizard (`--remote`), or
 * "ask" — the first question, local by default (so `--yes` alone means local). Without a terminal there is nobody to ask, and a
 * guess would either hang on the wizard's prompts or write a profile nobody chose.
 * @param {any} args @param {{isTTY?: boolean}} [o]
 * @returns {"local"|"remote"|"ask"}
 */
export function initMode(args, { isTTY = !!process.stdin.isTTY } = {}) {
  if (args.local && args.remote) throw new Error("init: pass --local or --remote, not both");
  if (args.local) return "local";
  if (args.remote) return "remote";
  if (args.yes) return "local"; // --yes takes every default, and the local board is the default
  if (!isTTY) {
    throw new Error(
      "init: no terminal to ask on — run `agenthook init --local --yes` for a local board " +
        "(add --full-auto only if the user agreed to unsandboxed agents), or `agenthook init --remote` in a terminal for a tracker",
    );
  }
  return "ask";
}

/** @param {any} args @param {{inUse?: (port: number) => Promise<boolean>, boot?: (args: any) => Promise<void>, isTTY?: boolean}} [opts] test seams: `init --local`'s port probe and `start`, the terminal check */
export async function init(args, opts) {
  const out = args.config ? path.resolve(args.config) : path.join(process.cwd(), "agenthook.config.json");
  if (fs.existsSync(out) && !args.force) {
    throw new Error(`${out} already exists. Re-run with --force to overwrite.`);
  }
  let mode = initMode(args, opts);
  if (mode === "ask") {
    ({ mode } = await runWizard([
      {
        key: "mode",
        message: "Where does the work come from?",
        type: "select",
        default: "local",
        choices: [
          { title: "A local board — no account, no token, no tunnel (start here)", value: "local" },
          { title: "A tracker — Asana, Jira, Linear, GitHub issues or Projects", value: "remote" },
        ],
      },
    ]));
  }
  if (mode === "local") return initLocal(args, out, opts);

  // The wizard needs the live token to look up the workspace, and the prompts tell the user a .env
  // is enough — so read it (shell-exported vars still win), as loadConfig does for every other command.
  const envPath = path.join(path.dirname(out), ".env");
  loadEnv(envPath);
  if (path.resolve(process.cwd()) !== path.dirname(out)) loadEnv(path.join(process.cwd(), ".env"));

  // --- tracker (type first, then its token/App key) — before the core questions, so a missing
  // token aborts having asked exactly one thing instead of six.
  const trackerTypes = Object.keys(TRACKERS).filter((t) => t !== "local"); // the local board is `init`'s first question's other answer
  const trackerAns = await runWizard([
    {
      key: "type",
      message: "Tracker",
      type: "select",
      default: preselectTracker(trackerTypes, process.env),
      choices: trackerTypes.map((t) => ({ title: trackerChoiceTitle(t, process.env), value: t })),
    },
  ]);
  // GitHub trackers may authenticate as a GitHub App instead of a personal token.
  const isGithub = trackerCaps(trackerAns.type).githubAuth;
  const { _auth: authKind } = isGithub
    ? await runWizard([
        {
          key: "_auth",
          message: "Authenticate with",
          type: "select",
          choices: [
            { title: "Personal token", value: "token" },
            { title: "GitHub App (narrow per-repo permissions, short-lived tokens)", value: "app" },
          ],
        },
      ])
    : { _auth: "token" };

  // Missing token/key is not a dead end: offer the local board instead of losing every answer
  // collected so far. Nothing has been written at this point either way.
  const offerLocalFallback = async (/** @type {string} */ message) => {
    console.log(`\n${message}`);
    const { useLocal } = await runWizard([{ key: "useLocal", message: "Set up a local board for now instead?", type: "confirm", default: true }]);
    if (!useLocal) return false;
    await initLocal(args, out, opts);
    return true;
  };

  let tokenEnv = "";
  /** @type {Record<string, any>} */
  const probePc = { type: trackerAns.type };
  if (authKind === "app") {
    const app = await runWizard([
      { key: "appId", message: "GitHub App id (App settings → General)", validate: (v) => (/^\d+$/.test(String(v).trim()) ? true : "a number") },
      { key: "installationId", message: "Installation id (the number in …/settings/installations/<id>)", validate: (v) => (/^\d+$/.test(String(v).trim()) ? true : "a number") },
      { key: "privateKey", message: "Private key: env var holding the PEM, or a path to the .pem file", default: "GITHUB_APP_PRIVATE_KEY" },
      { key: "assigneeLogin", message: "Your GitHub login (the human the App acts for — work is scoped to issues assigned to it)", validate: (v) => (String(v).trim() ? true : "required") },
    ]);
    const authBlock = githubAppAuthBlock({ appId: String(app.appId).trim(), installationId: String(app.installationId).trim(), privateKey: app.privateKey });
    const pem = authBlock.privateKeyPath ? readPem(path.resolve(authBlock.privateKeyPath)) : process.env[String(app.privateKey).trim()];
    if (!pem) {
      const notReadable = authBlock.privateKeyPath && `${authBlock.privateKeyPath} is not readable`;
      if (await offerLocalFallback(notReadable || missingTokenMessage(String(app.privateKey).trim(), envPath))) return;
      throw new Error(`${notReadable || `${String(app.privateKey).trim()} is not set. Export it (or add it to a .env here)`}, then re-run \`agenthook init\` — the App's key is needed to look up your repo/project.`);
    }
    console.log(`\n${githubAppPermissionLines(trackerAns.type).join("\n")}`);
    trackerAns.auth = authBlock;
    trackerAns.assigneeLogin = String(app.assigneeLogin).trim();
    probePc.auth = { ...authBlock, privateKey: pem };
  } else {
    // Only ask which env var holds the token when the default one is already set (so the user
    // can still point at a custom name) — otherwise go straight to the missing-token message
    // instead of asking a question whose answer we're about to say doesn't exist.
    const defaultTokenEnv = DEFAULT_TOKEN_ENV[trackerAns.type] || "API_TOKEN";
    const askTokenEnv = async () =>
      (
        await runWizard([
          {
            key: "tokenEnv",
            message: `Env var holding the ${trackerAns.type} API token`,
            default: defaultTokenEnv,
          },
        ])
      ).tokenEnv;

    if (process.env[defaultTokenEnv]) {
      tokenEnv = await askTokenEnv();
    } else if (await offerLocalFallback(missingTokenMessage(defaultTokenEnv, envPath))) {
      return;
    } else {
      tokenEnv = await askTokenEnv();
    }

    const token = process.env[tokenEnv];
    if (!token) {
      if (await offerLocalFallback(missingTokenMessage(tokenEnv, envPath))) return;
      throw new Error(
        `${tokenEnv} is not set. Export it (or add it to a .env here), then re-run \`agenthook init\` — ` +
          `the live token is needed to look up your workspace/project/repo.`,
      );
    }
    trackerAns.tokenEnv = tokenEnv;
    probePc.token = token;
  }

  // --- core ---
  /** @type {Record<string, any>} */
  const core = {};
  await runWizard(
    [
      {
        key: "name",
        message: "Profile name (keys the state dir under ~/.agenthook)",
        default: path.basename(process.cwd()),
        validate: (v) => (/^[A-Za-z0-9._-]+$/.test(v) ? true : "use letters, digits, . _ -"),
      },
      { key: "repoPath", message: "Path to the repo agents work in", default: process.cwd() },
      { key: "trigger", message: "Comment trigger prefix", default: "@agent" },
      { key: "maxConcurrent", message: "Max concurrent agents", default: "2", validate: (v) => (Number(v) >= 1 ? true : "≥ 1") },
      { key: "port", message: "Local receiver port", default: "4123" },
      { key: "fullAuto", message: "fullAuto: run claude with --dangerously-skip-permissions (UNSANDBOXED code exec from a webhook)?", type: "confirm", default: false },
    ],
    core,
  );

  // Build a throwaway adapter purely for its wizardSteps() discovery.
  /** @type {any} */
  const stubStore = { getSecret: () => undefined, setSecret: () => {}, secretCount: () => 0, reloadSeen: () => {}, hasSeen: () => false, markSeen: () => {}, unmarkSeen: () => {}, seenCount: () => 0, seenFile: "" };
  /** @type {any} */
  const probeCfg = { provider: trackerAns.type, trigger: core.trigger, providerConfig: probePc };
  const adapter = createAdapter(probeCfg, stubStore);
  if (adapter.wizardSteps) await runWizard(adapter.wizardSteps(trackerAns), trackerAns);

  // --- ingress ---
  const ingressAns = await runWizard([
    {
      key: "type",
      message: "Ingress (how the receiver is reachable)",
      type: "select",
      choices: Object.keys(INGRESS).map((t) => ({ title: t, value: t })),
    },
  ]);
  /** @type {any} */
  const ingressFactory = INGRESS[ingressAns.type];
  const ingress = ingressFactory({ ingress: { type: ingressAns.type }, port: Number(core.port) });
  if (ingress.wizardSteps) await runWizard(ingress.wizardSteps(), ingressAns);

  // The adapter turns its wizard's live stage picks (the `_*Stage` answers) into real
  // step bindings; only when it can't do we fall back to the editable TODO_* skeleton.
  const bindings = adapter.pipelineBindings?.(trackerAns);
  const pipeline = bindings ? [{ ...base, ...bindings }] : PLACEHOLDER_PIPELINES[trackerAns.type] || PLACEHOLDER_PIPELINES.asana;
  // An optional manual "done" step: a merged PR moves the task here (completeOnMerge below),
  // which also completes it on trackers with no complete() (Linear and others). Bound through
  // stageKeys.source so init stays tracker-blind. drainWorktree mirrors localScaffold's done step.
  const sourceKey = adapter.describe().stageKeys?.source;
  if (bindings && trackerAns._doneStage && sourceKey) {
    pipeline.push({ id: "done", manual: true, drainWorktree: true, [sourceKey]: trackerAns._doneStage });
  }

  // --- forge (optional third axis: what happened to the code — e.g. a PR merged) ---
  // The origin remote picks the forge: a GitLab remote → gitlab, anything else → github.
  // mergeStepCandidates only ever returns manual steps — the `done` step above, when
  // generated — so the completeOnMerge prompt below only appears for a pipeline that has one.
  let remoteUrl = "";
  try {
    remoteUrl = execFileSync("git", ["-C", core.repoPath, "remote", "get-url", "origin"], { encoding: "utf8" }).trim();
  } catch {
    // no origin remote — forgeOffer falls back to defaultYes:false
  }
  const picked = initForge({ remoteUrl, trackerType: trackerAns.type, trackerRepository: trackerAns.repository });
  const forgeKey = picked.key;
  const forge = FORGES[forgeKey].create(/** @type {any} */ ({ forge: { type: forgeKey } }), stubStore);
  /** @type {Record<string, any>} */
  let forgeAns = {};
  if (typeof forge.wizardSteps !== "function") {
    console.log(`\n(no forge adapter offers setup for this tracker yet — skipping)`);
  } else {
    forgeAns._forgeOffer = picked.offer;
    forgeAns._mergeStepCandidates = mergeStepCandidates(pipeline);
    if (forgeKey === "gitlab") forgeAns._defaultTokenEnv = "GITLAB_TOKEN";
    else forgeAns._defaultTokenEnv = isGithub && tokenEnv ? tokenEnv : DEFAULT_TOKEN_ENV.github;
    // A GitHub forge reuses the tracker's App auth (one installation, one cached token).
    if (forgeKey === "github" && trackerAns.auth) forgeAns._appAuth = trackerAns.auth;
    await runWizard(forge.wizardSteps(forgeAns), forgeAns);
  }

  // --- assemble + write ---
  const tracker = blockFromAnswers(trackerAns.type, trackerAns);
  tracker.pipeline = pipeline;
  /** @type {Record<string, any>} */
  const config = {
    name: core.name,
    repoPath: core.repoPath,
    trigger: core.trigger,
    maxConcurrent: Number(core.maxConcurrent),
    port: Number(core.port),
    fullAuto: !!core.fullAuto,
    claudeBin: "claude",
    tracker,
    ingress: blockFromAnswers(ingressAns.type, ingressAns),
  };

  let forgeTokenEnv = "";
  if (forgeAns._useForge) {
    forgeTokenEnv = forgeAns.tokenEnv || "";
    if (forgeAns._appAuth) console.log(`\n${GITHUB_APP_PERMISSIONS.forge.map((p) => `forge App permissions: ${p}`).join("\n")}`);
    config.forge = initForgeBlock(forgeKey, forgeAns);
    if (forgeAns._completeOnMerge) {
      const step = pipeline.find((s) => s.id === forgeAns._completeOnMerge);
      if (step) step.completeOnMerge = true;
    }
  }

  fs.writeFileSync(out, JSON.stringify(config, null, 2) + "\n");
  console.log(`\nwrote ${out}`);
  console.log(`state dir will be ${tildify(path.join(registryDir, config.name))}`);
  const createdInstructions = createInstructionFiles(pipeline, path.dirname(out));

  // Opt-in `ah` shortcut. Offer only — never force it (see commands/alias.js).
  const { ah } = await runWizard([{ key: "ah", message: "Add an `ah` shortcut for `agenthook`?", type: "confirm", default: true }]);
  if (ah) console.log(installAh().message);

  // Opt-in agent skill: into the code repo, so your sessions there AND the agents this receiver
  // spawns there load it (portable SKILL.md; see commands/skill.js). Offer only.
  const { skill: wantSkill } = await runWizard([{ key: "skill", message: `Install the agenthook agent skill into ${config.repoPath} (.agents/skills + detected agents)?`, type: "confirm", default: true }]);
  if (wantSkill) {
    const agents = [...new Set(["agents", ...detectAgents()])];
    for (const r of installSkill(agents, { repoPath: path.resolve(path.dirname(out), config.repoPath) })) console.log(`  ${r.result.padEnd(9)} ${r.kind.padEnd(6)} ${r.dir}${r.target ? ` -> ${r.target}` : ""}`);
  }

  console.log(`\nNext:`);
  const appKeyVar = /^\$\{(\w+)\}$/.exec(String(tracker.auth?.privateKey ?? ""))?.[1];
  const envs = [...(tokenEnv ? [tokenEnv] : []), ...(appKeyVar ? [appKeyVar] : []), ...(forgeTokenEnv && forgeTokenEnv !== tokenEnv ? [forgeTokenEnv] : [])];
  if (envs.length) console.log(`  - ensure ${envs.join(", ")}${ingress.describe().authHint || ""} is set in your env/.env`);
  if (tracker.auth) console.log(`  - GitHub App: see docs/github-app.md (agents still push and comment with their own $GITHUB_TOKEN / gh auth, passed through the agent env allowlist — see agentEnvPassthrough)`);
  if (bindings) console.log(`  - tracker.pipeline is bound to the stages you picked (${pipeline.map((s) => s.id).join(" → ")}) — add more steps for a longer pipeline`);
  else console.log(`  - EDIT tracker.pipeline: replace the TODO_* section gids and add steps`);
  if (createdInstructions.length) console.log(`  - edit the instruction files just created: ${createdInstructions.join(", ")}`);
  if (config.forge) {
    console.log(`  - forge webhook is served on /forge (auto-created on start; needs ngrok or a stable ingress URL)`);
    if (forgeKey === "gitlab") {
      console.log(`  - forge token: api scope + Maintainer role on ${config.forge.project} (see docs/gitlab.md)`);
    } else if (!isGithub) {
      console.log(`  - forge token scopes: repo + admin:repo_hook (classic), or Webhooks + Actions + Pull requests RW (fine-grained)`);
    }
  }
  console.log(`  - agenthook start            # boot this profile`);
}
