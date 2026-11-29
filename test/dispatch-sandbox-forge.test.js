import "./_setup.js"; // first: isolate AGENTHOOK_HOME even for single-file `node --test` runs
// Pins #904's refactor (forgeOf/gitSandboxEnv/inferredForgeEgressHosts now ask each forge's
// `sandboxGit` instead of comparing names/host patterns inline). Committed before the refactor
// so the diff shows these expectations did not move.
import test from "node:test";
import assert from "node:assert/strict";
import { forgeOf, gitSandboxEnv, inferredForgeEgressHosts } from "../src/dispatch/sandbox.js";
import { FORGES } from "../src/forges/index.js";

/** GIT_CONFIG_* env → [key, value] pairs. @param {Record<string, string>} env */
const pairsOf = (env) => Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]);

const GITLAB_HELPER = '!f() { test "$1" = get && echo username=oauth2 && echo "password=$GITLAB_TOKEN"; }; f';

const CASES = [
  {
    name: "github ssh origin, no forge block",
    input: { originUrl: "git@github.com:o/r.git" },
    forgeOf: { host: "github.com", kind: "github" },
    env: [
      ["url.https://github.com/.insteadOf", "git@github.com:"],
      ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
      ["credential.https://github.com.helper", "!gh auth git-credential"],
      ["safe.directory", "*"],
      ["push.default", "current"],
    ],
    egress: ["github.com", "api.github.com", "uploads.github.com", "*.githubusercontent.com"],
  },
  {
    name: "github https origin, no forge block",
    input: { originUrl: "https://github.com/o/r" },
    forgeOf: { host: "github.com", kind: "github" },
    env: [
      ["url.https://github.com/.insteadOf", "git@github.com:"],
      ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
      ["credential.https://github.com.helper", "!gh auth git-credential"],
      ["safe.directory", "*"],
      ["push.default", "current"],
    ],
    egress: ["github.com", "api.github.com", "uploads.github.com", "*.githubusercontent.com"],
  },
  {
    name: "gitlab.com origin, no forge block",
    input: { originUrl: "git@gitlab.com:g/p.git" },
    forgeOf: { host: "gitlab.com", kind: "gitlab" },
    env: [
      ["url.https://gitlab.com/.insteadOf", "git@gitlab.com:"],
      ["url.https://gitlab.com/.insteadOf", "ssh://git@gitlab.com/"],
      ["credential.https://gitlab.com.helper", GITLAB_HELPER],
      ["safe.directory", "*"],
      ["push.default", "current"],
    ],
    egress: ["gitlab.com"],
  },
  {
    name: "self-hosted gitlab.example.org origin, no forge block",
    input: { originUrl: "git@gitlab.example.org:g/p.git" },
    forgeOf: { host: "gitlab.example.org", kind: "gitlab" },
    env: [
      ["url.https://gitlab.example.org/.insteadOf", "git@gitlab.example.org:"],
      ["url.https://gitlab.example.org/.insteadOf", "ssh://git@gitlab.example.org/"],
      ["credential.https://gitlab.example.org.helper", GITLAB_HELPER],
      ["safe.directory", "*"],
      ["push.default", "current"],
    ],
    egress: ["gitlab.example.org"],
  },
  {
    name: "forgeType github — fixedHost wins over a differing origin",
    input: { originUrl: "git@other.example:o/r.git", forgeType: "github" },
    forgeOf: { host: "github.com", kind: "github" },
    env: [
      ["url.https://github.com/.insteadOf", "git@github.com:"],
      ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
      ["credential.https://github.com.helper", "!gh auth git-credential"],
      ["safe.directory", "*"],
      ["push.default", "current"],
    ],
  },
  {
    name: "forgeType gitlab with forgeBaseUrl set — host from baseUrl, not the origin",
    input: { originUrl: "git@other.example:g/p.git", forgeType: "gitlab", forgeBaseUrl: "https://gitlab.acme.io" },
    forgeOf: { host: "gitlab.acme.io", kind: "gitlab" },
    env: [
      ["url.https://gitlab.acme.io/.insteadOf", "git@gitlab.acme.io:"],
      ["url.https://gitlab.acme.io/.insteadOf", "ssh://git@gitlab.acme.io/"],
      ["credential.https://gitlab.acme.io.helper", GITLAB_HELPER],
      ["safe.directory", "*"],
      ["push.default", "current"],
    ],
  },
  {
    name: "forgeType gitlab with NO forgeBaseUrl — host from the origin, not gitlab.com's default",
    input: { originUrl: "git@gitlab.acme.io:g/p.git", forgeType: "gitlab" },
    forgeOf: { host: "gitlab.acme.io", kind: "gitlab" },
    env: [
      ["url.https://gitlab.acme.io/.insteadOf", "git@gitlab.acme.io:"],
      ["url.https://gitlab.acme.io/.insteadOf", "ssh://git@gitlab.acme.io/"],
      ["credential.https://gitlab.acme.io.helper", GITLAB_HELPER],
      ["safe.directory", "*"],
      ["push.default", "current"],
    ],
  },
  {
    name: "unknown host, no forge block",
    input: { originUrl: "https://git.acme.io/o/r.git" },
    forgeOf: { host: "git.acme.io", kind: undefined },
    env: [["url.https://git.acme.io/.insteadOf", "git@git.acme.io:"], ["url.https://git.acme.io/.insteadOf", "ssh://git@git.acme.io/"], ["safe.directory", "*"], ["push.default", "current"]],
    egress: [],
  },
  {
    name: "unknown forgeType — keeps kind=forgeType, gets insteadOf, no credential helper",
    input: { originUrl: "git@git.acme.io:o/r.git", forgeType: "bitbucket" },
    forgeOf: { host: "git.acme.io", kind: "bitbucket" },
    env: [["url.https://git.acme.io/.insteadOf", "git@git.acme.io:"], ["url.https://git.acme.io/.insteadOf", "ssh://git@git.acme.io/"], ["safe.directory", "*"], ["push.default", "current"]],
  },
  {
    name: "skipHostAuth on a github host drops the insteadOf/credential pairs",
    input: { originUrl: "git@github.com:o/r.git", skipHostAuth: true },
    forgeOf: { host: "github.com", kind: "github" },
    env: [["safe.directory", "*"], ["push.default", "current"]],
  },
  {
    name: "skipHostAuth on a non-github host keeps its own pairs",
    input: { originUrl: "git@gitlab.acme.io:o/r.git", forgeType: "gitlab", forgeBaseUrl: "https://gitlab.acme.io", skipHostAuth: true },
    forgeOf: { host: "gitlab.acme.io", kind: "gitlab" },
    env: [
      ["url.https://gitlab.acme.io/.insteadOf", "git@gitlab.acme.io:"],
      ["url.https://gitlab.acme.io/.insteadOf", "ssh://git@gitlab.acme.io/"],
      ["credential.https://gitlab.acme.io.helper", GITLAB_HELPER],
      ["safe.directory", "*"],
      ["push.default", "current"],
    ],
  },
];

for (const c of CASES) {
  test(`forgeOf + gitSandboxEnv: ${c.name}`, () => {
    assert.deepEqual(forgeOf(c.input), c.forgeOf);
    assert.deepEqual(pairsOf(gitSandboxEnv(c.input)), c.env);
    if ("egress" in c) assert.deepEqual(inferredForgeEgressHosts(c.input.originUrl), c.egress);
  });
}

test("every registered forge has a sandboxGit with a non-empty credentialHelper and an inferFromHost function", () => {
  for (const [name, descriptor] of Object.entries(FORGES)) {
    assert.ok(descriptor.sandboxGit, `${name} is missing sandboxGit`);
    assert.equal(typeof descriptor.sandboxGit.credentialHelper, "string");
    assert.ok(descriptor.sandboxGit.credentialHelper.length > 0, `${name}'s credentialHelper is empty`);
    assert.equal(typeof descriptor.sandboxGit.inferFromHost, "function");
  }
});
