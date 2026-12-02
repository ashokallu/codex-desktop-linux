import crypto from 'node:crypto';

// Provider-side transaction engine for a target-owned composer service.
//
// The adapter owns the composer state and must expose synchronous
// `readState(target)` and `writeState(target, next)` operations. There is no
// `await` between the compare and the write, so one JavaScript event-loop task
// performs the check and mutation together. An asynchronous adapter is
// rejected: it cannot order the edit against user takeover without its own
// conditional commit primitive.
//
// This module is the provider half only. It does not import Electron or the
// Community composer and it is not claimed to be wired to a host route until
// the owner supplies the exact app-services/composer adapter.

const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_SELECTIONS = 8;
const DIGEST = /^[a-f0-9]{64}$/;

export class ComposerTransactionError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'ComposerTransactionError';
    this.code = code;
  }
}

const fail = (code, detail) => { throw new ComposerTransactionError(code, detail); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha256 = value => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
const characters = value => [...value].length;
const bytes = value => Buffer.byteLength(value, 'utf8');

function selection(value, label, count) {
  if (!object(value) || Object.keys(value).some(key => key !== 'start_offset' && key !== 'end_offset') ||
      !Number.isInteger(value.start_offset) || !Number.isInteger(value.end_offset) ||
      value.start_offset < 0 || value.end_offset < value.start_offset || value.end_offset > count) {
    fail('invalid_operation', `${label} is not a valid selection`);
  }
  return { start_offset: value.start_offset, end_offset: value.end_offset };
}

function rangeHash(text, start, end) {
  const codePoints = [...text];
  if (start < 0 || end < start || end > codePoints.length) fail('invalid_operation', 'authorized range is outside the draft');
  return sha256(codePoints.slice(start, end).join(''));
}

function validateRequest(request) {
  if (!object(request)) fail('invalid_operation', 'transaction request must be an object');
  const { operationId, taskId, turnId, targetId, expected, range, replacement, replaceAuthorized } = request;
  if (typeof operationId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(operationId)) {
    fail('invalid_operation', 'operation id is invalid');
  }
  for (const [label, value] of [['taskId', taskId], ['turnId', turnId], ['targetId', targetId]]) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
      fail('host_authority_unavailable', `${label} is invalid`);
    }
  }
  if (typeof replacement !== 'string' || replacement.includes('\0') || replacement.length === 0) {
    fail('invalid_text', 'replacement text is empty or malformed');
  }
  if (bytes(replacement) > MAX_TEXT_BYTES || characters(replacement) > MAX_TEXT_BYTES) {
    fail('invalid_text', 'replacement exceeds the one-MiB limit');
  }
  if (!object(expected) || !DIGEST.test(expected.text_sha256) ||
      !Number.isInteger(expected.character_count) || expected.character_count < 0 ||
      expected.character_count > MAX_TEXT_BYTES ||
      !DIGEST.test(expected.range_sha256) ||
      !Array.isArray(expected.selections) || expected.selections.length > MAX_SELECTIONS) {
    fail('invalid_operation', 'expected draft proof is malformed');
  }
  if (!object(range) || !Number.isInteger(range.start) || !Number.isInteger(range.end) ||
      range.start < 0 || range.end < range.start || range.end > expected.character_count) {
    fail('invalid_operation', 'authorized range is malformed');
  }
  const mode = request.mode;
  if (!['insert', 'append', 'replace'].includes(mode)) fail('invalid_operation', 'mode is invalid');
  if (mode === 'insert' && range.start !== range.end) fail('invalid_operation', 'insert needs an empty range');
  if (mode === 'append' && (range.start !== range.end || range.start !== expected.character_count)) {
    fail('invalid_operation', 'append needs the end of the bound draft');
  }
  if (mode === 'replace' && range.start === range.end) fail('invalid_operation', 'replace needs a non-empty range');
  if (mode === 'replace' && replaceAuthorized !== true) fail('replacement_not_authorized');
  if (mode !== 'replace' && replaceAuthorized === true) fail('invalid_operation', 'replacement authorization only applies to replace');
  const caret = request.expected.caret_offset;
  if (caret !== null && caret !== undefined && (!Number.isInteger(caret) || caret < -1 || caret > expected.character_count)) {
    fail('invalid_operation', 'expected caret is malformed');
  }
  return {
    operationId, taskId, turnId, targetId, mode,
    range: { start: range.start, end: range.end },
    expected: {
      text_sha256: expected.text_sha256,
      character_count: expected.character_count,
      caret_offset: caret === undefined ? null : caret,
      selections: expected.selections.map((value, index) => selection(value, `selection ${index}`, expected.character_count)),
      range_sha256: expected.range_sha256,
    },
    replacement,
    replaceAuthorized: replaceAuthorized === true,
  };
}

function edit(text, request) {
  const codePoints = [...text];
  const { start, end } = request.range;
  if (request.mode === 'append') return text + request.replacement;
  if (request.mode === 'insert') {
    return codePoints.slice(0, start).join('') + request.replacement + codePoints.slice(start).join('');
  }
  return codePoints.slice(0, start).join('') + request.replacement + codePoints.slice(end).join('');
}

function sameSelections(left, right) {
  return Array.isArray(left) && left.length === right.length && left.every((value, index) =>
    value?.start_offset === right[index]?.start_offset && value?.end_offset === right[index]?.end_offset);
}

function stateMatches(state, expected, targetId) {
  return typeof state?.text === 'string' &&
    state.target_id === targetId &&
    state.character_count === expected.character_count &&
    state.text_sha256 === expected.text_sha256 &&
    (state.caret_offset ?? null) === expected.caret_offset &&
    sameSelections(state.selections, expected.selections) &&
    state.range_sha256 === expected.range_sha256;
}

export function createComposerTransaction({ readState, writeState, now = () => Date.now() } = {}) {
  if (typeof readState !== 'function' || typeof writeState !== 'function') {
    throw new Error('composer transaction requires readState and writeState');
  }
  if (typeof now !== 'function') throw new Error('composer transaction requires a clock');
  let lastNow = 0;

  return function commit(requestValue) {
    const request = validateRequest(requestValue);
    const at = now();
    if (!Number.isFinite(at) || at < lastNow) fail('host_clock_unavailable');
    lastNow = at;
    const before = readState(request);
    if (!object(before) || before.target_owned !== true) {
      fail('target_owned_transaction_unavailable', 'the composer adapter did not prove a target-owned transaction');
    }
    if (!stateMatches(before, request.expected, request.targetId)) {
      fail('draft_changed', 'the composer draft, caret, selection, or range changed');
    }
    const nextText = edit(before.text, request);
    if (characters(nextText) > MAX_TEXT_BYTES || bytes(nextText) > MAX_TEXT_BYTES) {
      fail('invalid_text', 'the resulting draft exceeds the one-MiB limit');
    }
    const targetToken = typeof before.target_token === 'string' ? before.target_token : null;
    if (targetToken === null) fail('target_owned_transaction_unavailable', 'the adapter did not bind a target token');
    const next = {
      schema_version: 1,
      operation_id: request.operationId,
      task_id: request.taskId,
      turn_id: request.turnId,
      target_id: request.targetId,
      target_token: targetToken,
      expected_text_sha256: request.expected.text_sha256,
      expected_character_count: request.expected.character_count,
      expected_caret_offset: request.expected.caret_offset,
      expected_selections: request.expected.selections,
      range_start: request.range.start,
      range_end: request.range.end,
      replacement: request.replacement,
      replace_authorized: request.replaceAuthorized,
    };
    try {
      const result = writeState(request, next, nextText);
      if (result && typeof result.then === 'function') {
        fail('target_owned_transaction_unavailable', 'the adapter write is asynchronous and cannot be ordered atomically');
      }
      if (result !== true) fail('commit_unknown', 'the composer write did not confirm success');
    } catch (error) {
      if (error instanceof ComposerTransactionError) throw error;
      fail('commit_unknown', 'the composer write outcome is uncertain; the operation is retired');
    }
    const after = readState(request);
    if (!stateMatchesResult(after, nextText)) {
      fail('commit_unknown', 'the composer readback did not match the expected post-edit state');
    }
    return {
      ok: true,
      delivered: true,
      retired: true,
      commit_unknown: false,
      text_characters: characters(nextText),
      text_bytes: bytes(nextText),
      text_sha256: sha256(nextText),
    };
  };
}

function stateMatchesResult(state, text) {
  return typeof state?.text === 'string' && state.text === text &&
    state.character_count === characters(text) && state.text_sha256 === sha256(text);
}

export const composerTransactionLimits = Object.freeze({
  maxTextBytes: MAX_TEXT_BYTES,
  maxSelections: MAX_SELECTIONS,
});
