import "./_setup.js"; // first: isolate AGENTHOOK_HOME even for single-file `node --test` runs
// Tracker capabilities (#892, #897): static per-type metadata callers read instead of branching
// on `cfg.provider`'s name — available from config alone, no live adapter needed. caps.js is
// import-free (like src/shared/agent-names.js / src/sandbox/names.js) so src/config/validate/,
// src/heartbeat.js, src/ui/server.js and src/forges/ never pull in the Node-side registry just
// to read these fields.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TRACKER_CAPS, trackerCaps } from "../src/trackers/caps.js";
import { TRACKERS } from "../src/trackers/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("TRACKER_CAPS has one entry per registered tracker", () => {
  assert.deepEqual(Object.keys(TRACKER_CAPS).sort(), Object.keys(TRACKERS).sort());
});

// Unlike src/shared/agent-names.js / src/sandbox/names.js (literally zero imports), caps.js is allowed
// JSDoc `import('./x.js').Foo` type refs (erased at build) — only a real import/export statement
// would pull the Node-side registry. Those always start a line with "import"/"export"; a JSDoc
// type ref lives inside a `/** ... */` comment line starting with "*".
test("src/trackers/caps.js has no real import/export statements (JSDoc type refs are fine)", () => {
  const source = fs.readFileSync(path.join(ROOT, "src/trackers/caps.js"), "utf8");
  assert.doesNotMatch(source, /^\s*import\b/m);
  assert.doesNotMatch(source, /^\s*export\s*\{[^}]*\}\s*from\b/m);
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
  assert.equal(caps.authoritativeRepository({ repository: "a/b" }), null);
});

test("authoritativeRepository() resolves only for github — repository field, else owner+repo", () => {
  assert.equal(trackerCaps("github").authoritativeRepository({ repository: "Jesuso/agenthook" }), "Jesuso/agenthook");
  assert.equal(trackerCaps("github").authoritativeRepository({ owner: "Jesuso", repo: "agenthook" }), "Jesuso/agenthook");
  assert.equal(trackerCaps("github").authoritativeRepository({}), null);
});

test("authoritativeRepository() is null for every tracker but github, including github-projects", () => {
  for (const type of Object.keys(TRACKER_CAPS)) {
    if (type === "github") continue;
    assert.equal(trackerCaps(type).authoritativeRepository({ repository: "Jesuso/agenthook", owner: "Jesuso", repo: "agenthook" }), null, type);
  }
});
