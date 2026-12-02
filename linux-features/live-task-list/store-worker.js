"use strict";

const { parentPort, workerData } = require("node:worker_threads");
const { performance } = require("node:perf_hooks");
const { createTaskListStore } = require("./store.js");
const ACTIVE = 0, COMMIT_ADMITTED = 1;

// One worker handles one operation. Disk reads, fsync and rename never run on
// Electron's main event loop. The host admits the final publication only after
// rechecking its live actor and policy; retirement before that admission wins.
parentPort.once("message", ({ kind, scope, input, actor = null, control }) => {
  let result;
  try {
    const state = new Int32Array(control), store = createTaskListStore(workerData.root, { kind: workerData.storeKind ?? "task-list" });
    const current = phase => {
      if (phase === "before_publish") {
        parentPort.postMessage({ type: "commit-ready" });
        const deadline = performance.now() + 5000;
        while (Atomics.load(state, 0) === ACTIVE && performance.now() < deadline)
          Atomics.wait(state, 0, ACTIVE, Math.max(1, deadline - performance.now()));
        if (Atomics.load(state, 0) !== COMMIT_ADMITTED) throw Object.assign(Error("retired"), { code: "origin_retired" });
      } else if (Atomics.load(state, 0) !== ACTIVE) throw Object.assign(Error("retired"), { code: "origin_retired" });
    };
    const value = kind === "read" ? store.read(scope, current, input) :
      kind === "update" ? store.update(scope, current, input, actor) : (() => { throw Error("invalid operation"); })();
    if (kind === "read") current("active");
    result = { ok: true, value, delivery: kind === "read" ? "read" : value.replayed ? "previously_committed" : "committed" };
  } catch (error) {
    const code = typeof error?.code === "string" && /^[a-z_]{1,64}$/.test(error.code) ? error.code : "store_unavailable";
    result = { ok: false, code, delivery: code === "publication_uncertain" ? "unknown" : "not_applied" };
  }
  parentPort.postMessage({ type: "result", result });
  parentPort.close();
});
