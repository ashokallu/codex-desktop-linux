"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createTaskListCoordinator } = require("./coordinator.js");

function fixture(t, workerFactory) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-worker-test-"));
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir()); assert.match(path.basename(root), /^codex-task-worker-test-/);
    fs.rmSync(root, { recursive: true, force: false });
  });
  return { root, coordinator: createTaskListCoordinator({ root, ...(workerFactory ? { workerFactory } : {}) }),
    scope: { profile: "profile", rootTask: "root" } };
}
const input = { expectedGeneration: null, expectedRevision: 0, operationId: "one", operations: [{ type: "add", text: "Task" }] };
const current = () => {};
const tick = () => new Promise(resolve => setImmediate(resolve));
class FakeWorker extends EventEmitter {
  postMessage(message) { this.control = new Int32Array(message.control); }
  terminate() { queueMicrotask(() => this.emit("exit", 1)); return Promise.resolve(1); }
}
const finishWorker = (worker, result) => { worker.emit("message", { type: "result", result }); worker.emit("exit", 0); };
async function retryHeldRead(coordinator, scope, workers) {
  const retry = coordinator.start({ kind: "read", scope, input: {}, assertCurrent: current });
  await tick();
  finishWorker(workers.at(-1), { ok: false, code: "reconciliation_required", delivery: "not_applied" });
  return retry.result;
}

test("a real worker publishes and reads a durable task list", async t => {
  const { coordinator, scope } = fixture(t);
  const update = coordinator.start({ kind: "update", scope, input, assertCurrent: current });
  const saved = await update.result;
  assert.equal(saved.ok, true); assert.equal(saved.delivery, "committed"); assert.equal(saved.value.revision, 1);
  const read = coordinator.start({ kind: "read", scope, input: {}, assertCurrent: current });
  const observed = await read.result;
  assert.equal(observed.ok, true); assert.equal(observed.value.items[0].text, "Task");
});

test("a real worker compacts receipts and replays the original request", async t => {
  const { root, coordinator, scope } = fixture(t);
  const first = require("./store.js").createTaskListStore(root).update(scope, current, input);
  const recordPath = path.join(root, fs.readdirSync(root).find(name => name.endsWith(".json")));
  const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  for (let revision = 2; revision <= 4096; revision++) record.receipts.push({
    operationId: `earlier-${revision}`, fingerprint: "0".repeat(64), revision, addedIds: [],
  });
  record.revision = 4096;
  fs.writeFileSync(recordPath, JSON.stringify(record), { mode: 0o600 });
  const next = coordinator.start({ kind: "update", scope, assertCurrent: current,
    input: { expectedGeneration: first.generation, expectedRevision: 4096, operationId: "next",
      operations: [{ type: "update", itemId: first.addedIds[0], status: "completed" }] } });
  assert.equal((await next.result).value.revision, 4097);
  const replay = coordinator.start({ kind: "update", scope, input, assertCurrent: current });
  const observed = await replay.result;
  assert.equal(observed.delivery, "previously_committed");
  assert.deepEqual(observed.value, { ...first, replayed: true });
});

test("retirement before admission prevents publication and leaves queued work isolated", async t => {
  const workers = [], { coordinator, scope } = fixture(t, () => { const worker = new FakeWorker(); workers.push(worker); return worker; });
  const first = coordinator.start({ kind: "update", scope, input, assertCurrent: current });
  const queued = coordinator.start({ kind: "update", scope, input: { ...input, operationId: "two" }, assertCurrent: current });
  await tick(); assert.equal(workers.length, 1);
  assert.equal(queued.retire().state, "settled");
  assert.equal((await queued.result).delivery, "not_applied");
  assert.equal(first.retire().state, "retirement_pending");
  assert.equal(Atomics.load(workers[0].control, 0), 2);
  workers[0].emit("message", { type: "commit-ready" });
  assert.equal(Atomics.load(workers[0].control, 0), 2);
  finishWorker(workers[0], { ok: false, code: "origin_retired", delivery: "not_applied" });
  assert.equal((await first.result).delivery, "not_applied");
  assert.equal(workers.length, 1);
});

test("asynchronous peer verification admits only a current successful publication", async t => {
  const workers = [], { coordinator, scope } = fixture(t, () => {
    const worker = new FakeWorker(); workers.push(worker); return worker;
  });
  for (const scenario of ["allowed", "retired", "failed"]) {
    let finishVerification;
    const check = () => {};
    check.verifyCurrent = () => new Promise(resolve => { finishVerification = resolve; });
    const job = coordinator.start({ kind: "update", scope, input: { ...input, operationId: scenario }, assertCurrent: check });
    await tick();
    const worker = workers.at(-1);
    worker.emit("message", { type: "commit-ready" });
    await tick();
    assert.equal(Atomics.load(worker.control, 0), 0, "verification must not block the event loop or admit early");
    if (scenario === "retired") job.retire();
    finishVerification(scenario !== "failed");
    await tick();
    const admitted = scenario === "allowed";
    assert.equal(Atomics.load(worker.control, 0), admitted ? 1 : 2);
    finishWorker(worker, admitted ? { ok: true, value: { revision: 1 }, delivery: "committed" } :
      { ok: false, code: "origin_retired", delivery: "not_applied" });
    assert.equal((await job.result).delivery, admitted ? "committed" : "not_applied");
  }
});

test("late verification cannot admit a worker that already exited", async t => {
  let worker, finishVerification;
  const { coordinator, scope } = fixture(t, () => (worker = new FakeWorker()));
  const check = () => {};
  check.verifyCurrent = () => new Promise(resolve => { finishVerification = resolve; });
  const job = coordinator.start({ kind: "update", scope, input, assertCurrent: check });
  await tick();
  worker.emit("message", { type: "commit-ready" });
  await tick();
  finishWorker(worker, { ok: false, code: "origin_retired", delivery: "not_applied" });
  assert.equal((await job.result).delivery, "not_applied");
  finishVerification(true);
  await tick();
  assert.notEqual(Atomics.load(worker.control, 0), 1, "an exited worker cannot be admitted later");
});

test("a retired queued entry cannot remove a newer queue for the same task", async t => {
  const workers = [], { coordinator, scope } = fixture(t, () => { const worker = new FakeWorker(); workers.push(worker); return worker; });
  const retired = coordinator.start({ kind: "update", scope, input, assertCurrent: current });
  retired.retire();
  const first = coordinator.start({ kind: "update", scope, input: { ...input, operationId: "two" }, assertCurrent: current });
  await tick();
  const second = coordinator.start({ kind: "update", scope, input: { ...input, operationId: "three" }, assertCurrent: current });
  await tick();
  assert.equal(workers.length, 1, "the new queue remains the sole owner of the task");
  workers[0].emit("message", { type: "commit-ready" });
  finishWorker(workers[0], { ok: true, value: { revision: 1 }, delivery: "committed" });
  assert.equal((await first.result).delivery, "committed");
  await tick(); assert.equal(workers.length, 2);
  finishWorker(workers[1], { ok: false, code: "revision_conflict", delivery: "not_applied" });
  assert.equal((await second.result).code, "revision_conflict");
});

test("different tasks share a bounded worker pool and waiting tasks make progress", async t => {
  const workers = [], { coordinator, scope } = fixture(t, () => { const worker = new FakeWorker(); workers.push(worker); return worker; });
  const jobs = Array.from({ length: 6 }, (_, index) => coordinator.start({ kind: "read",
    scope: { ...scope, rootTask: `root-${index}` }, input: {}, assertCurrent: current }));
  await tick(); assert.equal(workers.length, 4);
  const finish = worker => finishWorker(worker, { ok: true, value: {}, delivery: "read" });
  finish(workers[0]); await tick(); assert.equal(workers.length, 5);
  finish(workers[1]); await tick(); assert.equal(workers.length, 6);
  for (const worker of workers.slice(2)) finish(worker);
  assert.equal((await Promise.all(jobs.map(job => job.result))).every(value => value.ok), true);
});

test("the global waiting queue refuses excess work and frees capacity when retired", async t => {
  const { coordinator, scope } = fixture(t, () => new FakeWorker());
  const jobs = Array.from({ length: 128 }, (_, index) => coordinator.start({ kind: "read",
    scope: { ...scope, rootTask: `root-${index}` }, input: {}, assertCurrent: current }));
  const overflow = coordinator.start({ kind: "read", scope: { ...scope, rootTask: "overflow" }, input: {}, assertCurrent: current });
  for (const job of jobs) job.retire();
  assert.equal((await overflow.result).code, "queue_full");
  assert.equal((await Promise.all(jobs.map(job => job.result))).every(value => value.code === "origin_retired"), true);
  const available = coordinator.start({ kind: "read", scope: { ...scope, rootTask: "available" }, input: {}, assertCurrent: current });
  assert.equal(available.retire().state, "settled");
  assert.equal((await available.result).code, "origin_retired");
});

test("repeated cancelled tasks do not accumulate scheduled work while workers are busy", async t => {
  const workers = [], { coordinator, scope } = fixture(t, () => { const worker = new FakeWorker(); workers.push(worker); return worker; });
  const active = Array.from({ length: 4 }, (_, index) => coordinator.start({ kind: "read",
    scope: { ...scope, rootTask: `busy-${index}` }, input: {}, assertCurrent: current }));
  await tick(); assert.equal(workers.length, 4);
  for (let index = 0; index < 2000; index++) {
    const cancelled = coordinator.start({ kind: "read", scope: { ...scope, rootTask: `cancelled-${index}` },
      input: {}, assertCurrent: current });
    cancelled.retire();
  }
  assert.equal(coordinator.snapshot().queued, 0);
  assert.equal(coordinator.snapshot().readyScopes, 0);
  const waiting = coordinator.start({ kind: "read", scope: { ...scope, rootTask: "waiting" }, input: {}, assertCurrent: current });
  const finish = worker => finishWorker(worker, { ok: true, value: {}, delivery: "read" });
  finish(workers[0]); await tick(); assert.equal(workers.length, 5);
  for (const worker of workers.slice(1)) finish(worker);
  assert.equal((await Promise.all([...active, waiting].map(job => job.result))).every(value => value.ok), true);
});

test("retirement after admission waits for the durable result", async t => {
  const workers = [], { coordinator, scope } = fixture(t, () => { const worker = new FakeWorker(); workers.push(worker); return worker; });
  const job = coordinator.start({ kind: "update", scope, input, assertCurrent: current });
  await tick(); workers[0].emit("message", { type: "commit-ready" });
  assert.equal(Atomics.load(workers[0].control, 0), 1);
  const retirement = job.retire(); assert.equal(retirement.state, "retirement_pending");
  let settled = false; retirement.settled.then(() => { settled = true; }); await tick(); assert.equal(settled, false);
  finishWorker(workers[0], { ok: true, value: { revision: 1, replayed: false }, delivery: "committed" });
  assert.equal((await retirement.settled).delivery, "committed");
});

test("a lost worker can reconcile on a later request after it exits", async t => {
  const workers = [], { coordinator, scope } = fixture(t, () => { const worker = new FakeWorker(); workers.push(worker); return worker; });
  const job = coordinator.start({ kind: "update", scope, input, assertCurrent: current });
  await tick(); workers[0].emit("message", { type: "commit-ready" });
  workers[0].emit("error", Error("lost worker"));
  assert.equal((await job.result).delivery, "unknown");
  assert.equal(coordinator.snapshot().heldScopes, 1);
  assert.deepEqual(coordinator.snapshot().heldReasons, { unknownDelivery: 1, reconciliationRequired: 0 });
  assert.equal((await retryHeldRead(coordinator, scope, workers)).code, "reconciliation_required");
  const recovered = coordinator.start({ kind: "read", scope, input: {}, assertCurrent: current });
  await tick(); finishWorker(workers.at(-1), { ok: true, value: { revision: 1 }, delivery: "read" });
  assert.equal((await recovered.result).ok, true);
  assert.equal(coordinator.snapshot().heldScopes, 0);
});

test("an idle held scope stays visible until a later request reconciles it", async t => {
  const workers = [], { coordinator, scope } = fixture(t, () => {
    const worker = new FakeWorker(); workers.push(worker); return worker;
  });
  const first = coordinator.start({ kind: "update", scope, input, assertCurrent: current });
  await tick();
  workers[0].emit("message", { type: "commit-ready" });
  workers[0].emit("error", Error("lost worker"));
  assert.equal((await first.result).delivery, "unknown");
  await tick(); await tick();
  assert.equal(coordinator.snapshot().heldScopes, 1, "an empty queue must not erase the held state");

  const cancelled = coordinator.start({ kind: "read", scope, input: {}, assertCurrent: current });
  cancelled.retire();
  assert.equal((await cancelled.result).code, "origin_retired");
  await tick();
  assert.equal(coordinator.snapshot().heldScopes, 1, "a cancelled retry did not reconcile the scope");

  const retry = coordinator.start({ kind: "read", scope, input: {}, assertCurrent: current });
  await tick();
  finishWorker(workers.at(-1), { ok: true, value: { revision: 1 }, delivery: "read" });
  assert.equal((await retry.result).ok, true);
  await tick();
  assert.equal(coordinator.snapshot().heldScopes, 0);
});

test("a killed real worker is recovered on retry without replaying a write", async t => {
  const { Worker } = require("node:worker_threads");
  let firstWorker, signal;
  const locked = new Promise(resolve => { signal = resolve; });
  let root;
  const factory = file => {
    if (firstWorker) return new Worker(file, { workerData: { root } });
    const source = `
const { parentPort, workerData } = require('node:worker_threads');
const { createTaskListStore } = require(${JSON.stringify(path.join(__dirname, "store.js"))});
parentPort.once('message', ({ scope, input }) => {
  let checks = 0;
  createTaskListStore(workerData.root).update(scope, () => {
    if (++checks === 2) {
      parentPort.postMessage({ type: 'commit-ready' });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
  }, input);
});`;
    firstWorker = new Worker(source, { eval: true, workerData: { root } });
    firstWorker.on("message", message => { if (message?.type === "commit-ready") signal(); });
    return firstWorker;
  };
  const setup = fixture(t, factory); root = setup.root;
  const first = setup.coordinator.start({ kind: "update", scope: setup.scope, input, assertCurrent: current });
  await locked;
  await firstWorker.terminate();
  assert.equal((await first.result).delivery, "unknown");
  const retried = await setup.coordinator.start({ kind: "update", scope: setup.scope, input, assertCurrent: current }).result;
  assert.equal(retried.ok, true);
  assert.equal(retried.delivery, "committed");
  assert.equal(retried.value.revision, 1);
  assert.equal(setup.coordinator.snapshot().heldScopes, 0);
});

test("a directory fsync failure remains uncertain but a later real worker recovers the scope", async t => {
  const { Worker } = require("node:worker_threads");
  let root, first = true;
  const factory = file => {
    if (!first) return new Worker(file, { workerData: { root }, trackUnmanagedFds: true });
    first = false;
    const source = `
const fs = require('node:fs');
const rename = fs.renameSync, sync = fs.fsyncSync;
let published = false;
fs.renameSync = (...args) => { const result = rename(...args); if (String(args[1]).endsWith('.json')) published = true; return result; };
fs.fsyncSync = fd => { if (published) { published = false; throw Object.assign(Error('fixture fsync failure'), { code: 'EIO' }); } return sync(fd); };
require(${JSON.stringify(path.join(__dirname, "store-worker.js"))});`;
    return new Worker(source, { eval: true, workerData: { root }, trackUnmanagedFds: true });
  };
  const setup = fixture(t, factory); root = setup.root;
  const failed = await setup.coordinator.start({ kind: "update", scope: setup.scope, input, assertCurrent: current }).result;
  assert.equal(failed.code, "publication_uncertain");
  assert.equal(failed.delivery, "unknown");
  const read = await setup.coordinator.start({ kind: "read", scope: setup.scope, input: {}, assertCurrent: current }).result;
  assert.equal(read.ok, true);
  assert.equal(read.value.items[0].text, "Task");
  const retry = await setup.coordinator.start({ kind: "update", scope: setup.scope, input, assertCurrent: current }).result;
  assert.equal(retry.delivery, "previously_committed");
  assert.equal(setup.coordinator.snapshot().heldScopes, 0);
});

test("an unadmitted worker cannot claim a committed result", async t => {
  const workers = [], { coordinator, scope } = fixture(t, () => { const worker = new FakeWorker(); workers.push(worker); return worker; });
  const job = coordinator.start({ kind: "update", scope, input, assertCurrent: current });
  await tick();
  workers[0].emit("message", { type: "result", result: { ok: true, value: { revision: 1 }, delivery: "committed" } });
  assert.equal((await job.result).delivery, "unknown");
  assert.equal(Atomics.load(workers[0].control, 0), 2);
  assert.equal((await retryHeldRead(coordinator, scope, workers)).code, "reconciliation_required");
});

test("a reported result retains its worker slot until exit", async t => {
  const workers = [], { coordinator, scope } = fixture(t, () => { const worker = new FakeWorker(); workers.push(worker); return worker; });
  const active = Array.from({ length: 4 }, (_, index) => coordinator.start({ kind: "read",
    scope: { ...scope, rootTask: `busy-${index}` }, input: {}, assertCurrent: current }));
  await tick(); assert.equal(workers.length, 4);
  const waiting = coordinator.start({ kind: "read", scope, input: {}, assertCurrent: current });
  let settled = false; active[0].result.then(() => { settled = true; });
  workers[0].emit("message", { type: "result", result: { ok: true, value: {}, delivery: "read" } });
  await tick(); assert.equal(settled, false); assert.equal(workers.length, 4);
  workers[0].emit("exit", 0); await tick(); assert.equal(workers.length, 5);
  for (const worker of workers.slice(1)) finishWorker(worker, { ok: true, value: {}, delivery: "read" });
  assert.equal((await Promise.all([...active, waiting].map(job => job.result))).every(value => value.ok), true);
});

test("a reported result retains its task scope until exit", async t => {
  const workers = [], { coordinator, scope } = fixture(t, () => { const worker = new FakeWorker(); workers.push(worker); return worker; });
  const first = coordinator.start({ kind: "read", scope, input: {}, assertCurrent: current });
  await tick();
  const second = coordinator.start({ kind: "read", scope, input: {}, assertCurrent: current });
  workers[0].emit("message", { type: "result", result: { ok: true, value: {}, delivery: "read" } });
  await tick(); assert.equal(workers.length, 1);
  workers[0].emit("exit", 0); await tick(); assert.equal(workers.length, 2);
  finishWorker(workers[1], { ok: true, value: {}, delivery: "read" });
  assert.equal((await Promise.all([first.result, second.result])).every(value => value.ok), true);
});

test("an abnormal exit after reporting a commit holds the scope as unknown", async t => {
  const workers = [], { coordinator, scope } = fixture(t, () => { const worker = new FakeWorker(); workers.push(worker); return worker; });
  const first = coordinator.start({ kind: "update", scope, input, assertCurrent: current });
  await tick(); workers[0].emit("message", { type: "commit-ready" });
  workers[0].emit("message", { type: "result", result: { ok: true, value: { revision: 1 }, delivery: "committed" } });
  workers[0].emit("exit", 1);
  assert.equal((await first.result).delivery, "unknown");
  assert.equal((await retryHeldRead(coordinator, scope, workers)).code, "reconciliation_required");
});

test("an abnormal exit after a replay receipt does not claim the operation was never applied", async t => {
  const workers = [], { coordinator, scope } = fixture(t, () => { const worker = new FakeWorker(); workers.push(worker); return worker; });
  const retry = coordinator.start({ kind: "update", scope, input, assertCurrent: current });
  await tick();
  workers[0].emit("message", { type: "result", result: { ok: true, value: { revision: 1, replayed: true }, delivery: "previously_committed" } });
  workers[0].emit("exit", 1);
  assert.equal((await retry.result).delivery, "unknown");
  assert.equal((await retryHeldRead(coordinator, scope, workers)).code, "reconciliation_required");
});

test("a read retired after its result but before worker exit is not returned", async t => {
  const workers = [], { coordinator, scope } = fixture(t, () => { const worker = new FakeWorker(); workers.push(worker); return worker; });
  const job = coordinator.start({ kind: "read", scope, input: {}, assertCurrent: current });
  await tick();
  workers[0].emit("message", { type: "result", result: { ok: true, value: {}, delivery: "read" } });
  assert.equal(job.retire().state, "retirement_pending");
  workers[0].emit("exit", 0);
  assert.equal((await job.result).code, "origin_retired");
});
