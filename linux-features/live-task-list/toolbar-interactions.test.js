"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { taskListToolbarFactory } = require("./toolbar.js");
const { patchOpenAction } = require("./workbench-patch.js");

function fixture({ releaseThrows = false, workbench = null } = {}) {
  const document = { activeElement: null, modal: null, overlays: [] };
  class Element {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = {};
      this.open = false;
      this.parent = null;
      this.isConnected = false;
    }
    setAttribute(name, value) { this.attributes.set(name, value); if (name === "open") this.open = true; }
    append(...nodes) { for (const node of nodes) this.appendChild(node); }
    appendChild(node) { node.parent = this; node.isConnected = this.isConnected; this.children.push(node); return node; }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    fire(name, event = {}) { this.listeners.get(name)?.(event); }
    contains(node) { return node === this || this.children.some(child => child.contains(node)); }
    focus() { document.activeElement = this; }
    show() { this.open = true; this.shownNonModal = true; }
    showModal() { throw new Error("The task panel must not be modal"); }
    close() { this.open = false; this.fire("close"); }
    remove() { this.isConnected = false; if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
    getBoundingClientRect() { return { left: 100, top: 80, width: 300, height: 300 }; }
    setPointerCapture(pointerId) { this.capturedPointerId = pointerId; }
    releasePointerCapture() { this.capturedPointerId = undefined; }
  }
  document.createElement = tag => new Element(tag);
  document.body = new Element("body"); document.body.isConnected = true;
  document.querySelector = () => document.modal;
  document.querySelectorAll = () => document.overlays;
  const listeners = new Map();
  const window = {
    innerWidth: 1000, innerHeight: 800,
    addEventListener: (name, callback) => listeners.set(name, callback),
    removeEventListener: (name, callback) => { if (listeners.get(name) === callback) listeners.delete(name); },
  };
  let releases = 0;
  const timers = [];
  const renders = [];
  const leases = [];
  const sharedStorage = new Map();
  const context = {
    document, window,
    codexLinuxLiveTaskListGetViewMod: () => ({ taskListViewFactory: () => (mount, props) => { renders.push(props); } }),
    setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
    localStorage: { getItem: key => sharedStorage.get(key) ?? null, setItem: (key, value) => sharedStorage.set(key, String(value)),
      removeItem: key => sharedStorage.delete(key) },
    crypto: { randomUUID: () => "nonce-1" },
    __codexLinuxLiveTaskListWorkbenchRouteV1: workbench !== null,
    __codexLinuxLiveTaskListWorkbenchServicesV1: { appServices: { appActions: workbench ?? {} } },
    codexLinuxLiveTaskListAcquireController: () => {
      const lease = {
        uiState: { groups: {} }, controller: { getState: () => ({ status: "ready", items: [] }), refresh: () => {} },
        release: () => { releases++; if (releaseThrows) throw new Error("cleanup failed"); },
      };
      leases.push(lease);
      return lease;
    },
  };
  const toolbar = vm.runInNewContext(`(${taskListToolbarFactory.toString()})()`, context);
  const origin = new Element("button"); origin.isConnected = true;
  const event = extra => ({ prevented: false, stopped: false, immediate: false,
    preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; },
    stopImmediatePropagation() { this.immediate = true; }, ...extra });
  return { toolbar, document, window, listeners, origin, event, timers, context, sharedStorage, renders, leases, get releases() { return releases; } };
}

function descendant(node, attribute, value) {
  if (node.attributes?.get(attribute) === value) return node;
  for (const child of node.children || []) { const match = descendant(child, attribute, value); if (match) return match; }
  return null;
}

test("task panel closes immediately even when subscription cleanup fails", () => {
  const f = fixture({ releaseThrows: true });
  assert.equal(f.toolbar.openPanel("example-chat", f.origin), true);
  const panel = f.document.body.children[0];
  assert.equal(panel.shownNonModal, true);
  // Native resize stays off; the bottom-corner handles resize the panel.
  assert.match(panel.style.cssText, /resize:none/);
  const close = descendant(panel, "aria-label", "Close task list");
  close.fire("click", f.event());
  assert.equal(f.document.body.children.length, 0);
  assert.equal(f.releases, 1);
  assert.equal(f.listeners.has("keydown"), false);
  assert.equal(f.document.activeElement, f.origin);
});

test("Escape dismisses the panel without cancelling the chat or stealing composer focus", () => {
  const f = fixture();
  f.toolbar.openPanel("example-chat", f.origin);
  const composer = f.document.createElement("textarea"); composer.isConnected = true; composer.focus();
  const key = f.event({ key: "Escape" });
  f.listeners.get("keydown")(key);
  assert.equal(key.prevented, true);
  assert.equal(key.immediate, false, "the panel must not block other Escape listeners");
  assert.equal(f.document.body.children.length, 0);
  assert.equal(f.document.activeElement, composer);
  assert.equal(f.releases, 1);
});

test("a different modal keeps its own Escape handling", () => {
  const f = fixture(); f.toolbar.openPanel("example-chat", f.origin);
  f.document.modal = f.document.createElement("dialog");
  const key = f.event({ key: "Escape" }); f.listeners.get("keydown")(key);
  assert.equal(key.prevented, false);
  assert.equal(f.document.body.children.length, 1);
  f.toolbar.closePanel();
});

test("the task panel can be dragged within the viewport", () => {
  const f = fixture(); f.toolbar.openPanel("example-chat", f.origin);
  const panel = f.document.body.children[0];
  const handle = descendant(panel, "data-codex-task-list-drag-handle", "");
  handle.fire("pointerdown", f.event({ button: 0, target: handle, clientX: 120, clientY: 100, pointerId: 1 }));
  handle.fire("pointermove", f.event({ clientX: 170, clientY: 135, pointerId: 1 }));
  assert.equal(panel.style.left, "150px");
  assert.equal(panel.style.top, "115px");
  f.toolbar.closePanel();
});

test("shrinking the viewport pulls a dragged panel back on screen and releases its resize listener", () => {
  const f = fixture(); f.toolbar.openPanel("example-chat", f.origin);
  const panel = f.document.body.children[0];
  const header = descendant(panel, "data-codex-task-list-drag-handle", "");
  header.fire("pointerdown", f.event({ button: 0, target: header, clientX: 120, clientY: 100, pointerId: 1 }));
  f.listeners.get("pointermove")(f.event({ clientX: 700, clientY: 470, pointerId: 1 }));
  panel.getBoundingClientRect = () => ({
    left: Number.parseFloat(panel.style.left), top: Number.parseFloat(panel.style.top), width: 320, height: 260,
  });
  f.window.innerWidth = 520;
  f.window.innerHeight = 420;
  f.listeners.get("resize")();
  assert.equal(panel.style.left, "200px");
  assert.equal(panel.style.top, "160px");
  assert.equal(panel.style.right, "auto");
  assert.equal(header.capturedPointerId, undefined, "the gesture baseline is retired after resize");
  assert.equal(f.listeners.has("pointermove"), false);
  f.toolbar.closePanel();
  assert.equal(f.listeners.has("resize"), false);
});

test("an open menu above the panel keeps Escape, and the next Escape closes the panel", () => {
  const f = fixture(); f.toolbar.openPanel("example-chat", f.origin);
  const menu = f.document.createElement("div"); menu.setAttribute("role", "menu");
  f.document.overlays.push(menu);
  const menuKey = f.event({ key: "Escape" }); f.listeners.get("keydown")(menuKey);
  assert.equal(menuKey.prevented, false);
  assert.equal(menuKey.stopped, false);
  assert.equal(f.document.body.children.length, 1);
  assert.equal(f.releases, 0);
  f.document.overlays.length = 0;
  const panelKey = f.event({ key: "Escape" }); f.listeners.get("keydown")(panelKey);
  assert.equal(panelKey.prevented, true);
  assert.equal(f.document.body.children.length, 0);
  assert.equal(f.releases, 1);
});

test("a panel removed by its host detaches its Escape listener", () => {
  const f = fixture(); f.toolbar.openPanel("example-chat", f.origin);
  f.document.body.children[0].remove();
  f.listeners.get("keydown")(f.event({ key: "x" }));
  assert.equal(f.listeners.has("keydown"), false);
  assert.equal(f.releases, 1);
});

test("the Tasks trigger reports whether its panel is expanded", () => {
  const f = fixture();
  f.toolbar.openPanel("example-chat", f.origin);
  assert.equal(f.origin.attributes.get("aria-expanded"), "true");
  f.toolbar.closePanel();
  assert.equal(f.origin.attributes.get("aria-expanded"), "false");
});

function byText(node, text) {
  if (node.textContent === text) return node;
  for (const child of node.children || []) { const match = byText(child, text); if (match) return match; }
  return null;
}

test("a queued Workbench open that the primary window consumes closes the panel", async () => {
  const f = fixture({ workbench: { runInPrimaryWindow: async () => ({ status: "queued" }) } });
  f.toolbar.openPanel("example-chat", f.origin);
  const panel = f.document.body.children[0];
  const workbench = byText(panel, "Open in Workbench");
  workbench.fire("click", f.event());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workbench.disabled, true);
  assert.equal(f.timers.length, 1);
  // The primary window deletes its request only after it has opened the tab.
  f.context.__codexLinuxLiveTaskListWorkbenchRequestsV1.delete(":codex-live-tasks:nonce-1");
  f.timers[0].callback();
  assert.equal(f.document.body.children.length, 0);
  assert.equal(f.releases, 1);
});

test("a queued Workbench open that is never consumed reports failure and re-enables the button", async () => {
  const f = fixture({ workbench: { runInPrimaryWindow: async () => ({ status: "queued" }) } });
  f.toolbar.openPanel("example-chat", f.origin);
  const panel = f.document.body.children[0];
  const workbench = byText(panel, "Open in Workbench");
  workbench.fire("click", f.event());
  await new Promise(resolve => setImmediate(resolve));
  f.timers[0].callback();
  assert.equal(workbench.disabled, false);
  assert.equal(f.document.body.children.length, 1);
  assert.notEqual(byText(panel, "Tasks could not open in Workbench. Please try again."), null);
  f.toolbar.closePanel();
});

test("the panel status line stays readable on the light system canvas", () => {
  const f = fixture(); f.toolbar.openPanel("example-chat", f.origin);
  const status = descendant(f.document.body.children[0], "role", "status");
  assert.match(status.style.cssText, /color:light-dark\(#9a5b00,#ffc46b\)/);
  f.toolbar.closePanel();
});

test("opening the panel keeps the composer's focus", () => {
  const f = fixture();
  const composer = f.document.createElement("textarea"); composer.isConnected = true; composer.focus();
  f.toolbar.openPanel("example-chat", f.origin);
  assert.equal(f.document.activeElement, composer);
  f.toolbar.closePanel();
  assert.equal(f.document.activeElement, composer);
});

test("a successful Workbench open leaves focus where the user put it", async () => {
  const f = fixture({ workbench: { runInPrimaryWindow: async () => ({ status: "opened" }) } });
  f.toolbar.openPanel("example-chat", f.origin);
  const workbench = byText(f.document.body.children[0], "Open in Workbench");
  workbench.focus();
  workbench.fire("click", f.event());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.document.body.children.length, 0);
  assert.notEqual(f.document.activeElement, f.origin);
  assert.equal(f.releases, 1);
});

test("a queued secondary-window open completes when the primary window marks it done", async () => {
  const f = fixture({ workbench: { runInPrimaryWindow: async () => ({ status: "queued" }) } });
  f.toolbar.openPanel("example-chat", f.origin);
  const workbench = byText(f.document.body.children[0], "Open in Workbench");
  workbench.fire("click", f.event());
  await new Promise(resolve => setImmediate(resolve));
  const requestKey = "__codexLinuxLiveTaskListWorkbenchSharedRequestV1:" + ":codex-live-tasks:nonce-1";
  const doneKey = "__codexLinuxLiveTaskListWorkbenchDoneV1:" + ":codex-live-tasks:nonce-1";
  // The request is shared, so the primary window can read it and report completion.
  assert.equal(f.sharedStorage.has(requestKey), true);
  f.sharedStorage.set(doneKey, "1");
  f.timers[0].callback();
  assert.equal(f.document.body.children.length, 0);
  assert.equal(f.sharedStorage.has(requestKey), false);
  assert.equal(f.sharedStorage.has(doneKey), false);
  assert.equal(f.releases, 1);
});

test("the toolbar and the primary window use the same shared Workbench keys", () => {
  const toolbarSource = fs.readFileSync(path.join(__dirname, "toolbar.js"), "utf8");
  const primarySource = fs.readFileSync(path.join(__dirname, "workbench-patch.js"), "utf8");
  for (const key of ["__codexLinuxLiveTaskListWorkbenchSharedRequestV1:", "__codexLinuxLiveTaskListWorkbenchDoneV1:"]) {
    assert.ok(toolbarSource.includes(`"${key}"`), `toolbar uses ${key}`);
    assert.ok(primarySource.includes(`"${key}"`), `primary window uses ${key}`);
  }
});

test("the task panel keeps its own scroll position, apart from the chat cards", () => {
  const f = fixture();
  f.toolbar.openPanel("example-chat", f.origin);
  const panelState = f.renders.at(-1).uiState;
  assert.notEqual(panelState, f.leases[0].uiState);
  // The list's scroll listener writes into the state it was given, not the chat's.
  panelState.scrollTop = 240;
  assert.equal(f.leases[0].uiState.scrollTop, undefined);
  f.toolbar.closePanel();
});

test("dismissing and reopening the task panel keeps its groups and scroll position", () => {
  const f = fixture();
  f.toolbar.openPanel("example-chat", f.origin);
  f.leases[0].uiState.groups.completed = false;
  f.renders.at(-1).uiState.scrollTop = 240;
  f.toolbar.closePanel();
  f.toolbar.openPanel("example-chat", f.origin);
  assert.equal(f.leases.length, 2);
  assert.equal(f.leases[1].uiState.groups.completed, false);
  assert.equal(f.renders.at(-1).uiState.scrollTop, 240);
  f.toolbar.closePanel();
});

// Two realms share one localStorage: the toolbar runs in the secondary window's context and the
// patched open action runs in the primary window's context, as in the app.
const openActionBody = '{exports.runWindowsTabsOpen=({runWindowsTabsOpen:function run(t,ctx){let {target:q}=t,scope=ctx.scope,chosen=t.threadId;let visible=chosen??ctx.sourceThreadId??fallback;let executor=ctx.sourceExecutorTarget;if("file"===q.type&&null!=executor){return "file"}return "ordinary"}}).runWindowsTabsOpen}';
function storageOver(map) {
  return { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, String(value)), removeItem: key => map.delete(key) };
}
function primaryWindow(storage) {
  const entries = new Map();
  const scope = { value: { routeKind: "local-thread", conversationId: "example-chat" }, get: (atom, id) => entries.get(id) };
  const tabs = { right: { tabById$: {} }, open(owner, type, options) { entries.set(options.id, { type, props: options.props }); } };
  const mod = { params: ["m", "exports", "req"], body: openActionBody };
  const source = patchOpenAction(mod, { id: "tabs", open: "open", right: "right" });
  const realm = vm.createContext({ localStorage: storage, __codexLinuxLiveTaskListWorkbenchRequestsV1: new Map(),
    __codexLinuxLiveTaskListWorkbenchComponentV1: function Tasks() {} });
  const exports = {};
  vm.runInContext("(function (m, exports, req) {" + source.slice(1, -1) + "\n})", realm)({}, exports, id => {
    assert.equal(id, "tabs");
    return tabs;
  });
  return { entries, scope, run: action => exports.runWindowsTabsOpen(action, { scope, sourceThreadId: action.sourceThreadId }) };
}

test("a secondary window's Workbench open is run by the primary window and closes the panel", async () => {
  let primary = null;
  const f = fixture({ workbench: { runInPrimaryWindow: async payload => primary.run(payload.action) } });
  primary = primaryWindow(storageOver(f.sharedStorage));
  f.toolbar.openPanel("example-chat", f.origin);
  const workbench = byText(f.document.body.children[0], "Open in Workbench");
  workbench.fire("click", f.event());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(primary.entries.size, 1, "the primary window opened the Tasks tab");
  assert.equal(f.document.body.children.length, 0, "the secondary panel closes on the primary's result");
  assert.equal(f.sharedStorage.size, 0, "the handoff leaves no shared records");
  assert.equal(f.releases, 1);
});

test("a queued secondary-window open completes when the primary window runs it later", async () => {
  const queued = [];
  let primary = null;
  const f = fixture({ workbench: { runInPrimaryWindow: async payload => { queued.push(payload.action); return { status: "queued" }; } } });
  primary = primaryWindow(storageOver(f.sharedStorage));
  f.toolbar.openPanel("example-chat", f.origin);
  const workbench = byText(f.document.body.children[0], "Open in Workbench");
  workbench.fire("click", f.event());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.document.body.children.length, 1, "the panel waits while the open is queued");
  assert.equal(primary.run(queued[0]).status, "opened");
  f.timers[0].callback();
  assert.equal(f.document.body.children.length, 0, "the queued open completes when the primary window ran it");
  assert.equal(f.sharedStorage.size, 0);
});

test("closing the floating panel cancels a Workbench handoff and revokes local and shared requests before delayed primary consumption", async () => {
  for (const dismiss of ["close-button", "escape", "close-panel", "inflight-dispose"]) {
    let primary = null;
    const queued = [];
    let resolveInFlight = null;
    const f = fixture({
      workbench: {
        runInPrimaryWindow: async payload => {
          queued.push(payload.action);
          if (dismiss === "inflight-dispose") {
            return await new Promise(resolve => { resolveInFlight = resolve; });
          }
          return { status: "queued" };
        },
      },
    });
    primary = primaryWindow(storageOver(f.sharedStorage));
    f.toolbar.openPanel("example-chat", f.origin);
    const panel = f.document.body.children[0];
    const workbench = byText(panel, "Open in Workbench");
    workbench.fire("click", f.event());
    await new Promise(resolve => setImmediate(resolve));

    const localRequests = f.context.__codexLinuxLiveTaskListWorkbenchRequestsV1;
    assert.equal(queued.length, 1, `${dismiss}: handoff started`);
    assert.equal(localRequests.size, 1, `${dismiss}: local request registered before close`);
    assert.equal(f.sharedStorage.size, 1, `${dismiss}: shared request stored before close`);

    if (dismiss === "close-button") {
      byText(panel, "Close").fire("click", f.event());
    } else if (dismiss === "escape") {
      f.listeners.get("keydown")(f.event({ key: "Escape" }));
    } else {
      f.toolbar.closePanel();
    }

    assert.equal(f.document.body.children.length, 0, `${dismiss}: floating panel is disposed`);
    assert.equal(f.releases, 1, `${dismiss}: controller lease released`);
    assert.equal(localRequests.size, 0, `${dismiss}: local handoff request revoked immediately`);
    assert.equal(f.sharedStorage.size, 0, `${dismiss}: shared handoff request revoked immediately`);

    assert.throws(
      () => primary.run(queued[0]),
      /Tasks workbench request is unavailable/,
      `${dismiss}: delayed primary window must not consume revoked handoff`,
    );
    assert.equal(primary.entries.size, 0, `${dismiss}: revoked handoff must not open Workbench tab`);

    if (dismiss === "inflight-dispose") {
      resolveInFlight({ status: "opened" });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.document.body.children.length, 0);
      assert.equal(f.releases, 1);
      assert.equal(localRequests.size, 0);
      assert.equal(f.sharedStorage.size, 0);
    }
  }
});

test("Escape dismisses the panel when higher layers are hidden or inert", () => {
  const f = fixture();
  f.toolbar.openPanel("example-chat", f.origin);
  const hiddenDialog = f.document.createElement("div");
  hiddenDialog.setAttribute("role", "dialog");
  hiddenDialog.hidden = true;
  f.document.overlays.push(hiddenDialog);

  const key = f.event({ key: "Escape" });
  f.listeners.get("keydown")(key);
  assert.equal(key.prevented, true);
  assert.equal(f.document.body.children.length, 0, "hidden dialog does not block Escape dismissal");
  assert.equal(f.releases, 1);
});

test("Escape dismisses the panel when higher layer has aria-hidden true", () => {
  const f = fixture();
  f.toolbar.openPanel("example-chat", f.origin);
  const inertMenu = f.document.createElement("div");
  inertMenu.setAttribute("role", "menu");
  inertMenu.setAttribute("aria-hidden", "true");
  f.document.overlays.push(inertMenu);

  const key = f.event({ key: "Escape" });
  f.listeners.get("keydown")(key);
  assert.equal(key.prevented, true);
  assert.equal(f.document.body.children.length, 0, "aria-hidden layer does not block Escape dismissal");
});

test("a hanging Workbench open promise re-enables the button after timeout", async () => {
  const f = fixture({ workbench: { runInPrimaryWindow: () => new Promise(() => {}) } });
  f.toolbar.openPanel("example-chat", f.origin);
  const workbench = byText(f.document.body.children[0], "Open in Workbench");
  workbench.fire("click", f.event());
  assert.equal(workbench.disabled, true);
  const timeoutTimer = f.timers.find(t => t.delay === 30000);
  assert.ok(timeoutTimer, "30s timeout is armed immediately");
  timeoutTimer.callback();
  assert.equal(workbench.disabled, false, "button re-enabled after timeout without waiting for hanging promise");
});

test("a secondary-window Workbench open completes immediately via storage event", async () => {
  const f = fixture({ workbench: { runInPrimaryWindow: async () => ({ status: "queued" }) } });
  f.toolbar.openPanel("example-chat", f.origin);
  const workbench = byText(f.document.body.children[0], "Open in Workbench");
  workbench.fire("click", f.event());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.document.body.children.length, 1);

  const sharedKey = [...f.sharedStorage.keys()][0];
  const path = sharedKey.replace("__codexLinuxLiveTaskListWorkbenchSharedRequestV1:", "");
  const doneKey = "__codexLinuxLiveTaskListWorkbenchDoneV1:" + path;
  f.sharedStorage.set(doneKey, "1");
  const storageListener = f.listeners.get("storage");
  assert.ok(storageListener, "storage listener is attached");
  storageListener({ key: doneKey, newValue: "1" });
  assert.equal(f.document.body.children.length, 0, "panel closed on storage event");
  assert.equal(f.sharedStorage.has(doneKey), false, "forgetHandoff cleaned up done key");
});

test("a panel removed by its host retains its panel state and groups", () => {
  const f = fixture();
  f.toolbar.openPanel("example-chat", f.origin);
  f.document.body.children[0].remove();
  f.listeners.get("keydown")(f.event({ key: "x" }));
  assert.equal(f.listeners.has("keydown"), false);
  assert.equal(f.releases, 1);
  f.toolbar.openPanel("example-chat", f.origin);
  assert.ok(f.document.body.children.length > 0);
  f.toolbar.closePanel();
});

test('both bottom corners resize the floating task panel', () => {
  for (const side of ['left', 'right']) {
    const f = fixture();
    f.toolbar.openPanel('synthetic-thread', f.origin);
    const panel = descendant(f.document.body, 'data-codex-task-list-panel', '');
    const handle = descendant(panel, 'data-codex-task-list-resize', side);
    assert.ok(handle);
    const startX = side === 'left' ? 100 : 400;
    handle.fire('pointerdown', f.event({ button: 0, target: handle, currentTarget: handle,
      clientX: startX, clientY: 380, pointerId: 7 }));
    handle.fire('pointermove', f.event({ target: handle, currentTarget: handle,
      clientX: startX + (side === 'left' ? -100 : 100), clientY: 430, pointerId: 7 }));
    assert.ok(parseFloat(panel.style.width) > 300);
    assert.ok(parseFloat(panel.style.height) > 300);
    if (side === 'left') assert.ok(parseFloat(panel.style.left) < 100);
    handle.fire('pointerup', f.event({ target: handle, currentTarget: handle, pointerId: 7 }));
    f.toolbar.closePanel();
  }
});

test("an element blur during a drag keeps the panel moving until the window itself blurs", () => {
  const f = fixture(); f.toolbar.openPanel("example-chat", f.origin);
  const panel = f.document.body.children[0];
  const handle = descendant(panel, "data-codex-task-list-drag-handle", "");
  handle.fire("pointerdown", f.event({ button: 0, target: handle, clientX: 120, clientY: 100, pointerId: 1 }));
  // Moving focus off the chat's toggle or composer blurs that element; the blur reaches window capture listeners.
  f.listeners.get("blur")(f.event({ target: f.document.body }));
  f.listeners.get("pointermove")(f.event({ clientX: 170, clientY: 135, pointerId: 1 }));
  assert.equal(panel.style.left, "150px");
  assert.equal(panel.style.top, "115px");
  f.listeners.get("blur")(f.event({ target: f.window }));
  f.listeners.get("pointermove")?.(f.event({ clientX: 220, clientY: 160, pointerId: 1 }));
  assert.equal(panel.style.left, "150px");
  f.toolbar.closePanel();
});

test("Open in Workbench moves the primary window to this chat, then opens the tab once its route lands", async () => {
  const actions = [];
  let opens = 0;
  const gate = "Thread example-chat is not visible in the targeted main window (showing other-chat)";
  const workbench = {
    runInPrimaryWindow: async ({ action }) => {
      actions.push(action.type);
      if (action.type === "windows.show_thread") return undefined;
      opens += 1;
      if (opens < 3) throw new Error(gate);
      return { status: "opened" };
    },
  };
  const f = fixture({ workbench });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  f.toolbar.openPanel("example-chat", f.origin);
  const panel = f.document.body.children[0];
  byText(panel, "Open in Workbench").fire("click", f.event());
  await settle();
  assert.deepEqual(actions, ["windows.tabs.open", "windows.show_thread"]);
  f.timers[1].callback();
  await settle();
  assert.deepEqual(actions, ["windows.tabs.open", "windows.show_thread", "windows.tabs.open"]);
  f.timers[2].callback();
  await settle();
  assert.deepEqual(actions, ["windows.tabs.open", "windows.show_thread", "windows.tabs.open", "windows.tabs.open"]);
  assert.equal(f.document.body.children.length, 0);
  assert.equal(f.releases, 1);
});

test("Open in Workbench does not navigate the primary window for other failures", async () => {
  const actions = [];
  const workbench = {
    runInPrimaryWindow: async ({ action }) => {
      actions.push(action.type);
      throw new Error("Panels are unavailable in archived previews");
    },
  };
  const f = fixture({ workbench });
  f.toolbar.openPanel("example-chat", f.origin);
  const panel = f.document.body.children[0];
  const button = byText(panel, "Open in Workbench");
  button.fire("click", f.event());
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(actions, ["windows.tabs.open"]);
  assert.equal(f.timers.length, 1);
  assert.equal(button.disabled, false);
  assert.notEqual(byText(panel, "Tasks could not open in Workbench. Please try again."), null);
  f.toolbar.closePanel();
});

test("a drag started from a header child still moves the panel", () => {
  const f = fixture(); f.toolbar.openPanel("example-chat", f.origin);
  const panel = f.document.body.children[0];
  const handle = descendant(panel, "data-codex-task-list-drag-handle", "");
  // Production pointerdown targets the heading child and bubbles to the header:
  // target is the child, currentTarget is the header that owns the listener.
  const child = handle.children[0];
  handle.fire("pointerdown", f.event({ button: 0, target: child, currentTarget: handle,
    clientX: 120, clientY: 100, pointerId: 1 }));
  assert.equal(handle.capturedPointerId, 1, "capture is set on the header handle, not the bubbled target");
  f.listeners.get("pointermove")(f.event({ clientX: 170, clientY: 135, pointerId: 1 }));
  assert.equal(panel.style.left, "150px");
  assert.equal(panel.style.top, "115px");
  f.toolbar.closePanel();
});

test("a pointer without a reported button still starts a drag", () => {
  const f = fixture(); f.toolbar.openPanel("example-chat", f.origin);
  const panel = f.document.body.children[0];
  const handle = descendant(panel, "data-codex-task-list-drag-handle", "");
  // Some hosts dispatch pointer events with button omitted; that is primary.
  handle.fire("pointerdown", f.event({ target: handle, clientX: 120, clientY: 100, pointerId: 1 }));
  assert.equal(handle.capturedPointerId, 1);
  f.listeners.get("pointermove")(f.event({ clientX: 170, clientY: 135, pointerId: 1 }));
  assert.equal(panel.style.left, "150px");
  assert.equal(panel.style.top, "115px");
  f.toolbar.closePanel();
});

test("Open in Workbench falls back to ACP when Tasks has no callable action", async () => {
  // Installed bundles capture the same app service for both features. When the
  // task-list capture is not uniquely identified, the ACP capture must still serve.
  const workbench = { runInPrimaryWindow: async () => ({ status: "opened" }) };
  const f = fixture({ workbench });
  f.context.__codexLinuxLiveTaskListWorkbenchServicesV1 = { appServices: { appActions: {} } };
  f.context.__codexLinuxAcpWorkbenchServices = { appServices: { appActions: workbench } };
  f.toolbar.openPanel("example-chat", f.origin);
  const panel = f.document.body.children[0];
  byText(panel, "Open in Workbench").fire("click", f.event());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.document.body.children.length, 0, "the ACP fallback opens the tab");
  assert.equal(byText(panel, "Tasks could not open in Workbench. Try again when the chat is ready."), null,
    "the ACP fallback must not report the service-missing error");
});

test("the Workbench open action accepts const/var thread bindings", () => {
  for (const keyword of ["const", "var"]) {
    const body = `{exports.runWindowsTabsOpen=({runWindowsTabsOpen:function run(t,ctx){let {target:q}=t,scope=ctx.scope,chosen=t.threadId;${keyword} visible=chosen??ctx.sourceThreadId??fallback;let executor=ctx.sourceExecutorTarget;if("file"===q.type&&null!=executor){return "file"}return "ordinary"}}).runWindowsTabsOpen}`;
    const source = patchOpenAction({ params: ["m", "exports", "req"], body }, { id: "tabs", open: "open", right: "right" });
    assert.ok(source, `${keyword} thread binding patches`);
  }
});

test("Open in Workbench retries while primary workbench component mounts, ignores disabled clicks, and stops on manual close", async () => {
  const actions = [];
  let opens = 0;
  const workbench = {
    runInPrimaryWindow: async ({ action }) => {
      actions.push(action.type);
      if (action.type === "windows.show_thread") return undefined;
      opens += 1;
      if (opens === 1) throw new Error("Thread example-chat is not visible in the targeted main window");
      if (opens === 2) throw new Error("Tasks workbench component is not ready.");
      return { status: "existing" };
    },
  };
  const f = fixture({ workbench });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  f.toolbar.openPanel("example-chat", f.origin);
  const panel = f.document.body.children[0];
  const button = byText(panel, "Open in Workbench");
  button.fire("click", f.event());
  button.fire("click", f.event()); // ignored while disabled
  await settle();
  assert.deepEqual(actions, ["windows.tabs.open", "windows.show_thread"]);
  f.timers[1].callback();
  await settle();
  assert.deepEqual(actions, ["windows.tabs.open", "windows.show_thread", "windows.tabs.open"]);
  f.timers[2].callback();
  await settle();
  assert.deepEqual(actions, ["windows.tabs.open", "windows.show_thread", "windows.tabs.open", "windows.tabs.open"]);
  assert.equal(f.document.body.children.length, 0);
  assert.equal(f.releases, 1);

  // Closing the panel while a Workbench request is pending stops cleanly without mutating state later.
  let resolveSlow;
  const f2 = fixture({ workbench: { runInPrimaryWindow: () => new Promise(r => { resolveSlow = r; }) } });
  f2.toolbar.openPanel("example-chat", f2.origin);
  const button2 = byText(f2.document.body.children[0], "Open in Workbench");
  button2.fire("click", f2.event());
  f2.toolbar.closePanel();
  assert.equal(f2.document.body.children.length, 0);
  resolveSlow({ status: "opened" });
  await settle();
  assert.equal(f2.releases, 1);
});

// Realistic DOM + CSS layout + W3C capture/bubble + pointer-capture harness so drag,
// dual-corner resize, viewport limits, and cancellation run real renderer behavior.
function realisticDomFixture({ viewportWidth = 1280, viewportHeight = 900, workbench = null, items = [] } = {}) {
  const { buildTaskListViewModule } = require("./task-view.js");
  const viewMod = buildTaskListViewModule();
  function parseCss(text, map = new Map()) {
    for (const decl of String(text || "").split(";")) {
      const idx = decl.indexOf(":");
      if (idx <= 0) continue;
      const prop = decl.slice(0, idx).trim().toLowerCase();
      const val = decl.slice(idx + 1).trim();
      if (prop) map.set(prop, val);
    }
    return map;
  }
  function evalCssLen(expr, vw, vh) {
    if (expr == null || expr === "" || expr === "auto" || expr === "none") return null;
    const raw = String(expr).trim();
    if (/^-?\d+(?:\.\d+)?px$/i.test(raw)) return Number.parseFloat(raw);
    const replaced = raw
      .replace(/100vw/gi, `${vw}`)
      .replace(/100vh/gi, `${vh}`)
      .replace(/(\d+(?:\.\d+)?)px/gi, "$1")
      .replace(/\bcalc\(/gi, "(")
      .replace(/\bmin\(/gi, "Math.min(")
      .replace(/\bmax\(/gi, "Math.max(");
    if (/^[0-9+\-*/()., \tMathminax]+$/.test(replaced)) {
      try {
        const value = Function(`"use strict"; return (${replaced});`)();
        return Number.isFinite(value) ? value : null;
      } catch { return null; }
    }
    return null;
  }
  function makeStyle(el) {
    const map = new Map();
    const camelToKebab = s => s.replace(/[A-Z]/g, m => "-" + m.toLowerCase());
    return new Proxy(map, {
      get(target, prop) {
        if (prop === "cssText") {
          return [...target.entries()].map(([k, v]) => `${k}:${v}`).join(";");
        }
        if (prop === "setProperty") return (k, v) => target.set(String(k).toLowerCase(), String(v));
        if (prop === "getPropertyValue") return k => target.get(String(k).toLowerCase()) ?? "";
        if (typeof prop === "string") return target.get(camelToKebab(prop)) ?? "";
        return undefined;
      },
      set(target, prop, value) {
        if (prop === "cssText") {
          target.clear();
          parseCss(value, target);
          return true;
        }
        if (typeof prop === "string") target.set(camelToKebab(prop), String(value));
        return true;
      },
    });
  }
  function makeEventTarget(ownerWindow) {
    const listeners = new Map();
    return {
      _listeners: listeners,
      addEventListener(type, fn, opts) {
        const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
        let list = listeners.get(type);
        if (!list) { list = []; listeners.set(type, list); }
        if (!list.some(item => item.fn === fn && item.capture === capture)) list.push({ fn, capture });
      },
      removeEventListener(type, fn, opts) {
        const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
        const list = listeners.get(type);
        if (!list) return;
        const next = list.filter(item => !(item.fn === fn && item.capture === capture));
        if (next.length) listeners.set(type, next); else listeners.delete(type);
      },
      _listenerCount(type) {
        let n = 0;
        if (type) return (listeners.get(type) || []).length;
        for (const list of listeners.values()) n += list.length;
        return n;
      },
      _ownerWindow: ownerWindow,
    };
  }
  const activeCaptures = new Map();
  const activePointers = new Set();
  const document = {
    activeElement: null,
    hidden: false,
    modal: null,
    overlays: [],
    ...makeEventTarget(null),
  };
  const window = {
    innerWidth: viewportWidth,
    innerHeight: viewportHeight,
    setTimeout, clearTimeout, setInterval, clearInterval,
    ...makeEventTarget(null),
  };
  document.defaultView = window;

  class RealElement {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.attributes = new Map();
      this.style = makeStyle(this);
      this.open = false;
      this.parentElement = null;
      this.isConnected = false;
      this.scrollTop = 0;
      this.ownerDocument = document;
      const et = makeEventTarget(window);
      this._listeners = et._listeners;
      this.addEventListener = et.addEventListener;
      this.removeEventListener = et.removeEventListener;
      this._listenerCount = et._listenerCount;
    }
    setAttribute(name, value) {
      const k = String(name), v = String(value);
      this.attributes.set(k, v);
      if (k === "open") this.open = true;
      if (k === "id") this.id = v;
    }
    getAttribute(name) { return this.attributes.get(String(name)) ?? null; }
    hasAttribute(name) { return this.attributes.has(String(name)); }
    append(...nodes) { for (const n of nodes) this.appendChild(typeof n === "string" ? document.createTextNode(n) : n); }
    appendChild(node) {
      node.parentElement = this;
      const syncConn = (el, conn) => { el.isConnected = conn; for (const c of el.children || []) syncConn(c, conn); };
      syncConn(node, this.isConnected);
      this.children.push(node);
      return node;
    }
    replaceChildren(...nodes) {
      for (const c of this.children) { c.parentElement = null; c.isConnected = false; }
      this.children = [];
      this.append(...nodes);
    }
    contains(node) { return node === this || this.children.some(c => typeof c.contains === "function" && c.contains(node)); }
    closest(selector) {
      const parts = selector.split(",").map(s => s.trim().toLowerCase());
      let cur = this;
      while (cur) {
        const tag = String(cur.tagName || "").toLowerCase();
        const role = cur.getAttribute?.("role")?.toLowerCase();
        for (const p of parts) {
          if (p === "[role='button']" || p === '[role="button"]') {
            if (role === "button") return cur;
          } else if (tag === p) {
            return cur;
          }
        }
        cur = cur.parentElement;
      }
      return null;
    }
    querySelector(selector) {
      const m = /^\[data-testid=["']([^"']+)["']\]$/.exec(selector);
      const cls = /^\.([A-Za-z0-9_-]+)$/.exec(selector);
      if (!m && !cls) return null;
      const walk = el => {
        if (m && el.getAttribute?.("data-testid") === m[1]) return el;
        if (cls && el.getAttribute?.("class") === cls[1]) return el;
        for (const c of el.children || []) { const hit = walk(c); if (hit) return hit; }
        return null;
      };
      for (const c of this.children) { const hit = walk(c); if (hit) return hit; }
      return null;
    }
    focus() { document.activeElement = this; }
    show() { this.open = true; }
    showModal() { throw new Error("The task panel must not be modal"); }
    close() { this.open = false; dispatch(this, "close", {}); }
    remove() {
      const syncConn = el => { el.isConnected = false; for (const c of el.children || []) syncConn(c); };
      syncConn(this);
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter(c => c !== this);
        this.parentElement = null;
      }
    }
    getBoundingClientRect() {
      const vw = window.innerWidth, vh = window.innerHeight;
      const minW = evalCssLen(this.style.minWidth, vw, vh) ?? 0;
      const maxW = evalCssLen(this.style.maxWidth, vw, vh) ?? Infinity;
      const minH = evalCssLen(this.style.minHeight, vw, vh) ?? 0;
      const maxH = evalCssLen(this.style.maxHeight, vw, vh) ?? Infinity;
      let width = evalCssLen(this.style.width, vw, vh) ?? 300;
      let height = evalCssLen(this.style.height, vw, vh) ?? 300;
      width = Math.max(minW, Math.min(maxW, width));
      height = Math.max(minH, Math.min(maxH, height));
      let left = evalCssLen(this.style.left, vw, vh);
      const right = evalCssLen(this.style.right, vw, vh);
      if (left === null) left = right !== null ? vw - right - width : 0;
      let top = evalCssLen(this.style.top, vw, vh);
      const bottom = evalCssLen(this.style.bottom, vw, vh);
      if (top === null) top = bottom !== null ? vh - bottom - height : 0;
      return { left, top, right: left + width, bottom: top + height, width, height };
    }
    setPointerCapture(id) {
      if (id === undefined || !activePointers.has(id)) throw new Error("InvalidPointerId");
      activeCaptures.set(id, this);
    }
    hasPointerCapture(id) { return activeCaptures.get(id) === this; }
    releasePointerCapture(id) {
      if (activeCaptures.get(id) === this) {
        activeCaptures.delete(id);
        dispatch(this, "lostpointercapture", { pointerId: id });
      }
    }
  }
  document.createElement = tag => new RealElement(tag);
  document.createElementNS = (_ns, tag) => new RealElement(tag);
  document.createTextNode = text => ({ nodeType: 3, textContent: String(text), children: [] });
  document.head = new RealElement("head"); document.head.isConnected = true;
  document.body = new RealElement("body"); document.body.isConnected = true;
  document.getElementById = id => {
    const walk = el => {
      if (el.id === id) return el;
      for (const c of el.children || []) { const hit = walk(c); if (hit) return hit; }
      return null;
    };
    return walk(document.head) || walk(document.body);
  };
  document.querySelector = () => document.modal;
  document.querySelectorAll = () => document.overlays;

  function dispatch(rawTarget, type, props = {}) {
    const isPointerType = type.startsWith("pointer") || type === "lostpointercapture";
    if (type === "pointerdown" && props.pointerId !== undefined) activePointers.add(props.pointerId);
    let target = rawTarget;
    if (isPointerType && props.pointerId !== undefined && activeCaptures.has(props.pointerId)) {
      const cap = activeCaptures.get(props.pointerId);
      if (cap?.isConnected) target = cap;
    }
    const ancestors = [];
    for (let cur = target; cur && cur !== document && cur !== window; cur = cur.parentElement) ancestors.unshift(cur);
    const path = target === window ? [window] : (target === document ? [window, document] : [window, document, ...ancestors]);
    const ev = {
      type, target, currentTarget: null, defaultPrevented: false,
      _stopped: false, _immediate: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this._stopped = true; },
      stopImmediatePropagation() { this._stopped = true; this._immediate = true; },
      ...props,
    };
    for (const node of path) {
      if (ev._stopped) break;
      ev.currentTarget = node;
      const list = [...(node._listeners?.get(type) || [])].filter(l => l.capture || node === target);
      for (const item of list) {
        if (node === target && !item.capture) continue;
        item.fn(ev);
        if (ev._immediate) break;
      }
    }
    for (let i = path.length - 1; i >= 0; i--) {
      if (ev._stopped) break;
      const node = path[i];
      ev.currentTarget = node;
      const list = [...(node._listeners?.get(type) || [])].filter(l => !l.capture);
      for (const item of list) {
        item.fn(ev);
        if (ev._immediate) break;
      }
    }
    if ((type === "pointerup" || type === "pointercancel") && props.pointerId !== undefined) {
      const cap = activeCaptures.get(props.pointerId);
      if (cap) cap.releasePointerCapture(props.pointerId);
      activePointers.delete(props.pointerId);
    }
    return ev;
  }

  const sharedStorage = new Map();
  let releases = 0;
  const context = {
    document, window,
    setTimeout, clearTimeout, setInterval, clearInterval,
    MutationObserver: class { observe() {} disconnect() {} },
    codexLinuxLiveTaskListGetViewMod: () => viewMod,
    localStorage: storageOver(sharedStorage),
    crypto: { randomUUID: () => "nonce-real-1" },
    __codexLinuxLiveTaskListWorkbenchRouteV1: workbench !== null,
    __codexLinuxLiveTaskListWorkbenchServicesV1: { appServices: { appActions: workbench ?? {} } },
    codexLinuxLiveTaskListAcquireController: (threadId, onState) => {
      onState({ status: "ready", revision: 1, complete: true, nextOffset: null, threadId, items });
      return {
        uiState: { threadId, groups: {}, scrollTop: 0 },
        controller: {
          getState: () => ({ status: "ready", revision: 1, complete: true, nextOffset: null, threadId, items }),
          refresh: () => {},
        },
        release: () => { releases += 1; },
      };
    },
  };
  const toolbar = vm.runInNewContext(`(${taskListToolbarFactory.toString()})()`, context);
  const origin = document.createElement("button");
  document.body.appendChild(origin);
  return { toolbar, document, window, origin, dispatch, activeCaptures, get releases() { return releases; } };
}

test("realistic DOM: title-bar drag moves panel from nested heading child, enforces bounds and Electron/overlay guards", () => {
  const f = realisticDomFixture({
    viewportWidth: 1280,
    viewportHeight: 900,
    items: [
      { id: "a".repeat(32), text: "First task", status: "in_progress" },
      { id: "b".repeat(32), text: "Done task", status: "completed" },
    ],
  });
  assert.equal(f.toolbar.openPanel("chat-real-1", f.origin), true);
  const panel = descendant(f.document.body, "data-codex-task-list-panel", "");
  const header = descendant(panel, "data-codex-task-list-drag-handle", "");
  const titleStrong = header.children[0].children[0];
  assert.equal(titleStrong.textContent, "Desktop task list");
  assert.match(panel.style.cssText, /-webkit-app-region:no-drag/);
  assert.match(panel.style.cssText, /z-index:calc\(var\(--max-app-overlay-z-index,2147483000\) \+ 1\)/);
  assert.match(panel.style.cssText, /pointer-events:auto/);
  assert.match(header.style.cssText, /-webkit-app-region:no-drag/);
  assert.ok(panel.querySelector('[data-testid="live-task-list"]'), "real read-only task view rendered inside floating panel");

  const startRect = panel.getBoundingClientRect();
  assert.equal(Math.round(startRect.right), 1280 - 16);
  assert.equal(startRect.top, 64);

  // HTML5 dragstart is suppressed on the title bar.
  const dragEv = f.dispatch(header, "dragstart");
  assert.equal(dragEv.defaultPrevented, true);

  // Non-primary click or secondary pointer must not start a drag.
  f.dispatch(titleStrong, "pointerdown", { button: 2, pointerId: 1, clientX: 600, clientY: 80 });
  assert.equal(f.activeCaptures.size, 0);
  f.dispatch(titleStrong, "pointerdown", { button: 0, isPrimary: false, pointerId: 2, clientX: 600, clientY: 80 });
  assert.equal(f.activeCaptures.size, 0);

  // Drag starting on nested <strong> child bubbles to header, captures on header, moves across multiple events.
  f.dispatch(titleStrong, "pointerdown", { button: 0, buttons: 1, isPrimary: true, pointerId: 5, clientX: 600, clientY: 80 });
  assert.equal(header.hasPointerCapture(5), true);
  // Ignore compatibility mousedown while pointer gesture is active.
  f.dispatch(titleStrong, "mousedown", { button: 0, buttons: 1, clientX: 600, clientY: 80 });
  // Ignore unrelated pointerId moves.
  f.dispatch(f.window, "pointermove", { pointerId: 99, buttons: 1, clientX: 400, clientY: 180 });
  assert.equal(panel.getBoundingClientRect().left, startRect.left);

  f.dispatch(f.window, "pointermove", { pointerId: 5, buttons: 1, clientX: 450, clientY: 140 });
  const moved = panel.getBoundingClientRect();
  assert.equal(moved.left, startRect.left - 150);
  assert.equal(moved.top, startRect.top + 60);

  // Clamp cleanly to viewport top-left and bottom-right boundaries.
  f.dispatch(f.window, "pointermove", { pointerId: 5, buttons: 1, clientX: -5000, clientY: -5000 });
  assert.equal(panel.getBoundingClientRect().left, 0);
  assert.equal(panel.getBoundingClientRect().top, 0);
  f.dispatch(f.window, "pointermove", { pointerId: 5, buttons: 1, clientX: 5000, clientY: 5000 });
  assert.equal(panel.getBoundingClientRect().right, 1280);
  assert.equal(panel.getBoundingClientRect().bottom, 900);

  f.dispatch(f.window, "pointerup", { pointerId: 5, buttons: 0, clientX: 450, clientY: 140 });
  assert.equal(header.hasPointerCapture(5), false);
  const afterUp = panel.getBoundingClientRect();
  f.dispatch(f.window, "pointermove", { pointerId: 5, buttons: 1, clientX: 200, clientY: 200 });
  assert.equal(panel.getBoundingClientRect().left, afterUp.left);

  // Mouse fallback works when host only sends mousedown/mousemove/mouseup.
  f.dispatch(header, "mousedown", { button: 0, buttons: 1, clientX: 300, clientY: 100 });
  f.dispatch(f.window, "mousemove", { buttons: 1, clientX: 260, clientY: 80 });
  assert.equal(panel.getBoundingClientRect().left, afterUp.left - 40);
  assert.equal(panel.getBoundingClientRect().top, afterUp.top - 20);
  f.dispatch(f.window, "mouseup", { button: 0, buttons: 0 });
  assert.equal(f.window._listenerCount("mousemove"), 0);

  f.toolbar.closePanel();
  assert.equal(f.releases, 1);
});

test("realistic DOM: both bottom corners resize with fixed opposite anchor and viewport/CSS bounds", () => {
  const f = realisticDomFixture({ viewportWidth: 1280, viewportHeight: 900 });
  assert.equal(f.toolbar.openPanel("chat-resize-1", f.origin), true);
  const panel = descendant(f.document.body, "data-codex-task-list-panel", "");
  const header = descendant(panel, "data-codex-task-list-drag-handle", "");
  const leftHandle = descendant(panel, "data-codex-task-list-resize", "left");
  const rightHandle = descendant(panel, "data-codex-task-list-resize", "right");

  // Bottom-left resize keeps right and top edges strictly anchored even past viewport and CSS max-width limits.
  const initLeftRect = panel.getBoundingClientRect();
  const anchoredRight = initLeftRect.right;
  const anchoredTop = initLeftRect.top;
  f.dispatch(leftHandle, "pointerdown", { button: 0, buttons: 1, pointerId: 10, clientX: initLeftRect.left, clientY: initLeftRect.bottom });
  assert.equal(leftHandle.hasPointerCapture(10), true);

  f.dispatch(f.window, "pointermove", { pointerId: 10, buttons: 1, clientX: initLeftRect.left - 120, clientY: initLeftRect.bottom + 80 });
  let cur = panel.getBoundingClientRect();
  assert.equal(cur.width, initLeftRect.width + 120);
  assert.equal(cur.height, initLeftRect.height + 80);
  assert.equal(cur.left, initLeftRect.left - 120);
  assert.equal(cur.right, anchoredRight, "bottom-left resize preserves right anchor");
  assert.equal(cur.top, anchoredTop, "bottom-left resize preserves top anchor");

  // Dragging far past the left edge & CSS max-width (1248px) must still preserve right anchor!
  f.dispatch(f.window, "pointermove", { pointerId: 10, buttons: 1, clientX: -1000, clientY: 2000 });
  cur = panel.getBoundingClientRect();
  assert.equal(cur.width, 1280 - 32);
  assert.equal(cur.height, 900 - 80);
  assert.equal(cur.right, anchoredRight, "CSS max-width clamp must not drift right anchor");
  assert.equal(cur.top, anchoredTop);
  assert.ok(cur.left >= 0 && cur.bottom <= 900);

  // Dragging past minimum width/height stops at 340x240 while still keeping right & top anchors.
  f.dispatch(f.window, "pointermove", { pointerId: 10, buttons: 1, clientX: 5000, clientY: -500 });
  cur = panel.getBoundingClientRect();
  assert.equal(cur.width, 340);
  assert.equal(cur.height, 240);
  assert.equal(cur.right, anchoredRight);
  assert.equal(cur.top, anchoredTop);
  f.dispatch(f.window, "pointerup", { pointerId: 10, buttons: 0 });
  assert.equal(leftHandle.hasPointerCapture(10), false);

  // Move panel leftward so bottom-right resize has room to expand and clamp at viewport edges.
  const beforeMove = panel.getBoundingClientRect();
  f.dispatch(header, "pointerdown", { button: 0, buttons: 1, pointerId: 11, clientX: beforeMove.left + 20, clientY: beforeMove.top + 10 });
  f.dispatch(f.window, "pointermove", { pointerId: 11, buttons: 1, clientX: beforeMove.left - 400, clientY: beforeMove.top + 10 });
  f.dispatch(f.window, "pointerup", { pointerId: 11, buttons: 0 });

  const initRightRect = panel.getBoundingClientRect();
  const anchoredLeft = initRightRect.left;
  const anchoredRightTop = initRightRect.top;
  f.dispatch(rightHandle, "pointerdown", { button: 0, buttons: 1, pointerId: 12, clientX: initRightRect.right, clientY: initRightRect.bottom });
  assert.equal(rightHandle.hasPointerCapture(12), true);

  f.dispatch(f.window, "pointermove", { pointerId: 12, buttons: 1, clientX: initRightRect.right + 160, clientY: initRightRect.bottom + 90 });
  cur = panel.getBoundingClientRect();
  assert.equal(cur.width, initRightRect.width + 160);
  assert.equal(cur.height, initRightRect.height + 90);
  assert.equal(cur.left, anchoredLeft, "bottom-right resize preserves left anchor");
  assert.equal(cur.top, anchoredRightTop, "bottom-right resize preserves top anchor");

  // Clamping at viewport limits keeps panel inside viewport and below maxWidth/maxHeight.
  f.dispatch(f.window, "pointermove", { pointerId: 12, buttons: 1, clientX: 5000, clientY: 5000 });
  cur = panel.getBoundingClientRect();
  assert.ok(cur.right <= 1280 && cur.bottom <= 900);
  assert.ok(cur.width <= 1280 - 32 && cur.height <= 900 - 80);
  assert.equal(cur.left, anchoredLeft);
  assert.equal(cur.top, anchoredRightTop);

  // Shrinking the viewport clamps panel dimensions and position inside the new viewport.
  f.dispatch(f.window, "pointerup", { pointerId: 12, buttons: 0 });
  f.window.innerWidth = 500;
  f.window.innerHeight = 400;
  f.dispatch(f.window, "resize", {});
  cur = panel.getBoundingClientRect();
  assert.ok(cur.width <= 500 - 32);
  assert.ok(cur.height <= 400 - 80);
  assert.ok(cur.right <= 500 && cur.bottom <= 400);

  f.toolbar.closePanel();
  assert.equal(f.window._listenerCount(), 0);
  assert.equal(f.document._listenerCount(), 0);
});

test("realistic DOM: pointer cancellation, lostpointercapture, blur, hidden document, and mid-drag close clean up capture and listeners", () => {
  const f = realisticDomFixture({ viewportWidth: 1200, viewportHeight: 800 });
  assert.equal(f.toolbar.openPanel("chat-cancel-1", f.origin), true);
  const panel = descendant(f.document.body, "data-codex-task-list-panel", "");
  const header = descendant(panel, "data-codex-task-list-drag-handle", "");
  const leftHandle = descendant(panel, "data-codex-task-list-resize", "left");

  // 1. pointercancel releases capture and detaches window listeners.
  f.dispatch(leftHandle, "pointerdown", { button: 0, buttons: 1, pointerId: 21, clientX: 420, clientY: 600 });
  assert.equal(leftHandle.hasPointerCapture(21), true);
  f.dispatch(f.window, "pointercancel", { pointerId: 21 });
  assert.equal(leftHandle.hasPointerCapture(21), false);
  assert.equal(f.window._listenerCount("pointermove"), 0);

  // 2. Unexpected lostpointercapture terminates the gesture cleanly.
  f.dispatch(header, "pointerdown", { button: 0, buttons: 1, pointerId: 22, clientX: 500, clientY: 70 });
  assert.equal(header.hasPointerCapture(22), true);
  f.activeCaptures.delete(22);
  f.dispatch(header, "lostpointercapture", { pointerId: 22 });
  assert.equal(f.window._listenerCount("pointermove"), 0);

  // 3. document.hidden stops an active drag.
  f.dispatch(header, "pointerdown", { button: 0, buttons: 1, pointerId: 23, clientX: 500, clientY: 70 });
  f.document.hidden = true;
  f.dispatch(f.document, "visibilitychange", {});
  assert.equal(header.hasPointerCapture(23), false);
  assert.equal(f.window._listenerCount("pointermove"), 0);
  f.document.hidden = false;

  // 4. Missed pointerup (buttons === 0 on pointermove) stops drag without moving further.
  f.dispatch(header, "pointerdown", { button: 0, buttons: 1, pointerId: 24, clientX: 500, clientY: 70 });
  const beforeMissed = panel.getBoundingClientRect();
  f.dispatch(f.window, "pointermove", { pointerId: 24, buttons: 0, clientX: 300, clientY: 200 });
  assert.equal(panel.getBoundingClientRect().left, beforeMissed.left);
  assert.equal(header.hasPointerCapture(24), false);

  // 5. Closing panel mid-drag cleans up capture and all window/document listeners.
  f.dispatch(leftHandle, "pointerdown", { button: 0, buttons: 1, pointerId: 25, clientX: 420, clientY: 600 });
  assert.equal(leftHandle.hasPointerCapture(25), true);
  f.toolbar.closePanel();
  assert.equal(leftHandle.hasPointerCapture(25), false);
  assert.equal(f.window._listenerCount(), 0);
  assert.equal(f.document._listenerCount(), 0);
  assert.equal(f.releases, 1);
});

test("realistic DOM: the panel keeps the position and size it was dragged and resized to", () => {
  const f = realisticDomFixture({
    viewportWidth: 1280,
    viewportHeight: 900,
    items: [{ id: "a".repeat(32), text: "First task", status: "in_progress" }],
  });
  assert.equal(f.toolbar.openPanel("chat-geom-1", f.origin), true);
  const panel = descendant(f.document.body, "data-codex-task-list-panel", "");
  const header = descendant(panel, "data-codex-task-list-drag-handle", "");
  const leftHandle = descendant(panel, "data-codex-task-list-resize", "left");
  const startRect = panel.getBoundingClientRect();

  // Move the panel with a drag on its title bar.
  f.dispatch(header, "pointerdown", { button: 0, buttons: 1, isPrimary: true, pointerId: 31, clientX: 600, clientY: 80 });
  f.dispatch(f.window, "pointermove", { pointerId: 31, buttons: 1, clientX: 520, clientY: 150 });
  f.dispatch(f.window, "pointerup", { pointerId: 31, buttons: 0, clientX: 520, clientY: 150 });
  const movedRect = panel.getBoundingClientRect();
  assert.equal(Math.round(movedRect.left), Math.round(startRect.left - 80));
  assert.equal(Math.round(movedRect.top), Math.round(startRect.top + 70));

  // Resize it from the bottom-left corner.
  const before = panel.getBoundingClientRect();
  f.dispatch(leftHandle, "pointerdown", { button: 0, buttons: 1, pointerId: 32,
    clientX: before.left, clientY: before.bottom });
  f.dispatch(f.window, "pointermove", { pointerId: 32, buttons: 1, clientX: before.left + 80, clientY: before.bottom });
  f.dispatch(f.window, "pointerup", { pointerId: 32, buttons: 0, clientX: before.left + 80, clientY: before.bottom });
  const resizedRect = panel.getBoundingClientRect();
  assert.ok(resizedRect.width < movedRect.width, "the bottom-left corner handle narrows the panel");

  // The owner reopens the panel for the same chat: the rectangle survives.
  f.toolbar.closePanel();
  assert.equal(f.toolbar.openPanel("chat-geom-1", f.origin), true);
  const reopened = descendant(f.document.body, "data-codex-task-list-panel", "");
  const after = reopened.getBoundingClientRect();
  assert.equal(Math.round(after.left), Math.round(resizedRect.left));
  assert.equal(Math.round(after.top), Math.round(resizedRect.top));
  assert.equal(Math.round(after.width), Math.round(resizedRect.width));
  assert.equal(Math.round(after.height), Math.round(resizedRect.height));
});

test("realistic DOM: the task card header drags the panel, and its buttons stay clickable", () => {
  const f = realisticDomFixture({
    viewportWidth: 1280,
    viewportHeight: 900,
    items: [{ id: "a".repeat(32), text: "First task", status: "in_progress" }],
  });
  assert.equal(f.toolbar.openPanel("chat-card-1", f.origin), true);
  const panel = descendant(f.document.body, "data-codex-task-list-panel", "");
  const cardHeader = descendant(panel, "class", "ctl-header");
  assert.ok(cardHeader, "the task card renders its own header");
  const startRect = panel.getBoundingClientRect();

  // The card header carries the panel drag affordance.
  assert.equal(cardHeader.getAttribute("data-codex-task-list-panel-drag"), "");

  // Dragging the card header moves the panel.
  f.dispatch(cardHeader, "pointerdown", { button: 0, buttons: 1, isPrimary: true, pointerId: 41, clientX: 600, clientY: 300 });
  f.dispatch(f.window, "pointermove", { pointerId: 41, buttons: 1, clientX: 540, clientY: 340 });
  f.dispatch(f.window, "pointerup", { pointerId: 41, buttons: 0, clientX: 540, clientY: 340 });
  const movedRect = panel.getBoundingClientRect();
  assert.equal(Math.round(movedRect.left), Math.round(startRect.left - 60));
  assert.equal(Math.round(movedRect.top), Math.round(startRect.top + 40));

  // A button inside the card header is not a drag handle.
  const refresh = descendant(cardHeader, "aria-label", "Refresh tasks");
  if (refresh) {
    const before = panel.getBoundingClientRect();
    f.dispatch(refresh, "pointerdown", { button: 0, buttons: 1, isPrimary: true, pointerId: 42, clientX: 900, clientY: 300 });
    f.dispatch(f.window, "pointermove", { pointerId: 42, buttons: 1, clientX: 820, clientY: 360 });
    f.dispatch(f.window, "pointerup", { pointerId: 42, buttons: 0, clientX: 820, clientY: 360 });
    assert.equal(Math.round(panel.getBoundingClientRect().left), Math.round(before.left));
    assert.equal(Math.round(panel.getBoundingClientRect().top), Math.round(before.top));
  }
});

test("realistic DOM: a pointer that re-types itself mid-gesture still drags and resizes the panel", () => {
  const f = realisticDomFixture({ viewportWidth: 1280, viewportHeight: 900 });
  assert.equal(f.toolbar.openPanel("chat-retype-1", f.origin), true);
  const panel = descendant(f.document.body, "data-codex-task-list-panel", "");
  const header = descendant(panel, "data-codex-task-list-drag-handle", "");
  const rightHandle = descendant(panel, "data-codex-task-list-resize", "right");

  // Some pointer stacks report the press as a mouse and the motion that
  // follows as a pen: a different pointer id for the very same device.
  const before = panel.getBoundingClientRect();
  f.dispatch(header, "pointerdown", { button: 0, buttons: 1, isPrimary: true, pointerType: "mouse", pointerId: 1, clientX: before.left + 40, clientY: before.top + 12 });
  f.dispatch(f.window, "pointermove", { pointerId: 2, pointerType: "pen", isPrimary: true, buttons: 1, clientX: before.left + 40 - 120, clientY: before.top + 12 + 60 });
  f.dispatch(f.window, "pointerup", { pointerId: 2, pointerType: "pen", isPrimary: true, buttons: 0, clientX: before.left + 40 - 130, clientY: before.top + 12 + 60 });
  let cur = panel.getBoundingClientRect();
  assert.equal(Math.round(cur.left), Math.round(before.left - 130), "a re-typed pointer still drags the panel");
  assert.equal(Math.round(cur.top), Math.round(before.top + 60));

  // A second contact must not steal the gesture.
  const beforeSecond = panel.getBoundingClientRect();
  f.dispatch(header, "pointerdown", { button: 0, buttons: 1, isPrimary: true, pointerType: "mouse", pointerId: 3, clientX: beforeSecond.left + 40, clientY: beforeSecond.top + 12 });
  f.dispatch(f.window, "pointermove", { pointerId: 4, pointerType: "touch", isPrimary: false, buttons: 1, clientX: beforeSecond.left + 40 - 200, clientY: beforeSecond.top + 12 });
  f.dispatch(f.window, "pointerup", { pointerId: 3, pointerType: "mouse", isPrimary: true, buttons: 0, clientX: beforeSecond.left + 40 - 200, clientY: beforeSecond.top + 12 });
  cur = panel.getBoundingClientRect();
  assert.equal(Math.round(cur.left), Math.round(beforeSecond.left), "a secondary contact does not move the panel");

  // The corner grips have to survive the same re-typing.
  const beforeResize = panel.getBoundingClientRect();
  f.dispatch(rightHandle, "pointerdown", { button: 0, buttons: 1, isPrimary: true, pointerType: "mouse", pointerId: 5, clientX: beforeResize.right, clientY: beforeResize.bottom });
  f.dispatch(f.window, "pointermove", { pointerId: 6, pointerType: "pen", isPrimary: true, buttons: 1, clientX: beforeResize.right + 90, clientY: beforeResize.bottom + 40 });
  f.dispatch(f.window, "pointerup", { pointerId: 6, pointerType: "pen", isPrimary: true, buttons: 0, clientX: beforeResize.right + 100, clientY: beforeResize.bottom + 40 });
  cur = panel.getBoundingClientRect();
  assert.equal(Math.round(cur.width), Math.round(beforeResize.width + 100), "a re-typed pointer still resizes the panel");
  assert.equal(Math.round(cur.height), Math.round(beforeResize.height + 40));
});

test("realistic DOM: a re-typed pointer cannot drag the panel away from its own pointer", () => {
  const f = realisticDomFixture({ viewportWidth: 1280, viewportHeight: 900 });
  assert.equal(f.toolbar.openPanel("chat-retype-2", f.origin), true);
  const panel = descendant(f.document.body, "data-codex-task-list-panel", "");
  const header = descendant(panel, "data-codex-task-list-drag-handle", "");

  // Once the pointer that started the gesture reports motion, the re-typed
  // stream can no longer drag the panel with its stale positions.
  const before = panel.getBoundingClientRect();
  f.dispatch(header, "pointerdown", { button: 0, buttons: 1, isPrimary: true, pointerType: "mouse", pointerId: 7, clientX: before.left + 40, clientY: before.top + 12 });
  f.dispatch(f.window, "pointermove", { pointerId: 7, pointerType: "mouse", isPrimary: true, buttons: 1, clientX: before.left + 40 - 60, clientY: before.top + 12 });
  f.dispatch(f.window, "pointermove", { pointerId: 8, pointerType: "pen", isPrimary: true, buttons: 1, clientX: before.left + 40 - 600, clientY: before.top + 12 });
  f.dispatch(f.window, "pointerup", { pointerId: 7, pointerType: "mouse", isPrimary: true, buttons: 0, clientX: before.left + 40 - 60, clientY: before.top + 12 });
  const cur = panel.getBoundingClientRect();
  assert.equal(Math.round(cur.left), Math.round(before.left - 60), "the stale re-typed position is ignored");
});

test("realistic DOM: the panel lands under the pointer that was released", () => {
  const f = realisticDomFixture({ viewportWidth: 1280, viewportHeight: 900 });
  assert.equal(f.toolbar.openPanel("chat-release-1", f.origin), true);
  const panel = descendant(f.document.body, "data-codex-task-list-panel", "");
  const header = descendant(panel, "data-codex-task-list-drag-handle", "");

  // The pointer keeps reporting positions after its last movement, so the
  // panel is placed under the released pointer instead of where the movement
  // stopped.
  const before = panel.getBoundingClientRect();
  f.dispatch(header, "pointerdown", { button: 0, buttons: 1, isPrimary: true, pointerType: "mouse", pointerId: 9, clientX: before.left + 40, clientY: before.top + 12 });
  f.dispatch(f.window, "pointerup", { pointerId: 91, pointerType: "touch", isPrimary: true, buttons: 0, clientX: 20, clientY: 20 });
  f.dispatch(f.window, "pointercancel", { pointerId: 91, pointerType: "touch", isPrimary: true, buttons: 0, clientX: 20, clientY: 20 });
  f.dispatch(f.window, "pointermove", { pointerId: 91, pointerType: "pen", isPrimary: true, buttons: 0, clientX: 20, clientY: 20 });
  f.dispatch(f.window, "pointermove", { pointerId: 9, pointerType: "mouse", isPrimary: true, buttons: 1, clientX: before.left + 40 - 30, clientY: before.top + 12 });
  f.dispatch(f.window, "pointerup", { pointerId: 9, pointerType: "mouse", isPrimary: true, buttons: 0, clientX: before.left + 40 - 130, clientY: before.top + 12 });
  const cur = panel.getBoundingClientRect();
  assert.equal(Math.round(cur.left), Math.round(before.left - 130), "the panel lands under the released pointer");
});

test("first Send moves an open draft Tasks tab to the confirmed chat and honors close", async () => {
  let closed = false;
  const opened = [];
  const localStorage = new Map();
  const toolbar = vm.runInNewContext("(" + taskListToolbarFactory + ")", {
    crypto: { randomUUID: () => "tasks-handoff" },
    localStorage: {
      getItem: key => localStorage.get(key) ?? null,
      setItem: (key, value) => localStorage.set(key, value),
      removeItem: key => localStorage.delete(key),
    },
    __codexLinuxAcpWorkbenchV1: { readClosed: () => closed },
    __codexLinuxLiveTaskListWorkbenchServicesV1: {
      appActions: { async runInPrimaryWindow({ action }) {
        opened.push(action.threadId);
        if (opened.length === 1) throw Error("The chat requires a visible thread");
        return { status: "opened", threadId: action.threadId };
      } },
    },
    setTimeout: (tick, delay) => {
      if (delay === 250) queueMicrotask(tick);
      return 1;
    },
    clearTimeout() {},
  })({
    draftOnly: true,
    draftReminders: { snapshot: () => [], subscribe: () => () => {}, capture: () => null },
    createViewModule: () => ({ taskListViewFactory: () => () => {} }),
  });
  const mount = { ownerDocument: {}, setAttribute() {} };
  const release = toolbar.mountWorkbench(mount, "draft");
  const handoff = toolbar.capture();
  release();
  await handoff("new-chat");
  await handoff("new-chat");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(opened, ["new-chat", "new-chat"]);
  assert.equal(localStorage.size, 0);
  assert.equal(toolbar.capture(), null);

  const releaseNext = toolbar.mountWorkbench(mount, "other-draft");
  const cancelled = toolbar.capture();
  closed = true;
  releaseNext();
  await cancelled("another-chat");
  assert.equal(opened.length, 2);
});
