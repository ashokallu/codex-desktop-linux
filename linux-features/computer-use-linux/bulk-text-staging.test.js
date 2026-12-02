"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createBulkTextStaging } = require("./bulk-text-staging.js");

const bytes = text => Buffer.byteLength(text, "utf8");
const binding = (profile = {}, task = {}, turn = {}, target = {}) => ({ profile, task, turn, target,
  assertTurnCurrent() {}, assertCallCurrent() {}, assertTargetCurrent() {} });
const rejects = (fn, code) => assert.throws(fn, error => error.code === code);

test("staging preserves exact Unicode and returns idempotent chunk receipts", () => {
  const staging = createBulkTextStaging(), owner = binding(), first = "A🚀e\u0301\r\n", second = "\t👩‍💻 שלום";
  const prepared = staging.prepare(owner, { operationId: "draft-1", mode: "insert", totalBytes: bytes(first + second) });
  assert.equal(staging.prepare(owner, { operationId: "draft-1", mode: "insert", totalBytes: bytes(first + second) }).stageId, prepared.stageId);
  assert.equal(staging.append(owner, { stageId: prepared.stageId, index: 0, text: first }).replayed, false);
  assert.equal(staging.append(owner, { stageId: prepared.stageId, index: 0, text: first }).replayed, true);
  rejects(() => staging.append(owner, { stageId: prepared.stageId, index: 0, text: "different" }), "chunk_conflict");
  rejects(() => staging.readForAdapter(owner, prepared.stageId), "stage_incomplete");
  staging.append(owner, { stageId: prepared.stageId, index: 1, text: second });
  assert.deepEqual(staging.readForAdapter(owner, prepared.stageId), { text: first + second, mode: "insert" });
  staging.discard(owner, prepared.stageId);
  rejects(() => staging.prepare(owner, { operationId: "draft-1", mode: "insert", totalBytes: bytes(first + second) }), "stage_unavailable");
});

test("a full-size payload is assembled exactly from bounded Unicode chunks", () => {
  const staging = createBulkTextStaging(), owner = binding(), chunk = "a".repeat(65532) + "🚀";
  assert.equal(bytes(chunk), 65536);
  const { stageId } = staging.prepare(owner, { operationId: "large", mode: "append", totalBytes: 1024 * 1024 });
  for (let index = 0; index < 16; index++) {
    const result = staging.append(owner, { stageId, index, text: chunk });
    assert.equal(result.receivedBytes, (index + 1) * 65536);
  }
  assert.deepEqual(staging.readForAdapter(owner, stageId), { text: chunk.repeat(16), mode: "append" });
  rejects(() => staging.prepare(owner, { operationId: "oversize", mode: "append", totalBytes: 1024 * 1024 + 1 }), "invalid_stage");
});

test("invalid Unicode, oversized encoded envelopes, and reordered chunks are refused before staging", () => {
  const staging = createBulkTextStaging(), owner = binding();
  const { stageId } = staging.prepare(owner, { operationId: "draft-2", mode: "insert", totalBytes: 1024 * 1024 });
  for (const text of ["\uD800", "\uDC00", "a\0b"]) rejects(() => staging.append(owner, { stageId, index: 0, text }), "invalid_text");
  rejects(() => staging.append(owner, { stageId, index: 0, text: "x".repeat(65537) }), "invalid_chunk");
  rejects(() => staging.append(owner, { stageId, index: 0, text: '"'.repeat(65536) }), "invalid_chunk");
  rejects(() => staging.append(owner, { stageId, index: 1, text: "valid" }), "chunk_out_of_order");
  staging.append(owner, { stageId, index: 0, text: "valid" });
  rejects(() => staging.readForAdapter(owner, stageId), "stage_incomplete");
});

test("a stage is bound to canonical host task and turn identities and live checks", () => {
  const staging = createBulkTextStaging(), owner = binding(), { stageId } = staging.prepare(owner, { operationId: "draft-3", mode: "insert", totalBytes: 1 });
  for (const outsider of [binding({}, owner.task, owner.turn, owner.target), binding(owner.profile, {}, owner.turn, owner.target),
    binding(owner.profile, owner.task, {}, owner.target), binding(owner.profile, owner.task, owner.turn, {})])
    rejects(() => staging.append(outsider, { stageId, index: 0, text: "x" }), "stage_unavailable");
  rejects(() => staging.append({ ...owner, assertCallCurrent: async () => true }, { stageId, index: 0, text: "x" }), "authority_unavailable");
  rejects(() => staging.append({ ...owner, assertTargetCurrent() { throw Error("target changed"); } },
    { stageId, index: 0, text: "x" }), "authority_unavailable");
  let active = true;
  const retired = { ...owner, assertCallCurrent() { if (!active) throw Error("private detail"); } };
  active = false;
  rejects(() => staging.append(retired, { stageId, index: 0, text: "x" }), "authority_unavailable");
  staging.retireTurn(owner);
  rejects(() => staging.append(owner, { stageId, index: 0, text: "x" }), "authority_unavailable");
  rejects(() => staging.prepare(owner, { operationId: "new", mode: "insert", totalBytes: 1 }), "authority_unavailable");
});

test("expiry and reservation limits release capacity without reusing an operation", () => {
  let now = 0; const staging = createBulkTextStaging({ now: () => now }), profile = {}, owner = binding(profile);
  const first = staging.prepare(owner, { operationId: "one", mode: "insert", totalBytes: 1024 * 1024 });
  staging.prepare(owner, { operationId: "two", mode: "insert", totalBytes: 1024 * 1024 });
  rejects(() => staging.prepare(owner, { operationId: "three", mode: "insert", totalBytes: 1 }), "stage_capacity");
  for (let i = 0; i < 14; i++) staging.prepare(binding(profile), { operationId: `other-${i}`, mode: "insert", totalBytes: 1024 * 1024 });
  rejects(() => staging.prepare(binding(profile), { operationId: "overflow", mode: "insert", totalBytes: 1 }), "stage_capacity");
  now = 10 * 60 * 1000;
  rejects(() => staging.append(owner, { stageId: first.stageId, index: 0, text: "x" }), "stage_unavailable");
  rejects(() => staging.prepare(owner, { operationId: "one", mode: "insert", totalBytes: 1024 * 1024 }), "stage_unavailable");
  assert.equal(staging.prepare(owner, { operationId: "fresh", mode: "insert", totalBytes: 1 }).replayed, false);
  now--;
  rejects(() => staging.prepare(owner, { operationId: "clock", mode: "insert", totalBytes: 1 }), "clock_unavailable");
});

test("staging supports more than 512 concurrently retained task turns", () => {
  const staging = createBulkTextStaging();
  for (let i = 0; i < 513; i++) {
    const owner = binding();
    const { stageId } = staging.prepare(owner, { operationId: 'one', mode: 'insert', totalBytes: 1 });
    staging.discard(owner, stageId);
  }
});

test("an idle stage is discarded when its deadline fires", () => {
  let now = 0, callback, cancelled = 0;
  const staging = createBulkTextStaging({ now: () => now,
    schedule(fn, delay) { assert.equal(delay, 10 * 60 * 1000); callback = fn; return { unref() {} }; },
    cancel() { cancelled++; } });
  const owner = binding(), { stageId } = staging.prepare(owner, { operationId: "one", mode: "insert", totalBytes: 1 });
  staging.append(owner, { stageId, index: 0, text: "x" });
  now = 10 * 60 * 1000; callback();
  assert.equal(cancelled, 1);
  rejects(() => staging.readForAdapter(owner, stageId), "stage_unavailable");
});

test("a stage is refused when an expiry timer cannot be established", () => {
  const staging = createBulkTextStaging({ schedule: () => undefined }), owner = binding();
  rejects(() => staging.prepare(owner, { operationId: "one", mode: "insert", totalBytes: 1 }), "stage_unavailable");
  rejects(() => staging.prepare(owner, { operationId: "one", mode: "insert", totalBytes: 1 }), "stage_unavailable");
});

test("discard releases the stage even if timer cancellation fails", () => {
  const staging = createBulkTextStaging({ schedule: () => ({}), cancel() { throw Error("timer failure"); } }), owner = binding();
  const { stageId } = staging.prepare(owner, { operationId: "one", mode: "insert", totalBytes: 1 });
  staging.append(owner, { stageId, index: 0, text: "x" });
  assert.equal(staging.discard(owner, stageId).discarded, true);
  rejects(() => staging.readForAdapter(owner, stageId), "stage_unavailable");
  assert.equal(staging.prepare(owner, { operationId: "two", mode: "insert", totalBytes: 1 }).replayed, false);
});

test("the declared length cannot be exceeded and an operation ID cannot change meaning", () => {
  const staging = createBulkTextStaging(), owner = binding();
  const { stageId } = staging.prepare(owner, { operationId: "one", mode: "insert", totalBytes: 3 });
  rejects(() => staging.prepare(owner, { operationId: "one", mode: "insert", totalBytes: 4 }), "operation_conflict");
  rejects(() => staging.prepare(owner, { operationId: "one", mode: "replace", totalBytes: 3 }), "operation_conflict");
  rejects(() => staging.prepare({ ...owner, target: {} }, { operationId: "one", mode: "insert", totalBytes: 3 }), "operation_conflict");
  rejects(() => staging.append(owner, { stageId, index: 0, text: "four" }), "stage_size_mismatch");
  staging.append(owner, { stageId, index: 0, text: "one" });
  assert.deepEqual(staging.readForAdapter(owner, stageId), { text: "one", mode: "insert" });
});

test("a later call cannot revive a target lease that expired after preparation", () => {
  const staging = createBulkTextStaging(), owner = binding(); let targetLive = true;
  owner.assertTargetCurrent = () => { if (!targetLive) throw Error("target retired"); };
  const { stageId } = staging.prepare(owner, { operationId: "one", mode: "insert", totalBytes: 1 });
  targetLive = false;
  const laterCall = { ...owner, assertTargetCurrent() {} };
  rejects(() => staging.append(laterCall, { stageId, index: 0, text: "x" }), "authority_unavailable");
  rejects(() => staging.prepare(laterCall, { operationId: "one", mode: "insert", totalBytes: 1 }), "authority_unavailable");
});

test("a reentrant host check cannot retire a stage during its own mutation", () => {
  const staging = createBulkTextStaging(), owner = binding();
  const { stageId } = staging.prepare(owner, { operationId: "one", mode: "insert", totalBytes: 1 });
  const reentrant = { ...owner, assertCallCurrent() { staging.retireTurn(owner); } };
  rejects(() => staging.append(reentrant, { stageId, index: 0, text: "x" }), "authority_unavailable");
  staging.append(owner, { stageId, index: 0, text: "x" });
  assert.deepEqual(staging.readForAdapter(owner, stageId), { text: "x", mode: "insert" });
});
