import "./_setup.js"; // first: isolate AGENTHOOK_HOME even for single-file `node --test` runs
// Crash recovery (#919): an orphaned run (the receiver died mid-step, the agent kept going) may
// have left behind its own verdict file, fresh and complete. recoverableVerdict (pure gates) and
// recoverInterrupted (the loop, through the real dispatcher's recover() hook — no agent spawned,
// no network) are exercised together so a passing gate is proven to reach adapter.advance with
// the agent's own outcome, not the "interrupted by restart" fail.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDispatcher } from "../src/dispatch/index.js";
import { recoverInterrupted } from "../src/engine/recovery.js";
import { recoverableVerdict } from "../src/dispatch/recover.js";
import { verdictPathFor } from "../src/dispatch/spawn.js";
import { createStore } from "../src/store/index.js";

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "agenthook-recovery-"));

/** @param {{dir?: string, cfgOver?: any}} [o] */
function harness({ dir = tmpDir(), cfgOver = {} } = {}) {
  const cfg = /** @type {any} */ ({
    pipeline: [{ id: "code" }, { id: "review" }, { id: "done", manual: true, drainWorktree: true }],
    claudeBin: "/bin/true",
    repoPath: dir,
    worktreePrefix: path.join(dir, "wt"),
    dataDir: dir,
    logDir: dir,
    instructionsFile: path.join(dir, "none.md"),
    ...cfgOver,
  });
  const store = createStore(dir);
  /** @type {any[]} */
  const advanced = [];
  /** @type {any[]} */
  const events = [];
  const adapter = /** @type {any} */ ({
    describe: () => ({ platform: "GitHub", taskNoun: "issue", trigger: "@agent", commentHowTo: "comment" }),
    advance: async (/** @type {string} */ ref, /** @type {string} */ stepId, /** @type {any} */ verdict) => advanced.push({ ref, stepId, verdict }),
  });
  const emit = (/** @type {string} */ event, /** @type {string} */ ref, /** @type {string} */ stepId, /** @type {any} */ extra) => events.push({ event, ref, stepId, ...extra });
  const run = createDispatcher(cfg, adapter, undefined, store, emit);
  return { dir, cfg, store, adapter, advanced, events, run };
}

/** Run recoverInterrupted with console.log/error silenced (the loop logs every gate). */
async function recoverSilently(...args) {
  const log = console.log, err = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    // @ts-ignore - test helper, variadic forward
    await recoverInterrupted(...args);
  } finally {
    console.log = log;
    console.error = err;
  }
}

const ago = (ms) => new Date(Date.now() - ms).toISOString();
const ahead = (ms) => new Date(Date.now() + ms).toISOString();

test("recoverInterrupted: a fresh host advance verdict is applied through finishStep, not failed", async () => {
  const h = harness();
  h.store.setRunning("42", { stepId: "code", startedAt: ago(60_000), pid: 999999, executor: "host", agent: "claude" });
  h.store.markSeen("step:code:42");
  const file = verdictPathFor(h.cfg, "code", "42");
  fs.writeFileSync(file, JSON.stringify({ outcome: "advance", reason: "looks done" }));

  await recoverSilently(h.store, h.adapter, () => {}, undefined, { cfg: h.cfg }, {
    recover: h.run.recover,
    isAlive: () => false,
  });

  assert.equal(h.advanced.length, 1);
  assert.equal(h.advanced[0].ref, "42");
  assert.equal(h.advanced[0].stepId, "code");
  assert.equal(h.advanced[0].verdict.outcome, "advance");
  const end = h.events.find((e) => e.event === "run_end");
  assert.ok(end, "run_end fired");
  assert.equal(end.verdictSource, "recovered");
  assert.deepEqual(h.store.listRunning(), {});
  assert.equal(h.store.hasSeen("step:code:42"), false);
});

test("recoverInterrupted: a stale verdict (mtime before startedAt) is still failed as interrupted", async () => {
  const h = harness();
  const file = verdictPathFor(h.cfg, "code", "42");
  fs.writeFileSync(file, JSON.stringify({ outcome: "advance" })); // written now
  h.store.setRunning("42", { stepId: "code", startedAt: ahead(60_000), pid: 999999, executor: "host", agent: "claude" }); // "started" after the file's mtime

  await recoverSilently(h.store, h.adapter, () => {}, undefined, { cfg: h.cfg }, { recover: h.run.recover, isAlive: () => false });

  assert.deepEqual(h.advanced.map((a) => [a.ref, a.stepId, a.verdict.outcome, a.verdict.reason]), [["42", "code", "fail", "interrupted by restart"]]);
});

test("recoverInterrupted: an unparseable verdict fails even when the step opts out with requireVerdict:false", async () => {
  const h = harness({ cfgOver: { pipeline: [{ id: "code", requireVerdict: false }, { id: "review" }, { id: "done", manual: true, drainWorktree: true }] } });
  const file = verdictPathFor(h.cfg, "code", "42");
  fs.writeFileSync(file, "not json");
  h.store.setRunning("42", { stepId: "code", startedAt: ago(60_000), pid: 999999, executor: "host", agent: "claude" });

  await recoverSilently(h.store, h.adapter, () => {}, undefined, { cfg: h.cfg }, { recover: h.run.recover, isAlive: () => false });

  assert.deepEqual(h.advanced.map((a) => a.verdict.outcome), ["fail"]);
});

test("recoverInterrupted: a live pid is never applied, and isAlive is the only thing consulted (no signal)", async () => {
  const h = harness();
  const file = verdictPathFor(h.cfg, "code", "42");
  fs.writeFileSync(file, JSON.stringify({ outcome: "advance" }));
  h.store.setRunning("42", { stepId: "code", startedAt: ago(60_000), pid: 123, executor: "host", agent: "claude" });
  let checkedPid;
  await recoverSilently(h.store, h.adapter, () => {}, undefined, { cfg: h.cfg }, {
    recover: h.run.recover,
    isAlive: (pid) => {
      checkedPid = pid;
      return true;
    },
  });
  assert.equal(checkedPid, 123);
  assert.deepEqual(h.advanced.map((a) => a.verdict.outcome), ["fail"]);
});

test("recoverInterrupted: no verdict file on disk fails as before", async () => {
  const h = harness();
  h.store.setRunning("42", { stepId: "code", startedAt: ago(60_000), pid: 999999, executor: "host", agent: "claude" });
  await recoverSilently(h.store, h.adapter, () => {}, undefined, { cfg: h.cfg }, { recover: h.run.recover, isAlive: () => false });
  assert.deepEqual(h.advanced.map((a) => a.verdict.outcome), ["fail"]);
});

test("recoverInterrupted: ssh/remote runs are never applied", async () => {
  const h = harness();
  const file = verdictPathFor(h.cfg, "code", "42");
  fs.writeFileSync(file, JSON.stringify({ outcome: "advance" }));
  h.store.setRunning("42", { stepId: "code", startedAt: ago(60_000), pid: 999999, executor: "ssh", agent: "claude", host: "worker.test" });
  await recoverSilently(h.store, h.adapter, () => {}, undefined, { cfg: h.cfg }, { recover: h.run.recover, isAlive: () => false, hasSsh: true });
  assert.deepEqual(h.advanced.map((a) => a.verdict.outcome), ["fail"]);
});

test("recoverableVerdict: a `host` field (a remote-harness run) fails even with executor=\"host\" — info.host alone is disqualifying", () => {
  const dir = tmpDir();
  const file = path.join(dir, "verdicts", "42-code.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ outcome: "advance" }));
  const info = { stepId: "code", startedAt: ago(60_000), pid: 999999, executor: "host", host: "worker.test" };
  const gate = recoverableVerdict(info, "42", { dataDir: dir, reap: null, isAlive: () => false, hasSandbox: false, hasSsh: false });
  assert.ok("reason" in gate, "expected a reason");
});

test("recoverableVerdict: a sandboxed run whose ref/step shows up in the reap's runs is not recoverable", () => {
  const dir = tmpDir();
  const info = { stepId: "code", startedAt: ago(60_000), pid: 999999, executor: "sandbox" };
  const file = path.join(dir, "verdicts", "run-42-code", "verdict.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ outcome: "advance" }));
  const gate = recoverableVerdict(info, "42", { dataDir: dir, reap: { containers: [], networks: [], runs: ["42/code"], unattributed: 0 }, isAlive: () => false, hasSandbox: true, hasSsh: false });
  assert.ok("reason" in gate, gate.reason ?? "expected a reason");
});

test("recoverableVerdict: a sandboxed run is not recoverable when the reap never ran, or had unattributed containers", () => {
  const dir = tmpDir();
  const info = { stepId: "code", startedAt: ago(60_000), pid: 999999, executor: "sandbox" };
  const file = path.join(dir, "verdicts", "run-42-code", "verdict.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ outcome: "advance" }));
  assert.ok("reason" in recoverableVerdict(info, "42", { dataDir: dir, reap: null, isAlive: () => false, hasSandbox: true, hasSsh: false }));
  assert.ok("reason" in recoverableVerdict(info, "42", { dataDir: dir, reap: { containers: [], networks: [], runs: [], unattributed: 1 }, isAlive: () => false, hasSandbox: true, hasSsh: false }));
});

test("recoverableVerdict: a sandboxed run whose reap ran clean, with no unattributed containers and this run not among `runs`, IS recoverable — and never deletes the verdict file via sandboxVerdictPathFor/executor.paths()", () => {
  const dir = tmpDir();
  const info = { stepId: "code", startedAt: ago(60_000), pid: 999999, executor: "sandbox" };
  const file = path.join(dir, "verdicts", "run-42-code", "verdict.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ outcome: "advance" }));
  const gate = recoverableVerdict(info, "42", { dataDir: dir, reap: { containers: [], networks: [], runs: [], unattributed: 0 }, isAlive: () => false, hasSandbox: true, hasSsh: false });
  assert.ok("verdict" in gate, /** @type {any} */ (gate).reason);
  assert.equal(gate.verdict.outcome, "advance");
  assert.equal(fs.existsSync(file), true, "the gate only reads the file — it must still be there");
});

test("recoverInterrupted: a recovered `changes` verdict goes through guardChanges — at the step's attempt cap it becomes fail", async () => {
  const h = harness();
  for (let i = 0; i < 3; i++) h.store.bumpAttempt("42", "code"); // DEFAULT_MAX_ATTEMPTS
  const file = verdictPathFor(h.cfg, "review", "42");
  fs.writeFileSync(file, JSON.stringify({ outcome: "changes", reason: "needs another pass" }));
  h.store.setRunning("42", { stepId: "review", startedAt: ago(60_000), pid: 999999, executor: "host", agent: "claude" });

  await recoverSilently(h.store, h.adapter, () => {}, undefined, { cfg: h.cfg }, { recover: h.run.recover, isAlive: () => false });

  assert.equal(h.advanced.length, 1);
  assert.equal(h.advanced[0].verdict.outcome, "fail");
  assert.match(h.advanced[0].verdict.reason, /changes loop hit cap/);
});

test("recoverInterrupted: without a recover hook, an otherwise-recoverable run still falls into the fail lane (no board poll, nothing to apply with)", async () => {
  const h = harness();
  const file = verdictPathFor(h.cfg, "code", "42");
  fs.writeFileSync(file, JSON.stringify({ outcome: "advance" }));
  h.store.setRunning("42", { stepId: "code", startedAt: ago(60_000), pid: 999999, executor: "host", agent: "claude" });
  await recoverSilently(h.store, h.adapter, () => {}, undefined, { cfg: h.cfg }, { isAlive: () => false });
  assert.deepEqual(h.advanced.map((a) => a.verdict.outcome), ["fail"]);
});

test("recoverInterrupted: never polls the board (listResting is not called)", async () => {
  const h = harness();
  const file = verdictPathFor(h.cfg, "code", "42");
  fs.writeFileSync(file, JSON.stringify({ outcome: "advance" }));
  h.store.setRunning("42", { stepId: "code", startedAt: ago(60_000), pid: 999999, executor: "host", agent: "claude" });
  let listRestingCalls = 0;
  h.adapter.listResting = () => { listRestingCalls++; return []; };
  await recoverSilently(h.store, h.adapter, () => {}, undefined, { cfg: h.cfg }, { recover: h.run.recover, isAlive: () => false });
  assert.equal(listRestingCalls, 0);
});

test("recoverableVerdict: an \"advance\" verdict on a step with a gate is not recoverable — the gate never ran", () => {
  const dir = tmpDir();
  const cfg = /** @type {any} */ ({ pipeline: [{ id: "code", gate: "npm test" }] });
  const file = path.join(dir, "verdicts", "42-code.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ outcome: "advance" }));
  const info = { stepId: "code", startedAt: ago(60_000), pid: 999999, executor: "host" };
  const gate = recoverableVerdict(info, "42", { dataDir: dir, reap: null, isAlive: () => false, hasSandbox: false, hasSsh: false, cfg });
  assert.ok("reason" in gate, "expected a reason");
  assert.match(gate.reason, /gate/);
});

test("recoverableVerdict: a non-advance verdict on a gated step still recovers — the gate only vetoes advance", () => {
  const dir = tmpDir();
  const cfg = /** @type {any} */ ({ pipeline: [{ id: "review", gate: "npm test" }] });
  const file = path.join(dir, "verdicts", "42-review.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ outcome: "hold", reason: "needs a human" }));
  const info = { stepId: "review", startedAt: ago(60_000), pid: 999999, executor: "host" };
  const gate = recoverableVerdict(info, "42", { dataDir: dir, reap: null, isAlive: () => false, hasSandbox: false, hasSsh: false, cfg });
  assert.ok("verdict" in gate, /** @type {any} */ (gate).reason);
  assert.equal(gate.verdict.outcome, "hold");
});

test("recoverableVerdict: a pre-#919 record (no executor) with a sandbox in the profile is not recoverable", () => {
  const dir = tmpDir();
  const file = path.join(dir, "verdicts", "42-code.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ outcome: "advance" }));
  const info = { stepId: "code", startedAt: ago(60_000), pid: 999999 }; // no `executor` field
  const gate = recoverableVerdict(info, "42", { dataDir: dir, reap: null, isAlive: () => false, hasSandbox: true, hasSsh: false });
  assert.ok("reason" in gate, "expected a reason");
});

test("recoverableVerdict: a pre-#919 record (no executor) with neither sandbox nor ssh in the profile recovers as a host run", () => {
  const dir = tmpDir();
  const file = path.join(dir, "verdicts", "42-code.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ outcome: "advance" }));
  const info = { stepId: "code", startedAt: ago(60_000), pid: 999999 }; // no `executor` field
  const gate = recoverableVerdict(info, "42", { dataDir: dir, reap: null, isAlive: () => false, hasSandbox: false, hasSsh: false });
  assert.ok("verdict" in gate, /** @type {any} */ (gate).reason);
  assert.equal(gate.verdict.outcome, "advance");
});
