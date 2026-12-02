"use strict";

// Production host registration tests. These install the real
// installTaskListHost (no mock bindProfile/authorizePolicy) and drive it
// through a mock local app-server connection whose shape matches the real
// AppServerConnection used by the core hook.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createDesktopProfileBinder, installTaskListHost, resolveTaskListStateRoot } = require("./host-desktop.js");
const { createTaskListStore } = require("./store.js");

const rootThread = { id: "root", sessionId: "root", parentThreadId: null, source: "vscode", threadSource: null };
const body = result => JSON.parse(result.contentItems[0].text);

test("the installed host requires a Desktop profile rather than sharing the state root", () => {
  assert.throws(() => installTaskListHost({ root: "/unused" }), /invalid task-list desktop profile/);
});

test("profile leases remove their notification listeners when released", async () => {
  const listeners = new Set();
  const connection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    async readThread() {} };
  const bind = createDesktopProfileBinder({ profile: "desktop-profile" });
  for (let i = 0; i < 5; i++) {
    const lease = await bind({ hostId: "local", threadId: "root", turnId: "turn", callId: `call-${i}` }, connection);
    assert.equal(listeners.size, 1);
    lease.release();
    lease.release();
    assert.equal(listeners.size, 0);
  }
});

test("the installed host detects state-directory replacement during use and on restart", async t => {
  const { base, stateRoot, installed, connection } = fixture(t);
  fs.renameSync(stateRoot, path.join(base, "original-state"));
  fs.mkdirSync(stateRoot, { mode: 0o700 });
  await assert.rejects(installed.readSnapshot({ threadId: "root", connection }), error => error?.code === "state_identity_mismatch");
  installed.uninstall();
  assert.throws(() => installTaskListHost({ root: stateRoot, profile: "desktop-profile", getConnection: () => connection }),
    error => error?.code === "state_identity_mismatch");
});

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-desktop-"));
  t.after(() => {
    assert.equal(path.dirname(base), os.tmpdir());
    assert.match(path.basename(base), /^codex-task-desktop-/);
    fs.rmSync(base, { recursive: true, force: false });
  });
  const stateRoot = path.join(base, "state");
  const listeners = new Set();
  let disposed = false;
  const connection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => { if (connection.disposed) throw Error("disconnected"); },
    registerInternalNotificationHandler: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    async readThread(threadId) {
      assert.equal(threadId, "root");
      return { ...rootThread, id: threadId, sessionId: threadId };
    },
  };
  const installed = installTaskListHost({ root: stateRoot, profile: "desktop-profile",
    getConnection: () => connection });
  t.after(() => installed.uninstall());
  const emit = event => { installed.ingress.observe(connection, event); for (const listener of [...listeners]) listener(event); };
  const startTurn = () => emit({ method: "turn/started",
    params: { threadId: "root", turn: { id: "turn", status: "inProgress" } } });
  return { base, stateRoot, connection, installed, emit, startTurn };
}

test("installed host registers the ingress global and serves a real tool call", async t => {
  const { installed, connection, startTurn, stateRoot } = fixture(t);
  assert.equal(globalThis.__codexLinuxLiveTaskListIngressV1, installed.ingress);
  assert.equal(installed.policyStatus.held, false);
  assert.equal(installed.policyStatus.reason, "origin_and_feature_authority");
  startTurn();
  const result = await installed.ingress.handle(connection, { id: 1, method: "item/tool/call",
    params: { namespace: "codex_app", tool: "desktop_task_list_update", threadId: "root",
      turnId: "turn", callId: "call", arguments: { expectedGeneration: null, expectedRevision: 0,
        operationId: "op-1", operations: [{ type: "add", text: "Host task" }] } } });
  assert.equal(result.success, true);
  assert.equal(body(result).revision, 1);
  assert.equal(createTaskListStore(stateRoot).read(
    { profile: "desktop-profile", rootTask: "root" }, () => {}).items[0].text, "Host task");
});

test("policy and profile retire on turn, account and connection death without phantom writes", async t => {
  const { installed, connection, emit, stateRoot } = fixture(t);
  // Turn retirement.
  installed.ingress.observe(connection, { method: "turn/started",
    params: { threadId: "root", turn: { id: "turn-a", status: "inProgress" } } });
  emit({ method: "turn/completed", params: { threadId: "root", turn: { id: "turn-a" } } });
  const retired = await installed.ingress.handle(connection, { id: 2, method: "item/tool/call",
    params: { namespace: "codex_app", tool: "desktop_task_list_update", threadId: "root",
      turnId: "turn-a", callId: "call-2", arguments: { expectedGeneration: null, expectedRevision: 0,
        operationId: "op-2", operations: [{ type: "add", text: "No" }] } } });
  assert.equal(body(retired).code, "inactive_origin");
  // Account change invalidates pending work and the connection itself.
  installed.ingress.observe(connection, { method: "turn/started",
    params: { threadId: "root", turn: { id: "turn-b", status: "inProgress" } } });
  emit({ method: "account/updated", params: {} });
  const afterAccount = await installed.ingress.handle(connection, { id: 3, method: "item/tool/call",
    params: { namespace: "codex_app", tool: "desktop_task_list_read", threadId: "root",
      turnId: "turn-b", callId: "call-3", arguments: {} } });
  assert.equal(body(afterAccount).code, "request_unavailable");
  // Connection death invalidates the snapshot route too.
  connection.disposed = true;
  await assert.rejects(installed.readSnapshot({ threadId: "root" }), error => error?.code === "unsupported_origin");
  assert.equal(createTaskListStore(stateRoot).read(
    { profile: "desktop-profile", rootTask: "root" }, () => {}).revision, 0);
});

test("view snapshot is scope-bound to one root and never writes", async t => {
  const { installed, connection, stateRoot } = fixture(t);
  // Seed through the host-owned store; the model route is held and cannot
  // create rows. The snapshot must still serve the owner's own list.
  createTaskListStore(stateRoot).update({ profile: "desktop-profile", rootTask: "root" }, () => {},
    { expectedGeneration: null, expectedRevision: 0, operationId: "op-10",
      operations: [{ type: "add", text: "Visible" }] });
  const view = await installed.readSnapshot({ threadId: "root" });
  assert.equal(view.items[0].text, "Visible");
  assert.equal(view.complete, true);
  // Non-root threads are refused and leak nothing.
  connection.readThread = async () => ({ ...rootThread, parentThreadId: "parent" });
  await assert.rejects(installed.readSnapshot({ threadId: "root" }), error => error?.code === "unsupported_origin");
  // Snapshot reads do not advance the revision.
  const before = createTaskListStore(stateRoot).read({ profile: "desktop-profile", rootTask: "root" }, () => {}).revision;
  connection.readThread = async threadId => ({ ...rootThread, id: threadId, sessionId: threadId });
  await installed.readSnapshot({ threadId: "root" });
  assert.equal(createTaskListStore(stateRoot).read({ profile: "desktop-profile", rootTask: "root" }, () => {}).revision, before);
});

test("the view snapshot is served through the public app-server client facade", async t => {
  const { installed, stateRoot } = fixture(t);
  createTaskListStore(stateRoot).update({ profile: "desktop-profile", rootTask: "root" }, () => {},
    { expectedGeneration: null, expectedRevision: 0, operationId: "op-20",
      operations: [{ type: "add", text: "Through the facade" }] });
  // The Desktop registry hands out a public client facade: it carries the
  // connection lifecycle, not the raw connection's identity surface.
  let generation = 0;
  const facade = {
    hostId: "local",
    hostConfig: { id: "local", display_name: "Local", kind: "local" },
    isLocal: true,
    getConnectionState: () => "connected",
    captureRequestLifetime: () => {
      const captured = generation;
      return () => { if (captured !== generation) throw Error("App server request source retired"); };
    },
    registerInternalNotificationHandler: () => () => {},
    async readThread(threadId) { return { ...rootThread, id: threadId, sessionId: threadId }; },
  };
  const view = await installed.readSnapshot({ threadId: "root", connection: facade });
  assert.equal(view.items[0].text, "Through the facade");
  // A transport that retires mid-read refuses instead of serving a stale list.
  const retiring = { ...facade, async readThread(threadId) {
    generation += 1;
    return { ...rootThread, id: threadId, sessionId: threadId };
  } };
  await assert.rejects(installed.readSnapshot({ threadId: "root", connection: retiring }),
    /lease|retired/);
  // A facade that is not the local host refuses too.
  const foreign = { ...facade, hostId: "ssh-1", isLocal: false,
    hostConfig: { id: "ssh-1", display_name: "SSH", kind: "ssh" } };
  await assert.rejects(installed.readSnapshot({ threadId: "root", connection: foreign }),
    error => error?.code === "unsupported_origin");
});

test("state root resolves under XDG state without a mandatory config gate", () => {
  assert.equal(
    resolveTaskListStateRoot({ XDG_STATE_HOME: "/xdg/state", HOME: "/home/u" }, () => "/home/u"),
    path.join("/xdg/state", "codex-desktop", "live-task-list"));
  assert.equal(
    resolveTaskListStateRoot({ HOME: "/home/u" }, () => "/home/u"),
    path.join("/home/u", ".local", "state", "codex-desktop", "live-task-list"));
  assert.equal(resolveTaskListStateRoot({ HOME: "" }, () => null), null);
});

test("the view route times its read and records a content-free performance summary", async t => {
  const measured = fixture(t);
  createTaskListStore(measured.stateRoot).update({ profile: "desktop-profile", rootTask: "root" }, () => {},
    { expectedGeneration: null, expectedRevision: 0, operationId: "op-perf",
      operations: [{ type: "add", text: "Measured" }] });
  await measured.installed.readSnapshot({ threadId: "root", connection: measured.connection,
    perf: { renders: 3, rowsRendered: 300, refreshes: 2 } });
  const summary = JSON.parse(fs.readFileSync(path.join(measured.stateRoot, "perf.json"), "utf8"));
  assert.equal(summary.host.reads, 1);
  assert.ok(Number.isFinite(summary.host.lastReadMs) && summary.host.lastReadMs >= 0);
  assert.equal(summary.renderer.renders, 3);
  assert.equal(summary.renderer.rowsRendered, 300);
  assert.equal(summary.renderer.refreshes, 2);
  assert.equal(summary.renderer.fetches, 0, "an absent counter reads as zero");
  assert.equal(summary.rendererReported, true, "the host knows the renderer reported");
  // The summary carries counts only: no thread id, no row text, no path.
  assert.equal(JSON.stringify(summary).includes("root"), false);
  assert.equal(JSON.stringify(summary).includes("Measured"), false);

  // An unknown key refuses the whole payload instead of storing part of it.
  const refused = fixture(t);
  await refused.installed.readSnapshot({ threadId: "root", connection: refused.connection,
    perf: { renders: 1, threadId: "root" } });
  const rejected = JSON.parse(fs.readFileSync(path.join(refused.stateRoot, "perf.json"), "utf8"));
  assert.equal(rejected.renderer.renders, 0);
  assert.equal(rejected.rendererReported, false, "a refused payload is not a report");
});
