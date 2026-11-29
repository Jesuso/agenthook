// Forge registry — the third blind axis, optional. A tracker answers "where does work
// come from", an ingress "how is the receiver reachable", a forge "what happened to
// the code" (e.g. a PR merged). The active forge is `cfg.forge.type`; no `forge`
// block = no forge, and the engine behaves exactly as without one.
import { createGithubForge, GITHUB_FORGE_AGENT_ENV, githubForgeEgressHosts, forgeOffer as githubForgeOffer, forgeBlock as githubForgeBlock } from "./github.js";
import { createGitlabForge, GITLAB_FORGE_AGENT_ENV, gitlabForgeEgressHosts, parseGitlabRemote, forgeOffer as gitlabForgeOffer, forgeBlock as gitlabForgeBlock } from "./gitlab.js";

/** @type {Record<string, import('../types/forge.js').ForgeFactory>} */
export const FORGES = {
  github: createGithubForge,
  gitlab: createGitlabForge,
};

/** Each forge's `describe().agentEnv`, keyed like FORGES (doctor reads it without building one). */
/** @type {Record<string, string[]>} */
export const FORGE_AGENT_ENV = {
  github: GITHUB_FORGE_AGENT_ENV,
  gitlab: GITLAB_FORGE_AGENT_ENV,
};

/** Each forge's `describe().egressHosts` from its config, keyed like FORGES (doctor reads it without building one). */
/** @type {Record<string, (fc: import('../types/forge.js').ForgeConfig) => string[]>} */
export const FORGE_EGRESS_HOSTS = {
  github: githubForgeEgressHosts,
  gitlab: gitlabForgeEgressHosts,
};

/** What `agenthook init` needs per forge, keyed like FORGES: detect it from the origin
 * remote (absent on the default forge, which takes anything undetected), build its
 * `init` offer, and build its config block from the wizard answers. One forge has
 * `isDefault: true` — the fallback when no other forge's `detect` matches a remote. */
/** @type {Record<string, {isDefault?: boolean, detect?: (remoteUrl?: string) => boolean, offer: (opts: {remoteUrl?: string, trackerType?: string, trackerRepository?: string}) => Record<string, unknown>, block: (ans: {repository?: string, tokenEnv?: string, _appAuth?: import('../types/tracker.js').GithubAuthConfig, project?: string, baseUrl?: string}) => import('../types/forge.js').ForgeConfig}>} */
export const FORGE_INIT = {
  github: {
    isDefault: true,
    offer: githubForgeOffer,
    block: (ans) => githubForgeBlock({ repository: /** @type {string} */ (ans.repository), tokenEnv: ans.tokenEnv, auth: ans._appAuth }),
  },
  gitlab: {
    detect: (remoteUrl) => !!parseGitlabRemote(remoteUrl),
    offer: gitlabForgeOffer,
    block: (ans) => gitlabForgeBlock({ project: /** @type {string} */ (ans.project), baseUrl: ans.baseUrl, tokenEnv: /** @type {string} */ (ans.tokenEnv) }),
  },
};

/**
 * @param {import('../types/config.js').Config} cfg
 * @param {import('../types/state.js').Store} store
 * @returns {import('../types/forge.js').Forge|null}  null when no forge is configured
 */
export function createForge(cfg, store) {
  if (!cfg.forge) return null;
  const factory = FORGES[cfg.forge.type];
  if (!factory) throw new Error(`unknown forge "${cfg.forge.type}". Known: ${Object.keys(FORGES).join(", ")}`);
  return factory(cfg, store);
}
