"use strict";

// Main-bridge patch tests. The loader is executed against a staged
// host-desktop.js and a mock app-server owner to prove the bootstrap and
// view fetch route without packaging.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const {
  HOST_MARKER, ROUTES, HANDLER_MAP_ANCHOR, hostLoaderSource, hostRouteEntriesSource, hostFetchSource,
  applyTaskListMainBridgePatch, descriptors, READ_DECLINE_ERROR,
} = require("./main-bridge.js");
const { createTaskListStore } = require("./store.js");

test("main bridge descriptor loads as main-bundle after the ACP bridge", () => {
  assert.deepEqual(descriptors.map(d => d.id), ["live-task-list-main-bridge"]);
  assert.equal(descriptors[0].phase, "main-bundle");
  assert.equal(descriptors[0].order, 20763);
  assert.equal(descriptors[0].ciPolicy, "optional");
  assert.equal(typeof descriptors[0].apply, "function");
});

test("handler-map patch registers view routes and is idempotent without clobbering ACP", () => {
  const source = 'const handlers={"set-remote-wsl-connections-enabled":async({enabled:a})=>{}};';
  const patched = applyTaskListMainBridgePatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyTaskListMainBridgePatch(patched), patched);
  // The generator and the verifier must agree: the exact generated entries
  // appear once. The view (read) entry declines explicitly; the status entry
  // keeps forwarding (it needs no owner).
  assert.equal(patched.split(hostRouteEntriesSource()).length, 2);
  assert.ok(patched.includes(READ_DECLINE_ERROR));
  assert.ok(patched.includes(`"${ROUTES.read}":async(__codexTaskListParams)=>{return{ok:!1,error:"${READ_DECLINE_ERROR}"}}`));
  assert.ok(patched.includes(`"${ROUTES.status}":async(__codexTaskListParams)=>`));
  assert.ok(patched.includes(HOST_MARKER));
  // Existing handler-map content is preserved.
  assert.ok(patched.includes('"set-remote-wsl-connections-enabled":async({enabled:a})=>{}'));
});

const signedAsar = process.env.CODEX_TASK_LIST_INSTALLED_ASAR;
test("task-list main bridge patches the selected app's main bundle", { skip: !signedAsar && 'set CODEX_TASK_LIST_INSTALLED_ASAR to the signed extracted app.asar' }, t => {
  const fd = fs.openSync(signedAsar, "r"); t.after(() => fs.closeSync(fd));
  const size = fs.fstatSync(fd).size, header = Buffer.alloc(16);
  assert.equal(fs.readSync(fd, header, 0, header.length, 0), header.length);
  const headerBytes = header.readUInt32LE(12), base = 8 + header.readUInt32LE(4);
  assert.ok(headerBytes > 0 && headerBytes <= 16 * 1024 * 1024 && base <= size);
  const raw = Buffer.alloc(headerBytes);
  assert.equal(fs.readSync(fd, raw, 0, raw.length, 16), raw.length);
  const files = JSON.parse(raw).files[".vite"].files.build.files, owners = [];
  for (const [name, entry] of Object.entries(files)) {
    if (!name.endsWith(".js") || !Number.isSafeInteger(entry.size) || typeof entry.offset !== "string") continue;
    const offset = Number(entry.offset);
    assert.ok(Number.isSafeInteger(offset) && offset >= 0 && entry.size >= 0 && entry.size <= 80 * 1024 * 1024 &&
      base + offset + entry.size <= size);
    const buffer = Buffer.alloc(entry.size);
    assert.equal(fs.readSync(fd, buffer, 0, buffer.length, base + offset), buffer.length);
    const text = buffer.toString("utf8");
    if (text.includes(HANDLER_MAP_ANCHOR) ||
        text.includes("this.fetchWrapper.handleRequest(") && text.includes('case"cancel-fetch":')) owners.push(text);
  }
  assert.equal(owners.length, 1, "the selected app has one task-list main-bridge owner");
  const patched = applyTaskListMainBridgePatch(owners[0]);
  assert.ok(owners[0].includes(HOST_MARKER) || patched !== owners[0]);
  assert.doesNotThrow(() => new vm.Script(patched));
  assert.equal(applyTaskListMainBridgePatch(patched), patched);
  assert.ok(patched.includes(HOST_MARKER));
  if (owners[0].includes(HANDLER_MAP_ANCHOR)) assert.ok(patched.includes(READ_DECLINE_ERROR));
  else {
    assert.ok(patched.includes(hostFetchSource()));
    assert.match(patched, /codexLinuxLiveTaskListFetch\([\w$]+,message=>this\.chunkedMessageSender\.sendInlineMessageForView\([\w$]+,message\),this\)\)break;/);
  }
});

test("fetch sources expose the host fetch route and per-request owner handoff", () => {
  const fetch = require("./main-bridge.js").hostFetchSource();
  assert.ok(fetch.includes("codexLinuxLiveTaskListFetch"));
  assert.ok(fetch.includes("vscode://codex/"));
  assert.ok(fetch.includes("linux-live-task-list-read"));
  assert.ok(fetch.includes("linux-live-task-list-status"));
  // The fetch clause refuses unrelated routes (returns false).
  assert.ok(fetch.includes("hasOwnProperty.call"));
});

test("view fetch forwards the actual per-request owner and leaves unrelated routes alone", async () => {
  const calls = [], owner = { appServerConnectionRegistry: {} };
  const context = { globalThis: { __codexLinuxLiveTaskListRouteV1: async (action, params, source) => {
    calls.push({ action, threadId: params.threadId, source });
    return { ok: true, json: { items: [{ text: "Bridge task" }] } };
  } } };
  const fetch = vm.runInNewContext(`${hostFetchSource()}\ncodexLinuxLiveTaskListFetch`, context);
  let response;
  assert.equal(await fetch({ url: `vscode://codex/${ROUTES.read}`, requestId: "request",
    body: JSON.stringify({ threadId: "root" }) }, value => { response = value; }, owner), true);
  assert.equal(calls.length, 1); assert.equal(calls[0].source, owner);
  assert.equal(calls[0].action, "read"); assert.equal(calls[0].threadId, "root");
  assert.equal(JSON.parse(response.bodyJsonString).json.items[0].text, "Bridge task");
  assert.equal(await fetch({ url: "vscode://codex/other", requestId: "other" }, () => {
    throw Error("unrelated route was intercepted");
  }, owner), false);
});

test("installed loader serves status and a scope-bound view read through the staged host", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-bridge-"));
  t.after(() => {
    assert.equal(path.dirname(base), os.tmpdir());
    fs.rmSync(base, { recursive: true, force: true });
  });
  const staged = path.join(base, "staged");
  fs.mkdirSync(staged, { mode: 0o700 });
  fs.copyFileSync(path.join(__dirname, "host-desktop.js"), path.join(staged, "host-desktop.js"));
  fs.copyFileSync(path.join(__dirname, "peer-auth.js"), path.join(staged, "peer-auth.js"));
  fs.copyFileSync(path.join(__dirname, "connection-shape.js"), path.join(staged, "connection-shape.js"));
  fs.copyFileSync(path.join(__dirname, "host.js"), path.join(staged, "host.js"));
  fs.copyFileSync(path.join(__dirname, "ingress.js"), path.join(staged, "ingress.js"));
  fs.copyFileSync(path.join(__dirname, "replay-index.js"), path.join(staged, "replay-index.js"));
  fs.copyFileSync(path.join(__dirname, "coordinator.js"), path.join(staged, "coordinator.js"));
  fs.copyFileSync(path.join(__dirname, "store.js"), path.join(staged, "store.js"));
  fs.copyFileSync(path.join(__dirname, "store-worker.js"), path.join(staged, "store-worker.js"));
  fs.copyFileSync(path.join(__dirname, "host-state-identity.js"), path.join(staged, "host-state-identity.js"));
  const stateRoot = path.join(base, "state");
  process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR = staged;
  // Seed one row through the store so the snapshot route has data.
  const { ensureStateIdentity } = require("./host-state-identity.js");
  ensurePrivateDir(stateRoot);
  function ensurePrivateDir(dir) {
    fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  }
  const identityParent = path.join(path.dirname(stateRoot), `.${path.basename(stateRoot)}-identity`);
  ensurePrivateDir(identityParent);
  ensureStateIdentity({ root: stateRoot, expectedParent: identityParent, identityFile: path.join(identityParent, 'identity.json') });
  createTaskListStore(stateRoot).update({ profile: stateRoot, rootTask: "root" }, () => {},
    { expectedGeneration: null, expectedRevision: 0, operationId: "op-1",
      operations: [{ type: "add", text: "Bridge task" }] });
  // The staged host installs and the view route reads through the
  // explicit per-request connection (the bridge's owner handoff).
  const { installTaskListHost } = require("./host-desktop.js");
  const connection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
    async readThread(threadId) { return { id: threadId, sessionId: threadId,
      parentThreadId: null, source: "vscode", threadSource: null }; },
  };
  const installed = installTaskListHost({ root: stateRoot, profile: stateRoot, getConnection: () => connection });
  t.after(() => { installed.uninstall(); delete process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR; });
  assert.equal(globalThis.__codexLinuxLiveTaskListIngressV1, installed.ingress);
  assert.equal(installed.policyStatus.held, false);
  const view = await installed.readSnapshot({ threadId: "root", connection });
  assert.equal(view.items[0].text, "Bridge task");
  assert.equal(view.complete, true);
  void hostLoaderSource;
  void hostRouteEntriesSource;
});

// The Desktop registry hands out the public app-server client facade, which
// does not carry the raw connection's identity surface. The view route must
// still serve the task list through it instead of refusing the host.
function publicClientFacade({ hostId = "local", kind = "local", state = "connected" } = {}) {
  let generation = 0;
  return {
    hostId,
    hostConfig: { id: hostId, display_name: "Local", kind },
    isLocal: kind === "local",
    getConnectionState: () => state,
    captureRequestLifetime: () => {
      const captured = generation;
      return () => { if (captured !== generation) throw Error("App server request source retired"); };
    },
    registerInternalNotificationHandler: () => () => {},
    async readThread(id) { return { id, sessionId: id, parentThreadId: null, source: "vscode", threadSource: null }; },
  };
}

test("the view route serves the task list through the public app-server client facade", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-facade-"));
  const priorFeatureDir = process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR;
  const priorState = process.env.XDG_STATE_HOME;
  t.after(() => {
    delete globalThis.__codexLinuxLiveTaskListIngressV1;
    delete globalThis.__codexLinuxLiveTaskListBindPipeV1;
    delete globalThis.__codexLinuxLiveTaskListRouteV1;
    if (priorFeatureDir === undefined) delete process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR;
    else process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR = priorFeatureDir;
    if (priorState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = priorState;
    fs.rmSync(base, { recursive: true, force: true });
  });
  const staged = path.join(base, "staged");
  fs.mkdirSync(staged, { mode: 0o700 });
  for (const file of ["host-desktop.js", "peer-auth.js", "connection-shape.js", "host.js", "ingress.js", "replay-index.js",
    "coordinator.js", "store.js", "store-worker.js", "host-state-identity.js"]) {
    fs.copyFileSync(path.join(__dirname, file), path.join(staged, file));
  }
  const xdgState = path.join(base, "xdg-state");
  process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR = staged;
  process.env.XDG_STATE_HOME = xdgState;
  const stateRoot = path.join(xdgState, "codex-desktop", "live-task-list");
  const profile = path.join(base, "profile");
  const { ensureStateIdentity } = require("./host-state-identity.js");
  fs.mkdirSync(stateRoot, { mode: 0o700, recursive: true });
  const identityParent = path.join(path.dirname(stateRoot), `.${path.basename(stateRoot)}-identity`);
  fs.mkdirSync(identityParent, { mode: 0o700, recursive: true });
  ensureStateIdentity({ root: stateRoot, expectedParent: identityParent,
    identityFile: path.join(identityParent, "identity.json") });
  createTaskListStore(stateRoot).update({ profile, rootTask: "root" }, () => {},
    { expectedGeneration: null, expectedRevision: 0, operationId: "op-1",
      operations: [{ type: "add", text: "Facade task" }] });
  const shimRequire = id => id === "electron" ? { app: { getPath: () => profile } } : require(id);
  new Function("require", "process", hostLoaderSource())(shimRequire, process);
  const route = globalThis.__codexLinuxLiveTaskListRouteV1;
  assert.equal(typeof route, "function");
  const facade = publicClientFacade();
  const owner = { appServerConnectionRegistry: { getMaybeConnection: name => name === "local" ? facade : null } };
  const view = await route("read", { threadId: "root" }, owner);
  assert.equal(view.ok, true, JSON.stringify(view));
  assert.equal(view.json.items[0].text, "Facade task");
  // A host that is not the local one is still refused.
  const foreign = publicClientFacade({ hostId: "ssh-1", kind: "ssh" });
  foreign.isLocal = false;
  const foreignOwner = { appServerConnectionRegistry: { getMaybeConnection: () => foreign } };
  const refused = await route("read", { threadId: "root" }, foreignOwner);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "The local app-server connection is unavailable");
});

test("handler-map execution declines the view explicitly and serves status through the owning connection", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-handler-"));
  t.after(() => {
    assert.equal(path.dirname(base), os.tmpdir());
    fs.rmSync(base, { recursive: true, force: true });
    delete globalThis.__codexLinuxLiveTaskListIngressV1;
    delete globalThis.__codexLinuxLiveTaskListBindPipeV1;
    delete globalThis.__codexLinuxLiveTaskListRouteV1;
    delete process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR;
    delete process.env.XDG_STATE_HOME;
  });
  const staged = path.join(base, "staged");
  fs.mkdirSync(staged, { mode: 0o700 });
  for (const file of ["host-desktop.js", "peer-auth.js", "connection-shape.js", "host.js", "ingress.js", "replay-index.js", "coordinator.js",
    "store.js", "store-worker.js", "host-state-identity.js"]) {
    fs.copyFileSync(path.join(__dirname, file), path.join(staged, file));
  }
  process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR = staged;
  process.env.XDG_STATE_HOME = path.join(base, "xdg-state");
  const source = 'const handlers={"set-remote-wsl-connections-enabled":async({enabled:a})=>{}};';
  const patched = applyTaskListMainBridgePatch(source);
  assert.notEqual(patched, source);
  // Evaluate the patched bundle with a real staged loader and capture the
  // handlers object exactly as the main bundle defines it.
  const realRequire = require;
  const shimRequire = id => id === "electron" ? { app: { getPath: () => path.join(base, "profile") } } : realRequire(id);
  const evaluate = new Function("require", "process", "module", "exports",
    patched + "\nreturn handlers;");
  const handlers = evaluate(shimRequire, process, { exports: {} }, {});
  assert.ok(handlers && typeof handlers === "object");
  assert.equal(typeof globalThis.__codexLinuxLiveTaskListRouteV1, "function");
  // Owning connection: the object that owns the app-server registry, like
  // the fetch route's `this` (handleMessage owner).
  const connection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
    async readThread(threadId) { return { id: threadId, sessionId: threadId,
      parentThreadId: null, source: "vscode", threadSource: null }; },
  };
  const owner = { appServerConnectionRegistry: { getMaybeConnection: name => name === "local" ? connection : null } };
  // The handler map is dispatched as handlers[route](params) (receiver is the
  // handlers object), as .call(owner, params), and as an extracted function.
  // None of these may be assumed to carry the owner: the view declines
  // explicitly in every shape instead of assuming `this` is the connection
  // or failing as "connection unavailable".
  const readHandler = handlers[ROUTES.read];
  assert.equal(typeof readHandler, "function");
  const shapes = [
    ["method-call", () => handlers[ROUTES.read]({ threadId: "root" })],
    ["call(owner)", () => readHandler.call(owner, { threadId: "root" })],
    ["extracted", () => readHandler({ threadId: "root" })],
  ];
  for (const [label, run] of shapes) {
    const result = await run();
    assert.deepEqual(result, { ok: false, error: READ_DECLINE_ERROR },
      `read via handler map must decline explicitly (${label})`);
    assert.notEqual(result.error, "The local app-server connection is unavailable");
  }
  // Status needs no owner, so it still serves through the handler map with
  // the real staged loader, regardless of `this`.
  const statusHandler = handlers[ROUTES.status];
  assert.equal(typeof statusHandler, "function");
  const status = await statusHandler({});
  assert.deepEqual(status, { ok: true, json: { installed: true, policyHeld: false, reason: "origin_and_feature_authority" } });
  const statusViaOwner = await statusHandler.call(owner, {});
  assert.deepEqual(statusViaOwner, status);
});

test("the staged memory feature is loaded into the authenticated Desktop ingress", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codex-memory-bridge-"));
  const priorFeatureDir = process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR;
  const priorState = process.env.XDG_STATE_HOME;
  t.after(() => {
    delete globalThis.__codexLinuxLiveTaskListIngressV1;
    delete globalThis.__codexLinuxLiveTaskListBindPipeV1;
    delete globalThis.__codexLinuxLiveTaskListRouteV1;
    if (priorFeatureDir === undefined) delete process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR;
    else process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR = priorFeatureDir;
    if (priorState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = priorState;
    fs.rmSync(base, { recursive: true, force: true });
  });
  const staged = path.join(base, "live-task-list"), memory = path.join(base, "memory-access");
  fs.mkdirSync(staged); fs.mkdirSync(memory);
  for (const file of ["host-desktop.js", "peer-auth.js", "connection-shape.js", "host.js", "ingress.js", "replay-index.js", "coordinator.js",
    "store.js", "store-worker.js", "host-state-identity.js"]) fs.copyFileSync(path.join(__dirname, file), path.join(staged, file));
  fs.writeFileSync(path.join(memory, "memory-reader.js"),
    "exports.createMemoryReader=()=>({call:async(_tool,_args,check)=>{check();return {hits:[{text:'fixture'}]}}});");
  process.env.CODEX_LINUX_TASK_LIST_FEATURE_DIR = staged;
  process.env.XDG_STATE_HOME = path.join(base, "state");
  const shimRequire = id => id === "electron" ? { app: { getPath: () => path.join(base, "profile") } } : require(id);
  new Function("require", "process", hostLoaderSource())(shimRequire, process);
  const ingress = globalThis.__codexLinuxLiveTaskListIngressV1;
  assert.ok(ingress);
  const connection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
    async readThread(id) { return { id, sessionId: id, parentThreadId: null, source: "vscode", threadSource: null }; } };
  ingress.observe(connection, { method: "turn/started", params: { threadId: "root", turn: { id: "turn", status: "inProgress" } } });
  const result = await ingress.handle(connection, { id: 1, method: "item/tool/call", params: {
    namespace: "codex_app", tool: "desktop_memory_search", threadId: "root", turnId: "turn",
    callId: "call", arguments: { query: "fixture" } } });
  assert.equal(result.success, true);
  assert.equal(JSON.parse(result.contentItems[0].text).hits[0].text, "fixture");
});
