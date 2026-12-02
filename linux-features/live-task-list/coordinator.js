"use strict";

const path = require("node:path");
const { Worker } = require("node:worker_threads");
const ACTIVE = 0, COMMIT_ADMITTED = 1, RETIRED = 2;
const MAX_WORKERS = 4, MAX_QUEUED = 128, MAX_QUEUED_BYTES = 4 * 1024 * 1024;

function synchronousCheck(check) {
  const value = check();
  if (value !== undefined && value !== true) {
    if (value && typeof value.then === "function") Promise.resolve(value).catch(() => {});
    throw Error("lifetime check must be synchronous");
  }
}

// The host owns the authenticated scope, policy and cancellation source.
// The worker is admitted
// at one main-loop checkpoint; retirement that follows admission waits for the
// durable result instead of claiming that the operation did not happen.
function createTaskListCoordinator({ root, storeKind = "task-list", workerFactory = file => new Worker(file, {
  workerData: { root, storeKind }, trackUnmanagedFds: true,
}) }) {
  if (typeof root !== "string" || !path.isAbsolute(root) || path.normalize(root) !== root ||
      !["task-list", "assignment", "reminders"].includes(storeKind) || typeof workerFactory !== "function")
    throw Error("invalid task-list coordinator dependencies");
  const scopes = new Map(), ready = [], workerFile = path.join(__dirname, "store-worker.js");
  let runningWorkers = 0, queuedCount = 0, queuedBytes = 0, drainScheduled = false;
  const failure = (code, delivery = "not_applied") => ({ ok: false, code, delivery });

  function start({ kind, scope, input, assertCurrent, actor = null }) {
    if (!["read", "update"].includes(kind) || !scope || typeof scope !== "object" || Array.isArray(scope) ||
        Object.keys(scope).some(key => !["profile", "rootTask"].includes(key)) ||
        ![scope.profile, scope.rootTask].every(value => typeof value === "string" && value.length > 0 && value.length <= 512) ||
        !input || typeof input !== "object" || Array.isArray(input) || typeof assertCurrent !== "function" ||
        (storeKind === "reminders" && kind === "update" && !["owner", "main", "bootstrap"].includes(actor)) ||
        (storeKind !== "reminders" && actor !== null))
      throw Error("invalid task-list coordinator request");
    const encoded = JSON.stringify(input);
    if (Buffer.byteLength(encoded) > 128 * 1024) throw Error("oversize task-list request");
    synchronousCheck(assertCurrent);
    const key = JSON.stringify([scope.profile, scope.rootTask]);
    let entry = scopes.get(key);
    if (!entry) {
      if (scopes.size >= 512) throw Error("task-list coordinator capacity");
      entry = { queue: [], running: null, held: false }; scopes.set(key, entry);
    }
    // A fresh request may reconcile a prior unknown outcome through the
    // store's durable receipts and crash-recoverable lock. The old request
    // remains unknown; it is never replayed by the coordinator.
    const size = Buffer.byteLength(encoded);
    if (entry.queue.length >= 32 || queuedCount >= MAX_QUEUED || queuedBytes + size > MAX_QUEUED_BYTES) {
      if (!entry.running && !entry.queue.length && !entry.held && scopes.get(key) === entry) scopes.delete(key);
      return completed(failure("queue_full"));
    }
    const control = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    let resolve;
    const result = new Promise(done => { resolve = done; });
    const job = { kind, scope: { ...scope }, input: JSON.parse(encoded), assertCurrent, actor, control, resolve, result,
      retired: false, finished: false, phase: "queued", worker: null, outcome: null, validating: false, size };
    entry.queue.push(job); queuedCount++; queuedBytes += size;
    schedule(entry, key);
    return Object.freeze({ result, retire() {
      if (job.finished) return { state: "settled", settled: result };
      job.retired = true;
      if (job.phase === "queued") {
        const index = entry.queue.indexOf(job);
        if (index >= 0) { entry.queue.splice(index, 1); dequeue(job); }
        finish(entry, key, job, failure("origin_retired"));
        return { state: "settled", settled: result };
      }
      Atomics.compareExchange(control, 0, ACTIVE, RETIRED);
      Atomics.notify(control, 0);
      return { state: "retirement_pending", settled: result };
    } });
  }

  function completed(value) {
    const result = Promise.resolve(value);
    return Object.freeze({ result, retire: () => ({ state: "settled", settled: result }) });
  }

  function dequeue(job) { queuedCount--; queuedBytes -= job.size; }
  function requestDrain() {
    if (!drainScheduled) { drainScheduled = true; queueMicrotask(drain); }
  }
  function schedule(entry, key) {
    if (!entry.scheduled) { entry.scheduled = true; ready.push({ entry, key }); }
    requestDrain();
  }
  function cancelSchedule(entry) {
    if (!entry.scheduled) return;
    const index = ready.findIndex(item => item.entry === entry);
    if (index >= 0) ready.splice(index, 1);
    entry.scheduled = false;
  }
  function drain() {
    drainScheduled = false;
    while (ready.length && runningWorkers < MAX_WORKERS) {
      const { entry, key } = ready.shift(); entry.scheduled = false;
      if (scopes.get(key) === entry) pump(entry, key);
    }
  }

  function finish(entry, key, job, value) {
    if (job.finished) return;
    job.finished = true; job.phase = "settled";
    if (value.ok === true) { entry.held = false; entry.heldReason = undefined; }
    if (value.delivery === "unknown" || value.code === "reconciliation_required") {
      entry.held = true;
      entry.heldReason ??= value.delivery === "unknown" ? "unknown_delivery" : "reconciliation_required";
    }
    if (entry.running === job) { entry.running = null; runningWorkers--; }
    job.resolve(value);
    if (!entry.running && !entry.queue.length) {
      cancelSchedule(entry);
      if (!entry.held && scopes.get(key) === entry) scopes.delete(key);
    }
    else if (entry.queue.length) schedule(entry, key);
    requestDrain();
  }

  function pump(entry, key) {
    if (entry.running) return;
    const job = entry.queue.shift();
    if (!job) { if (!entry.held && scopes.get(key) === entry) scopes.delete(key); return; }
    dequeue(job); entry.running = job; job.phase = "running"; runningWorkers++;
    try {
      synchronousCheck(job.assertCurrent);
      job.worker = workerFactory(workerFile);
      if (!job.worker || typeof job.worker.on !== "function" || typeof job.worker.postMessage !== "function" ||
          typeof job.worker.terminate !== "function")
        throw Error("invalid worker");
    } catch { finish(entry, key, job, failure("origin_or_worker_unavailable")); return; }
    const workerFailure = () => {
      const previous = Atomics.compareExchange(job.control, 0, ACTIVE, RETIRED);
      Atomics.notify(job.control, 0);
      // A crashed worker may have left its private lock or temporary file,
      // even if publication was never admitted. Wait for its exit before a
      // later request attempts durable store reconciliation.
      // A failed update may be a retry of an operation that was already
      // committed, even when this worker never reached publication admission.
      // Without a durable receipt its logical outcome remains unknown.
      return failure("reconciliation_required", job.kind === "update" || previous === COMMIT_ADMITTED ? "unknown" : "not_applied");
    };
    const failWorker = () => {
      if (job.finished) return;
      job.outcome = workerFailure();
      // Keep the slot and scope occupied until the worker actually exits. A
      // malformed message is not proof that its thread has stopped touching
      // the filesystem. A failed termination intentionally leaves it held.
      try { Promise.resolve(job.worker.terminate()).catch(() => {}); } catch {}
    };
    job.worker.on("message", message => {
      if (job.finished) return;
      if (job.outcome !== null) { failWorker(); return; }
      if (message?.type === "commit-ready" && job.kind === "update") {
        if (job.validating) { failWorker(); return; }
        const finishAdmission = valid => {
          if (job.finished || job.outcome !== null) return;
          job.validating = false;
          try {
            if (!valid || job.retired) throw Error("retired");
            synchronousCheck(job.assertCurrent);
            if (Atomics.compareExchange(job.control, 0, ACTIVE, COMMIT_ADMITTED) !== ACTIVE) throw Error("retired");
          } catch { Atomics.compareExchange(job.control, 0, ACTIVE, RETIRED); job.retired = true; }
          Atomics.notify(job.control, 0);
        };
        if (typeof job.assertCurrent.verifyCurrent === "function") {
          job.validating = true;
          Promise.resolve().then(() => job.assertCurrent.verifyCurrent()).then(
            value => finishAdmission(value === undefined || value === true), () => finishAdmission(false));
        } else finishAdmission(true);
      } else if (message?.type === "result" && message.result && typeof message.result === "object") {
        let value = message.result;
        if (typeof value.ok !== "boolean" ||
            value.ok && (job.kind === "read" ? value.delivery !== "read" :
              !["committed", "previously_committed"].includes(value.delivery) ||
              value.delivery === "committed" && Atomics.load(job.control, 0) !== COMMIT_ADMITTED) ||
            !value.ok && (typeof value.code !== "string" || !/^[a-z_]{1,64}$/.test(value.code) ||
              !["not_applied", "unknown"].includes(value.delivery))) { failWorker(); return; }
        if (value.ok === true && (job.kind === "read" || value.delivery === "previously_committed")) {
          try { if (job.retired) throw Error("retired"); synchronousCheck(job.assertCurrent); }
          catch { value = failure("origin_retired", value.delivery === "previously_committed" ? "unknown" : "not_applied"); }
        }
        // A worker posts its result after the store operation, then closes its
        // port. Do not start a successor or free capacity until its exit event.
        job.outcome = value;
      } else failWorker();
    });
    job.worker.on("error", failWorker);
    job.worker.on("exit", code => {
      if (job.finished) return;
      let value = job.outcome;
      if (value === null || code !== 0) value = workerFailure();
      else if (value.ok === true && (job.kind === "read" || value.delivery === "previously_committed")) {
        try { if (job.retired) throw Error("retired"); synchronousCheck(job.assertCurrent); }
        catch { value = failure("origin_retired", value.delivery === "previously_committed" ? "unknown" : "not_applied"); }
      }
      finish(entry, key, job, value);
    });
    try { job.worker.postMessage({ kind: job.kind, scope: job.scope, input: job.input, actor: job.actor, control: job.control.buffer }); }
    catch { failWorker(); }
  }

  return Object.freeze({ start, snapshot: () => {
    const held = { unknownDelivery: 0, reconciliationRequired: 0 };
    for (const entry of scopes.values()) {
      if (entry.heldReason === "unknown_delivery") held.unknownDelivery++;
      else if (entry.heldReason === "reconciliation_required") held.reconciliationRequired++;
    }
    return Object.freeze({ active: runningWorkers, queued: queuedCount, queuedBytes, readyScopes: ready.length,
      heldScopes: held.unknownDelivery + held.reconciliationRequired, heldReasons: Object.freeze(held) });
  } });
}

module.exports = { createTaskListCoordinator };
