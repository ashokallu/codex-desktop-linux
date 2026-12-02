"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { taskListViewFactory, TASK_LIST_CSS } = require("./task-view.js");

function fixture() {
  const document = { activeElement: null };
  class Element {
    constructor(tag) {
      this.tagName = tag; this.children = []; this.attributes = new Map(); this.listeners = new Map();
      this.isConnected = true; this.open = false; this.scrollTop = 0;
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)); if (name === "open") this.open = true; }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    appendChild(node) { this.children.push(node); return node; }
    append(...nodes) { for (const node of nodes) this.appendChild(node); }
    replaceChildren(...nodes) { this.children = nodes; }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    fire(name, event = {}) { this.listeners.get(name)?.(event); }
    querySelector(selector) {
      const match = selector.match(/^\[data-testid=["']([^"']+)["']\]$/);
      if (!match) return null;
      const find = node => {
        if (node.getAttribute?.("data-testid") === match[1]) return node;
        for (const child of node.children || []) { const result = find(child); if (result) return result; }
        return null;
      };
      for (const child of this.children) { const result = find(child); if (result) return result; }
      return null;
    }
    contains(node) { return node === this || this.children.some(child => child.contains?.(node)); }
    getClientRects() { return [1]; }
    scrollIntoView() {}
  }
  document.createElement = tag => new Element(tag);
  document.createTextNode = value => ({ textContent: String(value), children: [] });
  const mount = new Element("div");
  const render = taskListViewFactory({ document });
  return { mount, render };
}

test("Tasks collapses independently and status filters retain their checked state across refreshes", () => {
  const f = fixture();
  const shared = { threadId: "example-chat", groups: {}, scrollTop: 0 };
  const view = { status: "ready", revision: 1, complete: true, nextOffset: null,
    threadId: "example-chat", trackUiState: false, uiState: shared,
    items: [{ text: "Active task", status: "in_progress" }, { text: "Finished task", status: "completed" }] };
  f.render(f.mount, view);
  const statusSection = f.mount.querySelector('[data-testid="live-task-status-section"]');
  assert.ok(statusSection);
  assert.ok(statusSection.children.some(child => child.getAttribute('role') === 'progressbar'));
  assert.equal(statusSection.querySelector('[data-testid="live-task-count-in_progress"]'), null);
  const tasksSection = f.mount.querySelector('[data-testid="live-task-groups-section"]');
  assert.ok(tasksSection.querySelector('[data-testid="live-task-count-in_progress"]'));

  const get = id => f.mount.querySelector(`[data-testid="${id}"]`);
  const click = node => node.fire("click", { preventDefault() {}, stopPropagation() {} });
  const chip = get("live-task-count-completed");
  assert.equal(chip.tagName, "button");
  assert.equal(chip.getAttribute("aria-pressed"), "false");
  click(chip);
  assert.equal(get("live-task-group-completed").open, true);
  assert.equal(get("live-task-group-in_progress"), null);
  assert.equal(chip.getAttribute("aria-pressed"), "true");
  click(get("live-task-tasks-toggle"));
  assert.equal(get("live-task-tasks-toggle").getAttribute("aria-expanded"), "false");
  assert.equal(tasksSection.children[1].getAttribute("hidden"), "");
  assert.equal(tasksSection.contains(statusSection), false);
  f.render(f.mount, { ...view, revision: 2 });
  assert.equal(get("live-task-tasks-toggle").getAttribute("aria-expanded"), "false");
  assert.equal(get("live-task-count-completed").getAttribute("aria-pressed"), "true");
  click(get("live-task-tasks-toggle"));
  click(get("live-task-count-completed"));
  assert.equal(get("live-task-count-completed").getAttribute("aria-pressed"), "false");
  assert.ok(get("live-task-group-in_progress"));
  assert.deepEqual(shared.groups, {});
});

test("opening Reminders collapses task groups and details, and each reopen is deliberate", () => {
  const f = fixture();
  const shared = { threadId: "example-chat", groups: {}, scrollTop: 0 };
  const taskId = "a".repeat(32);
  const view = { status: "ready", revision: 1, complete: true, nextOffset: null,
    threadId: "example-chat", trackUiState: false, uiState: shared,
    items: [
      { id: taskId, text: "Active task", status: "in_progress", owner: "Main", commit: "b".repeat(40) },
      { id: "d".repeat(32), text: "Finished task", status: "completed" },
    ],
    reminders: { status: "ready", items: [{ id: "c".repeat(32), text: "Keep the plan", source: "owner" }] } };
  f.render(f.mount, view);
  const click = node => node.fire("click", { preventDefault() {}, stopPropagation() {} });
  const reminderToggle = () => f.mount.querySelector('[data-testid="live-task-reminders-toggle"]');
  const group = status => f.mount.querySelector(`[data-testid="live-task-group-${status}"]`);
  const detailToggle = () => f.mount.querySelector(`[data-testid="live-task-detail-toggle-${taskId}"]`);
  const detailBox = () => f.mount.querySelector(`[data-testid="live-task-row-detail-${taskId}"]`);

  assert.equal(reminderToggle().getAttribute("aria-expanded"), "false");
  assert.equal(group("in_progress").open, true);
  group("completed").open = true;
  group("completed").fire("toggle");
  click(detailToggle());
  assert.equal(group("completed").open, true);
  assert.equal(detailBox().getAttribute("hidden"), null, "detail is expanded before Reminders opens");

  click(reminderToggle());
  assert.equal(reminderToggle().getAttribute("aria-expanded"), "true");
  assert.equal(group("in_progress").open, false, "Reminders opening collapses the Active group");
  assert.equal(group("completed").open, false, "Reminders opening collapses the Done group");
  assert.equal(detailBox().getAttribute("hidden"), "", "expanded task details collapse");
  assert.equal(detailToggle().getAttribute("aria-expanded"), "false");

  click(reminderToggle());
  assert.equal(reminderToggle().getAttribute("aria-expanded"), "false");
  group("in_progress").open = true;
  group("in_progress").fire("toggle");
  assert.equal(group("in_progress").open, true, "a collapsed group reopens on demand");
  click(detailToggle());
  assert.equal(detailBox().getAttribute("hidden"), null, "details reopen on demand");

  click(reminderToggle());
  assert.equal(group("in_progress").open, false, "the next closed-to-open transition collapses again");
  assert.equal(detailBox().getAttribute("hidden"), "");
});

test("Reminders accordion renders every reminder at natural height without a capped scroll region", () => {
  const f = fixture();
  const items = Array.from({ length: 14 }, (_, index) => ({ id: String(index + 1).padStart(32, "0"),
    text: `Reminder ${index + 1}`, source: index % 2 === 0 ? "owner" : "main" }));
  f.render(f.mount, { status: "ready", revision: 1, complete: true, nextOffset: null, threadId: "example-chat",
    trackUiState: false, uiState: { threadId: "example-chat", groups: {}, scrollTop: 0, remindersOpen: true },
    items: [{ text: "Task", status: "pending" }],
    reminders: { status: "ready", items } });
  const list = f.mount.querySelector('[data-testid="live-task-reminders-list"]');
  assert.equal(list.children.length, 14, "every reminder card is rendered");
  assert.equal(f.mount.querySelector('[data-testid="live-task-reminders-body"]').getAttribute("hidden"), null);
  assert.equal(TASK_LIST_CSS.includes("ctl-reminders-scroll"), false, "no reminder scroll wrapper remains");
  assert.equal(TASK_LIST_CSS.includes("data-scrollable"), false, "no reminder scroll mask remains");
});
