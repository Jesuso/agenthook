import "./_setup.js";
// Assignee scoping for epics (issue #923): epicVisible and the readyToClose ownership rule.
import test from "node:test";
import assert from "node:assert/strict";
import { epicStats, epicVisible } from "../src/epics.js";

const NOW = Date.parse("2026-10-15T18:00:00Z");

/** @param {Partial<import('../src/types/tracker.js').EpicTicket>} o */
function ticket(o) {
  return { ref: "1", name: "t", completed: false, stage: "To do", ...o };
}

const epic = { ref: "E1", name: "Epic One", url: "https://x/epic/1", displayId: "E1", status: "In progress", completed: false, assignedToUs: true, hasAssignee: true };

test("epicStats: readyToClose gates on ownership — assigned to us, OR unassigned with every ticket ours; fails closed when the fields are missing", () => {
  const base = { rows: [], events: [], forge: false, now: NOW, live: true };
  const allFinished = [ticket({ ref: "a", completed: true }), ticket({ ref: "b", completed: true })];

  // owned by us -> true
  assert.equal(epicStats(epic, allFinished, base).readyToClose, true);

  // owned by someone else, even with every ticket done and ours -> false
  const theirs = { ...epic, assignedToUs: false, hasAssignee: true };
  const oursTickets = [ticket({ ref: "a", completed: true, assignedToUs: true }), ticket({ ref: "b", completed: true, assignedToUs: true })];
  assert.equal(epicStats(theirs, oursTickets, base).readyToClose, false);

  // unassigned epic, every ticket ours -> true
  const unassigned = { ...epic, assignedToUs: false, hasAssignee: false };
  assert.equal(epicStats(unassigned, oursTickets, base).readyToClose, true);

  // unassigned epic, one ticket not ours (mixed) -> false
  const mixedTickets = [ticket({ ref: "a", completed: true, assignedToUs: true }), ticket({ ref: "b", completed: true, assignedToUs: false })];
  assert.equal(epicStats(unassigned, mixedTickets, base).readyToClose, false);

  // fail closed: no ownership fields at all on epic or tickets -> false, even though otherwise ready
  const noFields = { ref: "E2", name: "No fields", url: "u", status: null, completed: false };
  const plainTickets = [ticket({ ref: "a", completed: true }), ticket({ ref: "b", completed: true })];
  assert.equal(epicStats(noFields, plainTickets, base).readyToClose, false);
});

test("epicVisible: ours, has an owned ticket, or unassigned+empty are visible; owned-by-someone-else with none of our tickets is hidden", () => {
  const mine = { ...epic, assignedToUs: true, hasAssignee: true };
  const theirs = { ...epic, assignedToUs: false, hasAssignee: true };
  const unassigned = { ...epic, assignedToUs: false, hasAssignee: false };

  assert.equal(epicVisible(mine, []), true, "assigned to us");
  assert.equal(epicVisible(theirs, []), false, "owned by someone else and empty");
  assert.equal(epicVisible(theirs, [ticket({ ref: "a", assignedToUs: true })]), true, "one of its tickets is ours");
  assert.equal(epicVisible(theirs, [ticket({ ref: "a", assignedToUs: false })]), false, "owned by someone else, none of our tickets");
  assert.equal(epicVisible(unassigned, []), true, "unassigned and empty — a freshly created epic");
  assert.equal(epicVisible(unassigned, [ticket({ ref: "a", assignedToUs: false })]), false, "unassigned but not empty, and no ticket is ours");
});
