"use strict";

// Focused production-boundary tests for the Desktop task list. These use the
// real host composition and real worker/store (no mock policy/proof) except
// where a test explicitly supplies Main's witnesses to prove retirement
// ordering. Fixture policies and mock peers in older files do not qualify
// these tests as live production acceptance.

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { Worker } = require("node:worker_threads");

const { createTaskListHost } = require("./host.js");
const { createTaskListStore } = require("./store.js");
const { createTaskListCoordinator } = require("./coordinator.js");
const { toolNames, applyNativeToolsPatch } = require("./native-tools.js");
const { descriptors: taskListDescriptors } = require("./host-descriptors.js");

const rootThread = { id: "root", sessionId: "root", parentThreadId: null, source: "vscode", threadSource: null };
const updateInput = text => ({ expectedGeneration: null, expectedRevision: 0, operationId: "op-1",
  operations: [{ type: "add", text }] });
const body = result => JSON.parse(result.contentItems[0].text);
const tick = () => new Promise(resolve => setImmediate(resolve));

function disposableRoot(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir());
    assert.match(path.basename(root), new RegExp(`^${prefix.replaceAll("-", "\\-")}`));
    fs.rmSync(root, { recursive: true, force: false });
  });
  return root;
}

function appServerFixture(t, hostOverrides = {}, readThread = async () => rootThread) {
  const root = disposableRoot(t, "codex-task-prod-");
  const listeners = new Set();
  const sent = [];
  const connection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => { if (connection.disposed) throw Error("disconnected"); },
    registerInternalNotificationHandler: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    handleClientResponse: (value, current) => { if (current()) sent.push(value); },
    readThread,
  };
  const host = createTaskListHost({ root,
    bindProfile: async () => ({ profile: "profile", assertCurrent() {}, release() {} }),
    authorizePolicy: async () => ({ assertCurrent() {} }),
    ...hostOverrides });
  const emit = event => { host.ingress.observe(connection, event); for (const listener of [...listeners]) listener(event); };
  const startTurn = (threadId = "root", turnId = "turn") => emit({
    method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
  const request = (id, tool, args, threadId = "root", turnId = "turn") => ({ id,
    method: "item/tool/call", params: { namespace: "codex_app", tool, threadId, turnId, callId: `call-${id}`, arguments: args } });
  return { root, host, connection, sent, emit, startTurn, request };
}

test("real app-server item/tool/call shape reaches the host-resolved root scope", async t => {
  const { root, host, connection, startTurn, request } = appServerFixture(t);
  const unrelated = request(1, "unrelated");
  assert.equal(host.ingress.handle(connection, unrelated), null);
  assert.equal(body(await host.ingress.handle(connection,
    request(2, "desktop_task_list_update", updateInput("No")))).code, "inactive_origin");
  startTurn();
  const accepted = await host.ingress.handle(connection,
    request(3, "desktop_task_list_update", updateInput("Private task")));
  assert.equal(accepted.success, true);
  assert.equal(body(accepted).revision, 1);
  assert.equal(accepted.contentItems[0].text.includes("Private task"), false,
    "receipts never echo row text");
  assert.equal(createTaskListStore(root).read(
    { profile: "profile", rootTask: "root" }, () => {}).items[0].text, "Private task");
  // A forged rootTask argument is rejected and touches no other scope.
  const forged = await host.ingress.handle(connection,
    request(5, "desktop_task_list_update", { ...updateInput("Wrong"), rootTask: "root-b" }));
  assert.equal(body(forged).code, "invalid_request");
  assert.deepEqual(createTaskListStore(root).read(
    { profile: "profile", rootTask: "root-b" }, () => {}).items, []);
  // A subagent thread shape is not a root and creates no list.
  const subagent = appServerFixture(t, {}, async () => ({ ...rootThread, parentThreadId: "parent" }));
  subagent.startTurn();
  assert.equal(body(await subagent.host.ingress.handle(subagent.connection,
    subagent.request(6, "desktop_task_list_update", updateInput("No")))).code, "unsupported_origin");
  assert.deepEqual(createTaskListStore(subagent.root).read(
    { profile: "profile", rootTask: "root" }, () => {}).items, []);
});

test("renderer cannot answer an owned core request and duplicates are consumed once", async t => {
  const { host, connection, sent, startTurn, request } = appServerFixture(t);
  startTurn();
  const input = request(10, "desktop_task_list_update", updateInput("Once"));
  const transport = connection.connection;
  const pending = host.ingress.handle(connection, input);
  assert.equal(host.ingress.allowResponse(connection, { id: 10, result: { success: true } }), false);
  const result = await pending;
  host.ingress.sendResponse(connection, input, result, transport);
  assert.equal(sent.length, 1);
  assert.equal(await host.ingress.handle(connection, input), undefined);
  host.ingress.sendResponse(connection, input, undefined, transport);
  assert.equal(sent.length, 1);
});

test("origin, policy and profile retirement fail closed without phantom writes", async t => {
  // Turn retirement before the core request: inactive origin.
  {
    const { root, host, connection, request } = appServerFixture(t);
    assert.equal(body(await host.ingress.handle(connection,
      request(20, "desktop_task_list_update", updateInput("No")))).code, "inactive_origin");
    assert.equal(createTaskListStore(root).read(
      { profile: "profile", rootTask: "root" }, () => {}).revision, 0);
  }
  // Absent managed policy: proceeds on origin authority (terminal model).
  {
    const { root, host, connection, startTurn, request } = appServerFixture(t, { authorizePolicy: null });
    startTurn();
    const result = await host.ingress.handle(connection,
      request(21, "desktop_task_list_update", updateInput("Allowed")));
    assert.equal(result.success, true);
    assert.equal(createTaskListStore(root).read(
      { profile: "profile", rootTask: "root" }, () => {}).revision, 1);
  }
  // Profile retirement before admission prevents publication.
  {
    let worker;
    class FakeWorker extends EventEmitter {
      postMessage(message) { this.control = new Int32Array(message.control); }
      terminate() { queueMicrotask(() => this.emit("exit", 1)); return Promise.resolve(1); }
    }
    let active = true;
    const root = disposableRoot(t, "codex-task-prod-");
    const listeners = new Set();
    const connection = { hostId: "local", connection: {}, disposed: false,
      isLocalAppServerConnection: () => true,
      captureRequestLifetime: () => () => {},
      registerInternalNotificationHandler: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      async readThread() { return rootThread; } };
    const host = createTaskListHost({ root,
      bindProfile: async () => ({ profile: "profile",
        assertCurrent() { if (!active) throw Error("profile retired"); }, release() {} }),
      authorizePolicy: async () => ({ assertCurrent() {} }),
      workerFactory: () => (worker = new FakeWorker()) });
    host.ingress.observe(connection, { method: "turn/started", params: { threadId: "root", turn: { id: "turn", status: "inProgress" } } });
    const pending = host.ingress.handle(connection, { id: 22, method: "item/tool/call",
      params: { namespace: "codex_app", tool: "desktop_task_list_update", threadId: "root",
        turnId: "turn", callId: "call-22", arguments: updateInput("Must remain absent") } });
    await tick(); assert.ok(worker);
    active = false;
    worker.emit("message", { type: "commit-ready" });
    assert.equal(Atomics.load(worker.control, 0), 2);
    worker.emit("message", { type: "result", result: { ok: false, code: "origin_retired", delivery: "not_applied" } });
    worker.emit("exit", 0);
    assert.equal(body(await pending).delivery, "not_applied");
    assert.equal(createTaskListStore(root).read(
      { profile: "profile", rootTask: "root" }, () => {}).revision, 0);
  }
  // Profile retirement after admission reports unknown, never not_applied.
  {
    let resolveTaskWorker, startingReminders = true;
    const taskWorkerReady = new Promise(resolve => { resolveTaskWorker = resolve; });
    class FakeWorker extends EventEmitter {
      postMessage(message) { this.control = new Int32Array(message.control); }
      terminate() { queueMicrotask(() => this.emit("exit", 1)); return Promise.resolve(1); }
    }
    let active = true;
    const root = disposableRoot(t, "codex-task-prod-");
    const listeners = new Set();
    const connection = { hostId: "local", connection: {}, disposed: false,
      isLocalAppServerConnection: () => true,
      captureRequestLifetime: () => () => {},
      registerInternalNotificationHandler: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      async readThread() { return rootThread; } };
    const host = createTaskListHost({ root,
      bindProfile: async () => ({ profile: "profile",
        assertCurrent() { if (!active) throw Error("profile retired"); }, release() {} }),
      authorizePolicy: async () => ({ assertCurrent() {} }),
      workerFactory: filename => {
        if (startingReminders) {
          startingReminders = false;
          return new Worker(filename, { workerData: { root: path.join(root, "reminders"), storeKind: "reminders" } });
        }
        const taskWorker = new FakeWorker();
        resolveTaskWorker(taskWorker);
        return taskWorker;
      } });
    host.ingress.observe(connection, { method: "turn/started", params: { threadId: "root", turn: { id: "turn", status: "inProgress" } } });
    const pending = host.ingress.handle(connection, { id: 23, method: "item/tool/call",
      params: { namespace: "codex_app", tool: "desktop_task_list_update", threadId: "root",
        turnId: "turn", callId: "call-23", arguments: updateInput("Maybe applied") } });
    const worker = await Promise.race([taskWorkerReady, pending.then(() => assert.fail("Task update did not start"))]);
    worker.emit("message", { type: "commit-ready" });
    assert.equal(Atomics.load(worker.control, 0), 1);
    active = false;
    worker.emit("message", { type: "result", result: { ok: true,
      value: { generation: "a".repeat(32), revision: 1, replayed: false }, delivery: "committed" } });
    worker.emit("exit", 0);
    assert.equal(body(await pending).delivery, "unknown");
  }
});

test("durable receipts survive reopen and fresh coordinators; conflicts never replay", async t => {
  const root = disposableRoot(t, "codex-task-prod-");
  const scope = { profile: "profile", rootTask: "root" };
  const input = { expectedGeneration: null, expectedRevision: 0, operationId: "once",
    operations: [{ type: "add", text: "Kept" }] };
  const beforeRestart = createTaskListCoordinator({ root });
  const first = await beforeRestart.start({ kind: "update", scope, input, assertCurrent: () => {} }).result;
  assert.equal(first.ok, true); assert.equal(first.delivery, "committed");
  // Simulated restart: new store and coordinator instances, no in-memory hold.
  const afterRestart = createTaskListCoordinator({ root });
  const replay = await afterRestart.start({ kind: "update", scope, input, assertCurrent: () => {} }).result;
  assert.equal(replay.ok, true); assert.equal(replay.value.replayed, true);
  assert.equal(replay.value.revision, first.value.revision);
  const conflict = await afterRestart.start({ kind: "update", scope,
    input: { ...input, operations: [{ type: "add", text: "Different" }] }, assertCurrent: () => {} }).result;
  assert.equal(conflict.code, "operation_conflict");
  const stale = await afterRestart.start({ kind: "update", scope, input: {
    expectedGeneration: null, expectedRevision: 0, operationId: "new-op",
    operations: [{ type: "add", text: "Stale" }] }, assertCurrent: () => {} }).result;
  assert.equal(stale.code, "revision_conflict");
  assert.equal(createTaskListStore(root).read(scope, () => {}).revision, first.value.revision);
});

test("state identity mismatch across restart refuses startup", async t => {
  const base = disposableRoot(t, "codex-task-prod-");
  const parent = path.join(base, "parent"), root = path.join(parent, "state");
  fs.mkdirSync(parent, { mode: 0o700 });
  fs.mkdirSync(root, { mode: 0o700 });
  const identityFile = path.join(parent, "identity.json");
  const args = { root, bindProfile: async () => ({ profile: "profile", assertCurrent() {}, release() {} }),
    authorizePolicy: async () => ({ assertCurrent() {} }),
    stateIdentity: { identityFile, expectedParent: parent } };
  createTaskListHost(args);
  fs.renameSync(root, path.join(parent, "original-state"));
  fs.mkdirSync(root, { mode: 0o700 });
  assert.throws(() => createTaskListHost(args), /state_identity_mismatch/);
});

test("presentation order and patch descriptors preserve terminal and ACP families", () => {
  const ids = taskListDescriptors.map(d => d.id);
  assert.deepEqual(ids, ["live-task-list-main-bridge", "live-task-list-native-tools", "live-task-list-core-hook", "live-task-list-mcp-hook", "live-task-list-renderer-ui", "live-task-list-toolbar", "live-task-list-workbench"]);
  const orders = taskListDescriptors.map(d => d.order);
  const postWebview = taskListDescriptors.filter(d => d.phase === "extracted-app:post-webview");
  assert.ok(postWebview.every(d => d.order > 20770), "task-list applies after ACP core/mcp origins");
  assert.equal(taskListDescriptors.filter(d => d.phase === "main-bundle").length, 1);
  assert.ok(taskListDescriptors.every(d => d.ciPolicy === "optional"));
  // Apply on a minimal webview fixture and confirm the upstream terminal
  // case survives alongside both task-list cases (rendered as refusals).
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-compose-"));
  try {
    const assets = path.join(root, "webview", "assets", "async"); fs.mkdirSync(assets, { recursive: true });
    const chunk = (id, modules) => `export const __rspack_esm_id=${id};export const __rspack_esm_ids=[${id}];export const __webpack_modules__={${modules}};`;
    const initial = chunk(1,
      'T(e,t,n){let z="read_thread_terminal";n.d(t,{},{handler:async function(){return{sensitive:{tool:z}}},def:{name:z,description:"Read the current app terminal output",inputSchema:{}},id:z})},' +
      'I(e,t,n){var x=n("T");let eager=new Set([x.def.name]);function getTools(){return [0,x.def,...[]]}n.d(t,{getTools:()=>getTools,eager:()=>eager})},' +
      'Claim(e,t,n){async function run(e){if(y?.aborted||null!=p.appServices.dynamicToolCalls&&' +
      '!await p.appServices.dynamicToolCalls.tryClaimExecution({callId:p.callId,hostId:h,threadId:th,turnId:p.turnId})||y?.aborted)return!1;' +
      'let k=async()=>{return!1};return await async function({isCancelled:r},i){return await i()}' +
      '({isCancelled:k},async(t,r)=>{let a;try{({executeDynamicToolCallRequest:a}=await ' +
      'Promise.all([n.e(5)]).then(()=>n("D")))}catch(e){return!1}' +
      'return!await k()&&a(e,{onToolResult:t,installedBundleVersion:r})})}},' +
      'Req(e,t,n){n.d(t,{post:()=>s});var i=n("fetch");async function s(...e){let[t,n]=e,{params:r,select:i,signal:a,source:l,responsePriority:u}=n??{};return o(t,r,i,a,l,u)}' +
      'async function o(e,t,n,a,s,o){let l=(await i._n.getInstance().post(`vscode://codex/${e}`,JSON.stringify(t),a,o)).body;return n?n(l):l}}');
    const execution = chunk(5,
      'D(e,t,n){n.d(t,{executeDynamicToolCallRequest:()=>dispatch});var v=n("T"),req=n("Req"),i=n("normalize");let allowed=new Set([v.id]);' +
      'async function dispatch({scope:s,serverRequest:q,hostId:h,queryClient:j,signal:signal,transport:z,callerSource:c="codex"},{onToolResult:o}){' +
      'let result,{id:k,params:p}=q,{threadId:thread,tool:tool}=p;if(!allowed.has(tool))return "unavailable";' +
      'switch(tool){case v.id:{let x=(0,i.f)(thread);result=await Promise.resolve("terminal");break}default:result="unknown"}return result}}');
    fs.writeFileSync(path.join(assets, "1.js"), initial);
    fs.writeFileSync(path.join(assets, "5.js"), execution);
    assert.equal(applyNativeToolsPatch(root).changed, 2);
    assert.deepEqual(applyNativeToolsPatch(root), { matched: 2, changed: 0 });
    const source = fs.readFileSync(path.join(assets, "5.js"), "utf8");
    for (const name of toolNames) assert.equal(source.split(`case \`${name}\`:`).length, 2);
    // Execute the patched dispatcher for a task-list tool: refusal, no throw.
    const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
    const execModule = rspackModules(source)[0];
    const requireModule = id => ({ T: { def: { name: "read_thread_terminal" }, id: "read_thread_terminal" },
      Req: { post() {} }, normalize: { f: value => value } })[id];
    requireModule.d = (target, getters, values) => {
      for (const [key, get] of Object.entries(getters ?? {})) Object.defineProperty(target, key, { get });
      Object.assign(target, values ?? {});
    };
    const exports = {};
    vm.runInNewContext(`(function(e,t,n)${execModule.body})`)({}, exports, requireModule);
    const result = exports.executeDynamicToolCallRequest(
      { scope: {}, serverRequest: { id: 1, params: { threadId: "task", turnId: "turn", callId: "call",
        tool: "desktop_task_list_read", arguments: {} } }, hostId: "local", queryClient: {},
        signal: new AbortController().signal, transport: "dynamic" }, {});
    return Promise.resolve(result).then(value => {
      assert.equal(JSON.parse(value.contentItems[0].text).code, "core_origin_required");
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("MCP pipe never authenticates without a host peer witness", async t => {
  const { host, connection, startTurn, request } = appServerFixture(t);
  startTurn();
  const input = request(50, "desktop_task_list_read");
  host.ingress.observe(connection, { method: "item/started", params: { threadId: input.params.threadId,
    turnId: input.params.turnId, item: { id: input.params.callId, type: "mcpToolCall",
      server: "codex_app", tool: input.params.tool, status: "inProgress", arguments: input.params.arguments } } });
  const mcp = { callerSource: "codex", hostId: "local", params: input.params };
  assert.equal(body(await host.ingress.handleMcp(() => connection, mcp,
    new AbortController().signal)).code, "mcp_peer_unverified");
});
