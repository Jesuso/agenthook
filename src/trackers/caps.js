// Tracker capabilities (#892, #897): static per-type metadata, available from config alone,
// without building a live adapter. Import-free on purpose — src/config/validate/, src/heartbeat.js,
// src/ui/server.js and src/forges/ read this instead of src/trackers/index.js, which pulls in
// every adapter just to read these fields (like src/sandbox/names.js / src/shared/agent-names.js). A
// test holds TRACKER_CAPS's keys equal to TRACKERS'.

/** "owner/name" from a block's `repository`, else `owner` + `repo`.
 * @param {import('../types/tracker.js').ProviderConfig} tc @returns {string|null} */
const repoOf = (tc) => (tc?.repository ? String(tc.repository) : tc?.owner && tc?.repo ? `${tc.owner}/${tc.repo}` : null);

/** No GitHub repo (hint or authoritative), no App auth — every tracker that isn't github/github-projects. */
const NOT_GITHUB_CAPS = {
  repository: () => /** @type {string|null} */ (null),
  authoritativeRepository: () => /** @type {string|null} */ (null),
  needsToken: true,
  githubAuth: false,
};

/** Static per-type tracker metadata (#892) — see TrackerCaps. Callers outside src/trackers/
 * read this instead of branching on `cfg.provider`'s name.
 * @type {Record<string, import('../types/tracker.js').TrackerCaps>} */
export const TRACKER_CAPS = {
  asana: NOT_GITHUB_CAPS,
  jira: NOT_GITHUB_CAPS,
  github: { repository: repoOf, authoritativeRepository: repoOf, needsToken: true, githubAuth: true },
  "github-projects": { repository: repoOf, authoritativeRepository: () => null, needsToken: true, githubAuth: true },
  local: { repository: () => null, authoritativeRepository: () => null, needsToken: false, githubAuth: false },
  linear: NOT_GITHUB_CAPS,
};

/** `TRACKER_CAPS[type]`, so a config-less reader doesn't duplicate the lookup/fallback.
 * Unknown types fail closed (needsToken true, nothing GitHub-specific) — the same posture
 * as `cfg.tracker.assigneeFilter` unset.
 * @param {string} type @returns {import('../types/tracker.js').TrackerCaps} */
export function trackerCaps(type) {
  return TRACKER_CAPS[type] ?? NOT_GITHUB_CAPS;
}
