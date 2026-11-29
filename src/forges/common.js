// Forge helpers shared by every forge adapter (and the engine's request router) — kept
// neutral so no adapter depends on another and the engine doesn't depend on a specific one.
import { DEFAULT_BRANCH_PREFIX } from "../worktree.js";

export const FORGE_PATH = "/forge";

/** Does this request path belong to the forge? Tolerates a trailing slash.
 * @param {string} pathname */
export const isForgePath = (pathname) => pathname === FORGE_PATH || pathname === `${FORGE_PATH}/`;

/** The task ref an agent branch belongs to (`<prefix>123` → `123`), or null for any
 * other branch. @param {string|null|undefined} branch @param {string} [prefix] @returns {string|null} */
export function refFromBranch(branch, prefix = DEFAULT_BRANCH_PREFIX) {
  if (typeof branch !== "string" || !branch.startsWith(prefix)) return null;
  const ref = branch.slice(prefix.length);
  return ref || null;
}

/** `manual` step ids in a pipeline — the only candidates for `completeOnMerge`.
 * @param {import('../types/pipeline.js').Step[]|undefined|null} pipeline @returns {string[]} */
export function mergeStepCandidates(pipeline) {
  return (pipeline || []).filter((s) => s && s.manual).map((s) => s.id);
}

/** Wrap untrusted log text in a `~` fence longer than any `~` run inside it, so
 * nothing in the log can close the fence early. @param {string} text */
export function fenceLog(text) {
  const longest = Math.max(0, ...(text.match(/~+/g) || []).map((m) => m.length));
  const f = "~".repeat(Math.max(3, longest + 1));
  return `${f}\n${text.replace(/\n$/, "")}\n${f}`;
}
