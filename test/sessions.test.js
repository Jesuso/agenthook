import "./_setup.js"; // first: isolate AGENTHOOK_HOME even for single-file `node --test` runs
// sessions — repo-aware transcript lookup (multi-repo, #82). HOME points at a tmp dir so
// claudeProjectDir lands in a sandbox; no git, no network.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agenthook-sessions-"));
process.env.HOME = HOME;
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const { sessionDir, refRepo, listSessions, sessionAgents } = await import("../src/sessions.js");
const { claudeProjectDir } = await import("../src/paths.js");
const { worktreePath } = await import("../src/worktree.js");

const mono = { id: "mono", path: "/w/acme", match: [], default: true };
const ios = { id: "ios", path: "/w/acme-ios", match: ["ios"] };
const multi = /** @type {any} */ ({ repoPath: mono.path, multiRepo: true, repos: [mono, ios], logDir: path.join(HOME, "logs") });

/** @param {string} dir @param {string} id */
const writeTranscript = (dir, id) => {
  fs.mkdirSync(dir, { recursive: true });
  const line = { type: "user", timestamp: "2026-09-24T10:00:00.000Z", message: { content: "=== TICKET === hi" } };
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify(line) + "\n");
};

test("sessionDir: a sticky repo.json entry resolves that repo's transcript dir", () => {
  const store = { getRepo: (/** @type {string} */ ref) => (ref === "7" ? "ios" : undefined) };
  assert.equal(refRepo(multi, "7", store).id, "ios");
  assert.equal(sessionDir(multi, "7", store), claudeProjectDir(worktreePath(multi, "7", ios)));
  assert.notEqual(sessionDir(multi, "7", store), sessionDir(multi, "7")); // no store → no sticky
});

test("sessionDir: without a sticky entry, falls back to the repo whose worktree transcripts exist", () => {
  const dir = claudeProjectDir(worktreePath(multi, "42", ios));
  writeTranscript(dir, "sess-42");
  const store = { getRepo: () => undefined }; // drained: sticky cleared
  assert.equal(refRepo(multi, "42", store).id, "ios");
  assert.equal(sessionDir(multi, "42", store), dir);
  assert.deepEqual(listSessions(multi, "42", store).map((s) => s.id), ["sess-42"]);
  // nothing on disk anywhere → the default repo
  assert.equal(refRepo(multi, "99", store).id, "mono");
});

test("sessionDir: several repos with transcripts → the newest wins", () => {
  const a = claudeProjectDir(worktreePath(multi, "5", mono));
  const b = claudeProjectDir(worktreePath(multi, "5", ios));
  writeTranscript(a, "old");
  writeTranscript(b, "new");
  fs.utimesSync(a, new Date(1000), new Date(1000));
  assert.equal(refRepo(multi, "5").id, "ios");
});

test("sessionDir: single-repo cfg is unchanged", () => {
  const cfg = /** @type {any} */ ({ repoPath: "/a/b/repo" });
  const expected = claudeProjectDir(worktreePath(cfg, "80"));
  assert.equal(sessionDir(cfg, "80"), expected);
  assert.equal(sessionDir(cfg, "80", { getRepo: () => undefined }), expected);
  const synth = /** @type {any} */ ({ repoPath: "/a/b/repo", multiRepo: false, repos: [{ id: "default", path: "/a/b/repo", match: [], default: true }] });
  assert.equal(sessionDir(synth, "80", { getRepo: () => "default" }), expected);
});

test("follow transcriptDirs: each repo's root dir + every worktree-mangle sibling under ~/.claude/projects", async () => {
  const { transcriptDirs } = await import("../src/commands/follow.js");
  const { worktreeDir, mangle } = await import("../src/paths.js");
  const cfg = /** @type {any} */ ({ repoPath: "/v/solo", worktreePrefix: "/v/wt", repos: [{ id: "default", path: "/v/solo", match: [], default: true }] });
  const root = claudeProjectDir("/v/solo");
  const wt = claudeProjectDir(worktreePath(cfg, "91"));
  writeTranscript(root, "r1");
  writeTranscript(wt, "w1");
  const projects = path.join(HOME, ".claude", "projects");
  const got = transcriptDirs(cfg, cfg.repos);
  assert.deepEqual(got.dirs, [root, wt]);
  assert.deepEqual(got.searched, [root, path.join(projects, `${mangle(worktreeDir(cfg))}-*`)]);
});

test("follow transcriptDirs: a sandboxed profile also searches the receiver-owned no-worktree transcript dir", async () => {
  const { transcriptDirs } = await import("../src/commands/follow.js");
  const { sandboxClaudeProjectDir } = await import("../src/paths.js");
  const stateDir = path.join(HOME, "sbx-state");
  const cfg = /** @type {any} */ ({ repoPath: "/v/sbx", worktreePrefix: "/v/sbx-wt", stateDir, sandbox: { type: "docker" }, repos: [{ id: "default", path: "/v/sbx", match: [], default: true }] });
  const sbx = sandboxClaudeProjectDir(stateDir, "/v/sbx");
  writeTranscript(sbx, "t1");
  const got = transcriptDirs(cfg, cfg.repos);
  assert.deepEqual(got.dirs, [sbx]);
  assert.ok(got.searched.includes(sbx));
  assert.deepEqual(transcriptDirs({ ...cfg, sandbox: undefined }, cfg.repos).dirs, [], "unsandboxed: not searched");
});

test("follow transcriptDirs: finds a no-worktree run's snapshot transcript, host and sandboxed (#925)", async () => {
  const { transcriptDirs } = await import("../src/commands/follow.js");
  const { sandboxClaudeProjectDir } = await import("../src/paths.js");
  const { snapshotPath } = await import("../src/worktree.js");
  const stateDir = path.join(HOME, "snap-state");
  const cfg = /** @type {any} */ ({ repoPath: "/v/snap", worktreePrefix: "/v/snap-wt", stateDir, repos: [{ id: "default", path: "/v/snap", match: [], default: true }] });
  const snap = snapshotPath(cfg, "7", "triage", cfg.repos[0]);
  const host = claudeProjectDir(snap);
  const sbx = sandboxClaudeProjectDir(stateDir, snap);
  writeTranscript(host, "h1");
  writeTranscript(sbx, "s1");
  assert.deepEqual(transcriptDirs(cfg, cfg.repos).dirs, [host], "unsandboxed: the host dir only");
  const got = transcriptDirs({ ...cfg, sandbox: { type: "docker" } }, cfg.repos);
  assert.deepEqual(got.dirs, [host, sbx]);
  assert.deepEqual(got.files.map((x) => x.id).sort(), ["h1", "s1"]);
});

test("sessionAgents: a harness's agent counts too, so follow/resume find runs it switched (#619)", () => {
  const names = (/** @type {any} */ cfg) => sessionAgents(cfg).map((a) => a.name);
  const base = { agent: "claude", pipeline: [{ id: "code" }] };
  assert.deepEqual(names(base), ["claude"]);
  assert.deepEqual(names({ ...base, harnesses: { cur: { agent: "cursor" }, plain: {} } }), ["claude", "cursor"]);
});

test("listSessions: a remote-harness usage record keeps the host IT RAN on, not today's config value (#829)", async () => {
  /** @param {any} [rec] */
  const rig = (rec) => {
    const cfg = /** @type {any} */ ({
      repoPath: "/w/acme",
      repos: [mono],
      harnesses: { worker: { remote: { host: "w2.example", workDir: "/w" } } },
      pipeline: [{ id: "code", harness: "worker" }],
    });
    const store = { readUsage: () => [rec] };
    return listSessions(cfg, "42", store);
  };
  const withHost = rig({ ref: "42", sessionId: "sh-1", stepId: "code", startedAt: "2026-01-01T00:00:00Z", agent: "claude", harness: "worker", remoteCwd: "/w/42", host: "w1.example" });
  const entry = withHost.find((s) => s.id === "sh-1");
  assert.ok(entry?.remote, "the remote entry is listed");
  assert.equal(entry?.remote?.host, "w1.example", "the host the run happened on — the re-point guard (resume) compares against IT");
  assert.equal(entry?.remote?.harness, "worker");
  assert.equal(entry?.remote?.cwd, "/w/42");
  // an older record without `host` still falls back to the configured one
  const legacy = rig({ ref: "42", sessionId: "sh-2", stepId: "code", startedAt: "2026-01-01T00:00:00Z", agent: "claude", harness: "worker", remoteCwd: "/w/42" });
  assert.equal(legacy.find((s) => s.id === "sh-2")?.remote?.host, "w2.example");
});
