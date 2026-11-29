// Shared GitHub layer used by both the github/github-projects trackers and the github forge.
/** Parse a git remote URL into "owner/name", or null for anything that isn't a
 * github.com remote (ssh, https, scp-like `git@`, with or without `.git`).
 * @param {string|null|undefined} url @returns {string|null} */
export function parseGithubRemote(url) {
  if (typeof url !== "string" || !url) return null;
  const m = url.match(/^(?:https?:\/\/|ssh:\/\/git@|git@)github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}
