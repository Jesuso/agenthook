// Tracker registry. Each adapter implements the same interface (see asana.js for
// the reference doc-comment). Add a platform by dropping a file here and listing
// it below — the engine never changes. The active tracker is `cfg.tracker.type`.
import { createAsanaAdapter, ASANA_AGENT_ENV, asanaEgressHosts } from "./asana.js";
import { createJiraAdapter, JIRA_AGENT_ENV, jiraEgressHosts } from "./jira.js";
import { createGithubAdapter, GITHUB_AGENT_ENV, githubEgressHosts } from "./github.js";
import { createGithubProjectsAdapter, GITHUB_PROJECTS_AGENT_ENV, githubProjectsEgressHosts } from "./github-projects.js";
import { createLocalAdapter, LOCAL_AGENT_ENV } from "./local.js";
import { createLinearAdapter, LINEAR_AGENT_ENV, linearEgressHosts } from "./linear.js";

// GitHub has no board sections, so it drives the pipeline off issue LABELS (see github.js).
// github-projects instead drives off a Projects v2 board's Status field (see that file);
// linear off one team's workflow states (see linear.js).
/** @type {Record<string, import('../types/tracker.js').AdapterFactory>} */
export const TRACKERS = {
  asana: createAsanaAdapter,
  jira: createJiraAdapter,
  github: createGithubAdapter,
  "github-projects": createGithubProjectsAdapter,
  local: createLocalAdapter,
  linear: createLinearAdapter,
};

/** Each tracker's `describe().agentEnv` (the env vars its prompt tells an agent to use), keyed
 * like TRACKERS, so doctor can read it without building an adapter. */
/** @type {Record<string, string[]>} */
export const TRACKER_AGENT_ENV = {
  asana: ASANA_AGENT_ENV,
  jira: JIRA_AGENT_ENV,
  github: GITHUB_AGENT_ENV,
  "github-projects": GITHUB_PROJECTS_AGENT_ENV,
  local: LOCAL_AGENT_ENV,
  linear: LINEAR_AGENT_ENV,
};

/** Each tracker's `describe().egressHosts` from its provider config, keyed like TRACKERS, so
 * doctor can show a sandboxed step's allowlist without building an adapter (local: none). */
/** @type {Record<string, (pc: import('../types/tracker.js').ProviderConfig) => string[]>} */
export const TRACKER_EGRESS_HOSTS = {
  asana: asanaEgressHosts,
  jira: jiraEgressHosts,
  github: githubEgressHosts,
  "github-projects": githubProjectsEgressHosts,
  local: () => [],
  linear: linearEgressHosts,
};

/** "owner/name" from a block's `repository`, else `owner` + `repo`. @param {import('../types/tracker.js').ProviderConfig} tc */
const repoOf = (tc) => (tc?.repository ? String(tc.repository) : tc?.owner && tc?.repo ? `${tc.owner}/${tc.repo}` : null);

/** No GitHub repo, no App auth — every tracker that isn't github/github-projects. */
const NOT_GITHUB_CAPS = { repository: () => /** @type {string|null} */ (null), needsToken: true, githubAuth: false };

/** Static per-type tracker metadata (#892) — see TrackerCaps. Callers outside src/trackers/
 * read this instead of branching on `cfg.provider`'s name.
 * @type {Record<string, import('../types/tracker.js').TrackerCaps>} */
export const TRACKER_CAPS = {
  asana: NOT_GITHUB_CAPS,
  jira: NOT_GITHUB_CAPS,
  github: { repository: repoOf, needsToken: true, githubAuth: true },
  "github-projects": { repository: repoOf, needsToken: true, githubAuth: true },
  local: { repository: () => null, needsToken: false, githubAuth: false },
  linear: NOT_GITHUB_CAPS,
};

/** `TRACKER_CAPS[type]`, so a config-less reader doesn't duplicate the lookup/fallback.
 * Unknown types fail closed (needsToken true, nothing GitHub-specific) — the same posture
 * as `cfg.tracker.assigneeFilter` unset.
 * @param {string} type @returns {import('../types/tracker.js').TrackerCaps} */
export function trackerCaps(type) {
  return TRACKER_CAPS[type] ?? NOT_GITHUB_CAPS;
}

/**
 * @param {import('../types/config.js').Config} cfg
 * @param {import('../types/state.js').Store} store
 * @returns {import('../types/tracker.js').Adapter}
 */
export function createAdapter(cfg, store) {
  const factory = TRACKERS[cfg.provider];
  if (!factory) {
    throw new Error(`unknown tracker "${cfg.provider}". Known: ${Object.keys(TRACKERS).join(", ")}`);
  }
  return factory(cfg, store);
}
