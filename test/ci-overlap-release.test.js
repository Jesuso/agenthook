// #924: a red-CI bounce that hits the `changes` cap turns into `fail` but used to leave the
// ref's overlapGuard lock in place forever. Covers the `bounceCi` fail-cleanup path only —
// see test/dispatch-forge.test.js for the non-overlap cap-bounce assertions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ciHarness, ciJob } from "./_ci-helpers.js";

test("ci: a capped bounce with overlapGuard on releases the lock and re-offers a waiting ref", async () => {
  const h = ciHarness({ overlapGuard: true });
  for (let i = 0; i < 3; i++) h.store.bumpAttempt("7", "code"); // DEFAULT_MAX_ATTEMPTS
  h.store.setLock("7", ["src/a.js"]);
  h.store.setPredictedPaths("7", ["src/a.js"]);
  h.store.setOverlap("8", { stepId: "code", blockedBy: "7" });

  const log = console.log;
  console.log = () => {};
  try {
    await h.run(ciJob(2));
  } finally {
    console.log = log;
  }

  assert.equal(h.advances.length, 1);
  assert.equal(h.advances[0].outcome, "fail");
  assert.equal(h.store.getLock("7"), undefined, "lock released");
  assert.equal(h.store.getPredictedPaths("7"), undefined, "predicted paths cleared");
  assert.equal(h.store.getOverlap("8"), undefined, "waiter's overlap wait cleared");
  assert.ok(h.events.some((e) => e.event === "overlap_released" && e.ref === "8" && e.blockedBy === "7"));
  assert.equal(h.intaken.length, 1);
  assert.deepEqual(h.intaken[0].jobs, [{ kind: "pipeline", ref: "8", stepId: "code", dedupKey: "overlap:7:8" }]);
});

test("ci: a non-capped bounce (changes) does not release the lock, even with overlapGuard on", async () => {
  const h = ciHarness({ overlapGuard: true });
  h.store.setLock("7", ["src/a.js"]);

  await h.run(ciJob(2));

  assert.equal(h.advances.length, 1);
  assert.equal(h.advances[0].outcome, "changes");
  assert.deepEqual(h.store.getLock("7"), ["src/a.js"], "still locked — not a terminal fail");
});

test("ci: a capped bounce with overlapGuard off leaves no lock state to touch", async () => {
  const h = ciHarness();
  for (let i = 0; i < 3; i++) h.store.bumpAttempt("7", "code");

  await h.run(ciJob(2));

  assert.equal(h.advances.length, 1);
  assert.equal(h.advances[0].outcome, "fail");
  assert.equal(h.store.getLock("7"), undefined);
  assert.equal(h.intaken.length, 0);
});
