"use strict";

const { after, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { findTabManager, patchService, patchOpenAction, applyTaskListWorkbenchPatch } = require("./workbench-patch.js");
const { readInstalledAsarSubset } = require("./installed-asar.js");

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

test("captures the conversation action service with or without ACP", () => {
  for (const assignment of ['service=req("shared")', 'service=globalThis.__other=req("shared")']) {
    const mod = { params: ["m", "e", "req"], body: `{var ${assignment};service.appServices.open();usesNativeHistoryTimeline:yes}` };
    const result = patchService(mod);
    assert.ok(result.includes("service=globalThis.__codexLinuxLiveTaskListWorkbenchServicesV1="));
  }
  const ambiguous = { params: ["m", "e", "req"], body: '{var a=req("one"),b=req("two");a.appServices.x();b.appServices.x();usesNativeHistoryTimeline:yes}' };
  assert.equal(patchService(ambiguous), null);
});

test("opens only a pending request for the visible chat as a native Tasks tab", () => {
  const mod = { params: ["m", "exports", "req"], body: '{exports.runWindowsTabsOpen=({runWindowsTabsOpen:function run(t,ctx){let {target:q}=t,scope=ctx.scope,chosen=t.threadId;let visible=chosen??ctx.sourceThreadId??fallback;let executor=ctx.sourceExecutorTarget;if("file"===q.type&&null!=executor){return "file"}return "ordinary"}}).runWindowsTabsOpen}' };
  const source = patchOpenAction(mod, { id: "tabs", open: "open", right: "right" });
  assert.ok(source);
  const ambiguous = { ...mod, body: mod.body.replace('if("file"===q.type&&null!=executor)', 'if("file"===q.type&&null!=executor){}if("file"===q.type&&null!=executor)') };
  assert.equal(patchOpenAction(ambiguous, { id: "tabs", open: "open", right: "right" }), null);
  assert.equal(patchOpenAction({ ...mod, body: source }, { id: "tabs", open: "open", right: "right" }), source);
  const entries = new Map();
  const right = { tabById$: {} };
  const scope = { value: { routeKind: "local-thread", conversationId: "current" },
    get(atom, id) { assert.equal(atom, right.tabById$); return entries.get(id); } };
  const tabs = { right, open(owner, type, options) {
    assert.equal(owner, scope); assert.equal(type.kind, "codex-linux-live-tasks");
    assert.equal(options.target, "right"); assert.equal(options.revealAndFocus, true);
    entries.set(options.id, { type, props: options.props });
  } };
  const exports = {};
  const req = id => { assert.equal(id, "tabs"); return tabs; };
  const previousRequests = globalThis.__codexLinuxLiveTaskListWorkbenchRequestsV1;
  const previousComponent = globalThis.__codexLinuxLiveTaskListWorkbenchComponentV1;
  const previousTypes = globalThis.__codexLinuxLiveTaskListWorkbenchTypesV1;
  const previousStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    globalThis.__codexLinuxLiveTaskListWorkbenchRequestsV1 = new Map([[":codex-live-tasks:first", { threadId: "current" }]]);
    globalThis.__codexLinuxLiveTaskListWorkbenchComponentV1 = function Tasks() {};
    new Function("m", "exports", "req", source.slice(1, -1))({}, exports, req);
    const context = { scope, sourceThreadId: "current" };
    assert.throws(() => exports.runWindowsTabsOpen({ threadId: "different", target: { type: "file", path: ":codex-live-tasks:first" } }, context));
    assert.throws(() => exports.runWindowsTabsOpen({ threadId: "current", target: { type: "file", path: ":codex-live-tasks:expired" } }, context));
    assert.equal(exports.runWindowsTabsOpen({ threadId: "current", target: { type: "file", path: "normal" } }, context), "ordinary");
    const opened = exports.runWindowsTabsOpen({ threadId: "current", target: { type: "file", path: ":codex-live-tasks:first" } }, context);
    assert.equal(opened.status, "opened");
    assert.equal(entries.get(opened.tabId).props.threadId, "current");
    assert.equal(entries.get(opened.tabId).type.isVisible(scope), true);
    assert.equal(entries.get(opened.tabId).type.isVisible({ value: { routeKind: "local-thread", conversationId: "different" } }), false);
    assert.equal(globalThis.__codexLinuxLiveTaskListWorkbenchRequestsV1.has(":codex-live-tasks:first"), false);
    globalThis.__codexLinuxLiveTaskListWorkbenchRequestsV1.set(":codex-live-tasks:again", { threadId: "current" });
    assert.equal(exports.runWindowsTabsOpen({ threadId: "current", target: { type: "file", path: ":codex-live-tasks:again" } }, context).status, "existing");
    // A request made in another window lives in shared storage, not in this window's map.
    const shared = new Map();
    Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: {
      getItem: key => shared.get(key) ?? null, setItem: (key, value) => shared.set(key, String(value)),
      removeItem: key => shared.delete(key) } });
    shared.set("__codexLinuxLiveTaskListWorkbenchSharedRequestV1::codex-live-tasks:remote", JSON.stringify({ threadId: "current" }));
    delete globalThis.__codexLinuxLiveTaskListWorkbenchRequestsV1;
    const remote = exports.runWindowsTabsOpen({ threadId: "current", target: { type: "file", path: ":codex-live-tasks:remote" } }, context);
    assert.ok(["opened", "existing"].includes(remote.status));
    assert.equal(shared.get("__codexLinuxLiveTaskListWorkbenchDoneV1::codex-live-tasks:remote"), "1");
    assert.equal(shared.has("__codexLinuxLiveTaskListWorkbenchSharedRequestV1::codex-live-tasks:remote"), false);
  } finally {
    if (previousStorageDescriptor) Object.defineProperty(globalThis, "localStorage", previousStorageDescriptor);
    else delete globalThis.localStorage;
    globalThis.__codexLinuxLiveTaskListWorkbenchRequestsV1 = previousRequests;
    globalThis.__codexLinuxLiveTaskListWorkbenchComponentV1 = previousComponent;
    globalThis.__codexLinuxLiveTaskListWorkbenchTypesV1 = previousTypes;
  }
});

const scratchRoots = [];
after(() => { for (const root of scratchRoots) fs.rmSync(root, { recursive: true, force: true }); });

function scratchDirectory() {
  const base = process.env.TMPDIR ||
    path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "codex-desktop-dev", "tmp");
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, "live-task-list-workbench-"));
  scratchRoots.push(root);
  return root;
}

function extractedApp(assets) {
  const root = scratchDirectory();
  const dir = path.join(root, "webview", "assets");
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, contents] of Object.entries(assets)) fs.writeFileSync(path.join(dir, name), contents);
  return root;
}

test("the workbench patch declines an extracted app whose assets directory or anchors are missing", () => {
  assert.deepEqual(applyTaskListWorkbenchPatch(scratchDirectory()),
    { matched: 0, changed: 0, reason: "webview assets directory missing" });
  assert.deepEqual(applyTaskListWorkbenchPatch(extractedApp({ "app.js": "var unrelated=1;" })),
    { matched: 0, changed: 0, reason: "native Tasks workbench anchors were not uniquely identified" });
});

test("the workbench patch leaves a header without a unique tab manager untouched", () => {
  const header = "var CodexLinuxLiveTaskListToolbar=taskListToolbarFactory();";
  const root = extractedApp({ "toolbar.js": header });
  const result = applyTaskListWorkbenchPatch(root);
  assert.equal(result.changed, 0);
  assert.equal(fs.readFileSync(path.join(root, "webview", "assets", "toolbar.js"), "utf8"), header);
});

test("the production Workbench gate accepts either verified service capture", () => {
  const header = "var CodexLinuxLiveTaskListToolbar=taskListToolbarFactory();";
  const manager = 'let z=new WeakMap,Q=function({panelId:e}){return{openTab:(a,b,c)=>a(b,c),tabById$:e}}({panelId:"right"});n.d(t,{AP:(e,t,n)=>Q.openTab(e,t,n),It:Q})';
  const action = 'let impl={runWindowsTabsOpen:function(args,ctx){let scope=ctx.scope,{target:q}=args,explicit=args.threadId;let id=explicit??ctx.sourceThreadId??fallback;if("file"===q.type&&null!=executor){}return id}};exports.runWindowsTabsOpen=impl.runWindowsTabsOpen;';
  const tasksCapture = 'let a=req("one");a.appServices.x();usesNativeHistoryTimeline:yes;';
  const ambiguousTasks = 'let a=req("one"),b=req("two");a.appServices.x();b.appServices.x();usesNativeHistoryTimeline:yes;';
  const acpCapture = 'let a=globalThis.__codexLinuxAcpWorkbenchServices=req("shared");';
  const wrap = body => `let __webpack_modules__={${body}};`;
  const readAsset = (root, name) => fs.readFileSync(path.join(root, "webview", "assets", name), "utf8");
  for (const [taskService, acpService, expected] of [
    [tasksCapture, "", true],
    ["", acpCapture, true],
    [ambiguousTasks, acpCapture, true],
    [ambiguousTasks, "globalThis.__codexLinuxAcpWorkbenchServices?.appServices;", false],
    [ambiguousTasks, acpCapture + acpCapture.replace("let a=", "let b="), false],
  ]) {
    const services = wrap(`20(m,t,req){${taskService}},21(m,t,req){${acpService}}`);
    const root = extractedApp({
      "toolbar.js": header,
      "native.js": wrap(`10(m,t,n){${manager}},11(m,exports,req){${action}}`),
      "services.js": services,
    });
    const result = applyTaskListWorkbenchPatch(root);
    assert.equal(result.matched, Number(expected));
    const ownCapture = taskService === tasksCapture;
    assert.equal(result.changed, expected ? (ownCapture ? 3 : 2) : 0);
    const capturedServices = readAsset(root, "services.js");
    if (ownCapture) assert.match(capturedServices, /a=globalThis\.__codexLinuxLiveTaskListWorkbenchServicesV1=req/);
    else assert.equal(capturedServices, services, "an ambiguous Tasks service stays untouched");
    assert.equal(readAsset(root, "toolbar.js").includes("__codexLinuxLiveTaskListWorkbenchRouteV1=true;"), expected);
    assert.equal(readAsset(root, "native.js").includes("/*codexLinuxLiveTaskListWorkbenchRouteV1*/"), expected);
    if (expected) assert.deepEqual(applyTaskListWorkbenchPatch(root), { matched: 1, changed: 0 });
  }
});

const asarPath = process.env.CODEX_TASK_LIST_INSTALLED_ASAR;
const asarAvailable = Boolean(asarPath && fs.existsSync(asarPath));

// The Tasks anchors in the installed app: the action, the native service and the right-side panel.
test("the Workbench patch applies to the installed app's Tasks anchors", {
  skip: !asarAvailable && "set CODEX_TASK_LIST_INSTALLED_ASAR to an extracted signed app.asar path to run installed acceptance",
}, () => {
  const files = readInstalledAsarSubset(asarPath, (rel, entry, readContent) => {
    if (!rel.startsWith("webview/assets/async/") || !rel.endsWith(".js")) return false;
    const content = readContent();
    return (
      (content.includes('panelId:"right"') && content.includes("dropDestinations")) ||
      (content.includes("usesNativeHistoryTimeline:") && content.includes(".appServices")) ||
      content.includes("runWindowsTabsOpen:function")
    );
  });
  assert.ok(files.size >= 3, "every Tasks anchor chunk is present in the installed app");
  const root = scratchDirectory();
  for (const [name, contents] of files) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), contents);
  }
  // The chat toolbar patch injects this header; a line with the same anchor stands in for it here.
  fs.writeFileSync(path.join(root, "webview", "assets", "toolbar-header.js"),
    "var CodexLinuxLiveTaskListToolbar=taskListToolbarFactory();\n");
  const result = applyTaskListWorkbenchPatch(root);
  assert.equal(result.reason ?? null, null);
  assert.equal(result.matched, 1);
  assert.equal(result.changed, files.size);
  let actionFound = false;
  for (const [rel] of files) {
    const action = fs.readFileSync(path.join(root, rel), "utf8");
    if (action.includes("codexLinuxLiveTaskListWorkbenchRouteV1")) {
      actionFound = true;
      assert.ok(action.includes("__codexLinuxLiveTaskListWorkbenchSharedRequestV1:"));
    }
  }
  assert.ok(actionFound, "found patched action chunk with route and shared request anchors");
});

test("patchService handles ACP-patched conversation modules and numeric module IDs without ambiguity", () => {
  const acpPatched = {
    params: ["m", "e", "req"],
    body: '{let a=globalThis.__codexLinuxAcpWorkbenchServices=req("svc-1");a.appServices.open();let fn=()=>globalThis.__codexLinuxAcpWorkbenchServices?.appServices?.appActions;usesNativeHistoryTimeline:!0}',
  };
  const patchedAcp = patchService(acpPatched);
  assert.ok(patchedAcp);
  assert.match(patchedAcp, /a=globalThis\.__codexLinuxLiveTaskListWorkbenchServicesV1=globalThis\.__codexLinuxAcpWorkbenchServices=req\("svc-1"\)/);

  const numericMod = {
    params: ["m", "e", "req"],
    body: '{let a=req(4201);a.appServices.open();usesNativeHistoryTimeline:!0}',
  };
  const patchedNum = patchService(numericMod);
  assert.ok(patchedNum);
  assert.match(patchedNum, /a=globalThis\.__codexLinuxLiveTaskListWorkbenchServicesV1=req\(4201\)/);
});

test("findTabManager supports getter exports and named helper functions", () => {
  const getterMod = {
    id: "tabs-getter",
    body: '{let Q=new WeakMap,J=F({panelId:"right"});n.d(t,{AP:()=>(e,t,n)=>("bottom"===n.target&&!e.get(x)&&t.dropDestinations.includes("bottom")?ee:J).openTab(e,t,n),It:()=>J})}',
  };
  assert.deepEqual(findTabManager([getterMod]), [{ id: "tabs-getter", open: "AP", right: "It" }]);

  const helperMod = {
    id: "tabs-helper",
    body: '{let Q=new WeakMap,J=F({panelId:"right"});function doOpen(e,t,n){return("bottom"===n.target&&!e.get(x)&&t.dropDestinations.includes("bottom")?ee:J).openTab(e,t,n)}n.d(t,{AP:()=>doOpen,It:()=>J})}',
  };
  assert.deepEqual(findTabManager([helperMod]), [{ id: "tabs-helper", open: "AP", right: "It" }]);
});

test("patchOpenAction handles shorthand async methods, multi-property destructuring, and unknown routeKind fallback", () => {
  const vm = require("node:vm");
  const mod = {
    params: ["m", "exports", "req"],
    body: '{exports.impl={async runWindowsTabsOpen(t,ctx){let scope=ctx.scope,{placement:p,target:q}=t,id=t.threadId??ctx.sourceThreadId??fallback;let executor=ctx.sourceExecutorTarget;if(q.type==="file"&&executor!==null){return "file"}return "ordinary"}}}',
  };
  const source = patchOpenAction(mod, { id: "tabs", open: "open", right: "right" });
  assert.ok(source);
  const entries = new Map();
  const right = { tabById$: {} };
  const tabs = { right, open(owner, type, options) { entries.set(options.id, { type, options }); } };
  const realm = vm.createContext({
    __codexLinuxLiveTaskListWorkbenchRequestsV1: new Map([[":codex-live-tasks:k1", { threadId: "t1" }]]),
    __codexLinuxLiveTaskListWorkbenchComponentV1: undefined,
  });
  const exports = {};
  vm.runInContext("(function(m,exports,req){" + source.slice(1, -1) + "\n})", realm)({}, exports, () => tabs);
  const scope = { value: { routeKind: "future-thread", conversationId: "t1" }, get: (_atom, id) => entries.get(id) };
  return (async () => {
    await assert.rejects(
      () => exports.impl.runWindowsTabsOpen({ threadId: "t1", target: { type: "file", path: ":codex-live-tasks:k1" } }, { scope, sourceThreadId: "t1" }),
      /Tasks workbench component is not ready/,
    );
    realm.__codexLinuxLiveTaskListWorkbenchComponentV1 = function Tasks() {};
    const opened = await exports.impl.runWindowsTabsOpen({ threadId: "t1", target: { type: "file", path: ":codex-live-tasks:k1" } }, { scope, sourceThreadId: "t1" });
    assert.equal(opened.status, "opened");
    const type = entries.get(opened.tabId).type;
    assert.equal(type.isVisible(scope), true);
    assert.equal(type.isVisible({ value: { routeKind: "future-thread", conversationId: "other" } }), false);
    assert.equal(type.isVisible({ value: null }), false);
  })();
});

test("workbench patch supports split header chunks sharing a module ID and runs full end-to-end panel-to-Workbench handoff", async () => {
  const vm = require("node:vm");
  const { applyTaskListWebviewUiPatch, applyTaskListToolbarPatch } = require("./renderer-ui.js");

  const wrapChunk = (id, modules) =>
    `export const __rspack_esm_id=${id};export const __rspack_esm_ids=[${id}];export const __webpack_modules__={${modules}};`;

  const reqMod =
    'Req(e,t,n){n.d(t,{post:()=>s});var i=n("fetch");async function s(...e){let[t,n]=e,{params:r,select:i,signal:a,source:l,responsePriority:u}=n??{};return o(t,r,i,a,l,u)}' +
    'async function o(e,t,n,a,s,o){let l=(await i._n.getInstance().post(`vscode://codex/${e}`,JSON.stringify(t),a,o)).body;return n?n(l):l}' +
    'function x(n){if("mcp-notification"===n.type)return void(e=>{return e})(n)}var r=n("react");r.useEffect(()=>{});r.useState(0);r.useRef(null);}';
  const headerMod =
    'Hdr(e,t,n){var Q=n("jsx"),On=n("hdr"),Ui=n("ui"),svc=n("svc"),Jl=()=>null;' +
    'function render(o){let r=o.id,ee=!1,g=!1,me=g?"full-bleed":"thread-edge-scroll",ve=g?null:(0,Q.jsx)(Jl,{}),slot;' +
    'svc.appServices.touch();return MainContentLayout({conversationId:o.id,onOpenSubagentsPanel:o.open,' +
    'node:(slot=r==null||ee||g?null:(0,Q.jsx)(On.HeaderAction,{actionId:"codex-conversation-share",align:"end",order:100,children:(0,Q.jsx)(Ui,{conversationId:r})}),slot)})}' +
    'e.exports={render,usesNativeHistoryTimeline:!0};}';
  const tabsMod =
    'Tabs(e,t,n){let F=x=>x,Q=function({panelId:e,tabById$:{}}){return{openTab:(a,b,c)=>F(a,b,c),tabById$:e,panelId:e}}' +
    '({panelId:"right",tabById$:{}});n.d(t,{},{AP:(e,t,n)=>Q.openTab(e,t,n),It:Q})},' +
    'Actions(e,t,n){e.exports={runWindowsTabsOpen:function run(t,ctx){let{target:q}=t,scope=ctx.scope,chosen=t.threadId;let visible=chosen??ctx.sourceThreadId??null;let executor=ctx.sourceExecutorTarget;if("file"===q.type&&null!=executor){return"file"}return"ordinary"}}}';

  // Split header chunk across two assets with identical module ID ("Hdr").
  const root = extractedApp({});
  const asyncDir = path.join(root, "webview", "assets", "async");
  fs.mkdirSync(asyncDir, { recursive: true });
  fs.writeFileSync(path.join(asyncDir, "10.js"), wrapChunk(10, reqMod), "utf8");
  fs.writeFileSync(path.join(asyncDir, "20a.js"), wrapChunk(20, headerMod), "utf8");
  fs.writeFileSync(path.join(asyncDir, "20b.js"), wrapChunk(21, headerMod), "utf8");
  fs.writeFileSync(path.join(asyncDir, "30.js"), wrapChunk(30, tabsMod), "utf8");

  assert.equal(applyTaskListWebviewUiPatch(root).changed, 1);
  assert.equal(applyTaskListToolbarPatch(root).changed, 2);
  const wbRes = applyTaskListWorkbenchPatch(root);
  assert.equal(wbRes.reason ?? null, null);
  assert.equal(wbRes.matched, 1);
  assert.equal(wbRes.changed, 3);
  for (const chunk of ["20a.js", "20b.js"]) {
    assert.ok(fs.readFileSync(path.join(asyncDir, chunk), "utf8").includes("__codexLinuxLiveTaskListWorkbenchRouteV1=true;"));
  }

  // Now run the actual patched modules end-to-end inside a VM browser-like realm.
  const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
  const patchedHeader = fs.readFileSync(path.join(asyncDir, "20a.js"), "utf8");
  const patchedTabs = fs.readFileSync(path.join(asyncDir, "30.js"), "utf8");
  const hdrBody = rspackModules(patchedHeader).find(m => m.id === "Hdr").body;
  const tabsMods = rspackModules(patchedTabs);
  const tabsBody = tabsMods.find(m => m.id === "Tabs").body;
  const actionsBody = tabsMods.find(m => m.id === "Actions").body;

  class El {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = {};
      this.isConnected = false;
      this.scrollTop = 0;
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    hasAttribute(k) { return this.attributes.has(k); }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    appendChild(n) { n.parentElement = this; n.isConnected = this.isConnected; this.children.push(n); return n; }
    replaceChildren(...nodes) { this.children = nodes; }
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    removeEventListener(type, fn) { if (this.listeners.get(type) === fn) this.listeners.delete(type); }
    fire(type, ev = {}) { return this.listeners.get(type)?.({ preventDefault() {}, stopPropagation() {}, ...ev }); }
    contains(n) { return n === this || this.children.some(c => c.contains?.(n)); }
    querySelector() { return null; }
    focus() { doc.activeElement = this; }
    show() { this.open = true; }
    close() { this.open = false; this.fire("close"); }
    remove() { this.isConnected = false; if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(c => c !== this); }
    getBoundingClientRect() { return { left: 200, top: 64, width: 760, height: 600 }; }
  }
  const doc = {
    activeElement: null,
    head: new El("head"),
    body: new El("body"),
    createElement: tag => new El(tag),
    createTextNode: text => ({ nodeType: 3, textContent: String(text), children: [] }),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  doc.body.isConnected = true;

  const winListeners = new Map();
  const openedTabs = new Map();
  let revealCount = 0;
  let tabModuleExports;
  let actionsModuleExports;
  const scope = {
    value: { routeKind: "local-thread", conversationId: "chat-e2e-1" },
    get(_atom, id) { return openedTabs.get(id); },
  };
  const sharedStorage = new Map();
  const realm = vm.createContext({
    document: doc,
    window: {
      innerWidth: 1280, innerHeight: 900,
      addEventListener: (k, fn) => winListeners.set(k, fn),
      removeEventListener: (k, fn) => { if (winListeners.get(k) === fn) winListeners.delete(k); },
    },
    setTimeout, clearTimeout, setInterval, clearInterval,
    crypto: { randomUUID: () => "e2e-nonce-1" },
    localStorage: {
      getItem: k => sharedStorage.get(k) ?? null,
      setItem: (k, v) => sharedStorage.set(k, String(v)),
      removeItem: k => sharedStorage.delete(k),
    },
    MainContentLayout: props => props.node,
    __codexLinuxLiveTaskListHostRequestV1: async () => ({
      ok: true,
      json: { generation: "a".repeat(32), revision: 1, complete: true, nextOffset: null, items: [{ id: "b".repeat(32), text: "E2E task", status: "in_progress" }] },
    }),
  });
  const req = id => {
    if (id === "jsx") return { jsx: (t, p) => ({ type: t, props: p }), jsxs: (t, p) => ({ type: t, props: p }), Fragment: "Fragment" };
    if (id === "react") return {
      useRef: () => ({ current: new El("div") }),
      useEffect: fn => fn(),
      useState: init => [init, () => {}],
    };
    if (id === "hdr") return { HeaderAction: props => props };
    if (id === "ui") return function Share() {};
    if (id === "svc") return {
      appServices: {
        touch() {},
        appActions: {
          runInPrimaryWindow: async payload => actionsModuleExports.runWindowsTabsOpen(payload.action, { scope, sourceThreadId: payload.sourceThreadId }),
        },
      },
    };
    if (id === "Tabs") return tabModuleExports;
    return {};
  };
  req.d = (target, getters, values) => {
    for (const [k, get] of Object.entries(getters ?? {})) Object.defineProperty(target, k, { get, enumerable: true, configurable: true });
    Object.assign(target, values ?? {});
  };

  // Instantiate patched Tabs and Actions modules.
  tabModuleExports = {};
  vm.runInContext(`(function(e,t,n)${tabsBody})`, realm)({}, tabModuleExports, req);
  tabModuleExports.It.openTab = (owner, type, options) => {
    assert.equal(owner, scope);
    assert.equal(options.target, "right");
    assert.equal(options.revealAndFocus, true);
    revealCount += 1;
    openedTabs.set(options.id, { type, props: options.props });
  };
  actionsModuleExports = {};
  const actMod = { exports: actionsModuleExports };
  vm.runInContext(`(function(e,t,n)${actionsBody})`, realm)(actMod, actionsModuleExports, req);
  actionsModuleExports = actMod.exports;

  // Instantiate patched Header module.
  const hdrMod = { exports: {} };
  vm.runInContext(`(function(e,t,n)${hdrBody})`, realm)(hdrMod, hdrMod.exports, req);
  const renderedHeader = hdrMod.exports.render({ id: "chat-e2e-1", open: () => {} });
  const taskEntryEl = renderedHeader.props.children[1];
  const taskButton = taskEntryEl.type(taskEntryEl.props).props.children;
  assert.equal(taskButton.props.disabled, false);

  // Open floating panel via Tasks button, then click "Open in Workbench".
  taskButton.props.onClick({ currentTarget: new El("button") });
  assert.equal(doc.body.children.length, 1);
  const panel = doc.body.children[0];
  const findText = (node, text) => {
    if (node.textContent === text) return node;
    for (const c of node.children || []) { const hit = findText(c, text); if (hit) return hit; }
    return null;
  };
  const workbenchBtn = findText(panel, "Open in Workbench");
  assert.equal(workbenchBtn.disabled, false);
  await workbenchBtn.fire("click");
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(doc.body.children.length, 0, "floating panel closes after opening Workbench");
  assert.equal(openedTabs.size, 1, "right-side Workbench tab is opened");
  assert.equal(revealCount, 1);
  const tabRecord = [...openedTabs.values()][0];
  assert.equal(tabRecord.type.isVisible(scope), true);
  const wbNode = tabRecord.type.Component(tabRecord.props);
  assert.equal(wbNode.props["data-codex-task-list-workbench"], "");

  // Reopening panel and clicking "Open in Workbench" focuses the existing tab ("existing").
  taskButton.props.onClick({ currentTarget: new El("button") });
  await findText(doc.body.children[0], "Open in Workbench").fire("click");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(openedTabs.size, 1);
  assert.equal(revealCount, 2, "existing tab is revealed and focused on second click");
  assert.equal(doc.body.children.length, 0);
});
