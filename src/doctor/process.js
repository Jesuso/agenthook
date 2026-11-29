// Doctor checks for the receiver's own process state: the listening port, the pidfile,
// and the control socket. Split out of src/commands/doctor.js (#907) — a pure move, no
// check changed.
import fs from "node:fs";
import net from "node:net";
import { ensurePrivateDir } from "../config/locations.js";
import { isAlive } from "../heartbeat.js";

/** @typedef {import('../types/doctor.js').Finding} Finding */

/** Whether a busy port is this profile's own receiver (info, not a problem) or a real
 * conflict (fail). Pure.
 * @param {{ port: number, busy: boolean, profile: { up: boolean, pid: number, heartbeatPort?: number|null } }} args
 * @returns {{ level: 'ok'|'info'|'fail', label: string, note?: string }} */
export function portCheck({ port, busy, profile }) {
  if (!busy) return { level: "ok", label: `port ${port} is free` };
  if (profile.up && (profile.heartbeatPort == null || profile.heartbeatPort === port)) {
    return { level: "info", label: `port ${port} is in use by this profile's receiver (pid ${profile.pid})` };
  }
  return { level: "fail", label: `port ${port} is free`, note: "something is already listening" };
}
/** A ⚠ when `cfg.port` is also configured by another registered profile (name it), even if
 * nothing listens on it right now — a stopped profile's config still owns the port. Pure.
 * @param {number} port @param {{ port: number, stateKey: string, name: string }[]} claimed
 * @returns {Finding[]} */
export function claimedPortLint(port, claimed) {
  const hit = claimed.find((c) => c.port === port);
  return hit ? [{ level: "warn", label: `port ${port} is also configured by profile "${hit.name}"`, fix: { manual: `set a different "port" in the config` } }] : [];
}
/** A pidfile's raw text and pid (0 when unparsable); null when absent/unreadable. @param {string} file */
function readPidFile(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return { text, pid: Number(text.trim()) || 0 };
  } catch {
    return null;
  }
}
/** The state dir exists but group/other can read it (POSIX only) — run logs, verdicts and
 * the control socket live there. A missing dir is not a problem (boot creates it 0700).
 * @param {Pick<import('../types/config.js').Config, 'stateDir'>} cfg @param {{platform?: string}} [io]
 * @returns {Finding[]} */
export function stateDirLints(cfg, { platform = process.platform } = {}) {
  if (platform === "win32" || !fs.existsSync(cfg.stateDir)) return [];
  const mode = fs.statSync(cfg.stateDir).mode & 0o777;
  if (!(mode & 0o077)) return [];
  return [
    {
      level: "warn",
      label: "state dir is private (0700)",
      note: `mode 0${mode.toString(8)} — group/other can read it`,
      fix: { describe: `chmod 0700 ${cfg.stateDir}`, apply: () => void ensurePrivateDir(cfg.stateDir, { tighten: true }) },
    },
  ];
}
/** A pidfile whose pid is not alive: the receiver died without cleaning up. The fix removes
 * it only if it still holds the same content (a receiver booting meanwhile rewrites it).
 * @param {Pick<import('../types/config.js').Config, 'pidFile'>} cfg @param {{isAlive?: (pid: number) => boolean}} [io]
 * @returns {Finding[]} */
export function pidfileLints(cfg, { isAlive: alive = isAlive } = {}) {
  const rec = readPidFile(cfg.pidFile);
  if (!rec || alive(rec.pid)) return [];
  return [
    {
      level: "warn",
      label: "stale pidfile",
      note: `${cfg.pidFile} names pid ${rec.pid || "?"}, which is not running`,
      fix: {
        describe: `remove ${cfg.pidFile}`,
        apply: () => {
          if (readPidFile(cfg.pidFile)?.text !== rec.text) throw new Error("the pidfile changed — a receiver may be starting; re-run doctor");
          fs.rmSync(cfg.pidFile, { force: true });
        },
      },
    },
  ];
}
/** Connect to a unix socket: `open` (something listens), `dead` (ECONNREFUSED/ENOENT — no
 * listener), `unknown` (any other error or no answer within `timeoutMs`).
 * @param {string} sock @param {number} [timeoutMs] @returns {Promise<'open'|'dead'|'unknown'>} */
export function probeSocket(sock, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const s = net.connect(sock);
    /** @param {'open'|'dead'|'unknown'} r */
    const done = (r) => {
      s.destroy();
      resolve(r);
    };
    s.once("connect", () => done("open"));
    s.once("error", (/** @type {any} */ e) => done(e.code === "ECONNREFUSED" || e.code === "ENOENT" ? "dead" : "unknown"));
    s.setTimeout(timeoutMs, () => done("unknown"));
  });
}
/** A leftover `control.sock` (POSIX only): present, no live pid in the pidfile, AND nothing
 * accepts a connect. A dead pid alone is not proof — a booting receiver listens on the socket
 * before it writes its pidfile. The fix re-probes before removing it.
 * @param {Pick<import('../types/config.js').Config, 'pidFile'|'controlSock'>} cfg
 * @param {{isAlive?: (pid: number) => boolean, probe?: (sock: string) => Promise<'open'|'dead'|'unknown'>, platform?: string}} [io]
 * @returns {Promise<Finding[]>} */
export async function controlSockLints(cfg, { isAlive: alive = isAlive, probe = probeSocket, platform = process.platform } = {}) {
  if (platform === "win32" || !fs.existsSync(cfg.controlSock)) return [];
  if (alive(readPidFile(cfg.pidFile)?.pid ?? 0)) return [];
  if ((await probe(cfg.controlSock)) !== "dead") return [];
  return [
    {
      level: "warn",
      label: "stale control socket",
      note: `${cfg.controlSock} has no listener`,
      fix: {
        describe: `remove ${cfg.controlSock}`,
        apply: async () => {
          if ((await probe(cfg.controlSock)) !== "dead") throw new Error("something now listens on it — a receiver may be starting");
          fs.rmSync(cfg.controlSock, { force: true });
        },
      },
    },
  ];
}
