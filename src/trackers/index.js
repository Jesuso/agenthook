// Tracker registry. Each adapter implements the same interface (see asana.js for
// the reference doc-comment) and exports one descriptor (#898) with its factory plus
// the static metadata doctor/agent-env need. Add a platform by dropping a file here
// and listing its descriptor below — the engine never changes. The active tracker is
// `cfg.tracker.type`.
import { asanaTracker } from "./asana.js";
import { jiraTracker } from "./jira.js";
import { githubTracker } from "./github.js";
import { githubProjectsTracker } from "./github-projects.js";
import { localTracker } from "./local.js";
import { linearTracker } from "./linear.js";

// GitHub has no board sections, so it drives the pipeline off issue LABELS (see github.js).
// github-projects instead drives off a Projects v2 board's Status field (see that file);
// linear off one team's workflow states (see linear.js).
/** @type {Record<string, import('../types/tracker.js').TrackerDescriptor>} */
export const TRACKERS = {
  asana: asanaTracker,
  jira: jiraTracker,
  github: githubTracker,
  "github-projects": githubProjectsTracker,
  local: localTracker,
  linear: linearTracker,
};

/**
 * @param {import('../types/config.js').Config} cfg
 * @param {import('../types/state.js').Store} store
 * @returns {import('../types/tracker.js').Adapter}
 */
export function createAdapter(cfg, store) {
  const descriptor = TRACKERS[cfg.provider];
  if (!descriptor) {
    throw new Error(`unknown tracker "${cfg.provider}". Known: ${Object.keys(TRACKERS).join(", ")}`);
  }
  return descriptor.create(cfg, store);
}
