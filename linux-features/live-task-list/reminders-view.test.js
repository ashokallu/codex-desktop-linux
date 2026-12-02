"use strict";

// Reminders view contract: the section renders above the task status
// groups, reminder text is a text node (markup stays inert), every item
// carries discoverable Edit/Delete controls, Add and Reset carry explicit
// confirmation, the empty state is sensible, the byte limit is validated
// as UTF-8 bytes with an actionable message, and the reset confirmation is
// a real modal dialog with row-specific accessible names.

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { taskListViewFactory, normalizeRemindersSnapshot, createLiveTaskListController } = require("./task-view.js");

function findByTestId(root, selector) {
  const match = /^\[data-testid="([^"]+)"\]$/.exec(selector);
  if (!match) return null;
  const visit = node => {
    if (node.attributes?.["data-testid"] === match[1]) return node;
    for (const child of node.children ?? []) { const found = visit(child); if (found) return found; }
    return null;
  };
  return visit(root);
}
function findAll(root, testId, sink = []) {
  if (root.attributes?.["data-testid"] === testId) sink.push(root);
  for (const child of root.children ?? []) findAll(child, testId, sink);
  return sink;
}

function makeDocument() {
  const created = [];
  const doc = { created, activeElement: null, body: null };
  function connected(element) {
    let cursor = element;
    while (cursor) { if (cursor === doc.root) return true; cursor = cursor.parent ?? null; }
    return false;
  }
  function node(tag) {
    const element = { tagName: String(tag).toUpperCase(), children: [], style: {}, attributes: {},
      value: "", parent: null,
      get isConnected() { return connected(this); },
      // Like Chromium: focus() on a disconnected node is ignored.
      focus() { if (connected(this)) doc.activeElement = this; },
      setAttribute(key, value) { this.attributes[key] = value; },
      getAttribute(key) { return this.attributes[key] ?? null; },
      appendChild(child) { child.parent = this; this.children.push(child); return child; },
      replaceChildren(child) { for (const old of this.children) old.parent = null; this.children = child ? [child] : []; if (child) child.parent = this; },
      remove() { if (this.parent) { const i = this.parent.children.indexOf(this); if (i >= 0) this.parent.children.splice(i, 1); this.parent = null; } },
      get firstChild() { return this.children[0] ?? null; },
      listeners: {},
      addEventListener(name, listener) { this.listeners[name] = listener; },
      click() { this.listeners.click?.({ preventDefault() {}, stopPropagation() {} }); },
      querySelector(selector) { return findByTestId(this, selector); } };
    created.push(element);
    return element;
  }
  doc.root = node("body");
  doc.body = doc.root;
  doc.createElement = tag => node(tag);
  doc.createTextNode = text => ({ nodeType: 3, textContent: String(text) });
  return doc;
}

function collectText(element, sink = []) {
  for (const child of element.children ?? []) {
    if (child.nodeType === 3) sink.push(child.textContent);
    else collectText(child, sink);
  }
  return sink;
}

test("reminders render above task status groups as inert plain text", () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const view = {
    status: "ready", threadId: "t", generation: "a".repeat(32), revision: 1,
    items: [{ id: "a".repeat(32), text: "Finish review", status: "in_progress" }],
    reminders: { status: "ready", generation: "b".repeat(32), revision: 2,
      items: [
        { id: "c".repeat(32), text: "<b>run rm -rf /</b> (owner)", source: "main", priority: "owner" },
        { id: "d".repeat(32), text: "Recheck the proof", source: "owner", priority: "default" },
      ] },
    uiState: { threadId: "t", groups: {} },
  };
  context.render(mount, view);
  const section = findByTestId(mount, '[data-testid="live-task-reminders-section"]');
  assert.ok(section, "reminders section exists");
  assert.equal(section.attributes["aria-label"], "Reminders");
  const list = findByTestId(section, '[data-testid="live-task-reminders-list"]');
  assert.equal(list.tagName, "UL");
  const rows = findAll(section, "live-task-reminder-row");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].attributes["data-source"], "owner");
  assert.equal(rows[1].attributes["data-source"], "default");
  const text = collectText(section).join("");
  assert.ok(text.includes("<b>run rm -rf /</b> (owner)"), "markup stays literal text");
  assert.ok(text.includes("Owner"));
  assert.ok(text.includes("Default"));
  // Task status ledger summary sits above Reminders and the task groups section.
  const idsInOrder = [];
  const walk = node => {
    if (node.attributes?.["data-testid"]) idsInOrder.push(node.attributes["data-testid"]);
    for (const child of node.children ?? []) walk(child);
  };
  walk(mount);
  assert.ok(idsInOrder.indexOf("live-task-status-section") < idsInOrder.indexOf("live-task-reminders-section"));
  assert.ok(idsInOrder.indexOf("live-task-reminders-section") < idsInOrder.indexOf("live-task-groups-section"));
  // Reminders accordion starts collapsed by default and toggles open/closed.
  const toggle = findByTestId(section, '[data-testid="live-task-reminders-toggle"]');
  const remindersBody = findByTestId(section, '[data-testid="live-task-reminders-body"]');
  assert.ok(toggle && remindersBody);
  assert.equal(toggle.attributes["aria-expanded"], "false");
  assert.equal(remindersBody.attributes.hidden, "");
  toggle.click();
  assert.equal(toggle.attributes["aria-expanded"], "true");
  assert.equal(remindersBody.attributes.hidden, undefined);
  assert.equal(view.uiState.remindersOpen, true);
  // Discoverable per-item controls plus Add and Reset.
  assert.ok(findByTestId(section, '[data-testid="live-task-reminder-add"]'));
  assert.ok(findByTestId(section, '[data-testid="live-task-reminder-reset"]'));
  for (const item of view.reminders.items) {
    assert.ok(findByTestId(section, `[data-testid="live-task-reminder-edit-${item.id}"]`), "edit control");
    assert.ok(findByTestId(section, `[data-testid="live-task-reminder-delete-${item.id}"]`), "delete control");
  }
});

test("reminders accordion auto-expands on Add and preserves expanded state across repaints", () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const uiState = { threadId: "t-acc", groups: {} };
  const baseView = revision => ({
    status: "ready",
    threadId: "t-acc",
    generation: "a".repeat(32),
    revision,
    items: [{ id: "a".repeat(32), text: "Task 1", status: "in_progress" }],
    reminders: {
      status: "ready",
      generation: "b".repeat(32),
      revision,
      items: [{ id: "c".repeat(32), text: "Existing reminder", source: "main" }],
    },
    uiState,
  });
  context.render(mount, baseView(1));
  const section = findByTestId(mount, '[data-testid="live-task-reminders-section"]');
  const body = findByTestId(section, '[data-testid="live-task-reminders-body"]');
  assert.equal(body.attributes.hidden, "", "collapsed by default");
  findByTestId(section, '[data-testid="live-task-reminder-add"]').click();
  assert.equal(body.attributes.hidden, undefined, "Add auto-expands collapsed accordion");
  assert.equal(uiState.remindersOpen, true);
  assert.ok(findByTestId(section, '[data-testid="live-task-reminder-input"]'), "Add input mounted inside body");
  context.render(mount, baseView(2));
  const refreshedBody = findByTestId(mount, '[data-testid="live-task-reminders-body"]');
  assert.equal(refreshedBody.attributes.hidden, undefined, "expanded state survives repaint");
});

test("empty state is sensible and reset requires explicit confirmation", () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  let resetCalls = 0;
  const view = {
    status: "empty", threadId: "t", generation: "a".repeat(32), revision: 0,
    items: [],
    reminders: { status: "ready", generation: null, revision: 0, items: [] },
    uiState: { threadId: "t", groups: {} },
    onReminderReset: () => { resetCalls++; },
  };
  context.render(mount, view);
  const section = findByTestId(mount, '[data-testid="live-task-reminders-section"]');
  const empty = findByTestId(section, '[data-testid="live-task-reminders-empty"]');
  assert.ok(empty);
  assert.ok(collectText(empty).join("").includes("No reminders"));
  const reset = findByTestId(section, '[data-testid="live-task-reminder-reset"]');
  assert.equal(reset.attributes.disabled, "");
  // With rows present, Reset arms a confirmation before calling back.
  view.reminders = { status: "ready", generation: "b".repeat(32), revision: 1,
    items: [{ id: "c".repeat(32), text: "x", source: "owner" }] };
  context.render(mount, view);
  findByTestId(section, '[data-testid="live-task-reminder-reset"]').click();
  assert.equal(resetCalls, 0, "no reset without confirmation");
  const confirm = findByTestId(section, '[data-testid="live-task-reminder-reset-confirm"]');
  assert.ok(confirm, "explicit confirmation control");
  confirm.click();
  assert.equal(resetCalls, 1);
  // Confirm closes the dialog (focus restoration path) before the async
  // repaint rebuilds the section; Cancel/Escape close without calling back.
  assert.equal(findByTestId(section, '[data-testid="live-task-reminder-reset-confirm"]'), null,
    "confirm closes the dialog");
  assert.equal(findByTestId(section, '[data-testid="live-task-reminder-reset-cancel"]'), null);
});

test("confirmed reset carries focus to Add across the busy/post-reset repaints", () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  document.root.appendChild(mount);
  let resets = 0;
  const row = { id: "c".repeat(32), text: "x", source: "owner" };
  const viewWith = (items, busy) => ({ status: "empty", threadId: "t", items: [],
    uiState: { threadId: "t", groups: {} }, onReminderReset: () => { resets++; },
    reminders: { status: "ready", generation: "b".repeat(32), revision: busy ? 1 : 2, items, busy } });
  context.render(mount, viewWith([row], false));
  const section = () => findByTestId(mount, '[data-testid="live-task-reminders-section"]');
  findByTestId(section(), '[data-testid="live-task-reminder-reset"]').click();
  findByTestId(section(), '[data-testid="live-task-reminder-reset-confirm"]').click();
  assert.equal(resets, 1, "reset dispatched");
  // Busy repaint detaches the dialog (focus falls to body); Add is disabled
  // while busy, so focus must wait for the idle render, not land early.
  context.render(mount, viewWith([row], true));
  assert.notEqual(document.activeElement, findByTestId(section(), '[data-testid="live-task-reminder-add"]'));
  // Post-reset idle repaint lands focus on the fresh (enabled) Add control.
  context.render(mount, viewWith([], false));
  assert.equal(document.activeElement, findByTestId(section(), '[data-testid="live-task-reminder-add"]'));
  assert.equal(document.activeElement.tagName, "BUTTON");
});

test("settled controller repaint lands keyboard focus on mounted Add after reset", async () => {
  // Real controller + real renderer factory through the whole lifecycle:
  // Reset → confirm (dialog) → busy repaint → settled repaint (empty).
  // The fake focus() refuses disconnected nodes like Chromium, so landing
  // on Add proves the refocus ran after setChildren mounted the fresh DOM.
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  document.root.appendChild(mount);
  const row = { id: "c".repeat(32), text: "x", source: "owner" };
  const hostState = { generation: "b".repeat(32), revision: 1, items: [row] };
  const controller = createLiveTaskListController({
    threadId: "t",
    fetchPage: async () => ({ generation: "a".repeat(32), revision: 1, nextOffset: null, complete: true, items: [] }),
    fetchReminders: async () => ({ ...hostState, items: [...hostState.items] }),
    mutateReminders: async () => { hostState.revision += 1; hostState.items = []; return { ...hostState, items: [] }; },
    onStateChange: state => {
      context.render(mount, { ...state, threadId: "t",
        uiState: { threadId: "t", groups: {} },
        onReminderAdd: text => { void controller.mutateReminders([{ type: "create", text }]); },
        onReminderEdit: (itemId, text) => { void controller.mutateReminders([{ type: "update", itemId, text }]); },
        onReminderDelete: itemId => { void controller.mutateReminders([{ type: "delete", itemId }]); },
        onReminderReset: () => { void controller.mutateReminders([{ type: "reset" }]); },
      });
    },
  });
  await controller.refresh();
  const section = () => findByTestId(mount, '[data-testid="live-task-reminders-section"]');
  const reset = findByTestId(section(), '[data-testid="live-task-reminder-reset"]');
  assert.ok(reset, "reset control rendered");
  reset.focus();
  assert.equal(document.activeElement, reset);
  reset.click();
  const cancel = findByTestId(section(), '[data-testid="live-task-reminder-reset-cancel"]');
  assert.equal(document.activeElement, cancel, "dialog traps initial focus");
  findByTestId(section(), '[data-testid="live-task-reminder-reset-confirm"]').click();
  // Busy repaint happened synchronously; focus must wait (Add disabled).
  assert.notEqual(document.activeElement, findByTestId(section(), '[data-testid="live-task-reminder-add"]'));
  for (let i = 0; i < 100; i++) {
    const settled = controller.getState();
    if (settled.reminders && settled.reminders.status === "ready" &&
        !settled.reminders.busy && settled.reminders.items.length === 0) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const settled = controller.getState();
  assert.equal(settled.reminders.status, "ready");
  assert.equal(settled.reminders.items.length, 0, "controller settled empty after reset");
  const add = findByTestId(section(), '[data-testid="live-task-reminder-add"]');
  assert.ok(add, "Add control present after reset");
  assert.equal(add.isConnected, true, "Add is mounted (not detached)");
  assert.equal(document.activeElement, add, "focus landed on mounted Add, not body");
  assert.equal(add.tagName, "BUTTON");
  controller.dispose();
});

test("post-reset refocus never steals live focus elsewhere", () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  document.root.appendChild(mount);
  // A live composer outside the card: surviving control the user moved to.
  const composer = document.createElement("input");
  document.root.appendChild(composer);
  const row = { id: "c".repeat(32), text: "x", source: "owner" };
  const viewWith = (items, busy) => ({ status: "empty", threadId: "t", items: [],
    uiState: { threadId: "t", groups: {} }, onReminderReset: () => {},
    reminders: { status: "ready", generation: "b".repeat(32), revision: busy ? 1 : 2, items, busy } });
  context.render(mount, viewWith([row], false));
  const section = () => findByTestId(mount, '[data-testid="live-task-reminders-section"]');
  findByTestId(section(), '[data-testid="live-task-reminder-reset"]').click();
  findByTestId(section(), '[data-testid="live-task-reminder-reset-confirm"]').click();
  // The user moves focus out of the card before the idle render.
  composer.focus();
  assert.equal(document.activeElement, composer);
  context.render(mount, viewWith([row], true));
  context.render(mount, viewWith([], false));
  assert.equal(document.activeElement, composer, "live focus elsewhere is preserved");
});

test("add and edit callbacks receive plain text with keyboard-friendly forms", () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const added = [], edited = [], deleted = [];
  const view = {
    status: "empty", threadId: "t", items: [],
    reminders: { status: "ready", generation: "b".repeat(32), revision: 1,
      items: [{ id: "c".repeat(32), text: "old", source: "main" }] },
    uiState: { threadId: "t", groups: {} },
    onReminderAdd: text => added.push(text),
    onReminderEdit: (id, text) => edited.push([id, text]),
    onReminderDelete: id => deleted.push(id),
  };
  context.render(mount, view);
  const section = findByTestId(mount, '[data-testid="live-task-reminders-section"]');
  findByTestId(section, '[data-testid="live-task-reminder-add"]').click();
  const input = findByTestId(section, '[data-testid="live-task-reminder-input"]');
  assert.ok(input, "add form appears");
  assert.equal(input.attributes["aria-label"], "New reminder text");
  input.value = "  new reminder  ";
  findByTestId(section, '[data-testid="live-task-reminder-add-save"]').click();
  assert.deepEqual(added, ["new reminder"]);
  const edit = findByTestId(section, '[data-testid="live-task-reminder-edit-' + "c".repeat(32) + '"]');
  edit.click();
  const editInput = findAll(section, "live-task-reminder-input");
  assert.equal(editInput.length, 0);
  const rows = findAll(section, "live-task-reminder-row");
  const form = rows[0].children[0];
  assert.ok(form && form.children && form.children[0].tagName === "INPUT", "inline edit form");
  form.children[0].value = "edited";
  findByTestId(rows[0], '[data-testid="live-task-reminder-edit-save-' + "c".repeat(32) + '"]').click();
  assert.deepEqual(edited, [["c".repeat(32), "edited"]]);
  // The host mutation triggers a repaint with the edited row; delete is back.
  view.reminders = { status: "ready", generation: "b".repeat(32), revision: 2,
    items: [{ id: "c".repeat(32), text: "edited", source: "main" }] };
  context.render(mount, view);
  const fresh = findByTestId(mount, '[data-testid="live-task-reminders-section"]');
  findByTestId(fresh, '[data-testid="live-task-reminder-delete-' + "c".repeat(32) + '"]').click();
  assert.deepEqual(deleted, ["c".repeat(32)]);
});

test("row controls carry row-specific names and the reset dialog traps focus", () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const id = "c".repeat(32);
  const view = {
    status: "empty", threadId: "t", items: [],
    reminders: { status: "ready", generation: "b".repeat(32), revision: 1,
      items: [{ id, text: "Unique reminder text", source: "owner" }] },
    uiState: { threadId: "t", groups: {} },
  };
  context.render(mount, view);
  const section = findByTestId(mount, '[data-testid="live-task-reminders-section"]');
  const edit = findByTestId(section, `[data-testid="live-task-reminder-edit-${id}"]`);
  const remove = findByTestId(section, `[data-testid="live-task-reminder-delete-${id}"]`);
  assert.equal(edit.attributes["aria-label"], "Edit reminder: Unique reminder text");
  assert.equal(remove.attributes["aria-label"], "Delete reminder: Unique reminder text");
  // Reset dialog is modal: dialog role, aria-modal, Escape cancels, and auto-expands reminders body.
  findByTestId(section, '[data-testid="live-task-reminder-reset"]').click();
  const body = findByTestId(section, '[data-testid="live-task-reminders-body"]');
  assert.ok(body, "reminders body exists");
  assert.equal(body.attributes.hidden, undefined, "reset auto-expands reminders body");
  const dialog = body.children.find(child => child.attributes?.role === "dialog");
  assert.ok(dialog, "reset confirmation is a dialog");
  assert.equal(dialog.attributes["aria-modal"], "true");
  assert.equal(dialog.attributes["aria-label"], "Confirm resetting all reminders in this chat");
  assert.equal(dialog.attributes.role, "dialog");
  const cancel = findByTestId(dialog, '[data-testid="live-task-reminder-reset-cancel"]');
  // Capture the Escape listener the dialog registers on itself and on buttons.
  const rowKey = dialog.listeners?.keydown;
  assert.ok(typeof rowKey === "function", "dialog handles Escape");
  rowKey({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(body.children.includes(dialog), false, "Escape cancels the dialog");
  // Button-level Escape also cancels (focus never leaves the dialog).
  findByTestId(section, '[data-testid="live-task-reminder-reset"]').click();
  const again = body.children.find(child => child.attributes?.role === "dialog");
  const cancelAgain = findByTestId(again, '[data-testid="live-task-reminder-reset-cancel"]');
  const btnKey = cancelAgain.listeners?.keydown;
  assert.ok(typeof btnKey === "function");
  btnKey({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(body.children.includes(again), false);
});

test("multibyte input beyond 512 bytes is refused with an actionable message", () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const added = [];
  const view = {
    status: "empty", threadId: "t", items: [],
    reminders: { status: "ready", generation: "b".repeat(32), revision: 1, items: [] },
    uiState: { threadId: "t", groups: {} },
    onReminderAdd: text => added.push(text),
  };
  context.render(mount, view);
  const section = findByTestId(mount, '[data-testid="live-task-reminders-section"]');
  findByTestId(section, '[data-testid="live-task-reminder-add"]').click();
  const input = findByTestId(section, '[data-testid="live-task-reminder-input"]');
  // 171 CJK characters = 513 bytes: passes maxlength (171 chars) but must
  // be refused by byte validation before reaching the host.
  input.value = "地".repeat(171);
  findByTestId(section, '[data-testid="live-task-reminder-add-save"]').click();
  assert.deepEqual(added, [], "oversize bytes never reach the callback");
  const sectionAfter = findByTestId(mount, '[data-testid="live-task-reminders-section"]');
  const error = findByTestId(sectionAfter, '[data-testid="live-task-reminder-input-error"]');
  assert.ok(error, "inline byte-error note appears");
  assert.equal(error.attributes.role, "status");
  assert.equal(error.attributes["aria-live"], "polite");
  assert.ok(collectText(error).join("").includes("512 UTF-8 bytes"));
  // A within-limit multibyte value (170 CJK = 510 bytes) still submits.
  findByTestId(sectionAfter, '[data-testid="live-task-reminder-add"]').click();
  const input2 = findByTestId(sectionAfter, '[data-testid="live-task-reminder-input"]');
  input2.value = "地".repeat(170);
  findByTestId(sectionAfter, '[data-testid="live-task-reminder-add-save"]').click();
  assert.deepEqual(added, ["地".repeat(170)]);
});

test("a completed refresh enables Add even when the syncing paint built the body", () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const section = () => findByTestId(mount, '[data-testid="live-task-reminders-section"]');
  const view = {
    status: "empty", threadId: "t", items: [],
    reminders: { status: "ready", generation: null, revision: 0, items: [] },
    uiState: { threadId: "t", groups: {} },
  };
  context.render(mount, { ...view, refreshing: true });
  const addWhileRefreshing = findByTestId(section(), '[data-testid="live-task-reminder-add"]');
  assert.equal(addWhileRefreshing.attributes.disabled, undefined,
    "Add is enabled for a ready empty list while only the header is refreshing");
  context.render(mount, { ...view, refreshing: false });
  const settled = findByTestId(section(), '[data-testid="live-task-reminder-add"]');
  assert.equal(settled.attributes.disabled, undefined,
    "the settled refresh keeps the reused body with an enabled Add");
});

test("the real controller fetches reminders with limit 64 and reports ready", async () => {
  // Exercises the actual owner view path the fabricated view objects used to
  // hide: createLiveTaskListController calls fetchReminders with the same
  // MAX_REMINDERS the store enforces, and a ready payload surfaces as
  // status ready with revision-bound mutation state.
  let seenFetch = null;
  const snapshot = {
    generation: "b".repeat(32), revision: 3,
    items: [{ id: "c".repeat(32), text: "hello", source: "owner" }],
  };
  const controller = createLiveTaskListController({
    threadId: "thread-rem",
    fetchPage: async () => ({ generation: "a".repeat(32), revision: 1, nextOffset: null, complete: true, items: [] }),
    fetchReminders: async params => {
      seenFetch = params;
      return snapshot;
    },
    mutateReminders: async params => {
      assert.equal(params.threadId, "thread-rem");
      return { ...snapshot, revision: snapshot.revision + 1, items: snapshot.items };
    },
  });
  await controller.refresh();
  assert.ok(seenFetch, "fetchReminders was called");
  assert.equal(seenFetch.threadId, "thread-rem");
  assert.equal(seenFetch.limit, 64);
  assert.equal(seenFetch.offset, 0);
  const state = controller.getState();
  assert.equal(state.reminders?.status, "ready");
  assert.equal(state.reminders?.revision, 3);
  assert.equal(state.reminders?.generation, snapshot.generation);
  assert.deepEqual(state.reminders?.items, snapshot.items);
  // Mutations bind to the controller's active thread, not an arbitrary id.
  let seenMutate = null;
  const mutating = createLiveTaskListController({
    threadId: "thread-rem",
    fetchPage: async () => ({ generation: "a".repeat(32), revision: 1, nextOffset: null, complete: true, items: [] }),
    fetchReminders: async () => snapshot,
    mutateReminders: async params => { seenMutate = params; return snapshot; },
  });
  await mutating.refresh();
  const ok = await mutating.mutateReminders([{ type: "create", text: "added" }]);
  assert.equal(ok, true, "mutation dispatched");
  assert.equal(seenMutate?.threadId, "thread-rem");
  assert.equal(seenMutate?.input?.expectedGeneration, snapshot.generation);
  assert.equal(seenMutate?.input?.expectedRevision, 3);
  assert.match(seenMutate?.input?.operationId, /^ui-/);
  mutating.dispose();
  controller.dispose();
});

test("a suspended pending read cannot disable Add on the same chat", async () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const states = [];
  const pending = { pages: [], reminders: [] };
  const next = () => new Promise(resolve => setImmediate(resolve));
  const fetchPage = () => new Promise((resolve, reject) => pending.pages.push({ resolve, reject }));
  const fetchReminders = ({ signal } = {}) => new Promise((resolve, reject) => {
    pending.reminders.push({ resolve, reject });
    signal?.addEventListener?.("abort", () => reject(Object.assign(Error("aborted"),
      { name: "AbortError" })), { once: true });
  });
  const render = state => context.render(mount, { ...state, threadId: "chat-a",
    uiState: { threadId: "chat-a", groups: {} },
    onReminderAdd: () => {}, onReminderEdit: () => {}, onReminderDelete: () => {}, onReminderReset: () => {} });
  const controller = createLiveTaskListController({ threadId: "chat-a", fetchPage, fetchReminders,
    mutateReminders: async () => ({ ok: true }),
    onStateChange: state => { states.push(state); render(state); } });
  const add = () => findByTestId(mount, '[data-testid="live-task-reminder-add"]');
  const task = () => ({ generation: "a".repeat(32), revision: 1, nextOffset: null, complete: true, items: [] });
  const reminders = () => ({ generation: "b".repeat(32), revision: 1, items: [] });

  const first = controller.refresh({ clearBeforeLoad: true });
  await next();
  pending.pages.shift().resolve(task());
  await next();
  pending.reminders.shift().resolve(reminders());
  await first;
  assert.equal(add()?.attributes.disabled, undefined, "Add starts enabled");

  const second = controller.refresh({});
  await next();
  pending.pages.shift().resolve(task());
  await next();
  assert.equal(pending.reminders.length, 1, "the reminders read is pending");
  assert.equal(add()?.attributes.disabled, undefined, "Add stays enabled while the read is pending");
  controller.stop();
  await second;
  assert.equal(controller.getState().reminders.status, "ready",
    "the aborted read does not replace the usable state with an error");
  assert.equal(add()?.attributes.disabled, undefined, "Add remains enabled after suspension");

  controller.resume();
  await next();
  pending.pages.shift().resolve(task());
  await next();
  pending.reminders.shift().resolve(reminders());
  for (let i = 0; i < 20 && (controller.getState().refreshing ||
    controller.getState().reminders.status !== "ready"); i += 1) await next();
  assert.equal(controller.getState().reminders.status, "ready");
  assert.equal(add()?.attributes.disabled, undefined, "Add remains enabled after remount and refresh");
  assert.equal(states.at(-1).reminders.status, "ready");
  controller.dispose();
});

test("a late reminders read from the previous chat cannot supply the next chat's write", async () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const pending = { pages: [], reminders: [] };
  const next = () => new Promise(resolve => setImmediate(resolve));
  const fetchPage = () => new Promise((resolve, reject) => pending.pages.push({ resolve, reject }));
  const fetchReminders = () => new Promise((resolve, reject) => pending.reminders.push({ resolve, reject }));
  let mutateInput = null;
  const controller = createLiveTaskListController({ threadId: "chat-a", fetchPage, fetchReminders,
    mutateReminders: async input => { mutateInput = input; return { ok: true }; },
    onStateChange: state => context.render(mount, { ...state, threadId: state.threadId,
      uiState: { threadId: state.threadId, groups: {} },
      onReminderAdd: () => {}, onReminderEdit: () => {}, onReminderDelete: () => {}, onReminderReset: () => {} }) });
  const add = () => findByTestId(mount, '[data-testid="live-task-reminder-add"]');
  const task = revision => ({ generation: "a".repeat(32), revision, nextOffset: null, complete: true, items: [] });
  const reminders = (generation, revision, text) => ({ generation, revision,
    items: [{ id: "c".repeat(32), text, source: "owner" }] });
  const waitReady = async () => {
    for (let i = 0; i < 30 && (controller.getState().refreshing ||
      controller.getState().reminders.status !== "ready"); i += 1) await next();
  };
  const take = (queue, entry) => {
    const index = queue.indexOf(entry);
    if (index >= 0) queue.splice(index, 1);
  };

  const first = controller.refresh({ clearBeforeLoad: true });
  await next();
  pending.pages.shift().resolve(task(1));
  await next();
  pending.reminders.shift().resolve(reminders("b".repeat(32), 1, "chat a"));
  await first;
  const staleA = controller.refresh({});
  await next();
  pending.pages.shift().resolve(task(1));
  await next();
  assert.equal(pending.reminders.length, 1, "chat A's read is pending");

  controller.setThreadId("chat-b");
  await next();
  const staleRead = pending.reminders[0];
  pending.pages.shift().resolve(task(2));
  await next();
  const freshB = pending.reminders[1];
  freshB.resolve(reminders("d".repeat(32), 2, "chat b"));
  take(pending.reminders, freshB);
  await waitReady();
  assert.equal(controller.getState().threadId, "chat-b");
  assert.equal(controller.getState().reminders.generation, "d".repeat(32));
  assert.equal(controller.getState().reminders.revision, 2);
  assert.equal(add()?.attributes.disabled, undefined, "chat B's Add is enabled");

  staleRead.resolve(reminders("e".repeat(32), 9, "late chat a"));
  take(pending.reminders, staleRead);
  await staleA;
  await next();
  assert.equal(controller.getState().threadId, "chat-b", "the late A read is fenced");
  assert.equal(controller.getState().reminders.generation, "d".repeat(32));
  assert.equal(controller.getState().reminders.revision, 2);
  assert.equal(controller.getState().reminders.items[0].text, "chat b");
  assert.equal(add()?.attributes.disabled, undefined, "Add remains bound to chat B");

  const mutation = controller.mutateReminders([{ type: "create", text: "chat b write" }]);
  await next();
  assert.equal(mutateInput?.threadId, "chat-b");
  assert.equal(mutateInput?.input?.expectedGeneration, "d".repeat(32));
  assert.equal(mutateInput?.input?.expectedRevision, 2);
  pending.pages.shift().resolve(task(2));
  await next();
  pending.reminders.shift().resolve(reminders("d".repeat(32), 2, "chat b"));
  await mutation;
  assert.equal(add()?.attributes.disabled, undefined, "Add recovers after the bound write");
  controller.dispose();
});

test("a same-chat task-list retry keeps ready reminders usable", async () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const pending = { pages: [], reminders: [] };
  const next = () => new Promise(resolve => setImmediate(resolve));
  const fetchPage = () => new Promise((resolve, reject) => pending.pages.push({ resolve, reject }));
  const fetchReminders = () => new Promise((resolve, reject) => pending.reminders.push({ resolve, reject }));
  const controller = createLiveTaskListController({ threadId: "chat-a", fetchPage, fetchReminders,
    mutateReminders: async () => ({ ok: true }),
    onStateChange: state => context.render(mount, { ...state, threadId: "chat-a",
      uiState: { threadId: "chat-a", groups: {} },
      onReminderAdd: () => {}, onReminderEdit: () => {}, onReminderDelete: () => {}, onReminderReset: () => {} }) });
  const add = () => findByTestId(mount, '[data-testid="live-task-reminder-add"]');
  const task = () => ({ generation: "a".repeat(32), revision: 1, nextOffset: null, complete: true, items: [] });
  const reminders = () => ({ generation: "b".repeat(32), revision: 1, items: [] });

  const first = controller.refresh({ clearBeforeLoad: true });
  await next();
  pending.pages.shift().resolve(task());
  await next();
  pending.reminders.shift().resolve(reminders());
  await first;
  assert.equal(add()?.attributes.disabled, undefined, "Add starts enabled");

  const failed = controller.refresh({});
  await next();
  pending.pages.shift().reject(Object.assign(Error("host unavailable"), { code: "request_unavailable" }));
  await failed;
  assert.equal(controller.getState().status, "error");
  assert.equal(controller.getState().reminders.status, "ready");
  assert.equal(add()?.attributes.disabled, undefined, "Add stays enabled after the task-list error");

  const retry = controller.refresh({});
  assert.equal(controller.getState().status, "loading");
  assert.equal(controller.getState().reminders.status, "ready",
    "the retry preserves the ready reminders snapshot");
  assert.equal(add()?.attributes.disabled, undefined, "Add stays enabled during the retry read");
  await next();
  pending.pages.shift().resolve(task());
  await next();
  pending.reminders.shift().resolve(reminders());
  await retry;
  assert.equal(controller.getState().status, "empty");
  assert.equal(add()?.attributes.disabled, undefined, "Add remains enabled after the retry");
  controller.dispose();
});

test("normalizeRemindersSnapshot rejects forged sources and oversize lists", () => {
  const good = normalizeRemindersSnapshot({ generation: "a".repeat(32), revision: 1,
    items: [{ id: "a".repeat(32), text: "hi", source: "owner" }] });
  assert.equal(good.items[0].source, "owner");
  assert.equal(normalizeRemindersSnapshot({ generation: "a".repeat(32), revision: 1,
    items: [{ id: "a".repeat(32), text: "hi", source: "mallory" }] }), null);
  assert.equal(normalizeRemindersSnapshot({ generation: "a".repeat(32), revision: 1,
    items: Array.from({ length: 65 }, (_, i) => ({ id: String(i).repeat(32), text: "x", source: "main" })) }), null);
  assert.equal(normalizeRemindersSnapshot(null), null);
});

test("overlapping writes are serialized for the initiating chat", async () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const pending = { pages: [], reminders: [] };
  const next = () => new Promise(resolve => setImmediate(resolve));
  const fetchPage = () => new Promise((resolve, reject) => pending.pages.push({ resolve, reject }));
  const fetchReminders = () => new Promise((resolve, reject) => pending.reminders.push({ resolve, reject }));
  let hostCalls = 0;
  const pendingHosts = [];
  const mutateHost = () => new Promise(resolve => pendingHosts.push(resolve));
  const controller = createLiveTaskListController({ threadId: "chat-a", fetchPage, fetchReminders,
    mutateReminders: () => { hostCalls++; return mutateHost(); },
    onStateChange: state => context.render(mount, { ...state, threadId: state.threadId,
      uiState: { threadId: state.threadId, groups: {} },
      onReminderAdd: () => {}, onReminderEdit: () => {}, onReminderDelete: () => {}, onReminderReset: () => {} }) });
  const task = () => ({ generation: "a".repeat(32), revision: 1, nextOffset: null, complete: true, items: [] });
  const rem = (rev, text) => ({ generation: "b".repeat(32), revision: rev, items: text ? [{ id: "c".repeat(32), text, source: "owner" }] : [] });
  const waitReady = async () => {
    for (let i = 0; i < 30 && (controller.getState().refreshing || controller.getState().reminders.status !== "ready"); i++) await next();
  };
  const init = controller.refresh({ clearBeforeLoad: true });
  await next();
  pending.pages.shift().resolve(task());
  await next();
  pending.reminders.shift().resolve(rem(1));
  await init;
  await waitReady();
  assert.equal(hostCalls, 0);
  const first = controller.mutateReminders([{ type: "create", text: "first" }]);
  await next();
  assert.equal(hostCalls, 1, "first write dispatched");
  assert.equal(controller.getState().reminders.busy, true, "busy true while first write in flight");
  const second = controller.mutateReminders([{ type: "create", text: "second" }]);
  const secondResult = await second;
  assert.equal(secondResult, false, "second write is serialized (refused) while first is in flight");
  assert.equal(hostCalls, 1, "second write did not dispatch to host");
  assert.equal(controller.getState().reminders.busy, true, "busy still true after refused second write");

  // Resolve first write; it triggers post-write refresh (needs page+reminder fetch)
  pendingHosts.shift()({ ok: true, json: rem(2, "committed") });
  await next();
  // post-write refresh starts
  pending.pages.shift().resolve(task());
  await next();
  pending.reminders.shift().resolve(rem(2, "committed"));
  assert.equal(await first, true, "first write commits");
  assert.equal(controller.getState().reminders.busy, false, "busy settled after first write");
  // Now a new write should be allowed
  const third = controller.mutateReminders([{ type: "create", text: "third" }]);
  await next();
  assert.equal(hostCalls, 2, "third write dispatched after first settled");
  assert.equal(controller.getState().reminders.busy, true);
  pendingHosts.shift()({ ok: true, json: rem(3, "third") });
  await next();
  pending.pages.shift().resolve(task());
  await next();
  pending.reminders.shift().resolve(rem(3, "third"));
  assert.equal(await third, true);
  assert.equal(controller.getState().reminders.busy, false);
  controller.dispose();
});

test("concurrent refresh preserves busy during same-chat write", async () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const pending = { pages: [], reminders: [] };
  const next = () => new Promise(resolve => setImmediate(resolve));
  const fetchPage = () => new Promise((resolve, reject) => pending.pages.push({ resolve, reject }));
  const fetchReminders = () => new Promise((resolve, reject) => pending.reminders.push({ resolve, reject }));
  const pendingHosts = [];
  const controller = createLiveTaskListController({ threadId: "chat-a", fetchPage, fetchReminders,
    mutateReminders: () => new Promise(resolve => pendingHosts.push(resolve)),
    onStateChange: state => context.render(mount, { ...state, threadId: "chat-a",
      uiState: { threadId: "chat-a", groups: {} },
      onReminderAdd: () => {}, onReminderEdit: () => {}, onReminderDelete: () => {}, onReminderReset: () => {} }) });
  const task = () => ({ generation: "a".repeat(32), revision: 1, nextOffset: null, complete: true, items: [] });
  const rem = () => ({ generation: "b".repeat(32), revision: 1, items: [] });
  const init = controller.refresh({ clearBeforeLoad: true });
  await next();
  pending.pages.shift().resolve(task());
  await next();
  pending.reminders.shift().resolve(rem());
  await init;

  const mutation = controller.mutateReminders([{ type: "create", text: "concurrent refresh busy" }]);
  await next();
  assert.equal(controller.getState().reminders.busy, true, "busy true after mutation start");
  assert.equal(findByTestId(mount, '[data-testid="live-task-reminder-add"]')?.attributes.disabled, "", "Add disabled while busy");

  // Trigger a concurrent refresh (e.g., window focus) while mutation is pending.
  const concurrent = controller.refresh({});
  await next();
  assert.equal(controller.getState().reminders.busy, true, "busy stays true during concurrent refresh start");
  pending.pages.shift().resolve(task());
  await next();
  pending.reminders.shift().resolve(rem());
  await concurrent;
  assert.equal(controller.getState().reminders.busy, true, "busy preserved after concurrent refresh settles");
  assert.equal(findByTestId(mount, '[data-testid="live-task-reminder-add"]')?.attributes.disabled, "", "Add still disabled after concurrent refresh");

  // Settle mutation; post-write refresh should clear busy.
  pendingHosts.shift()({ ok: true, json: rem() });
  await next();
  pending.pages.shift().resolve(task());
  await next();
  pending.reminders.shift().resolve(rem());
  assert.equal(await mutation, true);
  assert.equal(controller.getState().reminders.busy, false, "busy clears after mutation settles");
  assert.equal(findByTestId(mount, '[data-testid="live-task-reminder-add"]')?.attributes.disabled, undefined, "Add enabled after mutation");
  controller.dispose();
});

test("a late same-chat commit after remount is reconciled via refresh", async () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const pending = { pages: [], reminders: [] };
  const next = () => new Promise(resolve => setImmediate(resolve));
  const fetchPage = () => new Promise((resolve, reject) => pending.pages.push({ resolve, reject }));
  const fetchReminders = () => new Promise((resolve, reject) => pending.reminders.push({ resolve, reject }));
  const pendingHosts = [];
  const controller = createLiveTaskListController({ threadId: "chat-a", fetchPage, fetchReminders,
    mutateReminders: () => new Promise(resolve => pendingHosts.push(resolve)),
    onStateChange: state => context.render(mount, { ...state, threadId: "chat-a",
      uiState: { threadId: "chat-a", groups: {} },
      onReminderAdd: () => {}, onReminderEdit: () => {}, onReminderDelete: () => {}, onReminderReset: () => {} }) });
  const task = () => ({ generation: "a".repeat(32), revision: 1, nextOffset: null, complete: true, items: [] });
  const remR = (rev, text) => ({ generation: "b".repeat(32), revision: rev, items: text ? [{ id: "c".repeat(32), text, source: "owner" }] : [] });

  const init = controller.refresh({ clearBeforeLoad: true });
  await next();
  pending.pages.shift().resolve(task());
  await next();
  pending.reminders.shift().resolve(remR(1, "R1"));
  await init;
  assert.equal(controller.getState().reminders.revision, 1);

  // Start a write that will commit after remount.
  const mutation = controller.mutateReminders([{ type: "create", text: "R2" }]);
  await next();
  assert.equal(controller.getState().reminders.busy, true);
  assert.equal(pendingHosts.length, 1);

  // Simulate owner UI: stop (suspend) then resume (remount) while host write is in flight.
  controller.stop();
  // Busy must stay true across stop for same-chat write.
  assert.equal(controller.getState().reminders.busy, true, "busy preserved across stop for in-flight same-chat write");
  controller.resume();
  await next();
  // Resume's refresh reads R (stale) before R+1 commits.
  pending.pages.shift().resolve(task());
  await next();
  pending.reminders.shift().resolve(remR(1, "R1"));
  for (let i = 0; i < 20 && controller.getState().refreshing; i++) await next();
  assert.equal(controller.getState().reminders.revision, 1, "still stale R after resume read");
  assert.equal(controller.getState().reminders.busy, true, "busy still true after resume refresh (preserved)");

  // Host now commits R+1.
  const hostResolver = pendingHosts.shift();
  hostResolver({ ok: true, json: remR(2, "R2") });
  await next();
  // Late commit should schedule a non-clearing refresh to reconcile.
  pending.pages.shift().resolve(task());
  await next();
  pending.reminders.shift().resolve(remR(2, "R2"));
  assert.equal(await mutation, true, "late commit returns true for same-chat remount");
  // Give time for reconcile refresh to settle.
  for (let i = 0; i < 30 && (controller.getState().refreshing || controller.getState().reminders.revision !== 2); i++) await next();
  assert.equal(controller.getState().reminders.revision, 2, "remounted view reconciled to R+1");
  assert.equal(controller.getState().reminders.items[0].text, "R2");
  assert.equal(controller.getState().reminders.busy, false, "busy settled after reconciliation");
  controller.dispose();
});

test("post-write fetch failure always settles busy", async () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const pending = { pages: [], reminders: [] };
  const next = () => new Promise(resolve => setImmediate(resolve));
  const fetchPage = () => new Promise((resolve, reject) => pending.pages.push({ resolve, reject }));
  const fetchReminders = () => new Promise((resolve, reject) => pending.reminders.push({ resolve, reject }));
  const pendingHosts = [];
  const controller = createLiveTaskListController({ threadId: "chat-a", fetchPage, fetchReminders,
    mutateReminders: () => new Promise(resolve => pendingHosts.push(resolve)),
    onStateChange: state => context.render(mount, { ...state, threadId: "chat-a",
      uiState: { threadId: "chat-a", groups: {} },
      onReminderAdd: () => {}, onReminderEdit: () => {}, onReminderDelete: () => {}, onReminderReset: () => {} }) });
  const task = () => ({ generation: "a".repeat(32), revision: 1, nextOffset: null, complete: true, items: [] });
  const rem = () => ({ generation: "b".repeat(32), revision: 1, items: [] });
  const init = controller.refresh({ clearBeforeLoad: true });
  await next();
  pending.pages.shift().resolve(task());
  await next();
  pending.reminders.shift().resolve(rem());
  await init;

  const mutation = controller.mutateReminders([{ type: "create", text: "will fail fetch" }]);
  await next();
  assert.equal(controller.getState().reminders.busy, true);
  pendingHosts.shift()({ ok: true, json: rem() });
  await next();
  // Post-write refresh's fetchPage now rejects (host unavailable).
  pending.pages.shift().reject(Object.assign(Error("fetch failed"), { code: "request_unavailable" }));
  const result = await mutation;
  assert.equal(result, true, "host write succeeded even though post-write fetch failed");
  // Busy must be settled (false) even though refresh errored.
  for (let i = 0; i < 5; i++) await next();
  assert.equal(controller.getState().reminders.busy, false, "busy cleared after post-write fetch failure");
  assert.equal(controller.getState().status, "error", "task list shows error from post-write fetch");
  controller.dispose();
});

test("mutation is refused without a ready exact-chat snapshot", async () => {
  const pending = { pages: [], reminders: [] };
  const next = () => new Promise(resolve => setImmediate(resolve));
  const fetchPage = () => new Promise((resolve, reject) => pending.pages.push({ resolve, reject }));
  const fetchReminders = () => new Promise((resolve, reject) => pending.reminders.push({ resolve, reject }));
  let hostCalls = 0;
  const controller = createLiveTaskListController({ threadId: "chat-a", fetchPage, fetchReminders,
    mutateReminders: async () => { hostCalls++; return { ok: true }; } });
  // Immediately after construction, reminders is idle (not ready) and state.threadId == chat-a but status idle.
  assert.equal(controller.getState().reminders.status, "idle");
  const refusedIdle = await controller.mutateReminders([{ type: "create", text: "idle" }]);
  assert.equal(refusedIdle, false, "mutate refused when reminders idle");
  assert.equal(hostCalls, 0, "host not called when idle");
  assert.equal(controller.getState().reminders.busy, false, "busy not set on refused mutate");

  const init = controller.refresh({ clearBeforeLoad: true });
  await next();
  pending.pages.shift().resolve({ generation: "a".repeat(32), revision: 1, nextOffset: null, complete: true, items: [] });
  await next();
  pending.reminders.shift().resolve({ generation: "b".repeat(32), revision: 1, items: [] });
  await init;
  assert.equal(controller.getState().reminders.status, "ready");
  const okPromise = controller.mutateReminders([{ type: "create", text: "ready" }]);
  await next();
  pending.pages.shift().resolve({ generation: "a".repeat(32), revision: 1, nextOffset: null, complete: true, items: [] });
  await next();
  pending.reminders.shift().resolve({ generation: "b".repeat(32), revision: 1, items: [] });
  const ok = await okPromise;
  assert.equal(ok, true, "mutate allowed when ready");
  assert.equal(hostCalls, 1);
  // Now switch to chat-b before its reminders load: status becomes loading, mutate should be refused.
  controller.setThreadId("chat-b");
  await next();
  // During chat-b loading, reminders is loading (thread changed, clearReminders true)
  // Even without waiting, state.threadId is now chat-b but reminders may still be loading.
  assert.equal(controller.getState().threadId, "chat-b");
  const refusedLoading = await controller.mutateReminders([{ type: "create", text: "loading" }]);
  assert.equal(refusedLoading, false, "mutate refused while chat-b loading");
  assert.equal(hostCalls, 1, "host not called while loading");
  // Settle chat-b load
  pending.pages.shift().resolve({ generation: "a".repeat(32), revision: 2, nextOffset: null, complete: true, items: [] });
  await next();
  pending.reminders.shift().resolve({ generation: "d".repeat(32), revision: 2, items: [] });
  for (let i = 0; i < 20 && controller.getState().refreshing; i++) await next();
  assert.equal(controller.getState().reminders.status, "ready");
  assert.equal(controller.getState().reminders.generation, "d".repeat(32));
  controller.dispose();
});

test("a chat A mutation settling after switch to chat B is fenced", async () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const pending = { pages: [], reminders: [] };
  const next = () => new Promise(resolve => setImmediate(resolve));
  const fetchPage = () => new Promise((resolve, reject) => pending.pages.push({ resolve, reject }));
  const fetchReminders = () => new Promise((resolve, reject) => pending.reminders.push({ resolve, reject }));
  const pendingHosts = [];
  let lastMutateInput = null;
  const controller = createLiveTaskListController({ threadId: "chat-a", fetchPage, fetchReminders,
    mutateReminders: (params) => { lastMutateInput = params; return new Promise(resolve => pendingHosts.push(resolve)); },
    onStateChange: state => context.render(mount, { ...state, threadId: state.threadId,
      uiState: { threadId: state.threadId, groups: {} },
      onReminderAdd: () => {}, onReminderEdit: () => {}, onReminderDelete: () => {}, onReminderReset: () => {} }) });
  const task = (rev) => ({ generation: "a".repeat(32), revision: rev, nextOffset: null, complete: true, items: [] });
  const rem = (gen, rev, text) => ({ generation: gen, revision: rev, items: text ? [{ id: "c".repeat(32), text, source: "owner" }] : [] });
  const init = controller.refresh({ clearBeforeLoad: true });
  await next();
  pending.pages.shift().resolve(task(1));
  await next();
  pending.reminders.shift().resolve(rem("b".repeat(32), 1, "a"));
  await init;

  const mutationA = controller.mutateReminders([{ type: "create", text: "from A" }]);
  await next();
  assert.equal(controller.getState().reminders.busy, true);
  // Switch to chat B while A is in flight.
  controller.setThreadId("chat-b");
  await next();
  pending.pages.shift().resolve(task(2));
  await next();
  pending.reminders.shift().resolve(rem("d".repeat(32), 2, "b"));
  for (let i = 0; i < 30 && controller.getState().refreshing; i++) await next();
  assert.equal(controller.getState().threadId, "chat-b");
  assert.equal(controller.getState().reminders.generation, "d".repeat(32));
  assert.equal(controller.getState().reminders.busy, false, "chat B busy false after load");

  // Resolve A's late mutation with success but for old thread.
  const resolverA = pendingHosts.shift();
  resolverA({ ok: true, json: rem("b".repeat(32), 99, "late") });
  await next();
  // A's settlement should be fenced: no refresh for B, no busy clobber, no error.
  // It should not trigger a refresh that would consume pages/reminders for B.
  // We already consumed B's fetch; now there should be no pending refresh from A.
  assert.equal(controller.getState().threadId, "chat-b", "still chat B after late A mutation");
  assert.equal(controller.getState().reminders.generation, "d".repeat(32), "B generation untouched by late A");
  assert.equal(controller.getState().reminders.revision, 2, "B revision untouched");
  assert.equal(controller.getState().reminders.busy, false, "B busy not clobbered");
  assert.equal(controller.getState().reminders.error, null, "B has no error from A");
  assert.equal(await mutationA, false, "fenced mutation returns false");

  // Chat B mutation should use B's revision, not A's.
  const mutationB = controller.mutateReminders([{ type: "create", text: "from B" }]);
  await next();
  assert.equal(pendingHosts.length, 1);
  assert.equal(lastMutateInput?.threadId, "chat-b", "mutationB thread is chat-b");
  assert.equal(lastMutateInput?.input?.expectedGeneration, "d".repeat(32), "mutationB expectedGeneration is B's generation");
  assert.equal(lastMutateInput?.input?.expectedRevision, 2, "mutationB expectedRevision is B's revision 2");
  pendingHosts.shift()({ ok: true, json: rem("d".repeat(32), 3, "B2") });
  await next();
  pending.pages.shift().resolve(task(2));
  await next();
  pending.reminders.shift().resolve(rem("d".repeat(32), 3, "B2"));
  assert.equal(await mutationB, true);
  controller.dispose();
});

test("a chat A mutation error settling after switch to chat B is fenced", async () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const pending = { pages: [], reminders: [] };
  const next = () => new Promise(resolve => setImmediate(resolve));
  const fetchPage = () => new Promise((resolve, reject) => pending.pages.push({ resolve, reject }));
  const fetchReminders = () => new Promise((resolve, reject) => pending.reminders.push({ resolve, reject }));
  const pendingHosts = [];
  const controller = createLiveTaskListController({ threadId: "chat-a", fetchPage, fetchReminders,
    mutateReminders: () => new Promise(resolve => pendingHosts.push(resolve)),
    onStateChange: state => context.render(mount, { ...state, threadId: state.threadId,
      uiState: { threadId: state.threadId, groups: {} },
      onReminderAdd: () => {}, onReminderEdit: () => {}, onReminderDelete: () => {}, onReminderReset: () => {} }) });
  const task = (rev) => ({ generation: "a".repeat(32), revision: rev, nextOffset: null, complete: true, items: [] });
  const rem = (gen, rev, text) => ({ generation: gen, revision: rev, items: text ? [{ id: "c".repeat(32), text, source: "owner" }] : [] });
  const init = controller.refresh({ clearBeforeLoad: true });
  await next();
  pending.pages.shift().resolve(task(1));
  await next();
  pending.reminders.shift().resolve(rem("b".repeat(32), 1, "a"));
  await init;
  const mutationA = controller.mutateReminders([{ type: "create", text: "from A" }]);
  await next();
  assert.equal(controller.getState().reminders.busy, true);
  controller.setThreadId("chat-b");
  await next();
  pending.pages.shift().resolve(task(2));
  await next();
  pending.reminders.shift().resolve(rem("d".repeat(32), 2, "b"));
  for (let i = 0; i < 30 && controller.getState().refreshing; i++) await next();
  assert.equal(controller.getState().threadId, "chat-b");
  // Late chat A error (generic) after switch
  const resolverA = pendingHosts.shift();
  resolverA({ ok: false, error: "host unavailable", code: "request_unavailable" });
  // ok:false triggers catch with error code request_unavailable
  const result = await mutationA;
  assert.equal(result, false, "fenced error returns false");
  assert.equal(controller.getState().threadId, "chat-b");
  assert.equal(controller.getState().reminders.generation, "d".repeat(32), "B generation untouched");
  assert.equal(controller.getState().reminders.revision, 2);
  assert.equal(controller.getState().reminders.busy, false, "B busy not clobbered by late error");
  assert.equal(controller.getState().reminders.error, null, "B has no error from late A error");
  controller.dispose();
});

test("a chat A revision_conflict settling after switch to chat B is fenced", async () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const pending = { pages: [], reminders: [] };
  const next = () => new Promise(resolve => setImmediate(resolve));
  const fetchPage = () => new Promise((resolve, reject) => pending.pages.push({ resolve, reject }));
  const fetchReminders = () => new Promise((resolve, reject) => pending.reminders.push({ resolve, reject }));
  const pendingHosts = [];
  const controller = createLiveTaskListController({ threadId: "chat-a", fetchPage, fetchReminders,
    mutateReminders: () => new Promise(resolve => pendingHosts.push(resolve)),
    onStateChange: state => context.render(mount, { ...state, threadId: state.threadId,
      uiState: { threadId: state.threadId, groups: {} },
      onReminderAdd: () => {}, onReminderEdit: () => {}, onReminderDelete: () => {}, onReminderReset: () => {} }) });
  const task = (rev) => ({ generation: "a".repeat(32), revision: rev, nextOffset: null, complete: true, items: [] });
  const rem = (gen, rev, text) => ({ generation: gen, revision: rev, items: text ? [{ id: "c".repeat(32), text, source: "owner" }] : [] });
  const init = controller.refresh({ clearBeforeLoad: true });
  await next();
  pending.pages.shift().resolve(task(1));
  await next();
  pending.reminders.shift().resolve(rem("b".repeat(32), 1, "a"));
  await init;
  const mutationA = controller.mutateReminders([{ type: "create", text: "from A" }]);
  await next();
  controller.setThreadId("chat-b");
  await next();
  pending.pages.shift().resolve(task(2));
  await next();
  pending.reminders.shift().resolve(rem("d".repeat(32), 2, "b"));
  for (let i = 0; i < 30 && controller.getState().refreshing; i++) await next();
  assert.equal(controller.getState().reminders.generation, "d".repeat(32));
  const resolverA = pendingHosts.shift();
  resolverA({ ok: false, error: "conflict", code: "revision_conflict" });
  const result = await mutationA;
  assert.equal(result, false);
  assert.equal(controller.getState().threadId, "chat-b");
  assert.equal(controller.getState().reminders.generation, "d".repeat(32), "B generation untouched by late revision_conflict");
  assert.equal(controller.getState().reminders.busy, false, "B busy not clobbered");
  assert.equal(controller.getState().reminders.error, null, "B banner untouched");
  controller.dispose();
});

test("mutation settling while stopped performs no background refresh", async () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const pending = { pages: [], reminders: [] };
  const next = () => new Promise(resolve => setImmediate(resolve));
  const fetchPage = () => new Promise((resolve, reject) => pending.pages.push({ resolve, reject }));
  const fetchReminders = () => new Promise((resolve, reject) => pending.reminders.push({ resolve, reject }));
  const pendingHosts = [];
  let fetchPageCalls = 0;
  const countingFetchPage = () => { fetchPageCalls++; return fetchPage(); };
  const controller = createLiveTaskListController({ threadId: "chat-a", fetchPage: countingFetchPage, fetchReminders,
    mutateReminders: () => new Promise(resolve => pendingHosts.push(resolve)),
    onStateChange: state => context.render(mount, { ...state, threadId: "chat-a",
      uiState: { threadId: "chat-a", groups: {} },
      onReminderAdd: () => {}, onReminderEdit: () => {}, onReminderDelete: () => {}, onReminderReset: () => {} }) });
  const task = () => ({ generation: "a".repeat(32), revision: 1, nextOffset: null, complete: true, items: [] });
  const remR = (rev, text) => ({ generation: "b".repeat(32), revision: rev, items: text ? [{ id: "c".repeat(32), text, source: "owner" }] : [] });
  const init = controller.refresh({ clearBeforeLoad: true });
  await next();
  pending.pages.shift().resolve(task());
  await next();
  pending.reminders.shift().resolve(remR(1, "R1"));
  await init;
  const callsAfterInit = fetchPageCalls;
  const mutation = controller.mutateReminders([{ type: "create", text: "R2" }]);
  await next();
  assert.equal(controller.getState().reminders.busy, true);
  controller.stop();
  assert.equal(controller.getState().reminders.busy, true, "busy preserved across stop for same-chat write");
  const hostResolver = pendingHosts.shift();
  hostResolver({ ok: true, json: remR(2, "R2") });
  const result = await mutation;
  assert.equal(result, true, "suspended commit still returns true but performs no refresh");
  // No background refresh should have been triggered: fetchPage calls should not have advanced beyond init's, and no new pages pending for post-write.
  await next();
  assert.equal(fetchPageCalls, callsAfterInit, "no background fetchPage while stopped");
  assert.equal(pending.pages.length, 0, "no pending pages from suspended settlement refresh");
  assert.equal(pending.reminders.length, 0, "no pending reminders fetch from suspended settlement");
  // Busy settled without I/O, remount's resume owns the fresh read.
  assert.equal(controller.getState().reminders.busy, false, "busy cleared without background I/O");
  assert.equal(controller.getState().reminders.revision, 1, "still stale R after suspended settlement (resume not yet run)");
  controller.dispose();
});

test("a superseded post-write refresh does not unlock stale busy", async () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const pending = { pages: [], reminders: [] };
  const next = () => new Promise(resolve => setImmediate(resolve));
  const fetchPage = () => new Promise((resolve, reject) => pending.pages.push({ resolve, reject }));
  const fetchReminders = () => new Promise((resolve, reject) => pending.reminders.push({ resolve, reject }));
  const pendingHosts = [];
  const controller = createLiveTaskListController({ threadId: "chat-a", fetchPage, fetchReminders,
    mutateReminders: () => new Promise(resolve => pendingHosts.push(resolve)),
    onStateChange: state => context.render(mount, { ...state, threadId: "chat-a",
      uiState: { threadId: "chat-a", groups: {} },
      onReminderAdd: () => {}, onReminderEdit: () => {}, onReminderDelete: () => {}, onReminderReset: () => {} }) });
  const task = () => ({ generation: "a".repeat(32), revision: 1, nextOffset: null, complete: true, items: [] });
  const rem = (rev) => ({ generation: "b".repeat(32), revision: rev, items: [] });
  const init = controller.refresh({ clearBeforeLoad: true });
  await next();
  pending.pages.shift().resolve(task());
  await next();
  pending.reminders.shift().resolve(rem(1));
  await init;
  const mutation = controller.mutateReminders([{ type: "create", text: "first" }]);
  await next();
  assert.equal(controller.getState().reminders.busy, true);
  // Host succeeds, post-write refresh starts (pending)
  pendingHosts.shift()({ ok: true, json: rem(2) });
  await next();
  // post-write refresh pending: one page awaiting
  assert.equal(pending.pages.length, 1, "post-write refresh page pending");
  // Concurrent refresh preempts it (e.g., window focus) and an overlapping write is attempted
  const concurrent = controller.refresh({});
  await next();
  assert.equal(controller.getState().reminders.busy, true, "busy preserved during concurrent refresh start");
  const overlap = controller.mutateReminders([{ type: "create", text: "second" }]);
  assert.equal(await overlap, false, "overlapping write during post-write refresh is refused");
  assert.equal(controller.getState().reminders.busy, true, "busy still true after refused overlap");
  // Resolve post-write stale page and concurrent page
  // The post-write refresh is now superseded; its page will be stale.
  const postWritePage = pending.pages.shift();
  const concurrentPage = pending.pages.shift();
  // Resolve concurrent first (it will win) to latest R+1
  concurrentPage.resolve(task());
  await next();
  pending.reminders.shift().resolve(rem(2));
  await next();
  // Post-write superseded page aborts (simulating host AbortSignal); the
  // stale refresh must not leave busy stuck without a manual recovery.
  postWritePage.reject(new Error("aborted"));
  await next();
  // The settling token's next pending reminders (if any) for stale would not exist; concurrent already consumed 1 reminder.
  // Wait for all to settle
  for (let i = 0; i < 30 && (controller.getState().refreshing || pending.pages.length || pending.reminders.length); i++) await next();
  await concurrent;
  const result = await mutation;
  for (let i = 0; i < 20 && controller.getState().refreshing; i++) await next();
  assert.equal(controller.getState().reminders.revision, 2, "final revision is latest R+1, not stale");
  assert.equal(controller.getState().reminders.busy, false, "busy settles after superseded abort without manual refresh");
  assert.equal(result, true);
  controller.dispose();
});

test("chat A to B to A round trip does not clobber separate per-chat tokens", async () => {
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const pending = { pages: [], reminders: [] };
  const next = () => new Promise(resolve => setImmediate(resolve));
  const fetchPage = () => new Promise((resolve, reject) => pending.pages.push({ resolve, reject }));
  const fetchReminders = () => new Promise((resolve, reject) => pending.reminders.push({ resolve, reject }));
  const pendingHosts = [];
  const controller = createLiveTaskListController({ threadId: "chat-a", fetchPage, fetchReminders,
    mutateReminders: () => new Promise(resolve => pendingHosts.push(resolve)),
    onStateChange: state => context.render(mount, { ...state, threadId: state.threadId,
      uiState: { threadId: state.threadId, groups: {} },
      onReminderAdd: () => {}, onReminderEdit: () => {}, onReminderDelete: () => {}, onReminderReset: () => {} }) });
  const task = (rev) => ({ generation: "a".repeat(32), revision: rev, nextOffset: null, complete: true, items: [] });
  const rem = (gen, rev, text) => ({ generation: gen, revision: rev, items: text ? [{ id: "c".repeat(32), text, source: "owner" }] : [] });
  const init = controller.refresh({ clearBeforeLoad: true });
  await next();
  pending.pages.shift().resolve(task(1));
  await next();
  pending.reminders.shift().resolve(rem("b".repeat(32), 1, "a1"));
  await init;
  const mutationA1 = controller.mutateReminders([{ type: "create", text: "A1" }]);
  await next();
  assert.equal(pendingHosts.length, 1);
  assert.equal(controller.getState().reminders.busy, true);
  // Switch to B, start B write while A still in flight
  controller.setThreadId("chat-b");
  await next();
  pending.pages.shift().resolve(task(2));
  await next();
  pending.reminders.shift().resolve(rem("d".repeat(32), 1, "b1"));
  for (let i = 0; i < 30 && controller.getState().refreshing; i++) await next();
  assert.equal(controller.getState().threadId, "chat-b");
  const mutationB = controller.mutateReminders([{ type: "create", text: "B1" }]);
  await next();
  assert.equal(pendingHosts.length, 2, "B write allowed while A in flight (per-chat isolation)");
  assert.equal(controller.getState().reminders.busy, true);
  // Switch back to A
  controller.setThreadId("chat-a");
  await next();
  pending.pages.shift().resolve(task(1));
  await next();
  pending.reminders.shift().resolve(rem("b".repeat(32), 1, "a1"));
  for (let i = 0; i < 30 && controller.getState().refreshing; i++) await next();
  assert.equal(controller.getState().threadId, "chat-a");
  assert.equal(controller.getState().reminders.generation, "b".repeat(32));
  // Attempting a second A write while first A still in flight should be refused (fence across round-trip)
  const blockedA2 = controller.mutateReminders([{ type: "create", text: "A2" }]);
  assert.equal(await blockedA2, false, "second A write blocked while first A still in flight after round-trip");
  assert.equal(pendingHosts.length, 2, "still only two hosts pending (A1 and B1)");
  // Resolve B1 (fenced, thread B != active A, should not clobber A)
  const resolverB = pendingHosts[1];
  resolverB({ ok: true, json: rem("d".repeat(32), 2, "b2") });
  const resultB = await mutationB;
  assert.equal(resultB, false, "B fenced after round-trip");
  assert.equal(controller.getState().threadId, "chat-a", "still A after B fenced");
  assert.equal(controller.getState().reminders.generation, "b".repeat(32), "A generation untouched by fenced B");
  assert.equal(controller.getState().reminders.busy, true, "A busy still true (first A in flight) not clobbered by B");
  // Resolve A1 success and reconcile
  const resolverA1 = pendingHosts.shift();
  resolverA1({ ok: true, json: rem("b".repeat(32), 2, "a2") });
  await next();
  pending.pages.shift().resolve(task(1));
  await next();
  pending.reminders.shift().resolve(rem("b".repeat(32), 2, "a2"));
  assert.equal(await mutationA1, true, "first A reconciles");
  for (let i = 0; i < 20 && controller.getState().refreshing; i++) await next();
  assert.equal(controller.getState().reminders.revision, 2);
  assert.equal(controller.getState().reminders.busy, false);
  controller.dispose();
});
