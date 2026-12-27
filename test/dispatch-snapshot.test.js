import "./_setup.js"; // first: isolate AGENTHOOK_HOME even for single-file `node --test` runs
// No-worktree steps run in a default-branch snapshot (#925): through the real dispatcher on the
// host executor, against a real git checkout one commit behind a local bare `origin`. The fake
// `claude` records its cwd and whether it sees the new file.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { heldHarness, tmpDir } from "./_dispatch-helpers.js";
import { listWorktrees } from "../src/worktree.js";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
/** @param {string} cwd @param {string[]} args */
const g = (cwd, args) => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const OK = { outcome: "advance", reason: "ok" };

const promptSidecar = (/** @type {string} */ dir) => {
  const name = fs.readdirSync(dir).find((n) => n.endsWith("-triage-42.prompt.md"));
  assert.ok(name, fs.readdirSync(dir).join());
  return fs.readFileSync(path.join(dir, name), "utf8");
};

/** A checkout one commit behind its origin, plus a dispatcher over it.
 * @param {{steps?: any[], cfg?: any, forge?: any, script?: string, multi?: boolean}} [o] */
function setup({ steps, cfg: over, forge, script, multi } = {}) {
  const root = fs.realpathSync(tmpDir());
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  const other = path.join(root, "other");
  g(root, ["init", "-q", "--bare", "-b", "master", origin]);
  g(root, ["clone", "-q", origin, repo]);
  g(repo, ["checkout", "-q", "-b", "master"]);
  fs.writeFileSync(path.join(repo, "a"), "1");
  g(repo, ["add", "."]);
  g(repo, ["commit", "-qm", "one"]);
  g(repo, ["push", "-q", "origin", "master"]);
  g(root, ["clone", "-q", origin, other]);
  fs.writeFileSync(path.join(other, "fresh.txt"), "fresh");
  g(other, ["add", "."]);
  g(other, ["commit", "-qm", "two"]);
  g(other, ["push", "-q", "origin", "HEAD:master"]);
  const out = path.join(root, "agent.out");
  const bin = path.join(root, "fake-claude.sh");
  const record = `{ pwd; ls; } > "${out}"`;
  fs.writeFileSync(bin, script ? script.replace("RECORD", record) : `#!/bin/sh\n${record}\nprintf '%s' "$FAKE_VERDICT" > "$AGENTHOOK_VERDICT_FILE"\n`, { mode: 0o755 });
  const state = path.join(root, "state");
  const h = heldHarness({
    steps: steps || [{ id: "triage", kind: "triage" }, { id: "code", createsWorktree: true }, { id: "review" }, { id: "done", manual: true }],
    cfg: { claudeBin: bin, repoPath: repo, worktreePrefix: path.join(root, "wts"), stateDir: state, ...(multi ? { multiRepo: true, repos: [{ id: "ios", path: repo, match: [], default: true }] } : {}), ...over },
    forge,
  });
  const seen = () => {
    const [cwd, ...files] = fs.readFileSync(out, "utf8").trim().split("\n");
    return { cwd, files };
  };
  const listed = (/** @type {string} */ dir) => listWorktrees({}, repo).some((w) => path.resolve(w.path) === path.resolve(dir));
  const go = (/** @type {string} */ step) => h.runStep(step, OK, undefined, { prompt: false });
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return { ...h, root, repo, state, out, go, seen, listed, cleanup };
}

const checkoutState = (/** @type {string} */ repo) => {
  const index = fs.readFileSync(path.join(repo, ".git", "index")).toString("base64");
  return { index, head: g(repo, ["rev-parse", "HEAD"]), status: g(repo, ["status", "--porcelain"]) };
};

test("snapshot run: the cwd has origin's new file and isn't the checkout; the checkout (index too) is untouched; no branch or PR; removed afterwards (#925)", async () => {
  /** @type {string[]} */
  const prLookups = [];
  const s = setup({ forge: { findPr: async (/** @type {string} */ b) => void prLookups.push(b), prForBranch: async (/** @type {string} */ b) => void prLookups.push(b) } });
  try {
    fs.writeFileSync(path.join(s.repo, "dirty.txt"), "uncommitted");
    const before = checkoutState(s.repo);
    await s.go("triage");
    const { cwd, files } = s.seen();
    assert.notEqual(cwd, s.repo);
    assert.ok(cwd.startsWith(path.join(s.state, "snapshots") + path.sep), cwd);
    assert.ok(files.includes("fresh.txt"), files.join());
    assert.deepEqual(checkoutState(s.repo), before);
    assert.equal(fs.existsSync(cwd), false);
    assert.equal(s.listed(cwd), false);
    assert.deepEqual(s.advanced, [["42", "triage", "advance"]]);
    assert.equal(g(s.repo, ["branch", "--list", "agent/*"]), "");
    assert.deepEqual(prLookups, []);
    assert.equal(s.events.some((e) => e.event === "snapshot_stale_base"), false);
    assert.doesNotMatch(promptSidecar(s.dir), /Worktree:/);
    // A later no-worktree step for the same ref still has no worktree: a snapshot again.
    await s.go("review");
    assert.ok(s.seen().cwd.startsWith(path.join(s.state, "snapshots") + path.sep));
  } finally {
    s.cleanup();
  }
});

test("snapshot run: a multi-repo prompt names the snapshot, not the stale checkout", async () => {
  const s = setup({ multi: true });
  try {
    await s.go("triage");
    const { cwd } = s.seen();
    const prompt = promptSidecar(s.dir);
    assert.ok(prompt.includes(`\nRepo: ios (${cwd})\n`), prompt);
    assert.ok(!prompt.includes(`(${s.repo})`));
  } finally {
    s.cleanup();
  }
});

test("snapshot run: a step that finds the ref's agent worktree runs there, unchanged", async () => {
  const s = setup();
  try {
    await s.go("code");
    const wt = path.join(s.root, "wts", "42");
    assert.equal(s.seen().cwd, wt);
    await s.go("review");
    assert.equal(s.seen().cwd, wt);
    assert.equal(fs.existsSync(path.join(s.state, "snapshots")), false);
  } finally {
    s.cleanup();
  }
});

test("snapshot run: liveCheckout runs in the checkout itself", async () => {
  const s = setup({ steps: [{ id: "triage", liveCheckout: true }, { id: "done", manual: true }] });
  try {
    await s.go("triage");
    assert.equal(s.seen().cwd, s.repo);
    assert.ok(!s.seen().files.includes("fresh.txt"));
  } finally {
    s.cleanup();
  }
});

test("snapshot run: a failed fetch still runs from the local default branch, warns with the reason, and advances", async () => {
  const s = setup();
  try {
    g(s.repo, ["remote", "set-url", "origin", path.join(s.root, "nope.git")]);
    await s.go("triage");
    const { cwd, files } = s.seen();
    assert.ok(cwd.startsWith(path.join(s.state, "snapshots") + path.sep), cwd);
    assert.ok(!files.includes("fresh.txt"));
    const warn = s.events.find((e) => e.event === "snapshot_stale_base");
    assert.equal(warn?.base, "master");
    assert.equal(warn?.sha, g(s.repo, ["rev-parse", "--short", "master"]));
    assert.match(warn?.reason, /nope\.git/);
    assert.deepEqual(s.advanced, [["42", "triage", "advance"]]);
  } finally {
    s.cleanup();
  }
});

test("snapshot run: when the snapshot can't be created the step runs in the checkout and warns", async () => {
  const s = setup();
  try {
    fs.mkdirSync(s.state, { recursive: true });
    fs.writeFileSync(path.join(s.state, "snapshots"), "not a dir");
    const err = console.error;
    console.error = () => {};
    try {
      await s.go("triage");
    } finally {
      console.error = err;
    }
    assert.equal(s.seen().cwd, s.repo);
    assert.match(s.events.find((e) => e.event === "snapshot_stale_base")?.reason, /^snapshot failed: /);
    assert.deepEqual(s.advanced, [["42", "triage", "advance"]]);
  } finally {
    s.cleanup();
  }
});

test("snapshot run: removed after an operator cancel", async () => {
  const s = setup({ script: "#!/bin/sh\nRECORD\nexec sleep 30\n" });
  try {
    const done = s.go("triage");
    for (let i = 0; i < 400 && !(fs.existsSync(s.out) && fs.readFileSync(s.out, "utf8").includes("fresh.txt")); i++) await new Promise((r) => setTimeout(r, 25));
    const { cwd } = s.seen();
    assert.ok(fs.existsSync(cwd), "snapshot exists while the agent runs");
    assert.equal(s.run.cancel("42"), true);
    await done;
    assert.equal(fs.existsSync(cwd), false);
    assert.equal(s.listed(cwd), false);
  } finally {
    s.cleanup();
  }
});

test("snapshot run: removed after a spawn error", async () => {
  const s = setup({ cfg: { claudeBin: "/nonexistent/claude" } });
  try {
    const err = console.error;
    console.error = () => {};
    try {
      await s.go("triage");
    } finally {
      console.error = err;
    }
    assert.equal(s.listed(path.join(s.state, "snapshots", "default", "42-triage")), false);
    assert.equal(fs.existsSync(path.join(s.state, "snapshots", "default", "42-triage")), false);
    assert.ok(fs.existsSync(path.join(s.state, "snapshots", "default")), "a snapshot was made");
  } finally {
    s.cleanup();
  }
});
