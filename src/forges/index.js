// Forge registry — the third blind axis, optional. A tracker answers "where does work
// come from", an ingress "how is the receiver reachable", a forge "what happened to
// the code" (e.g. a PR merged). Each forge file exports one descriptor (#898) with its
// factory plus the static metadata doctor/agent-env/init need. The active forge is
// `cfg.forge.type`; no `forge` block = no forge, and the engine behaves exactly as
// without one.
import { githubForge } from "./github.js";
import { gitlabForge } from "./gitlab.js";

/** @type {Record<string, import('../types/forge.js').ForgeDescriptor>} */
export const FORGES = {
  github: githubForge,
  gitlab: gitlabForge,
};

/**
 * @param {import('../types/config.js').Config} cfg
 * @param {import('../types/state.js').Store} store
 * @returns {import('../types/forge.js').Forge|null}  null when no forge is configured
 */
export function createForge(cfg, store) {
  if (!cfg.forge) return null;
  const descriptor = FORGES[cfg.forge.type];
  if (!descriptor) throw new Error(`unknown forge "${cfg.forge.type}". Known: ${Object.keys(FORGES).join(", ")}`);
  return descriptor.create(cfg, store);
}
