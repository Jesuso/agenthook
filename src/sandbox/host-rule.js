// A URL/git-origin to egress host[:port] rule, used by the sandbox's egress policy (egress.js)
// and by adapters (agents, trackers, forges) that need to name their own host in the allowlist
// without pulling in the policy/proxy module graph. Import-free on purpose.

/**
 * The egress rule for a URL's host: `host` for https on 443, else `host:port` (http defaults
 * to 80). undefined for an unparseable URL.
 * @param {string|undefined} url @returns {string|undefined}
 */
export function urlRule(url) {
  if (!url) return undefined;
  let u;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (!u.hostname) return undefined;
  const port = u.port ? Number(u.port) : u.protocol === "http:" ? 80 : 443;
  return port === 443 ? u.hostname : `${u.hostname}:${port}`;
}

/**
 * The rule for a git origin: an https URL keeps its explicit port; an SSH origin (scp-style or
 * `ssh://`) is pushed over HTTPS inside the sandbox (gitSandboxEnv), so it gets 443.
 * @param {string|undefined} url @returns {string|undefined}
 */
export function originRule(url) {
  if (!url) return undefined;
  const scp = /^[^@/\s]+@([^:/\s]+):/.exec(url);
  if (scp) return scp[1];
  if (/^https?:\/\//i.test(url)) return urlRule(url);
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}
