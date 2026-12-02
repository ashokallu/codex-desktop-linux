"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createReplayIndex } = require("./replay-index.js");

test("the transient replay index keeps exact namespaces and retires event updates", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-replay-index-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: false }));
  const index = createReplayIndex(root);
  t.after(() => index.close());
  assert.deepEqual(fs.readdirSync(root), [], "the private index is unlinked immediately");
  index.set("calls", "same-key");
  assert.equal(index.get("calls", "same-key"), true);
  assert.equal(index.get("requests", "same-key"), undefined);
  const event = { tool: "desktop_task_list_read", fingerprint: "a".repeat(64) };
  index.set("items", "event", event);
  assert.deepEqual(index.get("items", "event"), event);
  index.set("items", "event", { retired: true });
  assert.deepEqual(index.get("items", "event"), { retired: true });
  index.set("items", "event", { ambiguous: true });
  assert.deepEqual(index.get("items", "event"), { ambiguous: true });
  const acpEvent = { tool: "acp_autopilot", digest: "b".repeat(64) };
  index.set("acp-items", "event", acpEvent);
  assert.deepEqual(index.get("acp-items", "event"), acpEvent);
  index.set("acp-items", "event", { retired: true });
  assert.deepEqual(index.get("acp-items", "event"), { retired: true });
});

test("a corrupt or failed index operation never becomes an absent replay", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-replay-index-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: false }));
  const index = createReplayIndex(root);
  t.after(() => index.close());
  index.set("calls", "first");
  const write = fs.writeSync;
  fs.writeSync = () => { throw Object.assign(Error("fixture disk full"), { code: "ENOSPC" }); };
  try { assert.throws(() => index.set("calls", "second"), /fixture disk full/); }
  finally { fs.writeSync = write; }
  assert.equal(index.get("calls", "first"), true);
  assert.equal(index.get("calls", "second"), undefined);
  index.set("calls", "second");
  const read = fs.readSync;
  fs.readSync = (fd, buffer, offset, length, position) => {
    const count = read(fd, buffer, offset, length, position);
    if (count) buffer[offset] ^= 1;
    return count;
  };
  try { assert.throws(() => index.get("calls", "second"), /corrupt replay index/); }
  finally { fs.readSync = read; }
});

test("the replay index refuses writes at its byte budget without losing earlier fences", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-replay-budget-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: false }));
  const index = createReplayIndex(root, { maxRecords: 2 });
  t.after(() => index.close());
  index.set("calls", "first");
  index.set("calls", "second");
  assert.throws(() => index.set("calls", "third"), /replay index unavailable/);
  assert.equal(index.get("calls", "first"), true);
  assert.equal(index.get("calls", "second"), true);
  assert.equal(index.get("calls", "third"), undefined);
  assert.throws(() => createReplayIndex(root, { maxRecords: 1_000_001 }), /capacity/);
});

test("both features share a bounded replay-record budget and release it on close", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-replay-connections-"));
  const other = require("../acp-task-ui/replay-index.js").createReplayIndex;
  const first = createReplayIndex(root), second = other(root);
  t.after(() => { first.close(); second.close(); fs.rmSync(root, { recursive: true, force: false }); });
  const registry = globalThis[Symbol.for("codex-desktop.replay-index-budget.v1")];
  const before = registry.records;
  first.set("calls", "first");
  assert.equal(registry.records, before + 1);
  registry.records = 4_000_000;
  try { assert.throws(() => second.set("calls", "blocked"), /shared capacity/); }
  finally { registry.records = before + 1; }
  first.close();
  assert.equal(registry.records, before);
  second.set("calls", "allowed");
  assert.equal(registry.records, before + 1);
});
