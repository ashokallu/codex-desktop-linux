"use strict";

// Tests for the ACP Workbench patch: the route that turns an ACP pseudo path
// into a native right-hand tab, the action-service capture the buttons use and
// the component injection that publishes the tab view.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { drainStrategies } = require("../../../scripts/patches/strategy-telemetry.js");
const { acpWorkbenchRuntimeFactory, acpWorkbenchComponentFactory } = require("../renderer/workbench-runtime.js");
const { after, test } = require("node:test");
const {
  findTabManager,
  patchService,
  patchOpenAction,
  patchComponents,
  canAppendToFactory,
  applyAcpWorkbenchPatch,
  SERVICE_GLOBAL,
  COMPONENT_GLOBAL,
  REQUESTS_GLOBAL,
  SHARED_REQUEST_PREFIX,
  DONE_PREFIX,
} = require("./workbench.js");

const TAB_MANAGER = { id: "tabs", open: "open", right: "right" };

function actionModule(body) {
  return { params: ["m", "exports", "req"], body };
}

const ACTION_BODY = '{exports.runWindowsTabsOpen=({runWindowsTabsOpen:function run(t,ctx){' +
  'let {target:q}=t,scope=ctx.scope,chosen=t.threadId;' +
  'let visible=chosen??ctx.sourceThreadId??fallback;let executor=ctx.sourceExecutorTarget;' +
  'if("file"===q.type&&null!=executor){return "file"}return "ordinary"}}).runWindowsTabsOpen}';

test("the native draft route restores Council tabs while keeping opens scoped to the visible composer", () => {
  const body = ACTION_BODY.replace('let executor=',
    'if(null==visible||null==fallback)throw Error("windows.tabs.open requires a visible thread");let executor=');
  const source = patchOpenAction(actionModule(body), TAB_MANAGER);
  const entries = new Map();
  const closed = [];
  const right = { tabById$: {}, closeTab(owner, id, options) {
    assert.equal(options.recordCloseUndo, false);
    const record = owner.get(right.tabById$, id);
    record.onClose();
    entries.delete(id);
  } };
  const tabs = { right, open(scope, type, options) {
    assert.equal(type.isAvailable(scope), true);
    entries.set(options.id, { type, props: options.props, onClose: options.onClose });
  } };
  let activeDraft = "draft-binding";
  const requests = new Map();
  const runtime = {
    [REQUESTS_GLOBAL]: requests,
    [COMPONENT_GLOBAL]: { council() {}, reminders() {} },
    __codexLinuxAcpTurnPicker: { getDraftWorkbenchId: () => activeDraft },
    __codexLinuxAcpWorkbenchV1: {
      announceOpen() {}, watchSurface() {},
      markClosed: (...args) => closed.push(args),
    },
  };
  const exports = {};
  new Function("m", "exports", "req", "globalThis", "fallback", source.slice(1, -1))({}, exports, () => tabs, runtime, null);
  const scope = { value: { routeKind: "home" }, get: (_atom, id) => entries.get(id) };
  const request = path => {
    requests.set(path, { threadId: "draft-binding", draft: true, createdAt: Date.now() });
    return { target: { type: "file", path } };
  };
  const opened = exports.runWindowsTabsOpen(request(":codex-acp-council:draft"), { scope });
  assert.equal(opened.status, "opened");
  const { type, props } = entries.get(opened.tabId);
  assert.equal(props.draft, true);
  assert.equal(props.threadId, "draft-binding");
  assert.equal(type.isVisible({ value: { routeKind: "new-thread-panel" } }), true);
  const saved = { ...scope, value: { routeKind: "local-thread", conversationId: "saved-chat" } };
  assert.equal(type.isVisible(saved), false);
  const reminders = exports.runWindowsTabsOpen(request(":codex-draft-reminders:preview"), { scope });
  assert.equal(reminders.status, "opened");
  assert.notEqual(reminders.tabId, opened.tabId);
  const reminderTab = entries.get(reminders.tabId);
  assert.equal(reminderTab.type.getTitle(), "Draft reminders");
  assert.equal(reminderTab.props.draft, true);
  assert.equal(reminderTab.type.isVisible(saved), false);
  const originalDraft = activeDraft;
  activeDraft = null;
  assert.equal(type.isAvailable(scope), true, "the restored Council can mount before its composer");
  assert.equal(type.isVisible(scope), true);
  props.closeStaleDraft();
  assert.equal(entries.has(opened.tabId), true, "a missing composer is a transient state");
  activeDraft = originalDraft;
  assert.throws(() => exports.runWindowsTabsOpen(request(":codex-draft-reminders:wrong-route"), { scope: saved }), /draft is unavailable/);

  assert.throws(() => exports.runWindowsTabsOpen(request(":codex-acp-council:wrong-route"), { scope: saved }), /draft is unavailable/);
  activeDraft = "new-draft";
  assert.equal(type.isVisible(scope), true, "the obsolete Council can remove its native tab");
  assert.equal(reminderTab.type.isVisible(scope), false);
  assert.throws(() => exports.runWindowsTabsOpen(request(":codex-acp-council:stale-draft"), { scope }), /draft is unavailable/);
  assert.throws(() => exports.runWindowsTabsOpen(request(":codex-acp-activity:unsupported"), { scope }), /requires a visible thread/);
  assert.throws(() => exports.runWindowsTabsOpen({ target: { type: "file", path: "regular-file" } }, { scope }), /requires a visible thread/);
  assert.equal(entries.size, 2);
  props.closeStaleDraft();
  assert.equal(entries.has(opened.tabId), false);
  assert.equal(entries.has(reminders.tabId), true, "stale Council cleanup removes only its own tab");
  assert.equal(closed.length, 0, "stale removal leaves first-send handoff eligible");
});

// The current upstream builds the right-hand panel by invoking a panel factory
// with the panel options, so the panel is the factory binding itself.
const RIGHT_PANEL_MODULE =
  '{let z=new WeakMap,Q=function({panelId:e,tabById$:{}}){return{openTab:(a,b,c)=>a(b,c),tabById$:e,panelId:e}}' +
  '({panelId:"right",tabById$:{}});n.d(t,{},{AP:(e,t,n)=>Q.openTab(e,t,n),It:Q})}';

test("discovers the native right-side tab manager by its behavior", () => {
  const body = RIGHT_PANEL_MODULE;
  assert.deepEqual(findTabManager([{ id: "native-tabs", body }]), [{ id: "native-tabs", open: "AP", right: "It" }]);
  assert.deepEqual(findTabManager([{ id: "other", body: body.replace('panelId:"right"', 'panelId:"left"') }]), []);
  // The open action has to reach the right-hand panel; another panel is refused.
  const foreign = body.replace("AP:(e,t,n)=>Q.openTab(e,t,n)", "AP:(e,t,n)=>R.openTab(e,t,n)");
  assert.deepEqual(findTabManager([{ id: "native-tabs", body: foreign }]), []);
});

test("discovers the native right-side tab manager in the older upstream shape", () => {
  const body = '{let Q=new WeakMap,J=F({panelId:"right"});n.d(t,{},{AP:(e,t,n)=>("bottom"===n.target&&!e.get(x)&&t.dropDestinations.includes("bottom")?ee:J).openTab(e,t,n),It:J})}';
  assert.deepEqual(findTabManager([{ id: "native-tabs", body }]), [{ id: "native-tabs", open: "AP", right: "It" }]);
});

test("captures the conversation action service beside an existing ACP capture", () => {
  const plain = actionModule('{var s=req("service");s.appServices.appActions.run(t);usesNativeHistoryTimeline:1}');
  const captured = patchService(plain, SERVICE_GLOBAL);
  assert.ok(captured);
  assert.match(captured, /s=globalThis\.__codexLinuxAcpWorkbenchServicesV1=req\("service"\)/);
  // The capture is stable once it is in place.
  assert.equal(patchService({ ...plain, body: captured }, SERVICE_GLOBAL), captured);
  // A second capture in the same module is not ambiguous.
  const withAcp = actionModule('{var s=globalThis.__codexLinuxAcpWorkbenchServices=req("service");s.appServices.appActions.run(t);usesNativeHistoryTimeline:1}');
  const both = patchService(withAcp, SERVICE_GLOBAL);
  assert.ok(both);
  assert.match(both, /s=globalThis\.__codexLinuxAcpWorkbenchServicesV1=globalThis\.__codexLinuxAcpWorkbenchServices=req\("service"\)/);
  // Two candidates for the same service are refused.
  const ambiguous = actionModule('{var a=req("service");var b=req("other");a.appServices.x=1;b.appServices.x=1;usesNativeHistoryTimeline:1}');
  assert.equal(patchService(ambiguous, SERVICE_GLOBAL), null);
});

test("opens an ACP activity or council request as a native right-hand tab", () => {
  const mod = actionModule(ACTION_BODY);
  const source = patchOpenAction(mod, TAB_MANAGER);
  assert.ok(source);
  // The patch is stable once it is in place.
  assert.equal(patchOpenAction({ ...mod, body: source }, TAB_MANAGER), source);
  // An ambiguous file check is refused rather than guessed at.
  const ambiguous = { ...mod, body: mod.body.replace('if("file"===q.type&&null!=executor)',
    'if("file"===q.type&&null!=executor){}if("file"===q.type&&null!=executor)') };
  assert.equal(patchOpenAction(ambiguous, TAB_MANAGER), null);

  const entries = new Map();
  const kinds = [];
  const right = { tabById$: {} };
  const scope = { value: { routeKind: "local-thread", conversationId: "current" },
    get(atom, id) { assert.equal(atom, right.tabById$); return entries.get(id); } };
  const tabs = { right, open(owner, type, options) {
    assert.equal(owner, scope);
    assert.equal(options.target, "right");
    assert.equal(options.revealAndFocus, true);
    kinds.push(type.kind);
    entries.set(options.id, { type, props: options.props });
  } };
  const exports = {};
  const req = id => { assert.equal(id, "tabs"); return tabs; };
  const saved = ["__codexLinuxAcpWorkbenchRequestsV1", "__codexLinuxAcpWorkbenchComponentsV1",
    "__codexLinuxAcpWorkbenchTypesV1", "__codexLinuxAcpWorkbenchV1", "__codexLinuxAcpWorkbenchClosedV1", "localStorage"]
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  try {
    const announced = [];
    globalThis.__codexLinuxAcpWorkbenchV1 = { announceOpen: (...args) => announced.push(args), watchSurface() {} };
    globalThis[REQUESTS_GLOBAL] = new Map([
      [":codex-acp-activity:first", { threadId: "current", surface: "activity" }],
      [":codex-acp-council:council", { threadId: "current", surface: "council" }],
    ]);
    globalThis[COMPONENT_GLOBAL] = { activity: function Activity() {}, council: function Council() {} };
    new Function("m", "exports", "req", source.slice(1, -1))({}, exports, req);
    const context = { scope, sourceThreadId: "current" };
    // A request for another chat never opens a tab.
    assert.throws(() => exports.runWindowsTabsOpen(
      { threadId: "different", target: { type: "file", path: ":codex-acp-activity:first" } }, context));
    // A request that was never made is refused.
    assert.throws(() => exports.runWindowsTabsOpen(
      { threadId: "current", target: { type: "file", path: ":codex-acp-activity:expired" } }, context));
    // An ordinary file target still goes down the upstream path.
    assert.equal(exports.runWindowsTabsOpen({ threadId: "current", target: { type: "file", path: "normal" } }, context), "ordinary");

    const opened = exports.runWindowsTabsOpen(
      { threadId: "current", target: { type: "file", path: ":codex-acp-activity:first" } }, context);
    assert.equal(opened.status, "opened");
    assert.equal(opened.placement, "right");
    assert.equal(entries.get(opened.tabId).props.threadId, "current");
    assert.equal(entries.get(opened.tabId).props.requestPath, ":codex-acp-activity:first");
    assert.equal(entries.get(opened.tabId).props.surface, "activity");
    assert.equal(entries.get(opened.tabId).type.getTitle(), "ACP activity");

    const council = exports.runWindowsTabsOpen(
      { threadId: "current", target: { type: "file", path: ":codex-acp-council:council" } }, context);
    assert.equal(council.status, "opened");
    assert.equal(entries.get(council.tabId).type.getTitle(), "ACP council");
    assert.equal(entries.get(council.tabId).props.surface, "council");
    assert.deepEqual(kinds, ["codex-linux-acp-activity", "codex-linux-acp-council"]);
    assert.deepEqual(announced, [["current", "activity", ":codex-acp-activity:first"],
      ["current", "council", ":codex-acp-council:council"]],
      "the primary window explicitly announces every accepted open");
    const closedAt = Date.now();
    globalThis.__codexLinuxAcpWorkbenchClosedV1 = new Map([["current:council", closedAt]]);
    globalThis[REQUESTS_GLOBAL].set(":codex-acp-council:stale", { threadId: "current", surface: "council",
      createdAt: closedAt - 1 });
    assert.throws(() => exports.runWindowsTabsOpen(
      { threadId: "current", target: { type: "file", path: ":codex-acp-council:stale" } }, context),
      /request is stale/, "an in-flight request older than the close is fenced");
    globalThis[REQUESTS_GLOBAL].set(":codex-acp-council:fresh", { threadId: "current", surface: "council",
      createdAt: closedAt + 1 });
    const fresh = exports.runWindowsTabsOpen(
      { threadId: "current", target: { type: "file", path: ":codex-acp-council:fresh" } }, context);
    assert.equal(fresh.status, "existing", "a fresh open expands the existing tab");
    assert.deepEqual(announced.at(-1), ["current", "council", ":codex-acp-council:fresh"],
      "the existing tab receives the fresh open signal");
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("the installed native removal handler model fences an old pending request after close and remount", () => {
  const source = patchOpenAction(actionModule(ACTION_BODY), TAB_MANAGER);
  const entries = new Map();
  const right = { tabById$: {} };
  const scope = { value: { routeKind: "local-thread", conversationId: "current" },
    get(atom, id) { assert.equal(atom, right.tabById$); return entries.get(id); } };
  // Mirrors the installed native tab removal handler in
  // /webview/assets/async/911644.729bde0037.js (function eM, offset 2707936):
  // dispose, unregister, invoke the tab record's onClose, then clear the record.
  function nativeRemoveTab(record, owner, panelId) {
    record.onClose?.(owner, panelId);
    record.removed = true;
  }
  const tabs = { right, open(owner, type, options) {
    entries.set(options.id, { type, props: options.props, onClose: options.onClose });
  } };
  const exports = {};
  const req = () => tabs;
  const storage = new Map();
  const sessionStorage = {
    getItem: key => storage.has(key) ? storage.get(key) : null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key),
  };
  const componentElement = (tag) => ({ tagName: tag.toUpperCase(), children: [], attributes: {}, style: {},
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name] ?? null; },
    appendChild(child) { this.children.push(child); return child; },
    querySelector() { return null; },
  });
  const fakeNode = () => ({ ownerDocument: { createElement: componentElement }, children: [],
    appendChild(child) { this.children.push(child); return child; }, querySelector() { return null; } });
  const React = { useRef(initial) { return { current: initial }; }, useEffect(fn) { this.effect = fn; } };
  const jsxRuntime = { jsx: (type, props) => ({ type, props }) };
  const saved = [ "__codexLinuxAcpWorkbenchRequestsV1", "__codexLinuxAcpWorkbenchComponentsV1",
    "__codexLinuxAcpWorkbenchTypesV1", "__codexLinuxAcpWorkbenchV1", "__codexLinuxAcpWorkbenchClosedV1",
    "__codexLinuxAcpTurnPicker", "sessionStorage" ]
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  globalThis[REQUESTS_GLOBAL] = new Map();
  globalThis[COMPONENT_GLOBAL] = { council: function Council() {}, activity: function Activity() {} };
  globalThis.__codexLinuxAcpWorkbenchV1 = acpWorkbenchRuntimeFactory();
  globalThis.__codexLinuxAcpTurnPicker = { mountTaskPicker() { return () => {}; }, setTaskPickerOpen() {} };
  globalThis.sessionStorage = sessionStorage;
  try {
    new Function("m", "exports", "req", source.slice(1, -1))({}, exports, req);
    const components = acpWorkbenchComponentFactory(jsxRuntime, React);
    const mount = () => {
      const node = fakeNode();
      const element = components.council({ threadId: "current", surface: "council",
        requestPath: ":codex-acp-council:first" });
      element.props.ref(node);
      return React.effect();
    };
    const intendedAt = Date.now() - 1;
    const genericCleanup = mount();
    genericCleanup(); // generic renderer cleanup/refresh, not a native tab close
    assert.equal(globalThis.__codexLinuxAcpWorkbenchClosedV1, undefined,
      "generic cleanup does not record a close");
    mount(); // immediate generic remount
    globalThis[REQUESTS_GLOBAL].set(":codex-acp-council:intended", { threadId: "current", surface: "council",
      createdAt: intendedAt });
    const first = exports.runWindowsTabsOpen(
      { threadId: "current", target: { type: "file", path: ":codex-acp-council:intended" } },
      { scope, sourceThreadId: "current" });
    assert.equal(first.status, "opened", "generic refresh does not suppress an intended open");
    const firstTab = entries.get(first.tabId);
    assert.equal(typeof firstTab.onClose, "function", "the tab record carries the native close callback");
    nativeRemoveTab(firstTab, scope, "right");
    entries.delete(first.tabId); // the native removal handler removes the tab record
    const closedAt = globalThis.__codexLinuxAcpWorkbenchClosedV1.get("current:council");
    assert.ok(closedAt > 0, "the actual close action records the fence synchronously");
    const remount = mount(); // immediate remount after the real close
    remount(); // generic cleanup must not record another close
    assert.equal(globalThis.__codexLinuxAcpWorkbenchClosedV1.get("current:council"), closedAt,
      "the immediate generic remount does not record or cancel a close");
    // The renderer: after the real native close callback stamped the fence,
    // the tab region stays empty until a fresh open.
    const mountedAfterClose = [];
    const pickerCalls = globalThis.__codexLinuxAcpTurnPicker;
    const countingPicker = { mountTaskPicker() { mountedAfterClose.push(1); return () => {}; },
      setTaskPickerOpen() {} };
    globalThis.__codexLinuxAcpTurnPicker = countingPicker;
    const closedNode = fakeNode();
    const closedElement = components.council({ threadId: "current", surface: "council",
      requestPath: ":codex-acp-council:intended" });
    closedElement.props.ref(closedNode);
    const closedCleanup = React.effect();
    assert.equal(mountedAfterClose.length, 0,
      "the surface does not remount after the native close callback");
    assert.equal(closedNode.children.length, 0, "the closed tab's region stays empty");
    closedCleanup();
    globalThis.__codexLinuxAcpTurnPicker = pickerCalls;
    globalThis[REQUESTS_GLOBAL].set(":codex-acp-council:old", { threadId: "current", surface: "council",
      createdAt: closedAt - 1 });
    assert.throws(() => exports.runWindowsTabsOpen(
      { threadId: "current", target: { type: "file", path: ":codex-acp-council:old" } },
      { scope, sourceThreadId: "current" }), /request is stale/,
      "the old pending request is refused after close and immediate remount");
    globalThis[REQUESTS_GLOBAL].set(":codex-acp-council:new", { threadId: "current", surface: "council",
      createdAt: closedAt + 1 });
    const opened = exports.runWindowsTabsOpen(
      { threadId: "current", target: { type: "file", path: ":codex-acp-council:new" } },
      { scope, sourceThreadId: "current" });
    assert.equal(opened.status, "opened", "a genuinely new request still opens");
    entries.delete(opened.tabId);
    // Window B has an independent close fence and session storage. A request
    // created before window A closed is still intended in window B.
    globalThis.__codexLinuxAcpWorkbenchClosedV1 = new Map();
    const storageB = new Map();
    globalThis.sessionStorage = {
      getItem: key => storageB.has(key) ? storageB.get(key) : null,
      setItem: (key, value) => storageB.set(key, String(value)),
      removeItem: key => storageB.delete(key),
    };
    globalThis[REQUESTS_GLOBAL].set(":codex-acp-council:window-b", { threadId: "current", surface: "council",
      createdAt: closedAt - 1 });
    const windowB = exports.runWindowsTabsOpen(
      { threadId: "current", target: { type: "file", path: ":codex-acp-council:window-b" } },
      { scope, sourceThreadId: "current" });
    assert.equal(windowB.status, "opened", "window A close does not fence a fresh window B request");
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("a request made in another window reaches the primary window through shared storage", () => {
  const mod = actionModule(ACTION_BODY);
  const source = patchOpenAction(mod, TAB_MANAGER);
  const entries = new Map();
  const right = { tabById$: {} };
  const scope = { value: { routeKind: "local-thread", conversationId: "current" },
    get(atom, id) { return entries.get(id); } };
  const tabs = { right, open(owner, type, options) { entries.set(options.id, { type, props: options.props }); } };
  const exports = {};
  const req = () => tabs;
  const shared = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: {
    getItem: key => (shared.has(key) ? shared.get(key) : null),
    setItem: (key, value) => shared.set(key, String(value)),
    removeItem: key => shared.delete(key) } });
  const savedRequests = Object.getOwnPropertyDescriptor(globalThis, REQUESTS_GLOBAL);
  const savedComponents = Object.getOwnPropertyDescriptor(globalThis, COMPONENT_GLOBAL);
  const savedRuntime = Object.getOwnPropertyDescriptor(globalThis, "__codexLinuxAcpWorkbenchV1");
  const runtime = acpWorkbenchRuntimeFactory();
  globalThis.__codexLinuxAcpWorkbenchV1 = runtime;
  try {
    shared.set(SHARED_REQUEST_PREFIX + ":codex-acp-activity:remote", JSON.stringify({ threadId: "current", surface: "activity" }));
    delete globalThis[REQUESTS_GLOBAL];
    globalThis[COMPONENT_GLOBAL] = { activity: function Activity() {}, council: function Council() {} };
    new Function("m", "exports", "req", source.slice(1, -1))({}, exports, req);
    const opened = exports.runWindowsTabsOpen(
      { threadId: "current", target: { type: "file", path: ":codex-acp-activity:remote" } },
      { scope, sourceThreadId: "current" });
    assert.ok(["opened", "existing"].includes(opened.status));
    assert.equal(shared.has(DONE_PREFIX + ":codex-acp-activity:remote"), false);
    runtime.reportSurface("current", "activity", null);
    assert.equal(shared.get(DONE_PREFIX + ":codex-acp-activity:remote"), "1");
    assert.equal(shared.has(SHARED_REQUEST_PREFIX + ":codex-acp-activity:remote"), false,
      "the primary window consumes the shared open request exactly once");
    assert.throws(() => exports.runWindowsTabsOpen(
      { threadId: "current", target: { type: "file", path: ":codex-acp-activity:remote" } },
      { scope, sourceThreadId: "current" }), /request is unavailable/,
      "a consumed request cannot reopen a closed tab on a remount");
    entries.delete(opened.tabId);
    globalThis[REQUESTS_GLOBAL] = new Map([
      [":codex-acp-activity:fresh-after-close", { threadId: "current", surface: "activity" }],
    ]);
    const fresh = exports.runWindowsTabsOpen(
      { threadId: "current", target: { type: "file", path: ":codex-acp-activity:fresh-after-close" } },
      { scope, sourceThreadId: "current" });
    assert.equal(fresh.status, "opened", "a new explicit open still opens a fresh tab");
  } finally {
    if (savedRequests) Object.defineProperty(globalThis, REQUESTS_GLOBAL, savedRequests);
    else delete globalThis[REQUESTS_GLOBAL];
    if (savedComponents) Object.defineProperty(globalThis, COMPONENT_GLOBAL, savedComponents);
    else delete globalThis[COMPONENT_GLOBAL];
    if (savedRuntime) Object.defineProperty(globalThis, "__codexLinuxAcpWorkbenchV1", savedRuntime);
    else delete globalThis.__codexLinuxAcpWorkbenchV1;
    delete globalThis.localStorage;
  }
});

test("publishes the tab components inside the conversation page module", () => {
  const page = '__webpack_modules__={page:function(e,t,l){var n=l("ABep");' +
    'l.d(t,{},{});var f=function(){return 1};' +
    '(0,n.jsx)(globalThis.__codexLinuxAcpTaskUi.Entry,{conversationId:R,jsx:n.jsx,HeaderAction:H})}}';
  const patched = patchComponents(page, "reactId");
  assert.ok(patched);
  assert.equal(patched.changed, 1);
  assert.match(patched.source, /globalThis\.__codexLinuxAcpWorkbenchComponentsV1=/);
  const context = vm.createContext({ R: {}, H: [], __codexLinuxAcpTaskUi: { Entry: () => null } });
  vm.runInContext(patched.source, context);
  const jsxRuntime = { jsx: (type, props) => ({ type, props }) };
  const react = { useRef: (current) => ({ current }), useEffect: () => {} };
  const requireModule = Object.assign((id) => id === "reactId" ? react : jsxRuntime, { d() {} });
  context.__webpack_modules__.page({}, {}, requireModule);
  for (const surface of ["activity", "council"]) {
    const component = context.__codexLinuxAcpWorkbenchComponentsV1[surface];
    assert.equal(component({ surface }).type, "div");
  }
  // The patch is stable once it is in place.
  assert.equal(patchComponents(patched.source, "reactId").changed, 0);
  // A module that ends in a top-level return would skip the injection.
  const returning = '__webpack_modules__={page:function(e,t,l){var n=l("ABep");' +
    '(0,n.jsx)(globalThis.__codexLinuxAcpTaskUi.Entry,{conversationId:R,jsx:n.jsx});return 1}}';
  assert.equal(patchComponents(returning, "reactId"), null);
});

test("detects a module that would skip an appended statement", () => {
  assert.equal(canAppendToFactory("{a();return 1}"), false);
  assert.equal(canAppendToFactory("{if (a()) { return 1 }}"), false);
  assert.equal(canAppendToFactory("{a();function b(){return 1}}"), true);
  assert.equal(canAppendToFactory("{a();var b=function(){return 1}}"), true);
  assert.equal(canAppendToFactory("{const re=/}/; function b(){return 1}}"), true);
});

const scratchRoots = [];
after(() => { for (const root of scratchRoots) fs.rmSync(root, { recursive: true, force: true }); });

function extractedApp(assets) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-workbench-"));
  scratchRoots.push(root);
  const dir = path.join(root, "webview", "assets");
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, contents] of Object.entries(assets)) fs.writeFileSync(path.join(dir, name), contents);
  return root;
}

const REACT_ASSET = '__webpack_modules__={"reactId":(function(e,t,n){n.d(t,{})}),' +
  '"user":(function(e,t,n){var r=n("reactId");r.useEffect(()=>{});r.useState(()=>{});r.useRef(()=>{})})}';

const TAB_MANAGER_ASSET = '__webpack_modules__={tabs:function(e,t,n){' +
  'let J=function({panelId:e,tabById$:{}}){return{openTab:(a,b,c)=>a(b,c),tabById$:e,panelId:e}}' +
  '({panelId:"right",tabById$:{}});n.d(t,{},{AP:(e,t,n)=>J.openTab(e,t,n),It:J})}}';

const ACTION_ASSET = '__webpack_modules__={actions:function(e,t,r){' +
  'r.d(t,{},{runWindowsTabsOpen:function run(t,ctx){let {target:q}=t,scope=ctx.scope,chosen=t.threadId;' +
  'let visible=chosen??ctx.sourceThreadId??fallback;let executor=ctx.sourceExecutorTarget;' +
  'if("file"===q.type&&null!=executor){return "file"}return "ordinary"}})}}';

const SERVICE_ASSET = '__webpack_modules__={conversation:function(e,t,n){var s=n("service");' +
  's.appServices.appActions.run(t);return {usesNativeHistoryTimeline:1}}}';

const PAGE_ASSET = '__webpack_modules__={page:function(e,t,l){var n=l("ABep");' +
  'l.d(t,{},{});var f=function(){return 1};' +
  '(0,n.jsx)(globalThis.__codexLinuxAcpTaskUi.Entry,{conversationId:R,jsx:n.jsx,HeaderAction:H});' +
  'onOpenSubagentsPanel:1}}';

test("the workbench patch declines an extracted app whose anchors are missing", () => {
  assert.deepEqual(applyAcpWorkbenchPatch(extractedApp({ "app.js": "var unrelated=1;" })),
    { matched: 0, changed: 0, reason: "native ACP workbench anchors were not uniquely identified" });
  assert.deepEqual(drainStrategies(), [{ group: "acp-task-workbench-tabs", strategy: "none" }]);
});

test("the workbench patch applies to an extracted app that carries the ACP anchors", () => {
  const root = extractedApp({
    "actions.js": ACTION_ASSET,
    "conversation.js": SERVICE_ASSET,
    "page.js": PAGE_ASSET,
    "tabs.js": TAB_MANAGER_ASSET,
    "react.js": REACT_ASSET,
  });
  const result = applyAcpWorkbenchPatch(root);
  assert.deepEqual(result, { matched: 1, changed: 3 });
  assert.deepEqual(drainStrategies(), [{ group: "acp-task-workbench-tabs", strategy: "upstream" }]);
  const dir = path.join(root, "webview", "assets");
  const actions = fs.readFileSync(path.join(dir, "actions.js"), "utf8");
  assert.match(actions, /codexLinuxAcpWorkbenchRouteV1/);
  assert.match(actions, /:codex-acp-activity:/);
  assert.match(actions, /:codex-acp-council:/);
  const conversation = fs.readFileSync(path.join(dir, "conversation.js"), "utf8");
  assert.match(conversation, new RegExp(`globalThis\\.${SERVICE_GLOBAL}=`));
  const page = fs.readFileSync(path.join(dir, "page.js"), "utf8");
  assert.match(page, new RegExp(`globalThis\\.${COMPONENT_GLOBAL}=`));
  assert.match(page, /__codexLinuxAcpWorkbenchRouteV1=true/);
  // The patch is stable once it is in place.
  assert.deepEqual(applyAcpWorkbenchPatch(root), { matched: 1, changed: 0 });
  assert.deepEqual(drainStrategies(), [{ group: "acp-task-workbench-tabs", strategy: "already-applied" }]);
});

test("keeps the action and service edits when the component shares their asset", () => {
  const marker = "__webpack_modules__={";
  const modules = [ACTION_ASSET, SERVICE_ASSET, PAGE_ASSET].map((source) => {
    assert.ok(source.startsWith(marker) && source.endsWith("}"));
    return source.slice(marker.length, -1);
  });
  const root = extractedApp({
    "combined.js": marker + modules.join(",") + "}",
    "tabs.js": TAB_MANAGER_ASSET,
    "react.js": REACT_ASSET,
  });
  assert.deepEqual(applyAcpWorkbenchPatch(root), { matched: 1, changed: 1 });
  const source = fs.readFileSync(path.join(root, "webview", "assets", "combined.js"), "utf8");
  assert.match(source, /codexLinuxAcpWorkbenchRouteV1/);
  assert.match(source, new RegExp(`globalThis\\.${SERVICE_GLOBAL}=`));
  assert.match(source, new RegExp(`globalThis\\.${COMPONENT_GLOBAL}=`));
});
