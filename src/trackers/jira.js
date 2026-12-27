// Jira Cloud adapter — the section-driven pipeline model mapped onto Jira's
// workflow STATUSES. Where Asana routes on a task's project section, Jira routes
// on an issue's status: a step binds `sourceStatus`, and an issue entering that
// status fires the step. On a verdict the receiver TRANSITIONS the issue (Jira
// has no "set status" — you execute the transition whose `to` is the target
// status), which is itself the event that fires the next step.
//
// Implements the same interface as asana.js (see that file for the canonical
// doc-comment). Jira specifics:
//   - Auth: Basic base64("<email>:<apiToken>") — Jira Cloud classic tokens are Basic-only,
//     the email is the username; a bare `Bearer <token>` is rejected (403/401). So `email`
//     is required and not derivable from the token. REST v2 so `description` is a plain
//     string (v3 returns ADF JSON) and comments take `{ body: "<text>" }`.
//     See https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/#supply-basic-auth-headers
//   - One webhook per event (the body IS the event, not an `{events:[]}` array).
//   - No per-webhook handshake. agenthook GENERATES the webhook signing secret (or
//     honours an explicit tracker.webhookSecret), persists it, and prints it for the
//     admin to paste into Jira; the body is verified via `x-hub-signature: sha256=<hex>`.
//     So JIRA_API_TOKEN is the only Jira secret a user supplies. `webhookSecret:false`
//     opts out of verification. The assignee accountId is derived from /myself (cached),
//     so that isn't asked for either.
//   - Webhooks CANNOT be created with an API token (Jira Cloud restricts the
//     webhook REST API to Connect/Forge apps). registerWebhook therefore prints
//     one-time manual setup instructions and unregisterWebhooks is a no-op. The
//     hand-made webhook URL can't rotate, so run behind a STABLE ingress
//     (ngrok reserved domain, or a hosted URL) — never an ephemeral tunnel.
//   - `@agent` resume: a `comment_created` from our own accountId (strict — see
//     isOwner) on a held issue re-runs the held step with the comment in its prompt.
import crypto from "node:crypto";
import { startsWithTrigger, resumeJob } from "../pipeline.js";
import { checkOwner, MoveRefusedError } from "./owner.js";
import { urlRule } from "../sandbox/host-rule.js";

// Epics (ADR 0005): Jira has them natively. An issue IS an epic when its issue type sits at
// hierarchy level 1 (Jira's own "Epic" level; `tracker.epicType` pins a type by name instead);
// its tickets are the issues whose `parent` is it. A parent link on a Story/Task is the only
// membership — a Subtask's parent (a Story) is never an epic.
const EPIC_LEVEL = 1;
const ISSUE_KEY_RE = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

/** Does `issuetype` (a Jira issuetype object) mark an epic? Name match when `epicType` is set
 * (case-insensitive), else Jira's hierarchy level 1.
 * @param {any} issuetype @param {string|undefined} epicType @returns {boolean} */
export function isEpicType(issuetype, epicType) {
  if (!issuetype) return false;
  const want = (epicType || "").trim().toLowerCase();
  if (want) return String(issuetype.name || "").trim().toLowerCase() === want;
  return issuetype.hierarchyLevel === EPIC_LEVEL;
}

/** Whether an issue's `fields` IS an epic, and the epic it belongs to (its `parent`, only when the
 * parent's type is an epic type). Pure. The parent object carries `fields.issuetype`, so this needs
 * no second request.
 * @param {any} fields @param {string|undefined} epicType @param {string} baseUrl
 * @returns {{isEpic: boolean, epic?: import('../types/tracker.js').EpicRef}} */
export function mapEpicFields(fields, epicType, baseUrl) {
  const isEpic = isEpicType(fields?.issuetype, epicType);
  const parent = fields?.parent;
  if (!parent?.key || !isEpicType(parent.fields?.issuetype, epicType)) return { isEpic };
  return { isEpic, epic: { ref: parent.key, name: parent.fields?.summary ?? parent.key, url: `${baseUrl}/browse/${parent.key}`, displayId: parent.key } };
}

/** Search results → Epic[]. Status shown as Jira names it; completed = a done-category status.
 * @param {any[]} issues @param {string} baseUrl @param {(accountId: string|null|undefined) => boolean} isOurs
 * @returns {import('../types/tracker.js').Epic[]} */
export function mapEpics(issues, baseUrl, isOurs) {
  const out = [];
  for (const it of Array.isArray(issues) ? issues : []) {
    out.push({
      ref: it.key,
      name: it.fields?.summary ?? it.key,
      url: `${baseUrl}/browse/${it.key}`,
      displayId: it.key,
      status: it.fields?.status?.name ?? null,
      completed: it.fields?.status?.statusCategory?.key === "done",
      assignedToUs: isOurs(it.fields?.assignee?.accountId),
      hasAssignee: it.fields?.assignee?.accountId != null,
    });
  }
  return out;
}

/** An epic's children (search of `parent = KEY`) → EpicTicket[]. Subtasks (hierarchy level < 0)
 * are dropped; stage = the issue's status name.
 * @param {any[]} issues @param {string} baseUrl @param {(accountId: string|null|undefined) => boolean} isOurs
 * @returns {import('../types/tracker.js').EpicTicket[]} */
export function mapEpicTickets(issues, baseUrl, isOurs) {
  /** @type {import('../types/tracker.js').EpicTicket[]} */
  const out = [];
  for (const it of Array.isArray(issues) ? issues : []) {
    if (it.fields?.issuetype?.subtask === true || (it.fields?.issuetype?.hierarchyLevel ?? 0) < 0) continue;
    out.push({
      ref: it.key,
      displayId: it.key,
      name: it.fields?.summary ?? it.key,
      completed: it.fields?.status?.statusCategory?.key === "done",
      stage: it.fields?.status?.name ?? null,
      url: `${baseUrl}/browse/${it.key}`,
      assignedToUs: isOurs(it.fields?.assignee?.accountId),
    });
  }
  return out;
}

/** The epic keys a webhook delivery changed the structure of; [] when none. Pure. A child gaining
 * or losing its parent shows up as a changelog item `IssueParentAssociation` (`toString` = the new
 * parent key, `fromString` = the old one); an issue created/deleted under an epic names it in
 * `fields.parent`; an epic created, or an issue turned into / out of an epic (`issuetype` change),
 * is itself the epic. Subtasks are skipped: their parent is a Story, never an epic.
 * @param {any} ev @param {string|undefined} epicType @returns {string[]} */
export function epicChangesFromEvent(ev, epicType) {
  const issue = ev?.issue;
  const key = issue?.key;
  if (!key || issue.fields?.issuetype?.subtask === true) return [];
  /** @type {Set<string>} */
  const out = new Set();
  const parent = issue.fields?.parent;
  const parentIsEpic = !!parent?.key && isEpicType(parent.fields?.issuetype, epicType);
  switch (ev.webhookEvent) {
    case "jira:issue_created":
      if (isEpicType(issue.fields?.issuetype, epicType)) out.add(key);
      if (parentIsEpic) out.add(parent.key);
      break;
    case "jira:issue_deleted":
      if (isEpicType(issue.fields?.issuetype, epicType)) out.add(key);
      if (parentIsEpic) out.add(parent.key);
      break;
    case "jira:issue_updated":
      for (const i of ev.changelog?.items || []) {
        if (i.field === "IssueParentAssociation") {
          for (const k of [i.toString, i.fromString]) if (typeof k === "string" && ISSUE_KEY_RE.test(k)) out.add(k);
        } else if ((i.field === "issuetype" || i.fieldId === "issuetype") && (isEpicType(issue.fields?.issuetype, epicType) || /epic/i.test(`${i.fromString} ${i.toString}`))) {
          out.add(key);
        }
      }
      break;
  }
  return [...out];
}

/**
 * How `routeField` resolves: components | labels | customfield_N, else null.
 * @param {string | undefined} routeField
 * @returns {{kind: "component"|"label"|"custom", field: string} | null}
 */
export function routeSource(routeField) {
  const f = (routeField || "").trim();
  const l = f.toLowerCase();
  if (l === "components" || l === "component") return { kind: "component", field: "components" };
  if (l === "labels" || l === "label") return { kind: "label", field: "labels" };
  if (/^customfield_\d+$/.test(l)) return { kind: "custom", field: l };
  return null;
}

/**
 * Raw route keys from an issue's `fields` per `routeField`. Unset/unknown/absent → [].
 * @param {any} fields
 * @param {string | undefined} routeField
 * @returns {string[]}
 */
export function extractRouteKeys(fields, routeField) {
  const src = routeSource(routeField);
  if (!src || !fields) return [];
  const v = fields[src.field];
  const vs = Array.isArray(v) ? v : [v];
  return vs
    .map((x) => (typeof x === "string" ? x : src.kind === "custom" ? (x?.value ?? x?.name) : x?.name))
    .filter((x) => typeof x === "string" && x.trim() !== "");
}

/** Receiver env vars an agent of this tracker gets (#470): the env var its commentHowTo / readCommentsHowTo tell the agent to use. */
export const JIRA_AGENT_ENV = /** @type {string[]} */ (["JIRA_API_TOKEN"]);
/** The API host (baseUrl's host[:port]) commentHowTo / readCommentsHowTo call: a sandboxed run's egress allows it.
 * @param {{baseUrl?: string, site?: string}} pc */
export const jiraEgressHosts = (pc) => {
  const rule = urlRule(pc.baseUrl || `https://${pc.site}.atlassian.net`);
  return rule ? [rule] : [];
};

/** @type {import('../types/tracker.js').AdapterFactory} */
export function createJiraAdapter(cfg, store) {
  const pc = cfg.providerConfig;
  const baseUrl = (pc.baseUrl || `https://${pc.site}.atlassian.net`).replace(/\/$/, "");
  // Jira Cloud Basic auth: base64("<email>:<api-token>"). Both resolved from env by loadConfig.
  const authHeader = "Basic " + Buffer.from(`${pc.email}:${pc.token}`).toString("base64");
  /** REST v2 (string description + plain-text comments). @param {string} p @param {RequestInit} [init] */
  const api = (p, init = {}) =>
    fetch(`${baseUrl}/rest/api/2${p}`, {
      ...init,
      headers: { Authorization: authHeader, "Content-Type": "application/json", Accept: "application/json", ...(init.headers || {}) },
    });
  // External API payloads are untyped until an adapter maps them — parse as any.
  /** @param {Response} res @returns {Promise<any>} */
  const json = (res) => res.json();

  /** @param {string|null|undefined} s */
  const norm = (s) => (s || "").trim().toLowerCase();

  /** `tracker.epicType` — pin the epic issue type by name; unset = Jira's hierarchy level 1. @type {string|undefined} */
  const epicType = typeof pc.epicType === "string" && pc.epicType.trim() ? pc.epicType.trim() : undefined;

  /** Page a `/search/jql` query (nextPageToken), capped at 10 pages of 100.
   * @param {string} jql @param {string} fields @returns {Promise<any[]>} */
  async function searchAll(jql, fields) {
    /** @type {any[]} */
    const out = [];
    let token = "";
    for (let page = 0; page < 10; page++) {
      const res = await api(`/search/jql?jql=${encodeURIComponent(jql)}&fields=${fields}&maxResults=100${token ? `&nextPageToken=${encodeURIComponent(token)}` : ""}`);
      if (!res.ok) throw new Error(`search ${res.status}`);
      const body = await json(res);
      out.push(...(body.issues || []));
      if (body.isLast !== false || !body.nextPageToken) break;
      token = body.nextPageToken;
    }
    return out;
  }

  /** The project's epic issue type NAMES (JQL can't filter by hierarchy level): the configured
   * `epicType`, else every type of the project at level 1. Memoized; [] when none or on error.
   * @type {Promise<string[]>|null} */
  let epicTypeNames = null;
  function findEpicTypeNames() {
    if (epicType) return Promise.resolve([epicType]);
    if (!epicTypeNames) {
      epicTypeNames = (async () => {
        try {
          const res = await api(`/project/${encodeURIComponent(String(pc.projectKey))}`);
          if (!res.ok) throw new Error(`project ${res.status}`);
          const names = ((await json(res)).issueTypes || []).filter((/** @type {any} */ t) => t.hierarchyLevel === EPIC_LEVEL).map((/** @type {any} */ t) => String(t.name));
          if (!names.length) console.log(`[epics] project ${pc.projectKey} has no hierarchy-level-1 issue type — epics not configured`);
          return names;
        } catch (e) {
          console.warn(`[epics] could not read ${pc.projectKey}'s issue types: ${e.message} — treating as no epics`);
          epicTypeNames = null; // retry on the next call
          return [];
        }
      })();
    }
    return epicTypeNames;
  }

  /** Verify Jira's `x-hub-signature: sha256=<hex>` HMAC over the raw body.
   * @param {string|undefined} secret @param {string} raw @param {string|string[]|undefined} sig */
  const verify = (secret, raw, sig) => {
    const sigStr = Array.isArray(sig) ? sig[0] : sig;
    if (!secret || !sigStr) return false;
    const hex = sigStr.startsWith("sha256=") ? sigStr.slice(7) : sigStr;
    const computed = crypto.createHmac("sha256", secret).update(raw).digest("hex");
    const a = Buffer.from(computed);
    const b = Buffer.from(hex);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  // Webhook secret: NEVER required of the user. An explicit tracker.webhookSecret wins
  // (and `false` disables verification — accept unsigned). Otherwise agenthook GENERATES
  // one, persists it in the profile's secret store, and prints it in registerWebhook for
  // the admin to paste into the Jira webhook. So JIRA_API_TOKEN is the only Jira secret
  // the user supplies — the webhook secret is the tool's to own, not the human's.
  const SECRET_KEY = "jira:webhookSecret";
  function webhookSecret() {
    if (pc.webhookSecret === false) return undefined; // explicit opt-out → accept unsigned
    if (typeof pc.webhookSecret === "string" && pc.webhookSecret) return pc.webhookSecret;
    let s = store.getSecret(SECRET_KEY);
    if (!s) {
      s = crypto.randomBytes(32).toString("hex");
      store.setSecret(SECRET_KEY, s);
    }
    return s;
  }

  // --- pipeline routing (opt-in; null when no pipeline configured) ---
  const pipeline = cfg.pipeline;
  // Assignee scoping — only act on issues assigned to US, where "us" is the TOKEN'S OWN
  // account, derived from /myself and cached (so the user never pastes an accountId). An
  // explicit assigneeAccountId overrides the lookup; assigneeFilter:false = project-wide.
  // FAIL CLOSED: if our accountId can't be resolved, nothing counts as ours, so a foreign
  // issue is never touched (we never silently go open).
  const scopeToUser = pc.assigneeFilter !== false;
  let cachedAccountId = pc.assigneeAccountId || null;
  /** @type {Promise<string>|null} */
  let accountIdPromise = null;
  /** The token owner's accountId (the bot). Fetched once from /myself, then cached.
   * The PROMISE is memoised so concurrent callers share one in-flight fetch; a failure
   * clears it so a later call retries (rather than caching the rejection). */
  function ourAccountId() {
    if (cachedAccountId) return Promise.resolve(cachedAccountId);
    if (!accountIdPromise) {
      accountIdPromise = (async () => {
        const res = await api(`/myself`);
        if (!res.ok) throw new Error(`/myself ${res.status}`);
        return (cachedAccountId = (await json(res)).accountId);
      })().catch((e) => {
        accountIdPromise = null;
        throw e;
      });
    }
    return accountIdPromise;
  }
  /** @param {string|null|undefined} id → is this assignee us? (true when scoping off)
   * @returns {Promise<boolean>} */
  async function isOurs(id) {
    if (!scopeToUser) return true;
    try {
      return id != null && id === (await ourAccountId());
    } catch (e) {
      console.error(`[myself] could not resolve our accountId (failing closed):`, e.message);
      return false;
    }
  }
  /** isOurs as a sync predicate for the epic mappers: our identity is resolved once per
   * call, so a failing lookup isn't retried for every row (nothing is ours then).
   * @returns {Promise<(id: string|null|undefined) => boolean>} */
  async function epicOwnership() {
    if (!scopeToUser) return () => true;
    /** @type {string|null} */
    let me = null;
    try {
      me = await ourAccountId();
    } catch (e) {
      console.error(`[myself] could not resolve our accountId (failing closed):`, e.message);
    }
    return (id) => id != null && id === me;
  }
  /** Is this comment author the token owner? STRICT and independent of assigneeFilter
   * (unlike isOurs): an `@agent` resume only counts from our own identity. An
   * unresolvable /myself fails closed. @param {string|null|undefined} id @returns {Promise<boolean>} */
  async function isOwner(id) {
    if (!id) return false;
    try {
      const me = await ourAccountId();
      return !!me && id === me;
    } catch (e) {
      console.error(`[myself] could not resolve our accountId (failing closed):`, e.message);
      return false;
    }
  }
  /** @param {string} id */
  const stepById = (id) => pipeline?.find((s) => s.id === id);
  /** @param {string|null|undefined} status → the step whose sourceStatus an issue now rests in */
  const stepByStatus = (status) => (status ? pipeline?.find((s) => norm(s.sourceStatus) === norm(status)) : undefined);
  /** Every distinct status the pipeline uses (source/success/failure/hold of every step),
   * normalized → original. The `run` guard treats an issue in ANY of them as in-flight. */
  const pipelineStatuses = () => {
    /** @type {Map<string,string>} */
    const m = new Map();
    for (const s of pipeline || []) for (const st of [s.sourceStatus, s.successStatus, s.failureStatus, s.holdStatus]) if (st) m.set(norm(st), st);
    return m;
  };

  // Jira has no "set status": move by executing the transition whose target status
  // matches. A status not reachable from the issue's current status (the workflow
  // forbids it) is a logged no-op — the issue stays put rather than erroring.
  /** @param {string} key @param {string|undefined} statusName @param {string} label */
  async function transitionTo(key, statusName, label) {
    if (!statusName) return;
    const res = await api(`/issue/${key}/transitions`);
    if (!res.ok) throw new Error(`transitions fetch ${res.status}`);
    const transitions = (await json(res)).transitions || [];
    const t = transitions.find((/** @type {any} */ x) => norm(x.to?.name) === norm(statusName));
    if (!t) {
      console.warn(
        `[transition] ${key}: no available transition to "${statusName}" from the current status — ` +
          `the Jira workflow may not allow it. Leaving in place.`,
      );
      return;
    }
    const post = await api(`/issue/${key}/transitions`, { method: "POST", body: JSON.stringify({ transition: { id: t.id } }) });
    if (!post.ok) throw new Error(`transition POST ${post.status}`);
    console.log(`[transition] moved ${key} -> ${statusName} (${label})`);
  }

  // Assign an issue to us (our accountId). Required before injecting work so the issue
  // clears the fail-closed scope gate.
  /** @param {string} ref */
  async function assignToUs(ref) {
    const me = await ourAccountId();
    const res = await api(`/issue/${ref}/assignee`, { method: "PUT", body: JSON.stringify({ accountId: me }) });
    if (!res.ok) throw new Error(`assign ${res.status}`);
  }

  // Fail-closed owner check gating issue MUTATION (advance/transition). Only a 2xx
  // with a matching assignee is "ours"; a transient fetch error/5xx/429 is retried, and
  // anything still uncertain is "check_failed" (never "ours").
  /** @param {string} ref @returns {Promise<"ours"|"not_ours"|"check_failed">} */
  function ownedByUs(ref) {
    return checkOwner(async () => {
      const res = await api(`/issue/${ref}?fields=assignee`);
      if (!res.ok) return { ok: false, status: res.status };
      return { ok: true, status: res.status, mine: await isOurs((await json(res)).fields?.assignee?.accountId) };
    });
  }

  /** The `@agent` comment trigger for a comment_created event. Emits a resume job only
   * when ALL hold (anything uncertain → no job): the body starts with cfg.trigger, the
   * author is our accountId (strict — assigneeFilter:false does NOT open this up), a
   * FRESH assignee fetch says the issue is ours (a comment payload's `issue.fields` may
   * be abbreviated), and it is held on a runnable step still under its attempt cap
   * (resumeJob). Dedup: `trigger:<comment.id>`.
   * @param {any} ev @param {string} key @returns {Promise<import('../types/pipeline.js').Job[]>} */
  async function resumeFromComment(ev, key) {
    const c = ev.comment;
    if (c?.id == null || !startsWithTrigger(cfg.trigger, c.body)) return [];
    if (!(await isOwner(c.author?.accountId))) {
      console.log(`[trigger] ${key}: comment ${c.id} not by our account — ignoring`);
      return [];
    }
    if ((await ownedByUs(key)) !== "ours") {
      console.log(`[trigger] ${key}: not assigned to us — ignoring`);
      return [];
    }
    const job = resumeJob(cfg, store, key, String(c.id), c.body);
    return job ? [job] : [];
  }

  // The project's workflow statuses — live. Flattens issue-type groups and dedups by
  // name (the binding key). Shared by the init wizard's stage picks and listStages.
  /** @param {string} base @param {string} auth @param {string|undefined} projectKey @returns {Promise<import('../types/tracker.js').StageOption[]>} */
  const fetchStatuses = async (base, auth, projectKey) => {
    if (!projectKey) throw new Error("jira: no projectKey configured");
    const res = await fetch(`${base}/rest/api/2/project/${encodeURIComponent(projectKey)}/statuses`, {
      headers: { Authorization: auth, Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`Jira project statuses ${res.status}`);
    /** @type {Map<string, import('../types/tracker.js').StageOption>} */
    const byName = new Map();
    for (const type of (await json(res)) || [])
      for (const s of type.statuses || []) byName.set(s.name, { id: s.name, label: s.name });
    return [...byName.values()];
  };

  return {
    describe: () => ({
      platform: "Jira",
      taskNoun: "issue",
      trigger: cfg.trigger,
      commentHowTo: `post a comment with curl: curl -s -u "${pc.email}:$JIRA_API_TOKEN" -X POST ${baseUrl}/rest/api/2/issue/<key>/comment -H "Content-Type: application/json" -d '{"body":"<text>"}' (your token is in the env as $JIRA_API_TOKEN)`,
      readCommentsHowTo: `curl -s -u "${pc.email}:$JIRA_API_TOKEN" ${baseUrl}/rest/api/2/issue/<key>/comment`,
      agentEnv: JIRA_AGENT_ENV,
      egressHosts: jiraEgressHosts(pc),
      stageKeys: { source: "sourceStatus", success: "successStatus", failure: "failureStatus", hold: "holdStatus", queue: "queueStatus" },
    }),

    listStages: () => fetchStatuses(baseUrl, authHeader, pc.projectKey),

    // No handshake. With a secret: verify the HMAC. Without one (webhookSecret:false):
    // accept. Sync + no network so the receiver ACKs inside Jira's retry window.
    authenticate({ rawBody, headers }) {
      const secret = webhookSecret();
      if (!secret) return { type: "accept" };
      if (!verify(secret, rawBody, headers["x-hub-signature"])) {
        console.warn("[reject] bad/absent x-hub-signature");
        return { type: "reject" };
      }
      return { type: "accept" };
    },

    // One Jira webhook delivery = one event object (NOT an array). We route:
    //   jira:issue_created → the step whose sourceStatus the new issue sits in.
    //   jira:issue_updated → only when the changelog carries a `status` change;
    //                        route to the step matching the NEW status (changelog
    //                        `toString`), deduped by the unique changelog id. A move
    //                        into a done-category status also yields a signal-only
    //                        `board_done` (key `done:<changelog.id>`), step or not.
    //   comment_created   → the `@agent` resume of a held issue (resumeFromComment;
    //                        key `trigger:<comment.id>`). Gated by its own strict
    //                        author + fresh assignee checks, so it runs before the
    //                        payload-assignee gate (a comment payload may omit it).
    async processEvents({ rawBody }) {
      let ev;
      try {
        ev = JSON.parse(rawBody);
      } catch (e) {
        console.error("[parse]", e.message);
        return [];
      }
      const issue = ev.issue;
      const key = issue?.key;
      if (!key) return [];
      // Read-only `epic_changed` signals (a child gained/lost its parent, an epic was created or
      // retyped): never a pipeline job and never a board write, so they sit before the assignee gate.
      const delivery = ev.changelog?.id ?? `${ev.webhookEvent}:${key}:${ev.timestamp ?? ""}`;
      /** @type {import('../types/pipeline.js').Job[]} */
      const epicJobs = epicChangesFromEvent(ev, epicType).map((epicKey) => ({ kind: "epic_changed", ref: epicKey, stepId: "", dedupKey: `epic:${delivery}:${epicKey}` }));
      if (ev.webhookEvent === "comment_created") return [...epicJobs, ...(await resumeFromComment(ev, key))];
      if (!(await isOurs(issue.fields?.assignee?.accountId))) {
        if (epicJobs.length === 0) console.log(`[assignee] skip ${key} — not assigned to us`);
        return epicJobs;
      }

      if (ev.webhookEvent === "jira:issue_created") {
        const step = stepByStatus(issue.fields?.status?.name);
        if (!step) return epicJobs;
        return [...epicJobs, { kind: "pipeline", ref: key, stepId: step.id, dedupKey: `step:${step.id}:${key}` }];
      }

      if (ev.webhookEvent === "jira:issue_updated") {
        const item = (ev.changelog?.items || []).find((/** @type {any} */ i) => i.field === "status" || i.fieldId === "status");
        if (!item) return epicJobs; // an update that didn't change status — ignore
        // changelog.id is unique per change → dedups webhook retries yet lets a later
        // re-entry into the same status fire again (different changelog id).
        const changeId = ev.changelog?.id ?? `${key}:${norm(item.toString)}`;
        // The board's done flag (a done-category status) is a signal-only `board_done`,
        // emitted by the engine outside the queue (src/board-done.js) — bound step or not.
        /** @type {import('../types/pipeline.js').Job[]} */
        const doneJobs = issue.fields?.status?.statusCategory?.key === "done" ? [{ kind: "board_done", ref: key, stepId: "", dedupKey: `done:${changeId}` }] : [];
        const step = stepByStatus(item.toString);
        if (!step) return [...epicJobs, ...doneJobs];
        return [...epicJobs, ...doneJobs, { kind: "pipeline", ref: key, stepId: step.id, dedupKey: `secmove:${changeId}` }];
      }
      return epicJobs;
    },

    async fetchTask(ref) {
      const routeField = cfg.providerConfig?.routeField;
      const src = routeSource(routeField);
      if (routeField && !src) console.log(`[route] ${ref}: routeField "${routeField}" is not components|labels|customfield_N`);
      const res = await api(`/issue/${ref}?fields=summary,description,status,assignee,issuetype,parent${src ? `,${src.field}` : ""}`);
      if (!res.ok) throw new Error(`issue fetch ${res.status}`);
      const f = (await json(res)).fields || {};
      if (src) console.log(`[route] ${ref}: routeField "${routeField}" → ${src.kind}`);
      // REST v2 description is a string (or null); guard in case a v3-shaped ADF
      // object ever arrives so the prompt never gets "[object Object]".
      const description = typeof f.description === "string" ? f.description : f.description ? JSON.stringify(f.description) : "";
      return {
        ref,
        name: f.summary,
        description,
        url: `${baseUrl}/browse/${ref}`,
        completed: f.status?.statusCategory?.key === "done",
        assignedToUs: await isOurs(f.assignee?.accountId),
        displayId: ref, // the issue key is already human-readable
        routeKeys: extractRouteKeys(f, routeField),
        ...mapEpicFields(f, epicType, baseUrl),
      };
    },

    // Resolve a finished step by transitioning the issue to the status its verdict
    // maps to — and that transition is itself the trigger for whatever step that
    // status sources:
    //   advance → successStatus (the next step's source — drives forward)
    //   fail    → failureStatus (a human picks it up)
    //   hold    → holdStatus    (parked out of the queue; a human answers + moves it back)
    //   changes → the target step's sourceStatus (re-fires it — the rework loop;
    //             dispatch already resolved verdict.target to a concrete stepId)
    // A missing/unreachable target status is a no-op: the issue stays put, logged.
    async advance(ref, stepId, verdict) {
      const step = stepById(stepId);
      if (!step) return;
      // Mutation chokepoint: never move an issue that isn't ours (covers the blind
      // recoverInterrupted path + defense-in-depth for dispatch). Fail-closed.
      const owner = scopeToUser ? await ownedByUs(ref) : "ours";
      if (owner !== "ours") {
        const why = owner === "not_ours" ? "not assigned to us" : "owner check failed";
        console.log(`[assignee] refuse to move ${ref} (${stepId}:${verdict.outcome}) — ${why}`);
        throw new MoveRefusedError(owner === "not_ours" ? "not_ours" : "owner_check_failed", `refused to move ${ref}: ${why}`);
      }
      const { outcome, target } = verdict;
      let status;
      if (outcome === "advance") status = step.successStatus;
      else if (outcome === "fail") status = step.failureStatus;
      else if (outcome === "hold") status = step.holdStatus;
      else if (outcome === "changes" && target) status = stepById(target)?.sourceStatus;
      if (!status) {
        console.log(`[advance] ${stepId} ${outcome}: no target status — leaving ${ref} in place`);
        return;
      }
      await transitionTo(ref, status, `${stepId}:${outcome}${outcome === "changes" ? `->${target}` : ""}`);
    },

    // Inject work into a step (`agenthook run`): assign the issue to us (unless
    // opts.assign===false) and transition it INTO the step's SOURCE status. That
    // transition is itself the issue_updated webhook event that fires the step — no
    // special dispatch path. (A source status unreachable from the issue's current
    // status is a logged no-op, exactly like advance.)
    /** @param {string} ref @param {string} stepId @param {{assign?: boolean}} [opts] */
    async enterStage(ref, stepId, opts = {}) {
      const step = stepById(stepId);
      if (!step) throw new Error(`unknown step "${stepId}"`);
      if (!step.sourceStatus) throw new Error(`step "${stepId}" has no sourceStatus to enter`);
      if (opts.assign !== false) await assignToUs(ref);
      await transitionTo(ref, step.sourceStatus, `${stepId}:enter`);
      return { stage: step.sourceStatus };
    },

    // The pipeline status an issue currently sits in (any source/success/failure/hold
    // status of any step), or null — backs `run`'s guard against re-injecting an item
    // already mid-flow. Read-only; no assignee gate (a status is occupied regardless).
    async currentStage(ref) {
      if (!pipeline) return null;
      const res = await api(`/issue/${ref}?fields=status`);
      if (!res.ok) throw new Error(`issue fetch ${res.status}`);
      const name = (await json(res)).fields?.status?.name;
      return (name && pipelineStatuses().get(norm(name))) || null;
    },

    // Reconcile source (explicit `reconcile` command ONLY — never boot): every issue
    // resting in a step's source status, as a pipeline job for that step. One JQL
    // search per step; the assignee clause keeps it to our issues. Best-effort single
    // page (maxResults 100) — reconcile is a recovery poll, not exhaustive paging.
    async listResting() {
      if (!pipeline) return [];
      /** @type {import('../types/pipeline.js').Job[]} */
      const jobs = [];
      const seen = new Set();
      const project = pc.projectKey;
      const assigneeClause = scopeToUser ? ` AND assignee = "${await ourAccountId()}"` : "";
      for (const step of pipeline) {
        if (!step.sourceStatus || step.manual) continue;
        const jql = `${project ? `project = "${project}" AND ` : ""}status = "${step.sourceStatus}"${assigneeClause}`;
        // Jira Cloud's enhanced JQL search (the legacy /search is being retired).
        const res = await api(`/search/jql?jql=${encodeURIComponent(jql)}&fields=status,assignee,issuetype&maxResults=100`);
        if (!res.ok) throw new Error(`search "${step.sourceStatus}" ${res.status}`);
        for (const it of (await json(res)).issues || []) {
          if (seen.has(it.key)) continue;
          if (isEpicType(it.fields?.issuetype, epicType)) continue; // never run an agent on an epic
          if (!(await isOurs(it.fields?.assignee?.accountId))) continue;
          seen.add(it.key);
          jobs.push({ kind: "pipeline", ref: it.key, stepId: step.id, dedupKey: `reconcile:${step.id}:${it.key}` });
        }
      }
      return jobs;
    },

    // Queue-stage source (the one narrow boot/run_end board read — see engine pullQueued):
    // issues in the step's opt-in queueStatus, ranked (`ORDER BY Rank ASC` = the board's
    // top-to-bottom priority), filtered like listResting; a done-category status is skipped.
    // Single page (maxResults 100) — only the top few are ever pulled. [] without the key.
    /** @param {string} stepId */
    async listQueued(stepId) {
      const step = stepById(stepId);
      if (!step?.queueStatus || step.manual) return [];
      const project = pc.projectKey;
      const assigneeClause = scopeToUser ? ` AND assignee = "${await ourAccountId()}"` : "";
      const jql = `${project ? `project = "${project}" AND ` : ""}status = "${step.queueStatus}"${assigneeClause} ORDER BY Rank ASC`;
      const res = await api(`/search/jql?jql=${encodeURIComponent(jql)}&fields=status,assignee,issuetype&maxResults=100`);
      if (!res.ok) throw new Error(`search "${step.queueStatus}" ${res.status}`);
      /** @type {string[]} */
      const refs = [];
      for (const it of (await json(res)).issues || []) {
        if (it.fields?.status?.statusCategory?.key === "done") continue;
        if (isEpicType(it.fields?.issuetype, epicType)) continue; // never run an agent on an epic
        if (!(await isOurs(it.fields?.assignee?.accountId))) continue;
        refs.push(it.key);
      }
      return refs;
    },

    ownership: ownedByUs,

    // Every epic of the project (issue type at hierarchy level 1, or `tracker.epicType`), any
    // status, assignee-scoped like everything else (isOurs). [] when the project has no epic
    // type or on an API error (fail-open, logged).
    async listEpics() {
      const names = await findEpicTypeNames();
      if (!names.length) return [];
      try {
        const types = names.map((n) => `"${n.replace(/"/g, '\\"')}"`).join(", ");
        const jql = `${pc.projectKey ? `project = "${pc.projectKey}" AND ` : ""}issuetype in (${types}) ORDER BY created DESC`;
        return await mapEpics(await searchAll(jql, "summary,status,issuetype,assignee"), baseUrl, await epicOwnership());
      } catch (e) {
        console.warn(`[epics] listEpics failed: ${e.message} — returning []`);
        return [];
      }
    },

    // An epic's tickets: the issues whose `parent` is it (direct children only; Jira's `parent`
    // clause does not recurse into a child's subtasks). Fail-open.
    /** @param {string} epicRef */
    async listEpicTickets(epicRef) {
      if (!ISSUE_KEY_RE.test(epicRef)) return [];
      try {
        return await mapEpicTickets(await searchAll(`parent = "${epicRef}" ORDER BY created ASC`, "summary,status,issuetype,assignee"), baseUrl, await epicOwnership());
      } catch (e) {
        console.warn(`[epics] listEpicTickets(${epicRef}) failed: ${e.message} — returning []`);
        return [];
      }
    },

    // Jira Cloud forbids creating webhooks with an API token (Connect/Forge apps
    // only), so there is nothing to auto-register or scrub. Print one-time manual
    // setup the first admin runs, then return — boot continues regardless.
    async registerWebhook(publicUrl) {
      const target = `${publicUrl.replace(/\/$/, "")}/jira/`;
      const secret = webhookSecret();
      console.log(
        [
          `[jira] Jira Cloud webhooks can't be created with an API token (Connect-app only).`,
          `       Create it ONCE, by hand, as a Jira admin:`,
          `         Settings → System → WebHooks → Create a WebHook`,
          `           URL:    ${target}`,
          `           Events: Issue → created, updated, deleted (deleted only feeds the epic view)`,
          `                   Comment → created (the @agent resume of a held issue)`,
          secret
            ? `           Secret: ${secret}`
            : `           Secret: (none — verification disabled via "webhookSecret": false)`,
          secret ? `         ↑ agenthook generated + stored this. Paste it verbatim into the webhook's Secret field.` : ``,
          `       This URL is fixed, so run agenthook behind a STABLE ingress`,
          `       (ngrok reserved 'domain', or a hosted URL) — not an ephemeral tunnel.`,
        ]
          .filter(Boolean)
          .join("\n"),
      );
    },

    // No-op: the webhook is managed by hand in Jira admin, not by this token.
    async unregisterWebhooks() {
      /* nothing to do — see registerWebhook */
    },

    // Forge a signed issue_created event for the live status, so a missed issue
    // replays through the whole dispatch path. dedupKey mirrors processEvents'
    // created path (`step:<id>:<key>`) so `catchup --force` clears the key the
    // server actually writes. Used by `catchup <key>` and `reconcile`.
    /** @param {string} ref @param {string} [stepId] */
    async forgeCatchup(ref, stepId) {
      let step = stepId;
      let status;
      if (!step) {
        const res = await api(`/issue/${ref}?fields=status,assignee`);
        if (!res.ok) throw new Error(`issue fetch ${res.status}`);
        const f = (await json(res)).fields || {};
        if (!(await isOurs(f.assignee?.accountId))) throw new Error(`${ref} is not assigned to us`);
        status = f.status?.name;
        step = stepByStatus(status)?.id;
      } else {
        status = stepById(step)?.sourceStatus;
      }
      const me = await ourAccountId().catch(() => undefined);
      const body = JSON.stringify({
        webhookEvent: "jira:issue_created",
        issue: { key: ref, fields: { status: { name: status }, assignee: { accountId: me } } },
      });
      /** @type {Record<string, string>} */
      const headers = {};
      const secret = webhookSecret();
      if (secret) {
        headers["X-Hub-Signature"] = "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
      }
      const dedupKey = step ? `step:${step}:${ref}` : `issue:${ref}:created`;
      return { path: "/jira/", body, headers, dedupKey, stepId: step };
    },

    // `agenthook init` discovery. JIRA_API_TOKEN is the only secret (handled by init's
    // token-env step). site/email/projectKey are plain values written literally — email
    // is the Basic-auth username, not a secret. The webhook secret is auto-generated and
    // the assignee accountId is derived from /myself, so neither is asked. The project's
    // statuses are then discovered live and bound to the code step (no TODO_* editing).
    wizardSteps: () => {
      // site/email aren't on `pc` yet at init (they're being collected by THIS wizard),
      // so this rebuilds base+auth from the answers rather than the factory's cached pair.
      /** @param {Record<string,any>} a @returns {Promise<Array<{title:string,value:any}>>} */
      const statuses = async (a) => {
        const base = (a.baseUrl || `https://${a.site}.atlassian.net`).replace(/\/$/, "");
        const auth = "Basic " + Buffer.from(`${a.email}:${pc.token}`).toString("base64");
        const opts = await fetchStatuses(base, auth, a.projectKey);
        return opts.map((o) => ({ title: o.label, value: o.id }));
      };
      return [
        { key: "site", message: 'Jira site shortname (the "<X>" in <X>.atlassian.net)' },
        { key: "email", message: "Bot account email (the Basic-auth username; not a secret)" },
        { key: "projectKey", message: "Project key whose statuses drive the pipeline (e.g. CAHUI)" },
        { key: "_sourceStage", message: "Status that FIRES the code step (an issue entering it triggers the agent)", type: "select", choices: statuses },
        { key: "_successStage", message: "Status to move to on SUCCESS (hand off to the next stage, e.g. review or done)", type: "select", choices: statuses },
        { key: "_failureStage", message: "Status to move to on FAILURE (blocked — a human picks it up)", type: "select", choices: statuses },
        {
          key: "_holdStage",
          message: "Status to move to when the agent needs an answer (hold)",
          type: "select",
          default: "",
          choices: async (a) => [{ title: "(skip — leave it in place)", value: "" }, ...(await statuses(a))],
        },
        {
          key: "_doneStage",
          message: "Status for DONE — a merged PR moves the task here (skip = no done step)",
          type: "select",
          default: "",
          choices: async (a) => [{ title: "(skip — no done step)", value: "" }, ...(await statuses(a))],
        },
      ];
    },

    // Map the wizard's live stage picks to this tracker's step bindings. Null when the
    // user never reached the status picks, so init falls back to the TODO_* skeleton. The
    // hold key is added only when a hold status was picked — never written as "".
    /** @param {Record<string,any>} a */
    pipelineBindings: (a) =>
      a._sourceStage
        ? { sourceStatus: a._sourceStage, successStatus: a._successStage, failureStatus: a._failureStage, ...(a._holdStage ? { holdStatus: a._holdStage } : {}) }
        : null,
  };
}

/** @type {import('../types/tracker.js').TrackerDescriptor} */
export const jiraTracker = { create: createJiraAdapter, agentEnv: JIRA_AGENT_ENV, egressHosts: jiraEgressHosts };
