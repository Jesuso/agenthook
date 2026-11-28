// `ah ui` HTTP server (docs/web-ui.md). Localhost-only, read-only except a few guarded write
// actions. Every request passes the DNS-rebinding Host guard first; `/api/*` additionally needs
// the per-launch token, exchanged once via `/?token=` for an HttpOnly SameSite=Strict cookie.
// Static assets (the public frontend bundle) need no cookie — only `/api/*` exposes state.
// `/api/stream` pushes UiEvent deltas over SSE from a dir watcher started on the first
// stream connection. `/api/runs` + `/api/log/stream` back the run-log viewer (src/reader/run-logs.js,
// src/ui/logs.js).
// `GET /api/harness-stats` (#646) is src/stats.js's `runStats` fixed to `by:"harness"` + the
// last 7 days, read straight from usage.jsonl/events.jsonl — the Overview Harnesses table.
// `/api/instructions*` + `/api/prompt-preview` are the instructions editor's read side
// (src/ui/instructions.js); `PUT /api/instructions/file` is its write side — an allowlisted
// instruction file. `GET /api/config` reads the profile's config (src/ui/config.js) and `PUT
// /api/config` saves it — the second file write. Both file writes go through src/atomic-save.js (the
// file, its backup in the state dir, a line in the profile's `ui-audit.jsonl`) and both
// additionally require a same-origin `Origin`, `X-AH-UI: 1` and a JSON body ≤ 256 KB.
// `GET /api/discover` and `POST /api/restart` are v3's control-socket actions (src/control/
// client.js, src/control/server.js): no file write, just a request over the profile's control.sock,
// mapped to 503/504/502 when the receiver is down, times out, or answers `ok:false`. `restart`
// reuses the PUT guard chain and audits its outcome via atomic-save.js's `appendAudit`; so do `POST
// /api/pause` and `POST /api/resume` (the dashboard row's operator pause — persisted in
// overrides.json). `POST
// /api/profile/remove` (same guards) retires a profile: a running receiver gets `decommission
// {when:'idle'}` over its socket; a stopped one has its state dir archived via src/archive.js —
// the one state-dir move the UI server makes. `GET /api/profile/remove-preview` is its cookie-only
// read side (config path, archive pattern, webhook hint). `POST /api/dismiss` (same guards) asks
// the receiver over its socket to acknowledge a failed/cancelled ticket or a PR row (a `dismissed` event the
// receiver itself writes). `POST /api/retry` (same guards) re-runs a failed ticket's failed step
// (the receiver re-enters its source stage, only for a ticket that is failed and ours). `POST
// /api/recheck` and `POST /api/close-on-board` (same guards) re-ask the tracker/forge about a
// Needs-you PR row (or every flagged row), and close a shipped one's ticket on the tracker. `POST /api/release` (same guards) answers a held ticket: the receiver
// re-runs the held step with the optional comment as the agent's reply (the `@agent` resume gate,
// reused as the MCP `release` tool). `POST /api/ticket` (same guards) creates a ticket on a
// local-board profile through the receiver's `ticket_add` op — the UI still never loads a config
// or writes the board; receiver down → 503 "start the receiver to add tickets". `GET /api/epics[/<ref>]` asks the receiver's `epics` op (the
// tracker read); receiver down → a `live:false` view built from the profile's refmeta.epic.
// `GET /api/sandbox-readiness` (src/ui/sandbox.js) is the Basics form's read-only sandbox card:
// doctor's runtime/image probes (`which`, `<runtime> info`, `image inspect` — never a build) and
// the profile's `.env` checked for a claude credential, no value returned. Nothing else in any
// state dir is ever written.
import { readDigest } from "../digest.js";
import net from "node:net";
import os from "node:os";
import { canonicalLang } from "../shared/digest-config.js";
import { EPIC_REF_RE } from "../epics.js";
import { readLocalEpics } from "../agent-api/tick.js";
import { readStats, READ_CAP_BYTES } from "../reader/stats.js";
import { runStats } from "../stats.js";
import { createStore } from "../store/index.js";
import { pricingOf } from "../shared/pricing.js";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { archiveRoot, archiveStateDir } from "../archive.js";
import { registryDir } from "../config/locations.js";
import { TICKET_BODY_MAX } from "../ops.js";
import { normalizeBlockedBy } from "../trackers/local.js";
import { trackerCaps } from "../trackers/index.js";
import { readProfile } from "../heartbeat.js";
import { readMarker, tildify } from "../profile.js";
import { readConfigFile, writeConfigFile } from "./config.js";
import { controlRequest, resolveProfileSock } from "../control/client.js";
import { listInstructions, promptPreview, readInstructionFile, writeInstructionFile } from "./instructions.js";
import { createLogTail } from "./logs.js";
import { listRuns, profileDir, resolveRunLog } from "../reader/run-logs.js";
import { buildSnapshot, readEventsTail } from "../reader/rows.js";
import { sandboxReadiness } from "./sandbox.js";
import { appendAudit } from "../atomic-save.js";
import { UI_MAX_BYTES } from "./limits.js";
import { SANDBOX_NAMES } from "../sandbox/names.js";
import { createWatcher } from "./watch.js";

export const COOKIE = "ah_ui";

/** SSE keepalive comment interval — the only interval in `ah ui`. */
export const PING_MS = 25_000;

/** @type {Record<string, string>} */
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/** The two paths that also take a write (PUT). */
const INSTR_FILE = "/api/instructions/file";
const CONFIG = "/api/config";
const WRITABLE = new Set([INSTR_FILE, CONFIG]);

/** The control-socket action path (POST only). */
const RESTART = "/api/restart";
const REMOVE = "/api/profile/remove";
const DISMISS = "/api/dismiss";
const RETRY = "/api/retry";
const RECHECK = "/api/recheck";
const CLOSE_ON_BOARD = "/api/close-on-board";
const RELEASE = "/api/release";
const DIGEST = "/api/digest";
const SUMMARY = "/api/summary";
const PAUSE = "/api/pause";
const RESUME = "/api/resume";
const TICKET = "/api/ticket";

/** `GET /api/epics` (list) and `GET /api/epics/<ref>` (one epic). */
const EPICS = "/api/epics";

/** Constant-time string compare; a length mismatch is a mismatch. @param {string} a @param {string} b */
export function safeEqual(a, b) {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** The `ah_ui` value from a Cookie header, or null. @param {string|undefined} header */
export function cookieToken(header) {
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i !== -1 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return null;
}

/**
 * The DNS-rebinding guard: whether a request's `Host` header names this listener. Always
 * `127.0.0.1:<port>` / `localhost:<port>`. Bound to one other address (`--host 192.168.1.5`),
 * that `address:<port>` too. Bound to every interface (`0.0.0.0` / `::`), any `ip:<port>` whose ip
 * is one of this machine's own interface addresses (looked up per request: a LAN address can
 * change) — never a DNS name, so a name an attacker controls can't point at us. Pure apart from
 * the interface lookup. @param {string} host the lower-cased Host header @param {number} port
 * @param {string} [listenHost] the address the server was bound to (default loopback)
 * @param {() => string[]} [ownAddresses] this machine's interface addresses (tests)
 */
export function hostAllowed(host, port, listenHost = "127.0.0.1", ownAddresses = localAddresses) {
  if (host === `127.0.0.1:${port}` || host === `localhost:${port}`) return true;
  if (listenHost === "127.0.0.1" || listenHost === "localhost") return false;
  const m = /^(\[[0-9a-f:.]+\]|[0-9.]+):(\d+)$/.exec(host);
  if (!m || Number(m[2]) !== port) return false;
  const ip = m[1].startsWith("[") ? m[1].slice(1, -1) : m[1];
  if (!net.isIP(ip)) return false;
  if (listenHost === "0.0.0.0" || listenHost === "::") return ownAddresses().includes(ip);
  return ip === listenHost.toLowerCase();
}

/** Every address of this machine's network interfaces (v4 and v6, scope ids stripped). */
function localAddresses() {
  /** @type {string[]} */
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) for (const i of list ?? []) out.push(i.address.replace(/%.*$/, ""));
  return out;
}

/**
 * @param {{ port: number, token: string, distDir: string, host?: string, registry?: string,
 *   discoverTimeoutMs?: number, restartTimeoutMs?: number, releaseTimeoutMs?: number, digestTimeoutMs?: number, summaryTimeoutMs?: number, epicsTimeoutMs?: number,
 *   sandboxIo?: { run?: import('../types/ingress.js').IngressRun, has?: (bin: string) => boolean,
 *     build?: (bin: string, args: string[], dockerfile: string) => { status: number|null } } }} opts  `sandboxIo`: the readiness probes (tests stub them)
 * @returns {http.Server}
 */
export function createUiServer({ port, token, distDir, host: listenHost = "127.0.0.1", registry = registryDir, discoverTimeoutMs = 5000, restartTimeoutMs = 2000, releaseTimeoutMs = 20000, digestTimeoutMs = 200000, summaryTimeoutMs = 200000, epicsTimeoutMs = 20000, sandboxIo = {} }) {
  const root = path.resolve(distDir);
  /** @type {ReturnType<typeof createWatcher>|null} */
  let watcher = null;
  /** @type {Set<http.ServerResponse>} */
  const streams = new Set();
  /** Open `/api/log/stream` responses → their tail's cleanup. @type {Map<http.ServerResponse, () => void>} */
  const tails = new Map();

  /** @param {import('../shared/contract.js').UiEvent} ev */
  const broadcast = (ev) => {
    const frame = `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
    for (const res of streams) res.write(frame);
  };

  /** @param {http.ServerResponse} res @param {number} code @param {string} [body] */
  const send = (res, code, body = http.STATUS_CODES[code] || "") => {
    res.writeHead(code, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(body);
  };

  /** `code` (200) JSON (no-store), or 404 when `get` returns null; 500 if it throws.
   * @param {http.ServerResponse} res @param {() => any} get @param {number} [code] */
  const sendJson = (res, get, code = 200) => {
    /** @type {string} */
    let body;
    try {
      const v = get();
      if (v === null) return send(res, 404);
      body = JSON.stringify(v);
    } catch {
      return send(res, 500);
    }
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(body);
  };

  /** Start an SSE response with the keepalive ping; `onClose` runs once when either side ends.
   * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {() => void} onClose
   * @returns {() => void} the idempotent cleanup */
  const openSse = (req, res, onClose) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    const ping = setInterval(() => res.write(": ping\n\n"), PING_MS);
    let ended = false;
    const done = () => {
      if (ended) return;
      ended = true;
      clearInterval(ping);
      onClose();
    };
    req.on("close", done);
    res.on("close", done);
    return done;
  };

  /**
   * The guard prelude shared by the two PUTs and every POST (`/api/restart`, `/api/pause`,
   * `/api/resume`, `/api/profile/remove`, `/api/dismiss`, `/api/retry`, `/api/recheck`, `/api/close-on-board`, `/api/release`, `/api/ticket`), in order: cookie (Host already checked) → 401;
   * `Origin` exactly `http://<host>` → 403; `X-AH-UI: 1` → 403; JSON Content-Type → 415;
   * body ≤ UI_MAX_BYTES → 413; body parses as JSON → 400; then `cb(body)`. Nothing is awaited
   * after the body is read, so a synchronous `cb` serialises concurrent saves.
   * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} host the validated Host
   * @param {(body: any) => void} cb
   */
  const readGuardedJson = (req, res, host, cb) => {
    const c = cookieToken(req.headers.cookie);
    if (c === null || !safeEqual(c, token)) return send(res, 401);
    if (req.headers.origin !== `http://${host}`) return send(res, 403);
    if (req.headers["x-ah-ui"] !== "1") return send(res, 403);
    const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (type !== "application/json") return send(res, 415);

    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    let over = false;
    req.on("data", (/** @type {Buffer} */ chunk) => {
      if (over) return;
      size += chunk.length;
      if (size <= UI_MAX_BYTES) return void chunks.push(chunk);
      over = true;
      chunks.length = 0;
      res.setHeader("Connection", "close");
      send(res, 413);
      res.on("finish", () => req.destroy());
    });
    req.on("error", () => {});
    req.on("end", () => {
      if (over) return;
      /** @type {any} */
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return send(res, 400);
      }
      cb(body && typeof body === "object" ? body : {});
    });
  };

  /** Write `code` + JSON `body`, no-store. @param {http.ServerResponse} res @param {number} code @param {any} body */
  const sendStatusJson = (res, code, body) => {
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };

  /**
   * One control-socket request, mapped to an HTTP status: the receiver's `{ok:true, result}` →
   * 200 + result; `{ok:false, error}` → 502 + `{error}`; down (no socket / refused / closed
   * early) → 503; no reply inside `timeoutMs` → 504.
   * @param {string} sockPath @param {string} cmd @param {any} args @param {number} timeoutMs
   * @returns {Promise<{ status: number, body: any }>}
   */
  const callControl = async (sockPath, cmd, args, timeoutMs) => {
    try {
      const r = await controlRequest(sockPath, cmd, args, { timeoutMs });
      return r.ok ? { status: 200, body: r.result } : { status: 502, body: { error: r.error } };
    } catch (e) {
      return e?.code === "timeout" ? { status: 504, body: { error: "receiver timed out" } } : { status: 503, body: { error: "receiver not running" } };
    }
  };

  /**
   * `POST /api/restart` — readGuardedJson, then `{profile}` a string (and `moveTo`, when present,
   * a string) → else 400; unknown profile → 404 (socket never contacted); else sends
   * `{cmd:'restart', args:{when:'idle'[, moveTo]}}` — `moveTo` = `rename --move`, the receiver
   * validates it — and maps the reply via `callControl`. Always audits the outcome (`{ts,
   * action:'restart', profile, status[, moveTo]}`) once the profile is known, via atomic-save.js's `appendAudit`.
   * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} host the validated Host
   */
  const postRestart = (req, res, host) =>
    readGuardedJson(req, res, host, (body) => {
      const { profile, moveTo } = body;
      if (typeof profile !== "string") return send(res, 400);
      if (moveTo !== undefined && typeof moveTo !== "string") return send(res, 400);
      const sock = resolveProfileSock(registry, profile);
      if (!sock) return send(res, 404);
      const move = moveTo !== undefined ? { moveTo } : {};
      callControl(sock.sockPath, "restart", { when: "idle", ...move }, restartTimeoutMs).then(({ status, body: result }) => {
        appendAudit(sock.dir, { ts: new Date().toISOString(), action: "restart", profile, status, ...move });
        sendStatusJson(res, status, result);
      });
    });

  /**
   * `POST /api/pause` / `POST /api/resume` — readGuardedJson, then `{profile}` a string → else
   * 400; unknown profile → 404 (socket never contacted); else sends `{cmd, args:{}}` and maps the
   * reply via `callControl` (a resume while a restart/decommission/shutdown holds the queue is
   * still a 200, its result carrying a `note`). Always audits `{ts, action:cmd, profile, status}`
   * once the profile is known.
   * @param {"pause"|"resume"} cmd
   * @returns {(req: http.IncomingMessage, res: http.ServerResponse, host: string) => void}
   */
  const postQueueToggle = (cmd) => (req, res, host) =>
    readGuardedJson(req, res, host, (body) => {
      const { profile } = body;
      if (typeof profile !== "string") return send(res, 400);
      const sock = resolveProfileSock(registry, profile);
      if (!sock) return send(res, 404);
      callControl(sock.sockPath, cmd, {}, restartTimeoutMs).then(({ status, body: result }) => {
        appendAudit(sock.dir, { ts: new Date().toISOString(), action: cmd, profile, status });
        sendStatusJson(res, status, result);
      });
    });
  const postPause = postQueueToggle("pause");
  const postResume = postQueueToggle("resume");

  /**
   * `POST /api/dismiss` — readGuardedJson, then `{profile, ref}` both strings → else 400; unknown
   * profile → 404 (socket never contacted); else sends `{cmd:'dismiss', args:{ref, actor:'ui'}}`
   * (the receiver writes a `dismissed` event and audits it in control-audit.jsonl; it refuses a
   * ref that is running, queued or held, is not failed/cancelled or a PR row needing you, or is
   * already dismissed → 502 `{error}`) and maps the reply via `callControl`.
   * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} host the validated Host
   */
  const postDismiss = (req, res, host) =>
    readGuardedJson(req, res, host, (body) => {
      const { profile, ref } = body;
      if (typeof profile !== "string" || typeof ref !== "string" || !ref) return send(res, 400);
      const sock = resolveProfileSock(registry, profile);
      if (!sock) return send(res, 404);
      callControl(sock.sockPath, "dismiss", { ref, actor: "ui" }, restartTimeoutMs).then(({ status, body: result }) => sendStatusJson(res, status, result));
    });

  /**
   * `POST /api/retry` — readGuardedJson, then `{profile, ref}` both strings (ref non-empty) → else
   * 400; unknown profile → 404 (socket never contacted); else sends `{cmd:'retry', args:{ref,
   * actor:'ui'}}` and maps the reply via `callControl`. The receiver refuses a ticket that is not
   * failed, not ours, or whose step is manual → 502 `{error}`. It reads and moves the ticket on the
   * tracker (a few API calls), so it shares release's longer timeout. Audits
   * `{ts, action:'retry', profile, ref, status}`.
   * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} host the validated Host
   */
  const postRetry = (req, res, host) =>
    readGuardedJson(req, res, host, (body) => {
      const { profile, ref } = body;
      if (typeof profile !== "string" || typeof ref !== "string" || !ref) return send(res, 400);
      const sock = resolveProfileSock(registry, profile);
      if (!sock) return send(res, 404);
      callControl(sock.sockPath, "retry", { ref, actor: "ui" }, releaseTimeoutMs).then(({ status, body: result }) => {
        appendAudit(sock.dir, { ts: new Date().toISOString(), action: "retry", profile, ref, status });
        sendStatusJson(res, status, result);
      });
    });

  /**
   * `POST /api/recheck` — readGuardedJson, then `{profile, ref}` (ref a non-empty string) or
   * `{profile, all: true}` → else 400; unknown profile → 404 (socket never contacted); else sends
   * `{cmd:'recheck', args:{ref|all, actor:'ui'}}` and maps the reply via `callControl`. The
   * receiver asks the tracker (and forge) about the ref, or every row already flagged with a PR
   * reason, recording only missed facts; a ref not ours or a failed fetch → 502 `{error}`. It
   * reads the tracker, so it shares release's longer timeout. Audits `{ts, action:'recheck',
   * profile, ref|all, status}`.
   * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} host the validated Host
   */
  const postRecheck = (req, res, host) =>
    readGuardedJson(req, res, host, (body) => {
      const { profile, ref, all } = body;
      if (typeof profile !== "string") return send(res, 400);
      const which = all === true && ref === undefined ? { all: true } : typeof ref === "string" && ref && all === undefined ? { ref } : null;
      if (!which) return send(res, 400);
      const sock = resolveProfileSock(registry, profile);
      if (!sock) return send(res, 404);
      callControl(sock.sockPath, "recheck", { ...which, actor: "ui" }, releaseTimeoutMs).then(({ status, body: result }) => {
        appendAudit(sock.dir, { ts: new Date().toISOString(), action: "recheck", profile, ...which, status });
        sendStatusJson(res, status, result);
      });
    });

  /**
   * `POST /api/close-on-board` — readGuardedJson, then `{profile, ref}` both strings (ref
   * non-empty) → else 400; unknown profile → 404 (socket never contacted); else sends
   * `{cmd:'close_on_board', args:{ref, actor:'ui'}}` and maps the reply via `callControl`. The
   * receiver closes the ticket on the tracker only for a row whose PR shipped while the ticket
   * stayed open, and only when it is ours → else 502 `{error}`. Audits `{ts,
   * action:'close-on-board', profile, ref, status}`.
   * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} host the validated Host
   */
  const postCloseOnBoard = (req, res, host) =>
    readGuardedJson(req, res, host, (body) => {
      const { profile, ref } = body;
      if (typeof profile !== "string" || typeof ref !== "string" || !ref) return send(res, 400);
      const sock = resolveProfileSock(registry, profile);
      if (!sock) return send(res, 404);
      callControl(sock.sockPath, "close_on_board", { ref, actor: "ui" }, releaseTimeoutMs).then(({ status, body: result }) => {
        appendAudit(sock.dir, { ts: new Date().toISOString(), action: "close-on-board", profile, ref, status });
        sendStatusJson(res, status, result);
      });
    });

  /**
   * `POST /api/release` — readGuardedJson, then `{profile, ref}` both strings (ref non-empty) and
   * `comment`, when present, a string → else 400; unknown profile → 404 (socket never contacted);
   * else sends `{cmd:'release', args:{ref, actor:'ui'[, comment]}}` and maps the reply via
   * `callControl`. The receiver re-checks everything (held, a non-manual step, under its attempt
   * cap) and refuses with `ok:false` → 502 `{error}`. `release` waits up to ~15 s for the held
   * run's cleanup to settle, so it gets its own, longer timeout than the other actions. Audits
   * `{ts, action:'release', profile, ref, status, commented}` — the comment's text is never logged.
   * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} host the validated Host
   */
  const postRelease = (req, res, host) =>
    readGuardedJson(req, res, host, (body) => {
      const { profile, ref, comment } = body;
      if (typeof profile !== "string" || typeof ref !== "string" || !ref) return send(res, 400);
      if (comment !== undefined && typeof comment !== "string") return send(res, 400);
      const sock = resolveProfileSock(registry, profile);
      if (!sock) return send(res, 404);
      const args = { ref, actor: "ui", ...(comment ? { comment } : {}) };
      callControl(sock.sockPath, "release", args, releaseTimeoutMs).then(({ status, body: result }) => {
        appendAudit(sock.dir, { ts: new Date().toISOString(), action: "release", profile, ref, status, commented: !!comment });
        sendStatusJson(res, status, result);
      });
    });

  /**
   * `POST /api/ticket` — readGuardedJson, then `{profile}` a string, `title` a string non-empty
   * after trim, `body` (when present) a string whose JSON-encoded bytes fit `TICKET_BODY_MAX`,
   * `step` (when present) a non-empty string, `blockedBy` (when present) an array of strings or a
   * comma string that normalizes to at least one ref → else 400; unknown profile → 404 (socket
   * never contacted); a non-local tracker (heartbeat's, else the marker's `provider`; an unknown
   * one falls through to the receiver) → 409. Sends `{cmd:'ticket_add', args:{title, body?,
   * step?, blockedBy?}}` and maps the reply via `callControl`; a 503 (down) reads "start the
   * receiver to add tickets" and a 502 strips the local adapter's `local: ` prefix. Audits
   * `{ts, action:'ticket-add', profile, status[, ref]}` — the title and body text are never
   * logged (the release audit's rule).
   * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} host the validated Host
   */
  const postTicket = (req, res, host) =>
    readGuardedJson(req, res, host, (body) => {
      const { profile, title, body: bodyText, step, blockedBy } = body;
      if (typeof profile !== "string") return send(res, 400);
      if (typeof title !== "string" || !title.trim()) return sendStatusJson(res, 400, { error: "a title is required" });
      if (bodyText !== undefined && typeof bodyText !== "string") return send(res, 400);
      if (typeof bodyText === "string" && Buffer.byteLength(JSON.stringify(bodyText)) > TICKET_BODY_MAX)
        return sendStatusJson(res, 400, { error: `the body is too long — keep it under ${TICKET_BODY_MAX} bytes encoded` });
      if (step !== undefined && (typeof step !== "string" || !step)) return send(res, 400);
      let blockers = null;
      if (blockedBy !== undefined) {
        blockers = normalizeBlockedBy(blockedBy);
        if (!blockers.length) return send(res, 400);
      }
      const sock = resolveProfileSock(registry, profile);
      if (!sock) return send(res, 404);
      const prof = readProfile(profile, registry);
      const tracker = typeof prof.heartbeat?.tracker === "string" ? prof.heartbeat.tracker : prof.provider;
      if (tracker && trackerCaps(tracker).needsToken)
        return sendStatusJson(res, 409, { error: "ticket add is for local-board profiles — add work on the tracker's board" });
      const args = { title, ...(typeof bodyText === "string" && bodyText ? { body: bodyText } : {}), ...(step ? { step } : {}), ...(blockers ? { blockedBy: blockers } : {}) };
      callControl(sock.sockPath, "ticket_add", args, releaseTimeoutMs).then(({ status, body: result }) => {
        if (status === 503) result = { error: "start the receiver to add tickets" };
        else if (status === 502 && typeof result?.error === "string" && result.error.startsWith("local: ")) result = { error: result.error.slice("local: ".length) };
        appendAudit(sock.dir, { ts: new Date().toISOString(), action: "ticket-add", profile, status, ...(typeof result?.ref === "string" ? { ref: result.ref } : {}) });
        sendStatusJson(res, status, result);
      });
    });

  /** A canonical BCP-47 tag, or null when `v` is not one. @param {unknown} v */
  const langOrNull = (v) => {
    try {
      return canonicalLang(v);
    } catch {
      return null;
    }
  };

  /**
   * `POST /api/digest` — readGuardedJson, then `{profile}` a string and `lang`, when present, a
   * BCP-47 tag (the viewer's UI language) → else 400; unknown profile → 404. Sends
   * `{cmd:'digest', args:{actor:'ui'[, lang]}}` and waits (the agent takes up to a few minutes; a
   * request for the same language while one runs joins it). 200 = the new DigestView. Audits
   * `{ts, action:'digest', profile, status[, lang]}`. The UI never spawns the agent itself.
   * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} host the validated Host
   */
  const postDigest = (req, res, host) =>
    readGuardedJson(req, res, host, (body) => {
      const { profile } = body;
      if (typeof profile !== "string") return send(res, 400);
      const lang = body.lang === undefined ? null : langOrNull(body.lang);
      if (body.lang !== undefined && !lang) return send(res, 400);
      const sock = resolveProfileSock(registry, profile);
      if (!sock) return send(res, 404);
      const withLang = lang ? { lang } : {};
      callControl(sock.sockPath, "digest", { actor: "ui", ...withLang }, digestTimeoutMs).then(({ status, body: result }) => {
        appendAudit(sock.dir, { ts: new Date().toISOString(), action: "digest", profile, status, ...withLang });
        sendStatusJson(res, status, result);
      });
    });

  /**
   * `POST /api/summary` — readGuardedJson, then `{profile, ref, lang}` (strings, `lang` a BCP-47 tag)
   * → else 400; unknown profile → 404. Sends `{cmd:'summary', args:{ref, lang, actor:'ui'}}`: a
   * cached ticket summary in the viewer's language, or one cheap tool-less run (src/summarize.js).
   * A POST, not a GET: a miss spends money, so it gets the same Host/CSRF guard as the digest. Not
   * audited — the drawer asks on every open and a cache hit is a read.
   * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} host the validated Host
   */
  const postSummary = (req, res, host) =>
    readGuardedJson(req, res, host, (body) => {
      const { profile, ref } = body;
      const lang = langOrNull(body.lang);
      if (typeof profile !== "string" || typeof ref !== "string" || !ref || !lang) return send(res, 400);
      const sock = resolveProfileSock(registry, profile);
      if (!sock) return send(res, 404);
      callControl(sock.sockPath, "summary", { ref, lang, actor: "ui" }, summaryTimeoutMs).then(({ status, body: result }) => sendStatusJson(res, status, result));
    });

  /** A profile's config path (profile.json, else the heartbeat), or null. @param {string} profile */
  const profileConfigPath = (profile) => {
    const p = readProfile(profile, registry);
    const c = readMarker(p.dir)?.configPath ?? p.heartbeat?.configPath;
    return typeof c === "string" && c ? c : null;
  };

  /** The `agenthook unregister` command for a stopped profile, or null. @param {string|null} configPath */
  const webhookHint = (configPath) => (configPath ? `agenthook unregister --config ${configPath}` : null);

  /**
   * `POST /api/profile/remove` — readGuardedJson, then `{profile}` a string and `unregister`,
   * when present, a boolean → else 400; unknown profile → 404 (socket never contacted). Sends
   * `{cmd:'decommission', args:{when:'idle', unregister}}`: answered → 202 `{pending:true,
   * active, queued[, alreadyPending]}`; `ok:false` → 502; timeout → 504; down → the stopped
   * branch: a live pid behind a dead socket → 409, else archiveStateDir → 200 `{archivedTo,
   * webhookHint}` (it throws → 409). Every outcome but a successful archive (audited by
   * archiveStateDir inside the archived dir) appends `{ts, action:'remove', profile, status,
   * unregister}` to the profile's audit log.
   * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} host the validated Host
   */
  const postRemove = (req, res, host) =>
    readGuardedJson(req, res, host, (body) => {
      const { profile } = body;
      if (typeof profile !== "string") return send(res, 400);
      if (body.unregister !== undefined && typeof body.unregister !== "boolean") return send(res, 400);
      const unregister = body.unregister ?? true;
      const sock = resolveProfileSock(registry, profile);
      if (!sock) return send(res, 404);
      /** @param {number} status @param {any} result */
      const reply = (status, result) => {
        appendAudit(sock.dir, { ts: new Date().toISOString(), action: "remove", profile, status, unregister });
        sendStatusJson(res, status, result);
      };
      callControl(sock.sockPath, "decommission", { when: "idle", unregister }, restartTimeoutMs).then(({ status, body: result }) => {
        if (status === 200) {
          const { active, queued, alreadyPending } = result ?? {};
          return reply(202, { pending: true, active, queued, ...(alreadyPending ? { alreadyPending: true } : {}) });
        }
        if (status !== 503) return reply(status, result);
        const { up, pid } = readProfile(profile, registry);
        if (up) {
          return reply(409, { error: `receiver pid ${pid} is alive but its control socket is not answering — run \`agenthook stop\` first` });
        }
        const configPath = profileConfigPath(profile);
        const hasHooks = readMarker(readProfile(profile, registry).dir)?.webhooks !== false;
        /** @type {string} */
        let archivedTo;
        try {
          ({ archivedTo } = archiveStateDir({ stateKey: profile, registry, reason: "ui remove", source: "ui" }));
        } catch (e) {
          return reply(409, { error: e.message });
        }
        sendStatusJson(res, 200, { archivedTo, webhookHint: hasHooks ? webhookHint(configPath) : null });
      });
    });

  /**
   * `PUT /api/instructions/file` — readGuardedJson, then `{profile, path, baseHash, content}`
   * all strings → else 400; then writeInstructionFile (404 / 413 / 409 `{content, hash}` / 500 /
   * 200 `{hash}`).
   * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} host the validated Host
   */
  const putInstructions = (req, res, host) =>
    readGuardedJson(req, res, host, (body) => {
      const { profile, path: file, baseHash, content } = body;
      if (![profile, file, baseHash, content].every((v) => typeof v === "string")) return send(res, 400);
      const r = writeInstructionFile(registry, profile, file, baseHash, content);
      if (r.status === 409) return sendJson(res, () => ({ content: r.content, hash: r.hash }), 409);
      if (r.status !== 200) return send(res, r.status);
      watcher?.noteWrite(profile, file, r.hash);
      broadcast({ type: "instructions", profile, path: file, hash: r.hash, source: "ui" });
      sendJson(res, () => ({ hash: r.hash }));
    });

  /**
   * `PUT /api/config` — readGuardedJson, then `{profile, baseHash, text}` all strings → else
   * 400; then writeConfigFile (404 / 413 / 409 `{text, hash}` / 422 `{errors}` / 500 / 200
   * `{hash, restartNeeded}`). The target is always the profile's heartbeat.configPath.
   * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} host the validated Host
   */
  const putConfig = (req, res, host) =>
    readGuardedJson(req, res, host, (body) => {
      const { profile, baseHash, text } = body;
      if (![profile, baseHash, text].every((v) => typeof v === "string")) return send(res, 400);
      const r = writeConfigFile(registry, profile, baseHash, text);
      if (r.status === 409) return sendJson(res, () => ({ text: r.text, hash: r.hash }), 409);
      if (r.status === 422) return sendJson(res, () => ({ errors: r.errors }), 422);
      if (r.status !== 200) return send(res, r.status);
      watcher?.noteWrite(profile, r.path, r.hash);
      broadcast({ type: "config", profile, hash: r.hash, source: "ui" });
      sendJson(res, () => ({ hash: r.hash, restartNeeded: r.restartNeeded }));
    });

  // requireHostHeader:false — a Host-less request reaches the guard below (→ 403), not Node's 400.
  const server = http.createServer({ requireHostHeader: false }, (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");

    // DNS-rebinding guard: the Host must name our listener exactly (see hostAllowed).
    const addr = server.address();
    const bound = addr && typeof addr === "object" ? addr.port : port;
    const host = String(req.headers.host || "").toLowerCase();
    if (!hostAllowed(host, bound, listenHost)) return send(res, 403);

    const raw = String(req.url || "/");
    const q = raw.indexOf("?");
    /** @type {string} */
    let p;
    try {
      p = decodeURIComponent(q === -1 ? raw : raw.slice(0, q));
    } catch {
      if (req.method === "GET") return send(res, 400);
      res.setHeader("Allow", "GET");
      return send(res, 405);
    }

    if (req.method === "POST" && p === RESTART) return postRestart(req, res, host);
    if (req.method === "POST" && p === REMOVE) return postRemove(req, res, host);
    if (req.method === "POST" && p === DISMISS) return postDismiss(req, res, host);
    if (req.method === "POST" && p === RETRY) return postRetry(req, res, host);
    if (req.method === "POST" && p === RECHECK) return postRecheck(req, res, host);
    if (req.method === "POST" && p === CLOSE_ON_BOARD) return postCloseOnBoard(req, res, host);
    if (req.method === "POST" && p === RELEASE) return postRelease(req, res, host);
    if (req.method === "POST" && p === DIGEST) return postDigest(req, res, host);
    if (req.method === "POST" && p === SUMMARY) return postSummary(req, res, host);
    if (req.method === "POST" && p === PAUSE) return postPause(req, res, host);
    if (req.method === "POST" && p === RESUME) return postResume(req, res, host);
    if (req.method === "POST" && p === TICKET) return postTicket(req, res, host);
    if (p === RESTART || p === REMOVE || p === DISMISS || p === RETRY || p === RECHECK || p === CLOSE_ON_BOARD || p === RELEASE || p === PAUSE || p === RESUME || p === SUMMARY || p === TICKET) {
      res.setHeader("Allow", "POST");
      return send(res, 405);
    }
    if (req.method === "PUT" && p === INSTR_FILE) return putInstructions(req, res, host);
    if (req.method === "PUT" && p === CONFIG) return putConfig(req, res, host);
    if (req.method !== "GET") {
      res.setHeader("Allow", WRITABLE.has(p) ? "GET, PUT" : "GET");
      return send(res, 405);
    }

    if (p.includes("\0")) return send(res, 403);
    const params = new URLSearchParams(q === -1 ? "" : raw.slice(q + 1));

    // Token → cookie exchange (the URL `ah ui` prints / opens).
    if (p === "/" && params.has("token")) {
      if (!safeEqual(params.get("token") || "", token)) return send(res, 401);
      res.writeHead(302, {
        Location: "/",
        "Set-Cookie": `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`,
        "Cache-Control": "no-store",
      });
      return res.end();
    }

    if (p === "/api" || p.startsWith("/api/")) {
      const c = cookieToken(req.headers.cookie);
      if (c === null || !safeEqual(c, token)) return send(res, 401);
      if (p === "/api/snapshot") {
        /** @type {string} */
        let body;
        try {
          body = JSON.stringify(watcher ? watcher.snapshot() : buildSnapshot(registry));
        } catch {
          return send(res, 500);
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(body);
      }
      if (p === "/api/stream") {
        if (!watcher) watcher = createWatcher(registry, broadcast);
        openSse(req, res, () => streams.delete(res));
        streams.add(res);
        return;
      }
      if (p === "/api/runs") {
        const profile = params.get("profile") || "";
        const ref = params.get("ref") || "";
        const dir = profileDir(registry, profile);
        if (!dir) return send(res, 404);
        if (!ref) return send(res, 400);
        /** @type {string} */
        let body;
        try {
          const pricing = pricingOf(readProfile(profile, registry)?.heartbeat);
          body = JSON.stringify({ runs: listRuns(registry, profile, ref, readEventsTail(path.join(dir, "events.jsonl")), pricing) });
        } catch {
          return send(res, 500);
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(body);
      }
      if (p === "/api/stats") {
        const dir = profileDir(registry, params.get("profile") || "");
        if (!dir) return send(res, 404);
        const days = Number(params.get("days") ?? 14);
        const tz = Number(params.get("tz") ?? 0);
        if (!Number.isFinite(days) || !Number.isFinite(tz) || Math.abs(tz) > 14 * 60) return send(res, 400);
        const pricing = pricingOf(readProfile(params.get("profile") || "", registry)?.heartbeat);
        return sendJson(res, () => readStats(path.join(dir, "events.jsonl"), { days, tzOffset: tz, pricing }));
      }
      if (p === "/api/harness-stats") {
        const profile = params.get("profile") || "";
        const dir = profileDir(registry, profile);
        if (!dir) return send(res, 404);
        const pricing = pricingOf(readProfile(profile, registry)?.heartbeat);
        return sendJson(res, () => {
          const usage = createStore(dir).readUsage();
          // stats need the whole window, not just the live-tail routes' 256 KB default
          const events = readEventsTail(path.join(dir, "events.jsonl"), READ_CAP_BYTES);
          return runStats(usage, events, { by: "harness", sinceMs: 7 * 24 * 3600 * 1000, pricing });
        });
      }
      if (p === DIGEST) {
        const dir = profileDir(registry, params.get("profile") || "");
        if (!dir) return send(res, 404);
        const lang = params.has("lang") ? langOrNull(params.get("lang")) : "en";
        if (!lang) return send(res, 400);
        return sendJson(res, () => ({ digest: readDigest(dir, lang) }));
      }
      if (p === "/api/discover") {
        const sock = resolveProfileSock(registry, params.get("profile") || "");
        if (!sock) return send(res, 404);
        callControl(sock.sockPath, "discover", {}, discoverTimeoutMs).then(({ status, body }) => sendStatusJson(res, status, body));
        return;
      }
      if (p === "/api/sandbox-readiness") {
        const type = params.get("type");
        if (type !== null && !(/** @type {readonly string[]} */ (SANDBOX_NAMES)).includes(type)) return send(res, 400);
        sandboxReadiness(registry, params.get("profile") || "", { ...sandboxIo, ...(type ? { type } : {}) }).then(
          (v) => sendJson(res, () => v),
          () => send(res, 500),
        );
        return;
      }
      if (p === EPICS || p.startsWith(EPICS + "/")) {
        const profile = params.get("profile") || "";
        const sock = resolveProfileSock(registry, profile);
        if (!sock) return send(res, 404);
        const ref = p === EPICS ? null : p.slice(EPICS.length + 1);
        const tz = Number(params.get("tz") ?? 0);
        if ((ref !== null && !EPIC_REF_RE.test(ref)) || !Number.isFinite(tz) || Math.abs(tz) > 14 * 60) return send(res, 400);
        callControl(sock.sockPath, "epics", { ...(ref !== null ? { ref } : {}), tz }, epicsTimeoutMs).then(({ status, body }) => {
          if (status !== 503) return sendStatusJson(res, status, body);
          sendJson(res, () => readLocalEpics(readProfile(profile, registry), { ref, tz }));
        });
        return;
      }
      if (p === "/api/profile/remove-preview") {
        const profile = params.get("profile") || "";
        return sendJson(res, () => {
          if (!resolveProfileSock(registry, profile)) return null;
          const { name, up, dir } = readProfile(profile, registry);
          const configPath = profileConfigPath(profile);
          const hasHooks = readMarker(dir)?.webhooks !== false;
          /** @type {import('../shared/contract.js').RemovePreview} */
          const preview = {
            profile,
            label: name,
            up,
            configPath: configPath && tildify(configPath),
            archivePattern: tildify(path.join(archiveRoot(registry), `${profile}-<YYYY-MM-DDTHH-MM-SS>`)) + "/",
            webhookHint: hasHooks ? webhookHint(configPath && tildify(configPath)) : null,
          };
          return preview;
        });
      }
      if (p === "/api/instructions") return sendJson(res, () => listInstructions(registry, params.get("profile") || ""));
      if (p === "/api/instructions/file") {
        return sendJson(res, () => readInstructionFile(registry, params.get("profile") || "", params.get("path") || ""));
      }
      if (p === CONFIG) return sendJson(res, () => readConfigFile(registry, params.get("profile") || ""));
      if (p === "/api/prompt-preview") {
        return sendJson(res, () => promptPreview(registry, params.get("profile") || "", params.get("step") || ""));
      }
      if (p === "/api/log/stream") {
        const file = resolveRunLog(registry, params.get("profile") || "", params.get("run") || "");
        if (!file) return send(res, 404);
        /** @type {{ close(): void }|null} */
        let tail = null;
        const done = openSse(req, res, () => {
          tail?.close();
          tails.delete(res);
        });
        tail = createLogTail(file, (f) => {
          const { type, ...data } = f;
          res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
        });
        tails.set(res, done);
        return;
      }
      return send(res, 404);
    }

    // Static bundle — traversal-safe: the resolved file (and its realpath) must stay in distDir.
    const file = path.resolve(root, "." + (p === "/" ? "/index.html" : p));
    if (!file.startsWith(root + path.sep)) return send(res, 403);
    /** @type {Buffer} */
    let data;
    try {
      const real = fs.realpathSync(file);
      if (!real.startsWith(fs.realpathSync(root) + path.sep)) return send(res, 403);
      if (!fs.statSync(real).isFile()) return send(res, 404);
      data = fs.readFileSync(real);
    } catch {
      return send(res, 404);
    }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file).toLowerCase()] || "application/octet-stream" });
    res.end(data);
  });

  // Open SSE responses would hold server.close() forever: end them and stop the watcher first.
  const close = server.close.bind(server);
  server.close = (cb) => {
    watcher?.close();
    watcher = null;
    for (const res of streams) res.end();
    streams.clear();
    for (const [res, done] of tails) {
      done();
      res.end();
    }
    return close(cb);
  };
  return server;
}
