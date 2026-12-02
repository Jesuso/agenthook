// cloudflared ingress: spawns a managed `cloudflared tunnel` and reads the public URL
// back from its log. Two modes:
//   - quick (no ingress.tunnel): an account-less trycloudflare.com tunnel. The URL
//     rotates every start, so ephemeral=true and the engine scrubs webhooks on boot.
//   - named (ingress.tunnel + ingress.hostname): a tunnel the user created and routed
//     with `cloudflared tunnel create` / `route dns`. The URL is https://<hostname>,
//     stable, so ephemeral=false.
//
// Parallel profiles: each profile runs its own cloudflared process and there is no
// shared local web API (unlike ngrok's :4040), so tunnels never collide.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { Resolver } from "node:dns/promises";
import { onPath } from "../exec.js";

const BUF_MAX = 64 * 1024; // keep only the recent output: enough to parse + report a tail
const TAIL_LINES = 20;
const KILL_GRACE_MS = 5000;
const UNREACHABLE_LIMIT = 3; // consecutive "unreachable" probes before giving up on DNS verification

const INSTALL_HINT = [
  "Install cloudflared:",
  "  macOS:         brew install cloudflared",
  "  Debian/Ubuntu: add Cloudflare's apt repo (https://pkg.cloudflare.com), then sudo apt install cloudflared",
  "  Windows:       winget install --id Cloudflare.cloudflared",
  "  Other:         https://github.com/cloudflare/cloudflared/releases",
  "or point CLOUDFLARED at the binary.",
].join("\n");

/** The quick tunnel's public URL from cloudflared's log (the boxed "Your quick Tunnel has been
 * created!" banner), else null. The earlier "Requesting new quick Tunnel on trycloudflare.com..."
 * line has no scheme, so it never matches. @param {string} text @returns {string|null} */
export function quickUrlFromLog(text) {
  const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(text);
  return m ? m[0] : null;
}

/** True once cloudflared has an edge connection: the URL is printed before that exists, and the
 * tracker's handshake hits it during webhook registration. @param {string} text */
export function connectedFromLog(text) {
  return /Registered tunnel connection/.test(text);
}

// Explicit public resolvers: a quick tunnel's hostname is brand new, and the system resolver
// (or dns.lookup) can negatively cache a too-early lookup locally and upstream, so retries on it
// would never see the record appear.
const PUBLIC_DNS_SERVERS = ["1.1.1.1", "8.8.8.8"];

// A resolver that actually answered "no such record" (it reached a public DNS server, which just
// doesn't have the record yet) — as opposed to never getting a reply at all.
const NO_RECORD_YET_CODES = new Set(["ENOTFOUND", "ENODATA"]);

/** Probes whether `hostname` resolves on the public internet, queried directly against public
 * resolvers (never the system resolver, never `dns.lookup`) so an early miss isn't cached against
 * us. Three-valued so a blocked-outbound-DNS network can't be mistaken for "no record yet":
 * `"resolved"` — at least one A/AAAA record came back; `"not-yet"` — a resolver answered but has
 * no record yet (ENOTFOUND/ENODATA/empty); `"unreachable"` — no resolver answered at all
 * (ETIMEOUT, ECONNREFUSED, or any other network-level error) on every query. Never throws.
 * @param {string} hostname @returns {Promise<'resolved'|'not-yet'|'unreachable'>} */
export async function publicHostResolves(hostname) {
  const resolver = new Resolver({ timeout: 2000, tries: 1 });
  resolver.setServers(PUBLIC_DNS_SERVERS);
  const results = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
  if (results.some((r) => r.status === "fulfilled" && r.value.length > 0)) return "resolved";
  const answered = results.some((r) => r.status === "rejected" && NO_RECORD_YET_CODES.has(/** @type {NodeJS.ErrnoException} */ (r.reason)?.code ?? ""));
  return answered ? "not-yet" : "unreachable";
}

/** `https://hook.example.com/` → `hook.example.com`. @param {string|undefined} h */
export function bareHostname(h) {
  return String(h ?? "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
}

/** The named-tunnel rule, shared by `up()`'s validation and `checks()`: both or neither of
 * tunnel/hostname — a named tunnel needs both, a quick tunnel needs neither.
 * @param {string} tunnel @param {string} hostname @returns {boolean} */
export function namedTunnelOk(tunnel, hostname) {
  return !!tunnel === !!hostname;
}

/** @param {string} text */
const tail = (text) => text.split(/\r?\n/).filter(Boolean).slice(-TAIL_LINES).join("\n");

/** @param {import('node:child_process').ChildProcess} proc */
const alive = (proc) => proc.pid != null && proc.exitCode === null && proc.signalCode === null;

/** Resolve true once `proc` exits, false after `ms`. @param {import('node:child_process').ChildProcess} proc @param {number} ms */
function waitExit(proc, ms) {
  if (!alive(proc)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve(true);
    });
  });
}

/** SIGTERM our own child (never its group, never by name), SIGKILL it if it lingers.
 * @param {import('node:child_process').ChildProcess} proc */
async function stop(proc) {
  if (!alive(proc)) return;
  proc.kill("SIGTERM");
  if (await waitExit(proc, KILL_GRACE_MS)) return;
  proc.kill("SIGKILL");
  await waitExit(proc, KILL_GRACE_MS);
}

/** `timeoutMs` (default 30s) bounds startup; tests shorten it. Not a config key.
 * @type {import('../types/ingress.js').IngressFactory} */
export function createCloudflaredIngress(cfg, { timeoutMs = 30_000, has = onPath, resolves = publicHostResolves, probeIntervalMs = 1500 } = {}) {
  const opts = cfg.ingress || { type: "cloudflared" };
  const tunnel = opts.tunnel || "";
  const hostname = bareHostname(opts.hostname);
  const named = !!tunnel;
  const mode = named ? "named tunnel" : "quick tunnel";
  const bin = process.env.CLOUDFLARED || "cloudflared";
  /** @type {import('node:child_process').ChildProcess | null} */
  let child = null;
  let stopping = false; // down() or the startup timeout is killing the child: its exit is expected
  let logClosed = Promise.resolve(); // resolves once the current run's log stream has closed (or errored)
  /** @type {((reason: string) => void) | null} */
  let exitListener = null;

  return {
    describe: () => ({ name: "cloudflared", ephemeral: !named }),

    checks: () => {
      /** @type {import('../types/ingress.js').IngressCheck[]} */
      const out = [{ ok: has(bin), label: "cloudflared binary on PATH", manual: "install cloudflared or put it on PATH (or set $CLOUDFLARED)" }];
      if (tunnel || hostname) {
        const ok = namedTunnelOk(tunnel, hostname);
        out.push({
          ok,
          label: "cloudflared named tunnel: tunnel + hostname both set",
          note: ok ? "" : `missing ingress.${tunnel ? "hostname" : "tunnel"}`,
          manual: "set both ingress.tunnel and ingress.hostname, or neither for a quick tunnel",
        });
      }
      return out;
    },

    onExit(listener) {
      exitListener = listener;
    },

    async up(port) {
      if (!namedTunnelOk(tunnel, hostname)) {
        throw new Error(
          `cloudflared: a named tunnel needs both ingress.tunnel and ingress.hostname ` +
            `(got ${tunnel ? `tunnel "${tunnel}"` : "no tunnel"}, ${hostname ? `hostname "${hostname}"` : "no hostname"}). ` +
            `Leave both blank for a quick tunnel.`,
        );
      }
      stopping = false;
      const target = `http://127.0.0.1:${port}`;
      const args = named ? ["tunnel", "--no-autoupdate", "run", "--url", target, tunnel] : ["tunnel", "--no-autoupdate", "--url", target];

      fs.mkdirSync(cfg.logDir, { recursive: true });
      const logPath = path.join(cfg.logDir, "cloudflared.log");
      const log = fs.createWriteStream(logPath, { flags: "a" });
      log.on("error", (e) => console.error(`[cloudflared] log write failed: ${e.message}`));
      logClosed = new Promise((resolve) => {
        log.on("close", resolve);
        log.on("error", resolve);
      });

      // Own process group: a terminal Ctrl-C reaches only the receiver, whose shutdown runs down().
      const proc = spawn(bin, args, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
      child = proc;

      return await new Promise((resolve, reject) => {
        let buf = ""; // cloudflared logs to stderr; both streams land here and in the log
        /** @type {string|null} */
        let url = null;
        let settled = false;

        /** @param {Error|null} err @param {{ url: string }} [val] */
        const settle = (err, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err);
          else resolve(/** @type {{ url: string }} */ (val));
        };

        let probing = false; // guards the quick-mode probe loop against starting more than once
        let connected = false; // true once an edge connection registered (quick mode, pre-probe)

        // Quick mode only: once connected and the hostname is known, poll public DNS until it
        // resolves before settling. The startup timer below still bounds this whole wait. If
        // public DNS itself is unreachable (e.g. outbound DNS blocked by a firewall) for
        // UNREACHABLE_LIMIT probes in a row, give up on verifying and settle anyway — that is
        // the pre-fix behavior, and failing boot over an unrelated network policy is worse than
        // occasionally racing the hostname.
        /** @param {string} host */
        const startProbe = async (host) => {
          if (probing) return;
          probing = true;
          let consecutiveUnreachable = 0;
          while (!settled) {
            /** @type {'resolved'|'not-yet'|'unreachable'} */
            let result = "unreachable";
            try {
              result = await resolves(host);
            } catch {
              result = "unreachable";
            }
            if (settled) return;
            if (result === "resolved") {
              console.log(`[cloudflared] quick tunnel up: ${url} -> ${target}`);
              settle(null, { url: /** @type {string} */ (url) });
              return;
            }
            if (result === "unreachable") {
              consecutiveUnreachable += 1;
              if (consecutiveUnreachable >= UNREACHABLE_LIMIT) {
                console.warn(`[cloudflared] public DNS unreachable; could not verify ${host} resolves. Proceeding with ${url} -> ${target}.`);
                settle(null, { url: /** @type {string} */ (url) });
                return;
              }
            } else {
              consecutiveUnreachable = 0;
            }
            await new Promise((r) => setTimeout(r, probeIntervalMs));
          }
        };

        /** @param {Buffer|string} c */
        const onData = (c) => {
          log.write(c);
          buf = (buf + c).slice(-BUF_MAX);
          if (!named) url ??= quickUrlFromLog(buf);
          if (settled || !connectedFromLog(buf)) return;
          if (named) {
            url = `https://${hostname}`;
            console.log(`[cloudflared] ${mode} up: ${url} -> ${target}`);
            settle(null, { url });
            return;
          }
          if (!url) return;
          connected = true;
          startProbe(bareHostname(url));
        };
        proc.stdout?.on("data", onData);
        proc.stderr?.on("data", onData);

        proc.on("error", (e) => {
          if (child === proc) child = null;
          const hint = /** @type {NodeJS.ErrnoException} */ (e).code === "ENOENT" ? `"${bin}" not found.\n${INSTALL_HINT}` : `spawn "${bin}" failed: ${e.message}`;
          settle(new Error(`cloudflared: ${hint}`));
        });

        proc.on("close", (code, signal) => {
          log.end();
          if (child === proc) child = null;
          if (settled) {
            if (!stopping) {
              const reason = `exited (${code ?? signal})`;
              console.error(`[cloudflared] ${reason}; the tunnel is down — webhooks can't reach this receiver until \`agenthook restart\`. See ${logPath}.`);
              exitListener?.(reason);
            }
            return;
          }
          settle(new Error(`cloudflared (${mode}, port ${port}) exited (${code ?? signal}) before connecting. Last log lines:\n${tail(buf)}`));
        });

        const timer = setTimeout(async () => {
          if (settled) return;
          settled = true; // the close handler must not win the race while we kill
          stopping = true;
          await stop(proc);
          if (child === proc) child = null;
          const secs = Math.round(timeoutMs / 1000);
          const msg =
            connected && url
              ? `cloudflared (quick tunnel, port ${port}): connected, but the public hostname ${bareHostname(url)} never resolved after ${secs}s. See ${logPath}. Last log lines:\n${tail(buf)}`
              : `cloudflared (${mode}, port ${port}): no tunnel connection after ${secs}s. See ${logPath}. Last log lines:\n${tail(buf)}`;
          reject(new Error(msg));
        }, timeoutMs);
      });
    },

    async down() {
      const proc = child;
      child = null;
      if (!proc) return;
      stopping = true;
      await stop(proc);
      // the log stream's close lags the child's exit (stdio drains, then `close` ends it) — wait
      // for that too, bounded, so a caller reading the log right after down() sees it complete.
      await Promise.race([logClosed, new Promise((resolve) => setTimeout(resolve, KILL_GRACE_MS))]);
    },

    wizardSteps: () => [
      {
        key: "_mode",
        message: "cloudflared tunnel",
        type: "select",
        default: "quick",
        choices: [
          { title: "quick — no account; the URL rotates every start", value: "quick" },
          { title: "named — stable https://<hostname> (you create + route the tunnel first)", value: "named" },
        ],
      },
      {
        key: "tunnel",
        message: "Named tunnel name or UUID (from `cloudflared tunnel create <name>`)",
        when: (a) => a._mode === "named",
        validate: (v) => (String(v).trim() ? true : "required for a named tunnel"),
      },
      {
        key: "hostname",
        message: "Public hostname routed to the tunnel (e.g. hook.example.com)",
        when: (a) => a._mode === "named",
        validate: (v) => (/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(String(v).trim()) ? true : "a bare hostname: no https://, no path"),
      },
    ],
  };
}
