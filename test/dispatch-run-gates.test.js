import "./_setup.js"; // first: isolate AGENTHOOK_HOME even for single-file `node --test` runs
// Unit tests for run-gates.js preRunGates (#864): each early return, and the `{repo, tookLock}`
// pass-through once every gate clears. Integration coverage of the same gates through the real
// dispatcher lives in test/dispatch-gates.test.js (epic) and test/overlap.test.js (overlap hold).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { preRunGates } from "../src/dispatch/run-gates.js";
import { missingInstructions } from "../src/dispatch/prompt.js";
import { createStore } from "../src/store/index.js";
import { tmpDir } from "./_dispatch-helpers.js";

/** @param {{store?: any, cfgOver?: any, adapterOver?: any, resolveRoute?: Function}} [o] */
function deps({ store, cfgOver, adapterOver, resolveRoute } = {}) {
  /** @type {any[]} */
  const events = [];
  const cfg = { overlapGuard: false, ...cfgOver };
  const adapter = {
    advance: async () => {},
    ...adapterOver,
  };
  const emit = (event, ref, step, extra) => events.push({ event, ref, step, ...extra });
  const leaveCalls = [];
  const leavePipeline = (ref) => leaveCalls.push(ref);
  return { cfg, store, emit, adapter, resolveRoute: resolveRoute ?? (() => ({ repo: { id: "r", path: "/repo" } })), leavePipeline, events, leaveCalls };
}

const job = { kind: "pipeline", ref: "42", stepId: "code", dedupKey: "k:code" };
const task = { ref: "42", name: "t", url: "u", completed: false, assignedToUs: true };

test("preRunGates: an epic returns done, no setRefMeta, one epic_skipped event", async () => {
  const dir = tmpDir();
  const store = createStore(dir);
  const d = deps({ store });
  const result = await preRunGates(d, job, { id: "code" }, { ...task, isEpic: true });
  assert.deepEqual(result, { done: { kind: "pipeline", ref: "42", name: "t", url: "u", code: 0 } });
  assert.equal(store.getRefMeta("42"), undefined, "setRefMeta never ran for an epic");
  assert.deepEqual(d.events.map((e) => e.event), ["epic_skipped"]);
});

test("preRunGates: unrouted holds — advance(hold), setHeld, blocked event, done", async () => {
  const dir = tmpDir();
  const store = createStore(dir);
  /** @type {any[]} */
  const advanced = [];
  const d = deps({
    store,
    adapterOver: { advance: async (ref, stepId, verdict) => advanced.push([ref, stepId, verdict.outcome]) },
    resolveRoute: () => ({ error: "ambiguous", message: "no repo matched" }),
  });
  const result = await preRunGates(d, job, { id: "code" }, task);
  assert.deepEqual(result, { done: { kind: "pipeline", ref: "42", name: "t", url: "u", code: 0 } });
  assert.equal(store.getHeld("42")?.reason, "no repo matched");
  assert.deepEqual(advanced, [["42", "code", "hold"]]);
  assert.deepEqual(d.events.map((e) => e.event), ["blocked"]);
});

test("preRunGates: a manual step drains and leaves the pipeline, done, no agent gates reached", async () => {
  const dir = tmpDir();
  const store = createStore(dir);
  const d = deps({ store });
  const step = { id: "done", manual: true, drainWorktree: false };
  const result = await preRunGates(d, job, step, task);
  assert.deepEqual(result, { done: { kind: "pipeline", ref: "42", name: "t", url: "u", code: 0 } });
  assert.deepEqual(d.leaveCalls, [], "drainWorktree:false never calls leavePipeline");
});

test("preRunGates: an overlap-release reply for a reassigned/completed ref is skipped — done, no store mutation", async () => {
  const dir = tmpDir();
  const store = createStore(dir);
  const d = deps({ store, cfgOver: { overlapGuard: true } });
  const releaseJob = { ...job, dedupKey: "overlap:A" };
  const result = await preRunGates(d, releaseJob, { id: "code", createsWorktree: true }, { ...task, assignedToUs: false });
  assert.deepEqual(result, { done: { kind: "pipeline", ref: "42", name: "t", url: "u", code: 0 } });
  assert.equal(store.getLock("42"), undefined, "no lock taken for a skipped release");
  assert.equal(store.getAttempt("42", "code"), 0, "no attempt bump for a skipped release");
  assert.deepEqual(d.events, [], "no event for the fail-closed assignee skip");
});

test("preRunGates: a manual step with drainWorktree:true drains, clears, leaves the pipeline, done", async () => {
  const dir = tmpDir();
  const store = createStore(dir);
  store.bumpAttempt("42", "done");
  store.setFindings("42", { target: "done", fromStep: "code", text: "x" });
  store.setHeld("42", { stepId: "done", reason: "r", heldAt: new Date().toISOString() });
  const d = deps({ store, resolveRoute: () => ({ repo: { id: "r", path: "/tmp/does-not-exist-864" } }) });
  const step = { id: "done", manual: true, drainWorktree: true };
  const result = await preRunGates(d, job, step, { ...task, completed: true });
  assert.deepEqual(result, { done: { kind: "pipeline", ref: "42", name: "t", url: "u", code: 0 } });
  assert.deepEqual(d.leaveCalls, ["42"], "drainWorktree:true calls leavePipeline");
  assert.equal(store.getAttempt("42", "done"), 0, "attempts cleared");
  assert.equal(store.getFindings("42"), undefined, "findings cleared");
  assert.equal(store.getHeld("42"), undefined, "held cleared");
  assert.deepEqual(d.events.map((e) => e.event), ["pipeline_done", "board_done"]);
});

test("preRunGates: an open blocker rests the ref — done, no store mutation", async () => {
  const dir = tmpDir();
  const store = createStore(dir);
  const d = deps({ store, adapterOver: { openBlockers: async () => ["#1"] } });
  const result = await preRunGates(d, job, { id: "code" }, task);
  assert.deepEqual(result, { done: { kind: "pipeline", ref: "42", name: "t", url: "u", code: 0 } });
  assert.equal(store.getAttempt("42", "code"), 0);
});

test("preRunGates: an overlap lock rests the ref — done, overlap.json, overlap_held, no lock taken", async () => {
  const dir = tmpDir();
  const store = createStore(dir);
  store.setLock("A", { paths: ["src/"], stepId: "code" });
  store.setPredictedPaths("42", ["src/a.js"]);
  const d = deps({ store, cfgOver: { overlapGuard: true } });
  const step = { id: "code", createsWorktree: true };
  const result = await preRunGates(d, job, step, task);
  assert.deepEqual(result, { done: { kind: "pipeline", ref: "42", name: "t", url: "u", code: 0 } });
  assert.equal(store.getLock("42"), undefined, "a held ref takes no lock");
  assert.equal(store.getOverlap("42")?.blockedBy, "A");
  assert.deepEqual(d.events.map((e) => e.event), ["overlap_held"]);
});

test("preRunGates: every gate clears — returns {repo, tookLock:true} when a lock was taken", async () => {
  const dir = tmpDir();
  const store = createStore(dir);
  store.setPredictedPaths("42", ["src/a.js"]);
  const d = deps({ store, cfgOver: { overlapGuard: true } });
  const step = { id: "code", createsWorktree: true };
  const result = await preRunGates(d, job, step, task);
  assert.deepEqual(result, { repo: { id: "r", path: "/repo" }, tookLock: true });
  assert.deepEqual(store.getLock("42")?.paths, ["src/a.js"]);
});

test("preRunGates: every gate clears with overlapGuard off — {repo, tookLock:false}", async () => {
  const dir = tmpDir();
  const store = createStore(dir);
  const d = deps({ store });
  const result = await preRunGates(d, job, { id: "code" }, task);
  assert.deepEqual(result, { repo: { id: "r", path: "/repo" }, tookLock: false });
});

// --- missing standing-instructions files hold instead of running (#918) ---

test("preRunGates: a missing step.instructionsFile holds — no lock, blocked event, advance(hold), setHeld", async () => {
  const dir = tmpDir();
  const store = createStore(dir);
  const missing = path.join(dir, "none.md");
  /** @type {any[]} */
  const advanced = [];
  const d = deps({
    store,
    cfgOver: { overlapGuard: true },
    adapterOver: { advance: async (ref, stepId, verdict) => advanced.push([ref, stepId, verdict.outcome]) },
  });
  const step = { id: "code", instructionsFile: missing, createsWorktree: true };
  const result = await preRunGates(d, job, step, task);
  assert.deepEqual(result, { done: { kind: "pipeline", ref: "42", name: "t", url: "u", code: 0 } });
  assert.match(store.getHeld("42")?.reason, new RegExp(`instructions file missing for step "code": ${missing.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.deepEqual(advanced, [["42", "code", "hold"]]);
  assert.deepEqual(d.events.map((e) => e.event), ["blocked"]);
  assert.equal(store.getLock("42"), undefined, "no lock taken when held on missing instructions");
});

test("preRunGates: a missing repo.instructionsFile holds the ticket routed to that repo", async () => {
  const dir = tmpDir();
  const store = createStore(dir);
  const missing = path.join(dir, "repo-none.md");
  const d = deps({ store, resolveRoute: () => ({ repo: { id: "r", path: "/repo", instructionsFile: missing } }) });
  const result = await preRunGates(d, job, { id: "code" }, task);
  assert.deepEqual(result, { done: { kind: "pipeline", ref: "42", name: "t", url: "u", code: 0 } });
  assert.match(store.getHeld("42")?.reason, /repo "r" instructions file/);
});

test("preRunGates: an explicitly-set top-level instructionsFile missing holds a step with no own file", async () => {
  const dir = tmpDir();
  const store = createStore(dir);
  const missing = path.join(dir, "default-none.md");
  const d = deps({ store, cfgOver: { instructionsFile: missing, instructionsFileSet: true } });
  const result = await preRunGates(d, job, { id: "code" }, task);
  assert.deepEqual(result, { done: { kind: "pipeline", ref: "42", name: "t", url: "u", code: 0 } });
  assert.match(store.getHeld("42")?.reason, /instructions file missing for step "code"/);
});

test("preRunGates: an implicit (unset) top-level instructionsFile that's missing still runs", async () => {
  const dir = tmpDir();
  const store = createStore(dir);
  const missing = path.join(dir, "implicit-none.md");
  const d = deps({ store, cfgOver: { instructionsFile: missing, instructionsFileSet: false } });
  const result = await preRunGates(d, job, { id: "code" }, task);
  assert.deepEqual(result, { repo: { id: "r", path: "/repo" }, tookLock: false });
});

test("preRunGates: an existing but empty step.instructionsFile runs", async () => {
  const dir = tmpDir();
  const store = createStore(dir);
  const file = path.join(dir, "empty.md");
  fs.writeFileSync(file, "   \n");
  const d = deps({ store });
  const step = { id: "code", instructionsFile: file };
  const result = await preRunGates(d, job, step, task);
  assert.deepEqual(result, { repo: { id: "r", path: "/repo" }, tookLock: false });
});

test("preRunGates: an owner @agent resume (trigger: dedupKey) is still held while instructions are missing — no bypass", async () => {
  const dir = tmpDir();
  const store = createStore(dir);
  const missing = path.join(dir, "trigger-none.md");
  const d = deps({ store });
  const resumeJob = { ...job, dedupKey: "trigger:owner" };
  const step = { id: "code", instructionsFile: missing };
  const result = await preRunGates(d, resumeJob, step, task);
  assert.deepEqual(result, { done: { kind: "pipeline", ref: "42", name: "t", url: "u", code: 0 } });
  assert.ok(store.getHeld("42"), "held even though trigger: bypasses the blocker gate");
});

// --- missingInstructions (src/dispatch/prompt.js) ---

test("missingInstructions: reports repo scope only when repo.instructionsFile is set and missing", async () => {
  const dir = tmpDir();
  const missing = path.join(dir, "repo.md");
  const cfg = { instructionsFile: path.join(dir, "default.md"), instructionsFileSet: false };
  assert.deepEqual(missingInstructions(cfg, {}, { id: "r", path: "/x", instructionsFile: missing }), [{ path: missing, scope: "repo" }]);
  assert.deepEqual(missingInstructions(cfg, {}, { id: "r", path: "/x" }), []);
});

test("missingInstructions: a step.instructionsFile short-circuits the default", async () => {
  const dir = tmpDir();
  const missingStep = path.join(dir, "step.md");
  const cfg = { instructionsFile: path.join(dir, "default-also-missing.md"), instructionsFileSet: true };
  assert.deepEqual(missingInstructions(cfg, { id: "code", instructionsFile: missingStep }, { id: "r", path: "/x" }), [{ path: missingStep, scope: "step" }]);
});

test("missingInstructions: the default only counts when cfg.instructionsFileSet", async () => {
  const dir = tmpDir();
  const missingDefault = path.join(dir, "default.md");
  assert.deepEqual(missingInstructions({ instructionsFile: missingDefault, instructionsFileSet: true }, {}, { id: "r", path: "/x" }), [{ path: missingDefault, scope: "default" }]);
  assert.deepEqual(missingInstructions({ instructionsFile: missingDefault, instructionsFileSet: false }, {}, { id: "r", path: "/x" }), []);
});

test("missingInstructions: an existing, even empty, file is never missing", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "ok.md");
  fs.writeFileSync(file, "");
  assert.deepEqual(missingInstructions({ instructionsFile: file, instructionsFileSet: true }, {}, { id: "r", path: "/x" }), []);
});
