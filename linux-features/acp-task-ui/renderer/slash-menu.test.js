"use strict";

// Session-aware ACP slash menu contract: consume the host's session-scoped
// command catalog, scope commands and hints to the exact session, replace on
// updates, and fill the composer only — the normal user Send or Queue
// control still owns dispatch.
const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { acpSlashMenuFactory } = require("./slash-menu.js");

function createDom() {
  class Element {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.attributes = {};
      this.listeners = new Map();
      this.style = {};
      this.value = "";
      this.hidden = false;
      this.disabled = false;
      this.isConnected = true;
      this.parentNode = null;
      this.parentElement = null;
      this._text = "";
    }
    get textContent() { return this._text + this.children.map(c => c.textContent || "").join(""); }
    set textContent(value) { this._text = String(value); this.children = []; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; }
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); }
    removeAttribute(name) { delete this.attributes[name]; }
    addEventListener(name, handler) {
      const list = this.listeners.get(name) || [];
      list.push(handler);
      this.listeners.set(name, list);
    }
    removeEventListener(name, handler) {
      const list = this.listeners.get(name) || [];
      const index = list.indexOf(handler);
      if (index !== -1) list.splice(index, 1);
    }
    dispatchEvent(event) {
      const list = (this.listeners.get(event.type) || []).slice();
      for (const handler of list) handler(event);
      return true;
    }
    appendChild(child) {
      child.parentNode = this;
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    append(...children) { children.forEach(child => this.appendChild(child)); }
    replaceChildren(...children) {
      for (const child of this.children) { child.parentNode = null; }
      this._text = "";
      this.children = [];
      this.append(...children);
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index !== -1) this.children.splice(index, 1);
      child.parentNode = null;
      return child;
    }
    insertBefore(newNode, reference) {
      newNode.remove();
      newNode.parentNode = this;
      newNode.parentElement = this;
      const index = this.children.indexOf(reference);
      if (index === -1) this.children.push(newNode); else this.children.splice(index, 0, newNode);
      return newNode;
    }
    querySelectorAll(selector) {
      const attr = /^\[([a-z0-9-]+)\]$/.exec(selector);
      if (!attr) return [];
      const out = [];
      const walk = node => {
        for (const child of node.children || []) {
          if (child.attributes?.[attr[1]] !== undefined) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    contains(target) { return this === target || this.children.some(child => child.contains?.(target)); }
    focus() {}
    setSelectionRange() {}
    fire(name, event) {
      this.dispatchEvent(Object.assign({
        type: name, target: this, preventDefault() {}, stopPropagation() {},
      }, event));
    }
    click() { this.fire("click"); }
  }
  const document = {
    visibilityState: "visible",
    createElement: tag => new Element(tag),
    createTextNode: value => ({ textContent: value }),
    listeners: new Map(),
    addEventListener(name, handler) {
      const list = this.listeners.get(name) || [];
      list.push(handler);
      this.listeners.set(name, list);
    },
    removeEventListener(name, handler) {
      const list = this.listeners.get(name) || [];
      const index = list.indexOf(handler);
      if (index !== -1) list.splice(index, 1);
    },
    dispatchEvent(event) {
      const list = (this.listeners.get(event.type) || []).slice();
      for (const handler of list) handler(event);
      return true;
    },
  };
  return { document, Element };
}

const HOST_COMMANDS = [
  { name: "create_plan", description: "Draft a plan", hint: "Describe the goal" },
  { name: "review", description: "Review the diff", hint: "Name files to review" },
  { name: "research_codebase", description: "Research the codebase", hint: "" },
];

function fixture({ agentKind = "opencode", rows = HOST_COMMANDS, sessionId = "session-a",
  revision = 1, hostError = false, malformed = false, hold = false } = {}) {
  const ui = createDom();
  const calls = [];
  const held = [];
  let currentRows = rows;
  let currentSessionId = sessionId;
  let currentRevision = revision;
  const host = {
    sessionSlashCommands(params) {
      calls.push({ action: "sessionSlashCommands", params: { ...params } });
      // The host answers for the exact requested child with that child's
      // catalog, even if the response is delivered later.
      const snapshot = {
        childId: params.childId,
        sessionId: currentSessionId,
        commands: currentRows.map(row => ({ ...row })),
        revision: currentRevision,
      };
      const respond = () => {
        if (hostError) return { error: "the host did not confirm the exact session" };
        if (malformed) return { ...snapshot, commands: "nope" };
        return { ...snapshot, observedAt: "2026-01-01T00:00:00.000Z" };
      };
      if (!hold) return Promise.resolve(respond());
      return new Promise((resolve) => { held.push(() => resolve(respond())); });
    },
    async send() { calls.push({ action: "send" }); },
    async sendGrantedFollowUp() { calls.push({ action: "sendGrantedFollowUp" }); },
  };
  const identity = {
    conversationId: "task-1",
    childId: "child-1",
    agentKind,
  };
  const context = { document: ui.document, Event: class {
    constructor(type, options) { this.type = type; this.bubbles = options?.bubbles === true; }
  } };
  // The menu must refresh on reopen and host publications only; a timer
  // would hide that contract, so any interval creation is recorded here.
  const timerCalls = [];
  context.setInterval = (...args) => { timerCalls.push(args); return { unref() {} }; };
  context.clearInterval = () => {};
  context.globalThis = context;
  const factory = vm.runInNewContext("(" + acpSlashMenuFactory.toString() + ")()", context);
  const host2 = ui.document.createElement("div");
  const composer = ui.document.createElement("textarea");
  host2.appendChild(composer);
  composer.addEventListener("input", () => { calls.push({ action: "composer-input", value: composer.value }); });
  const handle = factory.attach({
    textarea: composer,
    context: () => ({ ...identity }),
    host: () => host,
  });
  return {
    factory, handle, composer, calls, host, ui,
    identity,
    type(text) {
      composer.value = text;
      composer.fire("input");
    },
    key(key) { composer.fire("keydown", { key }); },
    async settle() {
      for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
    },
    menu() { return composer.parentNode.querySelectorAll("[data-acp-slash-option]").map(n => n.getAttribute("data-acp-slash-option")); },
    menuHidden() {
      const nodes = composer.parentNode.children.filter(n => n.getAttribute("data-acp-slash-menu") !== null);
      return nodes.length === 0 ? true : nodes[0].hidden === true;
    },
    hint() {
      const nodes = composer.parentNode.querySelectorAll("[data-acp-slash-hint]");
      return nodes.length === 0 ? null : nodes[0];
    },
    replaceRows(nextRows, nextSessionId, nextRevision) {
      currentRows = nextRows;
      if (nextSessionId !== undefined) currentSessionId = nextSessionId;
      if (nextRevision !== undefined) currentRevision = nextRevision;
    },
    releaseHeld() {
      for (const release of held.splice(0)) release();
    },
    timers() { return timerCalls.slice(); },
  };
}

test("the renderer capability gate matches the host's observed kinds", async () => {
  const hostHelper = await import("../host-slash-commands.mjs");
  const f = fixture({ agentKind: "opencode" });
  try {
    assert.deepEqual([...f.factory.KINDS], [...hostHelper.SLASH_COMMAND_AGENT_KINDS]);
    assert.equal(f.factory.kindAdmitted("mcode"), true);
    assert.equal(f.factory.kindAdmitted("claude-code"), false);
  } finally { f.handle.detach(); }
});

test("query parsing opens on a leading slash and resolves the chosen command", () => {
  const f = fixture();
  const parse = text => ({ ...f.factory.queryFromText(text) });
  try {
    assert.deepEqual(parse("hello"), { open: false, query: "", name: null, input: null });
    assert.deepEqual(parse("/"), { open: true, query: "", name: null, input: null });
    assert.deepEqual(parse("/rev"), { open: true, query: "rev", name: null, input: null });
    assert.deepEqual(parse("/review"), { open: true, query: "review", name: null, input: null });
    assert.deepEqual(parse("/review "), { open: false, query: "", name: "review", input: "" });
    assert.deepEqual(parse("/review fix it"), { open: false, query: "", name: "review", input: "fix it" });
  } finally { f.handle.detach(); }
});

test("fillValue produces the command text with room for input", () => {
  const f = fixture();
  try {
    assert.equal(f.factory.fillValue({ name: "review", description: "", hint: "" }), "/review ");
    assert.equal(f.factory.fillValue(null), "");
  } finally { f.handle.detach(); }
});

test("typing a slash shows the exact session's commands and hints, filtered by the query", async () => {
  const f = fixture();
  try {
    f.type("/");
    await f.settle();
    assert.deepEqual(f.calls.filter(c => c.action === "sessionSlashCommands").map(c => c.params),
      [{ conversationId: "task-1", childId: "child-1" }]);
    assert.deepEqual(f.menu(), ["create_plan", "review", "research_codebase"]);
    assert.equal(f.menuHidden(), false);
    f.type("/re");
    await f.settle();
    assert.deepEqual(f.menu(), ["review", "research_codebase"]);
    const rows = f.composer.parentNode.querySelectorAll("[data-acp-slash-option]");
    assert.match(rows[0].textContent, /\/review/);
    assert.match(rows[0].textContent, /Review the diff/);
    assert.match(rows[0].textContent, /Name files to review/);
  } finally { f.handle.detach(); }
});

test("selecting an item fills the composer only and never dispatches", async () => {
  const f = fixture();
  try {
    f.type("/");
    await f.settle();
    const rows = f.composer.parentNode.querySelectorAll("[data-acp-slash-option]");
    rows[1].click();
    assert.equal(f.composer.value, "/review ");
    assert.ok(f.calls.some(c => c.action === "composer-input" && c.value === "/review "),
      "the composer sees the fill as ordinary input");
    assert.equal(f.calls.some(c => c.action === "send" || c.action === "sendGrantedFollowUp"), false,
      "filling the composer never sends or queues");
    assert.equal(f.menuHidden(), true, "the menu closes after selection");
    assert.equal(f.handle.state().open, false);
  } finally { f.handle.detach(); }
});

test("Enter fills the highlighted row while Escape dismisses until the query changes", async () => {
  const f = fixture();
  try {
    f.type("/rev");
    await f.settle();
    assert.deepEqual(f.menu(), ["review"]);
    f.key("ArrowDown");
    f.key("Enter");
    assert.equal(f.composer.value, "/review ");
    f.type("/rev");
    await f.settle();
    f.key("Escape");
    assert.equal(f.menuHidden(), true);
    f.key("Enter");
    assert.equal(f.composer.value, "/rev", "a dismissed menu fills nothing");
    f.type("/revi");
    await f.settle();
    assert.equal(f.menuHidden(), false, "a changed query reopens the menu");
  } finally { f.handle.detach(); }
});

test("Escape dismisses the menu's navigation until input reopens it", async () => {
  const f = fixture();
  try {
    f.type("/rev");
    await f.settle();
    assert.equal(f.menuHidden(), false);
    f.key("ArrowDown");
    f.key("Escape");
    assert.equal(f.menuHidden(), true, "Escape hides the menu");
    // While hidden the menu intercepts nothing: Enter and the arrows keep
    // working in the composer.
    let prevented = 0;
    f.composer.fire("keydown", { key: "ArrowDown", preventDefault: () => { prevented += 1; } });
    f.composer.fire("keydown", { key: "ArrowUp", preventDefault: () => { prevented += 1; } });
    assert.equal(prevented, 0, "a hidden menu never prevents default on the arrows");
    f.composer.fire("keydown", { key: "Enter", preventDefault: () => { prevented += 1; } });
    assert.equal(prevented, 0, "a hidden menu never prevents default on Enter");
    assert.equal(f.composer.value, "/rev", "a hidden menu fills nothing on Enter");
    // Input reopens the menu.
    f.type("/revi");
    await f.settle();
    assert.equal(f.menuHidden(), false, "a changed query reopens the menu");
  } finally { f.handle.detach(); }
});

test("a panel capture handler can dismiss the slash menu before closing its dialog", async () => {
  const f = fixture();
  try {
    f.type("/");
    await f.settle();
    assert.equal(f.menuHidden(), false);
    assert.equal(f.handle.dismissIfOpen(), true);
    assert.equal(f.menuHidden(), true);
    assert.equal(f.handle.dismissIfOpen(), false);
  } finally {
    f.handle.detach();
  }
});

test("ArrowUp from no highlight highlights the last option", async () => {
  const f = fixture();
  try {
    f.type("/");
    await f.settle();
    assert.deepEqual(f.menu(), ["create_plan", "review", "research_codebase"]);
    f.key("ArrowUp");
    f.key("Enter");
    assert.equal(f.composer.value, "/research_codebase ");
  } finally { f.handle.detach(); }
});

test("a click inside the composer keeps the menu open while an outside click dismisses it", async () => {
  const f = fixture();
  try {
    f.type("/rev");
    await f.settle();
    assert.deepEqual(f.menu(), ["review"]);
    assert.equal(f.menuHidden(), false);
    // The menu listens on the document, so the click is dispatched there the
    // way a bubbled event reaches it, with the composer as its target.
    f.ui.document.dispatchEvent({ type: "mousedown", target: f.composer });
    assert.equal(f.menuHidden(), false, "a caret click in the composer keeps the menu open");
    assert.deepEqual(f.menu(), ["review"]);
    f.ui.document.dispatchEvent({ type: "mousedown", target: new f.ui.Element("div") });
    assert.equal(f.menuHidden(), true, "a click outside dismisses the menu");
  } finally { f.handle.detach(); }
});

test("the input hint shows before input is provided and hides once it is", async () => {
  const f = fixture();
  try {
    f.type("/review");
    await f.settle();
    assert.equal(f.hint().hidden, false);
    assert.equal(f.hint().textContent, "Name files to review");
    f.type("/review fix the parser");
    await f.settle();
    assert.equal(f.hint().hidden, true);
  } finally { f.handle.detach(); }
});

test("a published update replaces the previous list", async () => {
  const f = fixture();
  try {
    f.type("/");
    await f.settle();
    assert.deepEqual(f.menu(), ["create_plan", "review", "research_codebase"]);
    f.replaceRows([{ name: "fresh", description: "New list", hint: "" }], undefined, 2);
    await f.handle.refresh();
    await f.settle();
    assert.deepEqual(f.menu(), ["fresh"]);
  } finally { f.handle.detach(); }
});

test("a changed session binding discards the previous session's commands", async () => {
  const f = fixture();
  try {
    f.type("/");
    await f.settle();
    assert.deepEqual(f.menu(), ["create_plan", "review", "research_codebase"]);
    f.replaceRows([{ name: "next", description: "Next session", hint: "" }], "session-b", 1);
    await f.handle.refresh();
    await f.settle();
    assert.deepEqual(f.menu(), ["next"]);
    assert.equal(f.handle.state().sessionId, "session-b");
    assert.equal(f.handle.state().commandNames.includes("review"), false);
  } finally { f.handle.detach(); }
});

test("a different composer identity drops the previous session's state", async () => {
  const f = fixture();
  try {
    f.type("/");
    await f.settle();
    assert.deepEqual([...f.handle.state().commandNames], ["create_plan", "review", "research_codebase"]);
    f.identity.childId = "child-2";
    f.replaceRows([], "session-b", 1);
    await f.handle.refresh();
    await f.settle();
    assert.deepEqual([...f.handle.state().commandNames], [], "the new identity starts empty");
    assert.equal(f.menuHidden(), true);
  } finally { f.handle.detach(); }
});

test("a late response for the previous child never renders after the selection switches", async () => {
  const f = fixture({ hold: true });
  try {
    f.type("/");
    await f.settle();
    f.releaseHeld();
    await f.settle();
    assert.deepEqual(f.menu(), ["create_plan", "review", "research_codebase"]);
    // A refresh is in flight when the composer's selection switches children.
    const pending = f.handle.refresh();
    await f.settle();
    f.identity.childId = "child-2";
    f.replaceRows([{ name: "next", description: "Next child", hint: "" }], "session-b", 1);
    f.releaseHeld();
    await f.settle();
    await pending;
    assert.deepEqual(f.menu(), [], "the late previous-child response renders nothing");
    assert.equal(f.menuHidden(), true, "the invalidated menu stays closed");
    assert.deepEqual([...f.handle.state().commandNames], [], "the switch invalidates the old list synchronously");
    // The switched binding starts fresh and fetches only the new child's list.
    f.type("/n");
    assert.deepEqual(f.menu(), [], "the first render is checked against the fresh binding");
    await f.settle();
    f.releaseHeld();
    await f.settle();
    assert.deepEqual(f.menu(), ["next"]);
    assert.deepEqual(f.calls.filter(c => c.action === "sessionSlashCommands").map(c => c.params.childId),
      ["child-1", "child-1", "child-2"]);
  } finally { f.handle.detach(); }
});

test("the menu stays closed for agents without the observed capability", async () => {
  const f = fixture({ agentKind: "claude-code" });
  try {
    f.type("/");
    await f.settle();
    assert.deepEqual(f.calls.filter(c => c.action === "sessionSlashCommands"), []);
    assert.equal(f.menuHidden(), true);
  } finally { f.handle.detach(); }
});

test("host errors and malformed catalogs never fabricate menu rows", async () => {
  const failing = fixture({ hostError: true });
  try {
    failing.type("/");
    await failing.settle();
    assert.deepEqual(failing.menu(), []);
    assert.equal(failing.menuHidden(), true);
  } finally { failing.handle.detach(); }
  const malformed = fixture({ malformed: true });
  try {
    malformed.type("/");
    await malformed.settle();
    assert.deepEqual(malformed.menu(), []);
    assert.equal(malformed.menuHidden(), true);
  } finally { malformed.handle.detach(); }
});

test("commands without a confirmed session binding are never shown", async () => {
  const f = fixture({ sessionId: null });
  try {
    f.type("/");
    await f.settle();
    assert.deepEqual(f.menu(), []);
    assert.equal(f.menuHidden(), true);
    assert.equal(f.handle.state().sessionId, null);
  } finally { f.handle.detach(); }
});

test("a menu opened before the command announcement picks up the publication on reopen", async () => {
  // The host answers revision zero from its bind-time cache when the menu
  // opens before the first `available_commands_update`. That answer is never
  // cached as a publication, so the reopen after the publication refreshes
  // and the same mounted composer surfaces the announced commands.
  const f = fixture({ rows: [], revision: 0, sessionId: "session-a" });
  try {
    f.type("/");
    await f.settle();
    assert.deepEqual(f.menu(), []);
    assert.equal(f.menuHidden(), true);
    assert.equal(f.handle.state().revision, -1, "revision zero is never cached as a publication");
    assert.deepEqual(f.timers(), [], "the empty menu never polls for commands");
    f.replaceRows(HOST_COMMANDS, undefined, 1);
    f.type("");
    f.type("/");
    await f.settle();
    assert.deepEqual(f.menu(), ["create_plan", "review", "research_codebase"]);
    assert.equal(f.handle.state().revision, 1, "the valid host revision publication is cached");
    assert.deepEqual(f.calls.filter(c => c.action === "sessionSlashCommands").map(c => c.params.childId),
      ["child-1", "child-1"], "the reopen refreshes exactly once");
  } finally { f.handle.detach(); }
});

test("a removal publication replaces the rows for the same mounted composer", async () => {
  const f = fixture();
  try {
    f.type("/");
    await f.settle();
    assert.deepEqual(f.menu(), ["create_plan", "review", "research_codebase"]);
    f.replaceRows([{ name: "create_plan", description: "Draft a plan", hint: "Describe the goal" }],
      undefined, 2);
    f.type("");
    f.type("/");
    await f.settle();
    assert.deepEqual(f.menu(), ["create_plan"], "the removed commands are gone without remounting");
    assert.equal(f.handle.state().commandNames.includes("review"), false);
    assert.deepEqual(f.calls.filter(c => c.action === "sessionSlashCommands").map(c => c.params.childId),
      ["child-1", "child-1"], "the reopen refreshes exactly once");
  } finally { f.handle.detach(); }
});

test("a valid host revision publication refreshes the menu without a reopen", async () => {
  const f = fixture({ rows: [], revision: 0 });
  try {
    f.type("/");
    await f.settle();
    assert.deepEqual(f.menu(), []);
    f.replaceRows(HOST_COMMANDS, undefined, 1);
    await f.handle.refresh();
    await f.settle();
    assert.deepEqual(f.menu(), ["create_plan", "review", "research_codebase"]);
    assert.equal(f.handle.state().revision, 1);
    assert.deepEqual(f.timers(), [], "publication refreshes never fall back to polling");
  } finally { f.handle.detach(); }
});
