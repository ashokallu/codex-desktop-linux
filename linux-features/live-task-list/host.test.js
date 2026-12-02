"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const test = require("node:test");
const { createTaskListHost } = require("./host.js");
const { createTaskListStore } = require("./store.js");

const rootThread = { id: "root", sessionId: "root", parentThreadId: null, source: "vscode", threadSource: null };
const input = { expectedGeneration: null, expectedRevision: 0, operationId: "one", operations: [{ type: "add", text: "Task" }] };
const body = result => JSON.parse(result.contentItems[0].text);
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-host-test-"));
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^codex-task-host-test-/);
    fs.rmSync(root, { recursive: true, force: false });
  });
  const listeners = new Set();
  let active = true, releases = 0, policyReleases = 0, reads = 0;
  const profile = { profile: "profile", assertCurrent() { if (!active) throw Error("profile retired"); }, release() { releases++; } };
  const connection = { hostId: "local", connection: {}, disposed: false, isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => {}, registerInternalNotificationHandler: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    async readThread(id, options) { reads++; assert.equal(id, "root"); assert.deepEqual(options, { includeTurns: false }); return rootThread; } };
  const host = createTaskListHost({ root, bindProfile: async (_origin, actual) => { assert.equal(actual, connection); return profile; },
    authorizePolicy: async () => ({ assertCurrent() {}, release() { policyReleases++; } }), ...overrides });
  const emit = event => { host.ingress.observe(connection, event); for (const listener of [...listeners]) listener(event); };
  emit({ method: "turn/started", params: { threadId: "root", turn: { id: "turn", status: "inProgress" } } });
  const request = { id: 1, method: "item/tool/call", params: { namespace: "codex_app", tool: "desktop_task_list_update",
    threadId: "root", turnId: "turn", callId: "call", arguments: input } };
  return { root, host, connection, request, retireProfile: () => { active = false; },
    counts: () => ({ releases, policyReleases, reads }) };
}

test("host composition binds the profile to the exact local connection and releases its leases", async t => {
  const { root, host, connection, request, counts } = fixture(t);
  assert.equal(body(await host.ingress.handle(connection, request)).ok, true);
  assert.deepEqual(counts(), { releases: 1, policyReleases: 1, reads: 1 });
  assert.equal(createTaskListStore(root).read({ profile: "profile", rootTask: "root" }, () => {}).items[0].text, "Task");
});

test("absent managed policy proceeds on origin authority and releases leases", async t => {
  const { root, host, connection, request, counts } = fixture(t, { authorizePolicy: null });
  const result = await host.ingress.handle(connection, request);
  assert.equal(result.success, true);
  assert.equal(body(result).revision, 1);
  assert.equal(counts().releases, 1);
  assert.equal(counts().policyReleases, 0);
  assert.equal(createTaskListStore(root).read({ profile: "profile", rootTask: "root" }, () => {}).revision, 1);
});

test("a refining managed check that retires blocks the write", async t => {
  let checks = 0;
  const { root, host, connection, request, counts } = fixture(t, {
    authorizePolicy: async () => ({ assertCurrent() { if (++checks === 2) throw Error("managed deny"); } }),
  });
  const result = await host.ingress.handle(connection, request);
  assert.equal(result.success, false);
  assert.equal(body(result).delivery, "not_applied");
  assert.equal(counts().releases, 1);
  assert.equal(createTaskListStore(root).read({ profile: "profile", rootTask: "root" }, () => {}).revision, 0);
});

test("profile retirement before publication prevents the worker's commit", async t => {
  let worker;
  class FakeWorker extends EventEmitter {
    postMessage(message) { this.control = new Int32Array(message.control); }
    terminate() { queueMicrotask(() => this.emit("exit", 1)); return Promise.resolve(1); }
  }
  const { root, host, connection, request, retireProfile, counts } = fixture(t, { workerFactory: () => (worker = new FakeWorker()) });
  const pending = host.ingress.handle(connection, request);
  await tick(); assert.ok(worker);
  retireProfile(); worker.emit("message", { type: "commit-ready" });
  assert.equal(Atomics.load(worker.control, 0), 2);
  worker.emit("message", { type: "result", result: { ok: false, code: "origin_retired", delivery: "not_applied" } });
  worker.emit("exit", 0);
  assert.equal(body(await pending).delivery, "not_applied");
  assert.equal(counts().releases, 1);
  assert.equal(createTaskListStore(root).read({ profile: "profile", rootTask: "root" }, () => {}).revision, 0);
});

test("profile retirement after admission reports an unknown publication", async t => {
  let worker;
  class FakeWorker extends EventEmitter {
    postMessage(message) { this.control = new Int32Array(message.control); }
    terminate() { queueMicrotask(() => this.emit("exit", 1)); return Promise.resolve(1); }
  }
  const { host, connection, request, retireProfile, counts } = fixture(t, { workerFactory: () => (worker = new FakeWorker()) });
  const pending = host.ingress.handle(connection, request);
  await tick(); worker.emit("message", { type: "commit-ready" });
  assert.equal(Atomics.load(worker.control, 0), 1);
  retireProfile();
  worker.emit("message", { type: "result", result: { ok: true, value: { revision: 1 }, delivery: "committed" } });
  worker.emit("exit", 0);
  assert.equal(body(await pending).delivery, "unknown");
  assert.equal(counts().releases, 1);
});

test("profile retirement while the local thread is being read releases the lease", async t => {
  let resolveThread;
  const { root, host, connection, request, retireProfile, counts } = fixture(t);
  connection.readThread = () => new Promise(resolve => { resolveThread = resolve; });
  const pending = host.ingress.handle(connection, request);
  await tick(); retireProfile(); resolveThread(rootThread);
  assert.equal(body(await pending).delivery, "not_applied");
  assert.equal(counts().releases, 1);
  assert.equal(createTaskListStore(root).read({ profile: "profile", rootTask: "root" }, () => {}).revision, 0);
});

test("an asynchronous profile witness is refused and released", async t => {
  let releases = 0;
  const { root, host, connection, request } = fixture(t, { bindProfile: async () => ({ profile: "profile",
    async assertCurrent() { return true; }, release() { releases++; } }) });
  assert.equal(body(await host.ingress.handle(connection, request)).ok, false);
  assert.equal(releases, 1);
  assert.equal(createTaskListStore(root).read({ profile: "profile", rootTask: "root" }, () => {}).revision, 0);
});

test("rejected asynchronous lease cleanup does not change the completed result", async t => {
  const { host, connection, request } = fixture(t, {
    bindProfile: async () => ({ profile: "profile", assertCurrent() {}, release() { return Promise.reject(Error("cleanup failed")); } }),
    authorizePolicy: async () => ({ assertCurrent() {}, release() { return Promise.reject(Error("cleanup failed")); } }),
  });
  assert.equal(body(await host.ingress.handle(connection, request)).ok, true);
  await tick();
});
