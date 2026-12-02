"use strict";

// Bounded staging primitive used by the host bulk-text route. It neither
// registers a model tool nor edits an application. The host must supply
// authenticated, canonical profile/task/turn and generation-bound target
// tokens and live call, turn and target checks; model-provided IDs are not
// authority. A stored mode is a proposal, not permission to replace content.
// The commit and target-owned conditional transaction live in the host and
// native backend, never in this module.
const crypto = require("node:crypto");
const { performance } = require("node:perf_hooks");

const MAX_CHUNK_BYTES = 64 * 1024, MAX_ENVELOPE_BYTES = 128 * 1024;
const MAX_STAGE_BYTES = 1024 * 1024, MAX_PROFILE_BYTES = 16 * 1024 * 1024;
// Match the host's active-task bound so staging cannot reject otherwise-valid
// active tasks merely because it has a smaller independent turn limit.
const MAX_STAGES = 256, MAX_TURNS = 2048, MAX_CHUNKS = 256, MAX_TURN_OPERATIONS = 256;
const STAGE_TTL_MS = 10 * 60 * 1000;
const OPERATION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MODES = new Set(["insert", "append", "replace"]);

class StagingError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = code => { throw new StagingError(code); };
const objectToken = value => value !== null && typeof value === "object";
const keysOnly = (value, keys) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key));
function current(check) {
  if (typeof check !== "function") fail("authority_unavailable");
  let result;
  try { result = check(); } catch { fail("authority_unavailable"); }
  if (result !== undefined && result !== true) {
    if (result && typeof result.then === "function") Promise.resolve(result).catch(() => {});
    fail("authority_unavailable");
  }
}
function textBytes(value) {
  if (typeof value !== "string" || value.includes("\0")) fail("invalid_text");
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      if (++i >= value.length || value.charCodeAt(i) < 0xdc00 || value.charCodeAt(i) > 0xdfff) fail("invalid_text");
    } else if (c >= 0xdc00 && c <= 0xdfff) fail("invalid_text");
  }
  return Buffer.byteLength(value, "utf8");
}
function validBinding(binding) {
  if (!binding || !objectToken(binding.profile) || !objectToken(binding.task) || !objectToken(binding.turn) || !objectToken(binding.target) ||
      typeof binding.assertTurnCurrent !== "function" || typeof binding.assertCallCurrent !== "function" ||
      typeof binding.assertTargetCurrent !== "function")
    fail("authority_unavailable");
  current(binding.assertTurnCurrent); current(binding.assertCallCurrent); current(binding.assertTargetCurrent);
}

function createBulkTextStaging({ now = () => performance.now(), schedule = setTimeout, cancel = clearTimeout } = {}) {
  if (typeof now !== "function" || typeof schedule !== "function" || typeof cancel !== "function")
    throw Error("invalid staging clock");
  const stages = new Map(), turns = new Map(), reserved = new Map(), retiredTurns = new WeakSet();
  let lastTime = 0, busy = false;
  const fenced = operation => (...args) => {
    if (busy) fail("staging_busy");
    busy = true;
    try { return operation(...args); } finally { busy = false; }
  };
  function time() {
    const value = now();
    if (!Number.isFinite(value) || value < lastTime) fail("clock_unavailable");
    lastTime = value; return value;
  }
  function close(stage) {
    if (!stages.delete(stage.id)) return;
    if (stage.timer != null) { try { cancel(stage.timer); } catch {} }
    const remaining = reserved.get(stage.profile) - stage.totalBytes;
    if (remaining) reserved.set(stage.profile, remaining); else reserved.delete(stage.profile);
    stage.chunks.length = 0;
    stage.operation.stage = null;
  }
  function expire(at) {
    for (const stage of stages.values()) if (at >= stage.deadline) close(stage);
  }
  function arm(stage, delay) {
    stage.timer = schedule(() => {
      try {
        const at = time(); expire(at);
        if (stages.has(stage.id)) arm(stage, Math.max(1, stage.deadline - at));
      } catch { close(stage); }
    }, delay);
    if (stage.timer == null) throw Error("staging timer unavailable");
    stage.timer?.unref?.();
  }
  function stageFor(binding, id) {
    validBinding(binding);
    if (retiredTurns.has(binding.turn)) fail("authority_unavailable");
    expire(time());
    const stage = stages.get(id);
    if (!stage || stage.profile !== binding.profile || stage.task !== binding.task || stage.turn !== binding.turn ||
        stage.target !== binding.target)
      fail("stage_unavailable");
    current(stage.assertTurnCurrent); current(stage.assertTargetCurrent);
    return stage;
  }

  function prepare(binding, input) {
    validBinding(binding);
    if (retiredTurns.has(binding.turn)) fail("authority_unavailable");
    const at = time(); expire(at);
    if (!keysOnly(input, ["operationId", "totalBytes", "mode"])) fail("invalid_stage");
    const { operationId, totalBytes, mode } = input;
    if (typeof operationId !== "string" || !OPERATION_ID.test(operationId) ||
        !Number.isSafeInteger(totalBytes) || totalBytes < 1 || totalBytes > MAX_STAGE_BYTES || !MODES.has(mode)) fail("invalid_stage");
    let turn = turns.get(binding.turn);
    if (turn && (turn.profile !== binding.profile || turn.task !== binding.task)) fail("authority_unavailable");
    const prior = turn?.operations.get(operationId);
    if (prior) {
      if (prior.totalBytes !== totalBytes || prior.target !== binding.target || prior.mode !== mode) fail("operation_conflict");
      if (!prior.stage) fail("stage_unavailable");
      current(prior.stage.assertTurnCurrent); current(prior.stage.assertTargetCurrent);
      return { stageId: prior.stage.id, totalBytes, replayed: true };
    }
    const taskStages = [...stages.values()].filter(stage => stage.profile === binding.profile && stage.task === binding.task).length;
    if ((!turn && turns.size >= MAX_TURNS) || (turn?.operations.size ?? 0) >= MAX_TURN_OPERATIONS ||
        stages.size >= MAX_STAGES || taskStages >= 2 ||
        (reserved.get(binding.profile) ?? 0) + totalBytes > MAX_PROFILE_BYTES) fail("stage_capacity");
    let id;
    for (let attempt = 0; attempt < 16; attempt++) {
      const candidate = crypto.randomBytes(16).toString("hex");
      if (!stages.has(candidate)) { id = candidate; break; }
    }
    if (!id) fail("stage_unavailable");
    if (!turn) { turn = { profile: binding.profile, task: binding.task, operations: new Map() }; turns.set(binding.turn, turn); }
    const operation = { totalBytes, target: binding.target, mode, stage: null }, stage = { id, operation, profile: binding.profile,
      task: binding.task, turn: binding.turn, target: binding.target, assertTurnCurrent: binding.assertTurnCurrent,
      assertTargetCurrent: binding.assertTargetCurrent,
      totalBytes, deadline: at + STAGE_TTL_MS, bytes: 0, chunks: [] };
    operation.stage = stage; turn.operations.set(operationId, operation); stages.set(id, stage);
    reserved.set(binding.profile, (reserved.get(binding.profile) ?? 0) + totalBytes);
    try { arm(stage, STAGE_TTL_MS); } catch { close(stage); fail("stage_unavailable"); }
    return { stageId: id, totalBytes, replayed: false };
  }

  function append(binding, input) {
    if (!keysOnly(input, ["stageId", "index", "text"])) fail("invalid_chunk");
    const { stageId, index, text } = input;
    const stage = stageFor(binding, stageId), size = textBytes(text);
    if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_CHUNKS || size < 1 || size > MAX_CHUNK_BYTES ||
        Buffer.byteLength(JSON.stringify({ stageId, index, text })) > MAX_ENVELOPE_BYTES) fail("invalid_chunk");
    if (index < stage.chunks.length) {
      if (stage.chunks[index] !== text) fail("chunk_conflict");
      return { index, receivedBytes: stage.bytes, replayed: true };
    }
    if (index !== stage.chunks.length) fail("chunk_out_of_order");
    if (stage.bytes + size > stage.totalBytes) fail("stage_size_mismatch");
    stage.chunks.push(text); stage.bytes += size;
    return { index, receivedBytes: stage.bytes, replayed: false };
  }

  // Only a trusted host adapter may call this. The text must never be placed
  // in diagnostics or a model-visible receipt. It does not commit an edit.
  function readForAdapter(binding, stageId) {
    const stage = stageFor(binding, stageId);
    if (stage.bytes !== stage.totalBytes) fail("stage_incomplete");
    return Object.freeze({ text: stage.chunks.join(""), mode: stage.operation.mode });
  }
  function discard(binding, stageId) {
    const stage = stageFor(binding, stageId); close(stage);
    return { discarded: true };
  }
  // Available to the host on effective turn retirement. The current native
  // host does not yet have a verified turn-completion event wired here.
  function retireTurn(binding) {
    if (!binding || !objectToken(binding.profile) || !objectToken(binding.task) || !objectToken(binding.turn))
      fail("authority_unavailable");
    const turn = turns.get(binding.turn);
    if (turn && (turn.profile !== binding.profile || turn.task !== binding.task)) fail("authority_unavailable");
    retiredTurns.add(binding.turn);
    for (const stage of stages.values())
      if (stage.profile === binding.profile && stage.task === binding.task && stage.turn === binding.turn) close(stage);
    if (turn && turn.profile === binding.profile && turn.task === binding.task) turns.delete(binding.turn);
  }
  return Object.freeze({ prepare: fenced(prepare), append: fenced(append), readForAdapter: fenced(readForAdapter),
    discard: fenced(discard), retireTurn: fenced(retireTurn) });
}

module.exports = { createBulkTextStaging, StagingError };
