// The agent adapter names, living in src/shared/ and import-free on purpose: this module's own
// config-schema.js (bundled by the browser) offers them as options and src/config/validate/
// validates against them, neither of which may pull the Node-side registry (src/agents/index.js).
// A test holds the two equal.

/** Every registered agent adapter, default first. */
export const AGENT_NAMES = /** @type {const} */ (["claude", "cursor", "hermes", "opencode", "pi"]);

/** The agent a step runs when neither it nor the profile names one. */
export const DEFAULT_AGENT = "claude";

/** Each agent's default binary (its adapter's `defaults.bin`; claude's is `claudeBin`, default
 * "claude"), import-free so peekConfig can list them for `agents`' ps match. A test holds it
 * equal to the registry. */
export const AGENT_DEFAULT_BINS = /** @type {const} */ ({ claude: "claude", cursor: "agent", hermes: "hermes", opencode: "opencode", pi: "pi" });

/** The agents a remote (ssh) harness can run (#689/#739/#827), import-free: `config.js`
 * validates against it before the adapter registry loads. A test holds it equal to the
 * registry's `remote` hooks (claude needs none). */
export const REMOTE_AGENTS = /** @type {const} */ (["claude", "opencode", "pi"]);
