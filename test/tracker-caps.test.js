import "./_setup.js"; // first: isolate AGENTHOOK_HOME even for single-file `node --test` runs
// Tracker capabilities (#892): static per-type metadata callers read instead of branching on
// `cfg.provider`'s name — available from config alone, no live adapter needed.
import test from "node:test";
import assert from "node:assert/strict";
import { TRACKER_CAPS, TRACKERS, trackerCaps } from "../src/trackers/index.js";

test("TRACKER_CAPS has one entry per registered tracker", () => {
  assert.deepEqual(Object.keys(TRACKER_CAPS).sort(), Object.keys(TRACKERS).sort());
});

test("only github / github-projects declare githubAuth", () => {
  for (const type of Object.keys(TRACKER_CAPS)) {
    assert.equal(trackerCaps(type).githubAuth, type === "github" || type === "github-projects", type);
  }
});

test("only local has needsToken false", () => {
  for (const type of Object.keys(TRACKER_CAPS)) {
    assert.equal(trackerCaps(type).needsToken, type !== "local", type);
  }
});

test("repository() resolves a github/github-projects tracker's repository field, else owner+repo, else null", () => {
  for (const type of ["github", "github-projects"]) {
    assert.equal(trackerCaps(type).repository({ repository: "Jesuso/agenthook" }), "Jesuso/agenthook");
    assert.equal(trackerCaps(type).repository({ owner: "Jesuso", repo: "agenthook" }), "Jesuso/agenthook");
    assert.equal(trackerCaps(type).repository({}), null);
  }
});

test("repository() is null for every tracker that isn't backed by a single GitHub repo", () => {
  for (const type of ["asana", "jira", "local", "linear"]) {
    assert.equal(trackerCaps(type).repository({ repository: "Jesuso/agenthook", owner: "Jesuso", repo: "agenthook" }), null, type);
  }
});

test("trackerCaps fails closed for an unknown tracker type (needsToken true, nothing GitHub-specific)", () => {
  const caps = trackerCaps("not-a-real-tracker");
  assert.equal(caps.needsToken, true);
  assert.equal(caps.githubAuth, false);
  assert.equal(caps.repository({ repository: "a/b" }), null);
});
