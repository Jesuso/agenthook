import "./_setup.js"; // first: isolate AGENTHOOK_HOME even for single-file `node --test` runs
// Issue #923: cross-adapter coverage the per-adapter epics files don't carry — that the
// assignee field is actually requested on the wire (asana opt_fields, jira fields, the
// github-projects subIssues selection), that fail-closed holds when identity can't be
// resolved, and that GitHub's multi-assignee case runs through the real issueIsOurs rather
// than a stub that ignores its input.
import test from "node:test";
import assert from "node:assert/strict";
import { createJiraAdapter, mapEpics, mapEpicTickets } from "../src/trackers/jira.js";
import { mapEpicTickets as asanaMapEpicTickets } from "../src/trackers/asana.js";
import { mapProjectEpics } from "../src/trackers/github-projects.js";
import { ok, withFetch, routed as asanaRouted } from "./_asana-helpers.js";
import { adapter as githubAdapter } from "./_github-helpers.js";
import { adapter as projectsAdapter, stubGraphql } from "./_github-projects-helpers.js";

/** Minimal in-memory Store stub (mirrors the other adapter test helpers). */
function makeStore() {
  const m = new Map();
  return {
    getSecret: (k) => m.get(k),
    setSecret: (k, v) => m.set(k, v),
    secretCount: () => m.size,
    reloadSeen() {},
    hasSeen: () => false,
    markSeen() {},
    unmarkSeen() {},
    seenCount: () => 0,
    seenFile: "",
    setRunning() {},
    clearRunning() {},
    listRunning: () => ({}),
    getAttempt: () => 0,
    bumpAttempt: () => 0,
    unbumpAttempt: () => {},
    clearAttempts() {},
  };
}

// --- asana: the opt_fields additions are actually requested, and fail-closed on unset userGid ---

test("asana listEpics/listEpicTickets request assignee.gid in opt_fields", async () => {
  const urls = [];
  await withFetch(
    (u) => {
      urls.push(u);
      if (u.includes("/custom_types")) return ok({ data: [{ gid: "CT1", name: "Epic" }] });
      if (u.includes("/tasks/search")) return ok({ data: [{ gid: "E1", name: "E", permalink_url: "https://x/E1", completed: false, custom_type: { name: "Epic" } }] });
      return ok({ data: [{ gid: "T1", name: "T", completed: false, permalink_url: "https://x/T1", custom_fields: [], memberships: [] }] });
    },
    () => asanaRouted({ projectGid: "P1", workspaceGid: "WS" }).listEpics?.(),
  );
  assert.ok(urls.some((u) => u.includes("/tasks/search") && u.includes("assignee.gid")), urls.join("\n"));

  urls.length = 0;
  await withFetch(
    (u) => {
      urls.push(u);
      if (u.includes("/custom_types")) return ok({ data: [{ gid: "CT1", name: "Epic" }] });
      return ok({ data: [{ gid: "T1", name: "T", completed: false, permalink_url: "https://x/T1", custom_fields: [], memberships: [] }] });
    },
    () => asanaRouted({ projectGid: "P1", workspaceGid: "WS" }).listEpicTickets?.("E1"),
  );
  assert.ok(urls.some((u) => u.includes("/subtasks") && u.includes("assignee.gid")), urls.join("\n"));
});

test("asana: fail closed — scoping on, userGid unset, no epic or ticket reads as ours even when assignee.gid is present", async () => {
  const epics = await withFetch(
    (u) => {
      if (u.includes("/custom_types")) return ok({ data: [{ gid: "CT1", name: "Epic" }] });
      return ok({ data: [{ gid: "E1", name: "E", permalink_url: "https://x/E1", completed: false, custom_type: { name: "Epic" }, assignee: { gid: "SOMEONE" } }] });
    },
    () => asanaRouted({ assigneeFilter: true, projectGid: "P1", workspaceGid: "WS" }).listEpics?.(),
  );
  assert.deepEqual(
    epics.map((e) => e.assignedToUs),
    [false],
  );

  const tickets = await withFetch(
    (u) => {
      if (u.includes("/custom_types")) return ok({ data: [{ gid: "CT1", name: "Epic" }] });
      return ok({ data: [{ gid: "T1", name: "T", completed: false, permalink_url: "https://x/T1", custom_fields: [], memberships: [{ project: { gid: "P1" }, section: { name: "Doing" } }], assignee: { gid: "SOMEONE" } }] });
    },
    () => asanaRouted({ assigneeFilter: true, projectGid: "P1", workspaceGid: "WS" }).listEpicTickets?.("E1"),
  );
  assert.deepEqual(
    tickets.map((t) => t.assignedToUs),
    [false],
  );
});

// --- jira: the fields additions are actually requested, and fail-closed on an unresolvable /myself ---

/** Build a pipeline-bound jira adapter (mirrors test/jira.test.js's `routed`). @param {Record<string, any>} [pc] */
function jiraRouted(pc = {}) {
  const providerConfig = { type: "jira", token: "t", site: "acme", email: "bot@x.com", assigneeFilter: false, webhookSecret: "shh", projectKey: "PROJ", ...pc };
  const pipeline = [{ id: "code", sourceStatus: "To Do", successStatus: "In Review", failureStatus: "Blocked" }];
  return createJiraAdapter(/** @type {any} */ ({ trigger: "@agent", pipeline, providerConfig }), /** @type {any} */ (makeStore()));
}

test("jira listEpics/listEpicTickets request the assignee field", async () => {
  const orig = global.fetch;
  const urls = [];
  // @ts-ignore - test stub
  global.fetch = async (url) => {
    const u = decodeURIComponent(String(url));
    urls.push(u);
    if (u.includes("/project/PROJ")) return /** @type {any} */ ({ ok: true, status: 200, json: async () => ({ issueTypes: [{ name: "Epic", hierarchyLevel: 1 }] }) });
    return /** @type {any} */ ({ ok: true, status: 200, json: async () => ({ isLast: true, issues: [] }) });
  };
  try {
    await jiraRouted().listEpics?.();
    assert.ok(urls.some((u) => u.includes("issuetype in") && u.includes("fields=summary,status,issuetype,assignee")), urls.join("\n"));
    urls.length = 0;
    await jiraRouted().listEpicTickets?.("PROJ-1");
    assert.ok(urls.some((u) => u.includes('parent = "PROJ-1"') && u.includes("fields=summary,status,issuetype,assignee")), urls.join("\n"));
  } finally {
    global.fetch = orig;
  }
});

test("jira: fail closed — /myself throws, no epic or ticket reads as ours even when assignee matches a resolvable-looking id", async () => {
  const orig = global.fetch;
  const warn = console.warn;
  const error = console.error;
  console.warn = () => {};
  console.error = () => {};
  // @ts-ignore - test stub
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/myself")) return /** @type {any} */ ({ ok: false, status: 500, json: async () => ({}) });
    if (u.includes("/project/PROJ")) return /** @type {any} */ ({ ok: true, status: 200, json: async () => ({ issueTypes: [{ name: "Epic", hierarchyLevel: 1 }] }) });
    return /** @type {any} */ ({
      ok: true,
      status: 200,
      json: async () => ({ isLast: true, issues: [{ key: "PROJ-1", fields: { summary: "E", status: { name: "Idea", statusCategory: { key: "new" } }, assignee: { accountId: "SOMEONE" } } }] }),
    });
  };
  try {
    const a = jiraRouted({ assigneeFilter: true });
    const epics = await a.listEpics?.();
    assert.deepEqual(epics?.map((e) => e.assignedToUs) ?? [], [false]);
    const tickets = await a.listEpicTickets?.("PROJ-1");
    assert.deepEqual(tickets?.map((t) => t.assignedToUs) ?? [], [false]);
  } finally {
    global.fetch = orig;
    console.warn = warn;
    console.error = error;
  }
});

// --- github: fail-closed on an unresolvable /user, and real multi-assignee resolution ---

test("github: fail closed — /user throws, no epic or ticket reads as ours even when it's assigned to a matching-looking login", async () => {
  const orig = global.fetch;
  const warn = console.warn;
  const error = console.error;
  console.warn = () => {};
  console.error = () => {};
  // @ts-ignore - test stub
  global.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/user")) return /** @type {any} */ ({ ok: false, status: 403, json: async () => ({}) });
    if (u.includes("/sub_issues")) return /** @type {any} */ ({ ok: true, status: 200, json: async () => [{ number: 2, title: "T", state: "open", repository_url: "https://api.github.com/repos/o/r", html_url: "u2", assignees: [{ login: "bot" }] }] });
    return /** @type {any} */ ({ ok: true, status: 200, json: async () => [{ number: 1, title: "E", state: "open", html_url: "u1", type: { name: "Epic" }, assignees: [{ login: "bot" }] }] });
  };
  try {
    const a = githubAdapter({ assigneeFilter: true });
    const epics = await a.listEpics?.();
    assert.deepEqual(epics?.map((e) => e.assignedToUs) ?? [], [false], "the same epic is deduped across the label/type paths; the post-filtered read is not-ours");
    const tickets = await a.listEpicTickets?.("1");
    assert.deepEqual(tickets?.map((t) => t.assignedToUs) ?? [], [false]);
  } finally {
    global.fetch = orig;
    console.warn = warn;
    console.error = error;
  }
});

test("github: an epic/ticket where we are the SECOND of several assignees reads assignedToUs:true through the real adapter", async () => {
  const orig = global.fetch;
  // @ts-ignore - test stub
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/sub_issues")) return /** @type {any} */ ({ ok: true, status: 200, json: async () => [{ number: 2, title: "T", state: "open", repository_url: "https://api.github.com/repos/o/r", html_url: "u2", assignees: [{ login: "them" }, { login: "me" }] }] });
    if (u.includes("/issues?")) return /** @type {any} */ ({ ok: true, status: 200, json: async () => [{ number: 1, title: "E", state: "open", html_url: "u1", type: { name: "Epic" }, assignees: [{ login: "them" }, { login: "me" }] }] });
    return /** @type {any} */ ({ ok: true, status: 200, json: async () => [] });
  };
  try {
    const a = githubAdapter({ assigneeFilter: true, assigneeLogin: "me" });
    const epics = await a.listEpics?.();
    assert.deepEqual(epics?.map((e) => e.assignedToUs) ?? [], [true]);
    const tickets = await a.listEpicTickets?.("1");
    assert.deepEqual(tickets?.map((t) => t.assignedToUs) ?? [], [true]);
  } finally {
    global.fetch = orig;
  }
});

// --- github-projects: the subIssues selection actually requests assignees, and fail-closed / real-resolution ---

test("github-projects: the subIssues GraphQL query requests assignees(first:10){nodes{login}}", async () => {
  const { restore } = stubGraphql({ items: [{ id: "PVTI_10", content: { __typename: "Issue", id: "I_10", number: 10, title: "Epic", url: "u", state: "OPEN", assignees: { nodes: [] }, issueType: { name: "Epic" } }, status: null }] });
  let query = "";
  const inner = global.fetch;
  // @ts-ignore - test stub
  global.fetch = async (url, init = {}) => {
    const body = JSON.parse(String(init.body));
    if (body.query.includes("subIssues")) {
      query = body.query;
      return { ok: true, status: 200, json: async () => ({ data: { node: { subIssues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }) };
    }
    return inner(url, init);
  };
  try {
    await projectsAdapter().listEpicTickets?.("10");
  } finally {
    restore();
  }
  assert.ok(query.includes("assignees(first:10){nodes{login}}"), query);
});

test("github-projects: a sub-issue assigned to us (via real issueIsOurs/viewer) reads assignedToUs:true; unresolvable viewer fails closed", async () => {
  const epicCard = { id: "PVTI_10", content: { __typename: "Issue", id: "I_10", number: 10, title: "Epic", url: "u", state: "OPEN", assignees: { nodes: [] }, issueType: { name: "Epic" } }, status: null };
  const { restore } = stubGraphql({ items: [epicCard], viewer: "me" });
  const inner = global.fetch;
  // @ts-ignore - test stub
  global.fetch = async (url, init = {}) => {
    const body = JSON.parse(String(init.body));
    if (body.query.includes("subIssues")) {
      return { ok: true, status: 200, json: async () => ({ data: { node: { subIssues: { nodes: [{ id: "I_20", number: 20, title: "T", state: "OPEN", repository: { nameWithOwner: "acme/repo" }, assignees: { nodes: [{ login: "them" }, { login: "me" }] } }], pageInfo: { hasNextPage: false, endCursor: null } } } } }) };
    }
    return inner(url, init);
  };
  try {
    const tickets = await projectsAdapter({ assigneeFilter: true }).listEpicTickets?.("10");
    assert.deepEqual(tickets?.map((t) => t.assignedToUs) ?? [], [true]);
  } finally {
    restore();
  }

  const { restore: restore2 } = stubGraphql({ items: [epicCard] });
  const inner2 = global.fetch;
  const warn = console.warn;
  console.warn = () => {};
  // @ts-ignore - test stub
  global.fetch = async (url, init = {}) => {
    const body = JSON.parse(String(init.body));
    if (body.query.includes("viewer")) return { ok: false, status: 500, json: async () => ({}) };
    if (body.query.includes("subIssues")) {
      return { ok: true, status: 200, json: async () => ({ data: { node: { subIssues: { nodes: [{ id: "I_20", number: 20, title: "T", state: "OPEN", repository: { nameWithOwner: "acme/repo" }, assignees: { nodes: [{ login: "them" }, { login: "me" }] } }], pageInfo: { hasNextPage: false, endCursor: null } } } } }) };
    }
    return inner2(url, init);
  };
  try {
    const tickets = await projectsAdapter({ assigneeFilter: true }).listEpicTickets?.("10");
    assert.deepEqual(tickets?.map((t) => t.assignedToUs) ?? [], [false], "fail closed — viewer login unresolvable");
  } finally {
    restore2();
    console.warn = warn;
  }
});

// --- mappers: each one reads the row's assignee ---

test("mapEpics: assignedToUs/hasAssignee reflect the issue's assignee accountId", async () => {
  const base = "https://acme.atlassian.net";
  const isOurs = (accountId) => accountId === "me";
  const epics = mapEpics(
    [
      { key: "A-1", fields: { summary: "Mine", status: { name: "Open", statusCategory: { key: "new" } }, assignee: { accountId: "me" } } },
      { key: "A-2", fields: { summary: "Theirs", status: { name: "Open", statusCategory: { key: "new" } }, assignee: { accountId: "them" } } },
      { key: "A-3", fields: { summary: "Unassigned", status: { name: "Open", statusCategory: { key: "new" } } } },
    ],
    base,
    isOurs,
  );
  assert.deepEqual(
    epics.map((e) => [e.ref, e.assignedToUs, e.hasAssignee]),
    [
      ["A-1", true, true],
      ["A-2", false, true],
      ["A-3", false, false],
    ],
  );
});

test("jira mapEpicTickets: assignedToUs follows each ticket's assignee", () => {
  const rows = ["me", "them"].map((accountId, i) => ({ key: `A-${i}`, fields: { assignee: { accountId } } }));
  assert.deepEqual(
    mapEpicTickets(rows, "https://x", (id) => id === "me").map((t) => t.assignedToUs),
    [true, false],
  );
});

test("asana mapEpicTickets: assignedToUs follows each subtask's assignee", () => {
  const rows = ["me", "them"].map((gid) => ({ gid, assignee: { gid }, memberships: [{ project: { gid: "P1" } }] }));
  assert.deepEqual(
    asanaMapEpicTickets(rows, "P1", undefined, (gid) => gid === "me").map((t) => t.assignedToUs),
    [true, false],
  );
});

test("github-projects mapProjectEpics: assignedToUs follows each epic's assignees", () => {
  const items = ["me", "them"].map((login, number) => ({ issue: { __typename: "Issue", number, issueType: { name: "Epic" }, assignees: { nodes: [{ login }] } }, status: null }));
  assert.deepEqual(
    mapProjectEpics(items, "Epic", "epic", (issue) => /** @type {any} */ (issue).assignees.nodes[0].login === "me").map((e) => e.assignedToUs),
    [true, false],
  );
});

// --- a failing identity lookup is asked once per call, not once per row ---

/** Run `call` with `respond` as fetch and logging muted. @param {(url: string, init: any) => any} respond @param {() => any} call */
async function quietly(respond, call) {
  const { fetch } = global;
  const { warn, error } = console;
  console.warn = console.error = () => {};
  // @ts-ignore - test stub
  global.fetch = async (url, init = {}) => respond(String(url), init);
  try {
    return await call();
  } finally {
    global.fetch = fetch;
    Object.assign(console, { warn, error });
  }
}
const reply = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });

for (const scoped of [true, false]) {
  const lookups = scoped ? 1 : 0;
  const owned = [!scoped, !scoped, !scoped];
  const mode = scoped ? "on with a failing lookup: one lookup" : "off: no lookup";

  test(`github: scoping ${mode} per epics call`, async () => {
    let asked = 0;
    const rows = [1, 2, 3].map((number) => ({ number, state: "open", type: { name: "Epic" }, assignees: [{ login: "me" }] }));
    const respond = (u) => (u.endsWith("/user") ? (asked++, reply({}, 403)) : reply(rows));
    const a = githubAdapter({ assigneeFilter: scoped });
    for (const call of [() => a.listEpics?.(), () => a.listEpicTickets?.("9")]) {
      asked = 0;
      const out = await quietly(respond, call);
      assert.deepEqual(out.map((r) => r.assignedToUs), owned);
      assert.equal(asked, lookups);
    }
  });

  test(`jira: scoping ${mode} per epics call`, async () => {
    let asked = 0;
    const issues = [1, 2, 3].map((n) => ({ key: `PROJ-${n}`, fields: { assignee: { accountId: "me" } } }));
    const respond = (u) => {
      if (u.includes("/myself")) return asked++, reply({}, 500);
      if (u.includes("/project/PROJ")) return reply({ issueTypes: [{ name: "Epic", hierarchyLevel: 1 }] });
      return reply({ isLast: true, issues });
    };
    const a = jiraRouted({ assigneeFilter: scoped });
    for (const call of [() => a.listEpics?.(), () => a.listEpicTickets?.("PROJ-9")]) {
      asked = 0;
      const out = await quietly(respond, call);
      assert.deepEqual(out.map((r) => r.assignedToUs), owned);
      assert.equal(asked, lookups);
    }
  });

  test(`github-projects: scoping ${mode} per epics call`, async () => {
    const node = (number) => ({ id: `I_${number}`, number, state: "OPEN", issueType: { name: "Epic" }, repository: { nameWithOwner: "acme/repo" }, assignees: { nodes: [{ login: "me" }] } });
    const cards = [10, 11, 12].map((n) => ({ id: `PVTI_${n}`, content: { __typename: "Issue", title: "E", url: "u", ...node(n) }, status: null }));
    const { restore } = stubGraphql({ items: cards });
    const inner = global.fetch;
    let asked = 0;
    const respond = (u, init) => {
      const { query } = JSON.parse(String(init.body));
      if (query.includes("viewer")) return asked++, reply({}, 500);
      if (query.includes("subIssues")) return reply({ data: { node: { subIssues: { nodes: [20, 21, 22].map(node), pageInfo: { hasNextPage: false } } } } });
      return inner(u, init);
    };
    try {
      const a = projectsAdapter({ assigneeFilter: scoped });
      for (const call of [() => a.listEpics?.(), () => a.listEpicTickets?.("10")]) {
        asked = 0;
        const out = await quietly(respond, call);
        assert.deepEqual(out.map((r) => r.assignedToUs), owned);
        assert.equal(asked, lookups);
      }
    } finally {
      restore();
    }
  });
}

// --- scoping on, identity resolves: each adapter's own predicate tells our rows from theirs ---

/** Run listEpics then listEpicTickets and expect one row ours, one not. @param {any} a @param {(u: string, init: any) => any} respond @param {string} epicRef */
async function oursThenTheirs(a, respond, epicRef) {
  for (const call of [() => a.listEpics(), () => a.listEpicTickets(epicRef)]) {
    const out = await quietly(respond, call);
    assert.deepEqual(out.map((r) => r.assignedToUs), [true, false]);
  }
}

test("github: with a resolved login, only rows assigned to us read as ours", async () => {
  const rows = ["me", "them"].map((login, i) => ({ number: i + 1, state: "open", type: { name: "Epic" }, assignees: [{ login }] }));
  await oursThenTheirs(githubAdapter({ assigneeFilter: true, assigneeLogin: "me" }), () => reply(rows), "9");
});

test("jira: with a resolved accountId, only issues assigned to us read as ours", async () => {
  const issues = ["me", "them"].map((accountId, i) => ({ key: `PROJ-${i + 1}`, fields: { assignee: { accountId } } }));
  const respond = (u) => {
    if (u.includes("/myself")) return reply({ accountId: "me" });
    if (u.includes("/project/PROJ")) return reply({ issueTypes: [{ name: "Epic", hierarchyLevel: 1 }] });
    return reply({ isLast: true, issues });
  };
  await oursThenTheirs(jiraRouted({ assigneeFilter: true }), respond, "PROJ-9");
});

test("github-projects: with a resolved viewer, only rows assigned to us read as ours", async () => {
  const node = (login, i) => ({ id: `I_${10 + i}`, number: 10 + i, state: "OPEN", issueType: { name: "Epic" }, repository: { nameWithOwner: "acme/repo" }, assignees: { nodes: [{ login }] } });
  const nodes = ["me", "them"].map(node);
  const cards = nodes.map((n) => ({ id: `PVTI_${n.number}`, content: { __typename: "Issue", title: "E", url: "u", ...n }, status: null }));
  const { restore } = stubGraphql({ items: cards, viewer: "me" });
  const inner = global.fetch;
  const respond = (u, init) =>
    JSON.parse(String(init.body)).query.includes("subIssues") ? reply({ data: { node: { subIssues: { nodes, pageInfo: { hasNextPage: false } } } } }) : inner(u, init);
  try {
    await oursThenTheirs(projectsAdapter({ assigneeFilter: true }), respond, "10");
  } finally {
    restore();
  }
});
