import "./_setup.js"; // first: isolate AGENTHOOK_HOME even for single-file `node --test` runs
// `dismiss` as the escape hatch for a leftover overlapGuard lock (#930).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setup } from "./_ops-helpers.js";

/** @param {string} dir @param {Record<string, any>} e */
const seed = (dir, e) => fs.appendFileSync(path.join(dir, "events.jsonl"), JSON.stringify({ ts: "2026-10-25T00:00:00Z", step: "code", ...e }) + "\n");

/** A lock + predicted paths on `ref`. @param {ReturnType<typeof setup>} s @param {string} ref */
const lock = (s, ref) => {
  s.store.setLock(ref, { paths: ["src/a.js"], stepId: "code" });
  s.store.setPredictedPaths(ref, ["src/a.js"]);
};
/** @param {ReturnType<typeof setup>} s @param {string} ref @param {string} blockedBy */
const wait = (s, ref, blockedBy) => s.store.setOverlap(ref, { stepId: "code", blockedBy, heldAt: "x" });

for (const [label, reason] of [["failed", "x"], ["cancelled", "cancelled by operator"]]) {
  test(`dismiss on a ${label} ref frees its lock and re-offers only its own waiters`, async () => {
    const s = setup({ overlapGuard: true });
    seed(s.dir, { event: "failed", ref: "A", reason });
    lock(s, "A");
    wait(s, "B", "A");
    wait(s, "C", "Z");
    assert.deepEqual(await s.ops.dismiss({ ref: "A" }), { ref: "A", dismissed: true, releasedLock: true });
    assert.equal(s.store.getLock("A"), undefined);
    assert.equal(s.store.getPredictedPaths("A"), undefined);
    assert.equal(s.store.getOverlap("B"), undefined);
    assert.equal(s.store.getOverlap("C")?.blockedBy, "Z");
    assert.deepEqual(s.events, [
      ["overlap_released", "B", "code", { blockedBy: "A" }],
      ["dismissed", "A", "", { by: "operator" }],
    ]);
    assert.deepEqual(s.intaken, [[[{ kind: "pipeline", ref: "B", stepId: "code", dedupKey: "overlap:A:B" }], { force: true }]]);
  });
}

test("dismiss on a failed ref with no lock: plain result, nothing intaken", async () => {
  const s = setup({ overlapGuard: true });
  seed(s.dir, { event: "failed", ref: "A", reason: "x" });
  assert.deepEqual(await s.ops.dismiss({ ref: "A" }), { ref: "A", dismissed: true });
  assert.deepEqual(s.intaken, []);
});

test("dismiss on a failed ref with no lock still re-offers a wait left behind", async () => {
  const s = setup({ overlapGuard: true });
  seed(s.dir, { event: "failed", ref: "A", reason: "x" });
  wait(s, "B", "A");
  assert.deepEqual(await s.ops.dismiss({ ref: "A" }), { ref: "A", dismissed: true });
  assert.equal(s.intaken.length, 1);
});

test("dismiss refused for a running, queued or held ref leaves the lock and waits", async () => {
  const s = setup({ overlapGuard: true });
  s.store.setRunning("R", { stepId: "code", startedAt: "x" });
  s.store.setHeld("H", { stepId: "code", heldAt: "x" });
  s.queue.enqueue({ kind: "pipeline", ref: "X", stepId: "code", dedupKey: "x" });
  s.queue.enqueue({ kind: "pipeline", ref: "Q", stepId: "code", dedupKey: "q" });
  for (const [ref, why] of [["R", /is running/], ["Q", /is queued/], ["H", /is held/]]) {
    lock(s, String(ref));
    wait(s, `w${ref}`, String(ref));
    await assert.rejects(() => s.ops.dismiss({ ref }), /** @type {RegExp} */ (why));
    assert.ok(s.store.getLock(String(ref)));
    assert.equal(s.store.getOverlap(`w${ref}`)?.blockedBy, ref);
  }
  assert.deepEqual(s.intaken, []);
});

test("dismiss on a prNeeds row keeps its lock and waits", async () => {
  const s = setup({ overlapGuard: true });
  s.cfg.forge = { type: "github", owner: "o", repo: "r" };
  seed(s.dir, { event: "run_start", ref: "P" });
  s.store.setRefMeta("P", { pr: 5 });
  lock(s, "P");
  wait(s, "B", "P");
  assert.deepEqual(await s.ops.dismiss({ ref: "P" }), { ref: "P", dismissed: true });
  assert.ok(s.store.getLock("P"));
  assert.equal(s.store.getOverlap("B")?.blockedBy, "P");
  assert.deepEqual(s.intaken, []);
});

test("dismiss with the guard off leaves a stale lock and wait alone", async () => {
  const s = setup();
  seed(s.dir, { event: "failed", ref: "A", reason: "x" });
  lock(s, "A");
  wait(s, "B", "A");
  assert.deepEqual(await s.ops.dismiss({ ref: "A" }), { ref: "A", dismissed: true });
  assert.ok(s.store.getLock("A"));
  assert.ok(s.store.getOverlap("B"));
});

test("a release that throws leaves the ref dismissable", async () => {
  const s = setup({ overlapGuard: true });
  seed(s.dir, { event: "failed", ref: "A", reason: "x" });
  lock(s, "A");
  s.store.clearLock = () => {
    throw new Error("disk");
  };
  await assert.rejects(() => s.ops.dismiss({ ref: "A" }), /disk/);
  assert.equal(s.events.filter((e) => e[0] === "dismissed").length, 0);
});
