"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const vm = require("node:vm");
const { createAcpNativeMainRelay, createAcpNativeUtilityRelay } = require("./host-native-relay.js");
const { createTaskListIngress } = require("../live-task-list/ingress.js");
const { createTaskListCoordinator } = require("../live-task-list/coordinator.js");
const { mkdirSync, mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { observePlanApproval, checkPlanApproval, explainPlanApproval, coreIngress, mcpIngress,
  observeMcpSource } = require("./host-native-origin.js");

class RelayPort extends EventEmitter {
  start() {}
  postMessage(data) {
    const other = this.other;
    if (!other) throw Error("closed test port");
    const message = structuredClone(data);
    queueMicrotask(() => { if (this.other) other.emit("message", { data: message }); });
  }
  close() {
    const other = this.other;
    if (!other) return;
    this.other = null;
    other.other = null;
    this.emit("close");
    other.emit("close");
  }
}

class RelayChannel {
  constructor() {
    this.port1 = new RelayPort();
    this.port2 = new RelayPort();
    this.port1.other = this.port2;
    this.port2.other = this.port1;
  }
}

test("Task List reads use the observed utility connection", async t => {
  const replayRoot = mkdtempSync(path.join(tmpdir(), "task-list-relay-"));
  const signal = new AbortController();
  t.after(() => {
    signal.abort();
    rmSync(replayRoot, { recursive: true, force: true });
  });
  const mainContext = { Buffer };
  const createMain = vm.runInNewContext("(" + createAcpNativeMainRelay.toString() + ")", mainContext);
  const createUtility = vm.runInNewContext("(" + createAcpNativeUtilityRelay.toString() + ")", { Buffer });
  const main = createMain(() => {}, () => {}, () => {}, RelayChannel);
  const utility = createUtility(() => {});
  const [port] = main.createPort("local", signal.signal, new EventEmitter());
  const facade = {
    hostId: "local",
    getConnectionState: () => "connected",
    captureRequestLifetime: () => () => {},
    getLocalProcessId: () => process.pid,
  };
  const raw = {
    hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true,
  };
  main.bind(facade);
  utility.bind(port, () => raw, new EventEmitter());
  const bridged = main.connection(facade);
  let reads = 0;
  const ingress = createTaskListIngress({
    replayRoot,
    authenticateMcp: async (_request, connection) => {
      assert.equal(connection, bridged);
      assert.equal(connection.getLocalProcessId(), process.pid);
      return { assertCurrent() {} };
    },
    resolveScope: async () => "test-scope",
    coordinator: { start({ kind }) {
      assert.equal(kind, "read");
      reads++;
      return { result: Promise.resolve({ ok: true, delivery: "read", value: { rows: [] } }) };
    } },
  });
  mainContext.__codexLinuxLiveTaskListIngressV1 = ingress;
  const params = {
    namespace: "codex_app", tool: "desktop_task_list_read",
    threadId: "fixture-thread", turnId: "fixture-turn", callId: "fixture-call", arguments: { limit: 1 },
  };
  const request = { callerSource: "codex", hostId: "local", params };
  utility.observe(raw, { method: "turn/started", params: {
    threadId: params.threadId, turn: { id: params.turnId, status: "inProgress" },
  } }, "notification");
  utility.observe(raw, { method: "item/started", params: {
    threadId: params.threadId, turnId: params.turnId, item: {
      id: params.callId, type: "mcpToolCall", server: "codex_app", tool: params.tool,
      status: "inProgress", arguments: params.arguments,
    },
  } }, "notification");
  const rejected = await ingress.handleMcp(() => facade, request, signal.signal);
  assert.equal(JSON.parse(rejected.contentItems[0].text).reason, "local_connection_unavailable");
  const result = await ingress.handleMcp(() => main.connection(facade), request, signal.signal);
  assert.equal(result.success, true);
  assert.equal(reads, 1);
});

test("reminders tools cross the utility relay into the observed task-list ingress", async t => {
  // The utility process sees the app-server's item/started event; Main's
  // task-list ingress needs that exact item before it can accept the native
  // MCP call. This is the production seam that regressed as
  // mcp_source_unverified/item_not_observed for reminders while the task-list
  // tools already crossed it. The real coordinator/worker/store backs the
  // create and readback, so this is a provider-free end-to-end path rather
  // than a registration-only check.
  const base = mkdtempSync(path.join(tmpdir(), "task-list-relay-reminders-"));
  const replayRoot = path.join(base, "task-list");
  const remindersRoot = path.join(base, "reminders");
  mkdirSync(replayRoot, { mode: 0o700 });
  mkdirSync(remindersRoot, { mode: 0o700 });
  const signal = new AbortController();
  t.after(() => {
    signal.abort();
    rmSync(base, { recursive: true, force: true });
  });
  const mainContext = { Buffer };
  const createMain = vm.runInNewContext("(" + createAcpNativeMainRelay.toString() + ")", mainContext);
  const createUtility = vm.runInNewContext("(" + createAcpNativeUtilityRelay.toString() + ")", { Buffer });
  const main = createMain(() => {}, () => {}, () => {}, RelayChannel);
  const utility = createUtility(() => {});
  const [port] = main.createPort("local", signal.signal, new EventEmitter());
  const facade = {
    hostId: "local",
    getConnectionState: () => "connected",
    captureRequestLifetime: () => () => {},
    getLocalProcessId: () => process.pid,
  };
  const raw = {
    hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true,
  };
  main.bind(facade);
  utility.bind(port, () => raw, new EventEmitter());
  const ingress = createTaskListIngress({
    replayRoot,
    authenticateMcp: async () => ({ assertCurrent() {} }),
    resolveScope: async () => ({ profile: "fixture-profile", rootTask: "fixture-root" }),
    coordinator: createTaskListCoordinator({ root: replayRoot, storeKind: "task-list" }),
    remindersCoordinator: createTaskListCoordinator({ root: remindersRoot, storeKind: "reminders" }),
  });
  mainContext.__codexLinuxLiveTaskListIngressV1 = ingress;
  const threadId = "fixture-thread", turnId = "fixture-turn";
  const payload = result => JSON.parse(result.contentItems[0].text);
  const notify = event => utility.observe(raw, event, "notification");
  const flush = () => new Promise(setImmediate);
  const call = async (tool, callId, args) => {
    const params = { namespace: "codex_app", tool, threadId, turnId, callId, arguments: args };
    notify({ method: "item/started", params: { threadId, turnId, item: {
      id: callId, type: "mcpToolCall", server: "codex_app", tool,
      status: "inProgress", arguments: args,
    } } });
    await flush();
    return ingress.handleMcp(() => main.connection(facade),
      { callerSource: "codex", hostId: "local", params }, signal.signal);
  };
  notify({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
  const created = payload(await call("desktop_reminders_update", "fixture-call-create", {
    expectedGeneration: null, expectedRevision: 0, operationId: "fixture-op",
    operations: [{ type: "create", text: "fixture reminder" }],
  }));
  assert.equal(created.ok, true);
  assert.equal(created.revision, 1);
  const read = payload(await call("desktop_reminders_read", "fixture-call-read", { offset: 0, limit: 64 }));
  assert.equal(read.ok, true);
  assert.equal(read.items.length, 1);
  assert.equal(read.items[0].text, "fixture reminder");
  assert.equal(read.items[0].source, "main");
});

test("the utility relay forwards only allowlisted codex_app task and reminder items", () => {
  // The relay is a trust boundary. Adding reminders must not turn it into a
  // pass-through for arbitrary codex_app tools or for another server's item
  // that happens to reuse a reminder tool name.
  class CapturePort extends EventEmitter {
    constructor() { super(); this.sent = []; }
    start() {}
    postMessage(data) { this.sent.push(structuredClone(data)); }
    close() {}
  }
  const utility = createAcpNativeUtilityRelay(() => {});
  const port = new CapturePort();
  const raw = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true };
  utility.bind(port, () => raw, new EventEmitter());
  const params = { threadId: "fixture-thread", turnId: "fixture-turn" };
  utility.observe(raw, { method: "turn/started", params: {
    threadId: params.threadId, turn: { id: params.turnId, status: "inProgress" },
  } }, "notification");
  const item = (overrides) => ({ method: "item/started", params: { ...params, item: {
    id: "fixture-call", type: "mcpToolCall", server: "codex_app", tool: "desktop_reminders_read",
    status: "inProgress", arguments: { limit: 64 }, ...overrides,
  } } });
  utility.observe(raw, item({}), "notification");
  utility.observe(raw, item({ id: "other-server", server: "other_app" }), "notification");
  utility.observe(raw, item({ id: "unknown-tool", tool: "desktop_unknown_read" }), "notification");
  utility.observe(raw, item({ id: "wrong-type", type: "commandExecution", tool: undefined }), "notification");
  const forwarded = port.sent.filter(message => message?.type === "notification" &&
    message.event?.method === "item/started");
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].event.params.item.tool, "desktop_reminders_read");
  assert.equal(forwarded[0].event.params.item.server, "codex_app");
});

test("the private native relay preserves exact approval and tool origin across the utility split", async () => {
  const source = { threadId: "test-thread", turnId: "test-turn", callId: "test-call" };
  const signal = new AbortController();
  const main = createAcpNativeMainRelay(observePlanApproval, observeMcpSource, coreIngress, RelayChannel);
  const utilityObserver = vm.runInNewContext("(" + observePlanApproval.toString() + ")", { require, Buffer });
  const utility = createAcpNativeUtilityRelay(utilityObserver);
  const ownerPort = new EventEmitter();
  const utilityOwnerPort = new EventEmitter();
  const [port] = main.createPort("local", signal.signal, ownerPort);
  const raw = { hostId: "local", isLocalAppServerConnection: () => true, connection: {},
    captureRequestLifetime: () => () => {}, registerInternalNotificationHandler: () => () => {} };
  let lifetimeEpoch = 1, connectionState = "connecting";
  const stateChanges = new EventEmitter();
  const facade = {
    hostId: "local",
    getConnectionState: () => connectionState,
    registerInternalConnectionStateHandler(handler) {
      stateChanges.on("state", handler);
      return () => stateChanges.off("state", handler);
    },
    captureRequestLifetime() {
      const expected = lifetimeEpoch;
      return () => {
        if (lifetimeEpoch !== expected) throw Error("connection retired");
      };
    }
  };
  main.bind(facade);
  utility.bind(port, () => raw, utilityOwnerPort);
  const flush = () => new Promise(setImmediate);
  const notify = (method, params) => utility.observe(raw, { method, params }, "notification");
  const authorizes = () => checkPlanApproval(source, undefined, { autoApprove: true });
  const activeTurn = () => notify("turn/started", { threadId: source.threadId,
    turn: { id: source.turnId, status: "inProgress" } });
  const requester = { ...source, namespace: "codex_app", tool: "acp_send_child_task",
    arguments: { target_mode: "read-only", completion: "dispatch", message: "fixture message" } };
  const attempt = (params, dispatch) => mcpIngress(() => main.connection(facade),
    { hostId: "local", callerSource: "codex", params }, signal.signal, dispatch, coreIngress);
  const oldDispatcher = globalThis.__codexLinuxAcpCoreDispatchV1;
  try {
    activeTurn();
    notify("item/started", { ...source, item: { type: "mcpToolCall", server: "codex_app", status: "inProgress",
      id: source.callId, tool: requester.tool, arguments: requester.arguments } });
    await flush();
    assert.equal(authorizes(), false);
    connectionState = "connected";
    stateChanges.emit("state", connectionState);
    assert.ok(authorizes());
    assert.equal(checkPlanApproval(source), false);
    assert.equal(checkPlanApproval({ ...source, turnId: "different" }, undefined, { autoApprove: true }), false);

    let invoked = 0;
    const dispatch = async (origin) => {
      origin.assertCurrent();
      assert.equal(origin.turnId, source.turnId);
      invoked++;
      return { ok: true };
    };
    const changed = { ...requester, arguments: { ...requester.arguments, message: "modified" } };
    assert.equal((await attempt(changed, dispatch)).success, false);
    assert.equal(invoked, 0);
    assert.equal((await attempt(requester, dispatch)).success, true);

    globalThis.__codexLinuxAcpCoreDispatchV1 = dispatch;
    const request = { id: 42, method: "item/tool/call", params: { ...requester, callId: "another-call" } };
    const direct = await coreIngress(raw, request, () => utility.dispatch(raw, request));
    assert.equal(direct.success, true);
    assert.equal(invoked, 2);

    utility.observe(raw, {
      id: 1, method: "item/tool/requestUserInput", params: { ...source,
        questions: [{ id: "decision", header: "Approval", options: [{ label: "Approve" }, { label: "Decline" },
          { label: "Give feedback" }] }] }
    }, "request");
    await flush();
    assert.equal(authorizes(), false);
    assert.equal(explainPlanApproval(source), "input-pending");
    utility.observe(raw, { id: 1, result: { answers: { decision: { answers: ["Decline"] } } } }, "response");
    await flush();
    assert.equal(authorizes(), false);
    assert.equal(explainPlanApproval(source), "explicit-refusal");

    // The old synchronous lease and its plan proof do not follow a replacement.
    lifetimeEpoch++;
    assert.equal(authorizes(), false);
    raw.connection = {};
    const nextTurn = { ...source, turnId: "another-turn" };
    notify("turn/started", { threadId: nextTurn.threadId, turn: { id: nextTurn.turnId, status: "inProgress" } });
    await flush();
    assert.equal(authorizes(), false);
    assert.equal(checkPlanApproval(nextTurn, undefined, { autoApprove: true }), true);
    utilityOwnerPort.emit("close");
    assert.equal(checkPlanApproval(nextTurn, undefined, { autoApprove: true }), false);
  } finally {
    globalThis.__codexLinuxAcpCoreDispatchV1 = oldDispatcher;
    signal.abort();
  }
});
