import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { createComposerTransaction } from './composer-transaction.mjs';

const sha = value => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
const chars = value => [...value].length;
const slice = (value, start, end) => [...value].slice(start, end).join('');
const fail = (fn, code) => assert.throws(fn, error => error?.code === code || error?.message?.includes(code));

function fixture({ text = 'Existing draft', selection = null, token = 'target-token-1', owned = true } = {}) {
  const state = {
    target_id: 'thread-1',
    text,
    selection,
    caret_offset: selection == null ? chars(text) : selection.end_offset,
    token,
    owned,
    writes: 0,
    sends: 0,
    writeImpl: null,
  };
  const readState = request => ({
    target_id: state.target_id,
    target_token: state.token,
    target_owned: state.owned,
    text: state.text,
    text_sha256: sha(state.text),
    character_count: chars(state.text),
    caret_offset: state.caret_offset,
    selections: state.selection == null ? [] : [{ ...state.selection }],
    range_sha256: sha(slice(state.text, request.range.start, request.range.end)),
  });
  const writeState = (request, next, nextText) => {
    state.writes += 1;
    if (state.writeImpl) return state.writeImpl(request, next, nextText);
    if (next.target_id !== state.target_id || next.target_token !== state.token) {
      throw new Error('target changed');
    }
    state.text = nextText;
    state.caret_offset = chars(nextText);
    return true;
  };
  return {
    state,
    commit: createComposerTransaction({ readState, writeState, now: (() => { let t = 0; return () => ++t; })() }),
  };
}

function request(target, {
  targetId = 'thread-1',
  mode = 'insert',
  start = chars(target.text),
  end = start,
  replacement = 'X',
  replaceAuthorized = false,
  expectedText = target.text,
  selection = target.selection,
  caret = selection == null ? chars(expectedText) : selection.end_offset,
  rangeStart = start,
  rangeEnd = end,
} = {}) {
  return {
    operationId: 'op-1',
    taskId: '00000000-0000-7000-8000-000000000001',
    turnId: '00000000-0000-7000-8000-000000000002',
    targetId,
    mode,
    range: { start: rangeStart, end: rangeEnd },
    replacement,
    replaceAuthorized,
    expected: {
      text_sha256: sha(expectedText),
      character_count: chars(expectedText),
      caret_offset: caret,
      selections: selection == null ? [] : [{ ...selection }],
      range_sha256: sha(slice(expectedText, rangeStart, rangeEnd)),
    },
  };
}

test('the composer transaction preserves the existing draft and commits exact Unicode', () => {
  const { commit, state } = fixture({ text: 'A🚀e\u0301\r\nשלום' });
  const result = commit(request(state, { replacement: '👩‍💻' }));
  assert.equal(result.ok, true);
  assert.equal(result.delivered, true);
  assert.equal(state.text, 'A🚀e\u0301\r\nשלום👩‍💻');
  assert.equal(state.sends, 0);
  assert.equal(state.writes, 1);
});

test('wrong target, stale draft, caret, selection, and range are refused before write', () => {
  const target = fixture();
  fail(() => target.commit(request(target.state, { targetId: 'thread-2' })), 'draft_changed');

  const draft = fixture();
  fail(() => draft.commit(request(draft.state, { expectedText: 'Existing draFt' })), 'draft_changed');

  const caret = fixture();
  fail(() => caret.commit(request(caret.state, { caret: 3 })), 'draft_changed');

  const selection = fixture({ selection: { start_offset: 3, end_offset: 3 } });
  fail(() => selection.commit(request(selection.state, {
    selection: { start_offset: 4, end_offset: 4 }, caret: 4,
  })), 'draft_changed');

  const range = fixture();
  const staleRange = request(range.state);
  staleRange.expected.range_sha256 = sha('not-the-current-range');
  fail(() => range.commit(staleRange), 'draft_changed');
  for (const item of [target, draft, caret, selection, range]) assert.equal(item.state.writes, 0);
});

test('replacement is explicit and only the authorized range changes', () => {
  const target = fixture({ text: 'Replace me' });
  fail(() => target.commit(request(target.state, {
    mode: 'replace', start: 0, end: 10, replacement: 'x', replaceAuthorized: false,
  })), 'replacement_not_authorized');
  assert.equal(target.state.text, 'Replace me');
  assert.equal(target.state.writes, 0);

  const result = target.commit(request(target.state, {
    mode: 'replace', start: 0, end: 7, replacement: 'Keep me!', replaceAuthorized: true,
  }));
  assert.equal(result.ok, true);
  assert.equal(target.state.text, 'Keep me! me');
});

test('append and insert preserve existing text while the exact range is fixed', () => {
  const target = fixture({ text: 'Hello' });
  assert.equal(target.commit(request(target.state, {
    mode: 'append', start: 5, end: 5, replacement: ' world',
  })).ok, true);
  assert.equal(target.state.text, 'Hello world');
  assert.equal(target.commit(request(target.state, {
    start: 5, end: 5, replacement: ',', rangeStart: 5, rangeEnd: 5,
  })).ok, true);
  assert.equal(target.state.text, 'Hello, world');
});

test('a missing target-owned proof or target token is unavailable, not written', () => {
  const unowned = fixture({ owned: false });
  fail(() => unowned.commit(request(unowned.state)), 'target_owned_transaction_unavailable');
  const token = fixture({ token: null });
  fail(() => token.commit(request(token.state)), 'target_owned_transaction_unavailable');
  for (const item of [unowned, token]) assert.equal(item.state.writes, 0);
});

test('a failed, asynchronous, or mismatched target write is uncertain and never retried', () => {
  const failed = fixture();
  failed.state.writeImpl = () => false;
  fail(() => failed.commit(request(failed.state)), 'commit_unknown');
  fail(() => failed.commit(request(failed.state)), 'commit_unknown');
  assert.equal(failed.state.writes, 2);

  const asynchronous = fixture();
  asynchronous.state.writeImpl = () => Promise.resolve(true);
  fail(() => asynchronous.commit(request(asynchronous.state)), 'target_owned_transaction_unavailable');
  assert.equal(asynchronous.state.writes, 1);

  const mismatched = fixture();
  mismatched.state.writeImpl = () => true;
  fail(() => mismatched.commit(request(mismatched.state)), 'commit_unknown');
});

test('a one-MiB Unicode replacement is bounded and preserved exactly', () => {
  const target = fixture({ text: '' });
  const replacement = `${'a'.repeat(65532)}🚀`.repeat(16);
  assert.equal(Buffer.byteLength(replacement, 'utf8'), 1024 * 1024);
  const result = target.commit(request(target.state, { replacement }));
  assert.equal(result.ok, true);
  assert.equal(target.state.text, replacement);
  assert.equal(Buffer.byteLength(target.state.text, 'utf8'), 1024 * 1024);
});

test('malformed text and incomplete requests are refused before the adapter', () => {
  const target = fixture();
  fail(() => target.commit(request(target.state, { replacement: '' })), 'invalid_text');
  fail(() => target.commit(request(target.state, { replacement: 'a\0b' })), 'invalid_text');
  fail(() => target.commit({ ...request(target.state), operationId: '' }), 'invalid_operation');
  fail(() => target.commit({ ...request(target.state), taskId: '' }), 'host_authority_unavailable');
  assert.equal(target.state.writes, 0);
});

test('a null adapter selection entry is a mismatch, not a crash', () => {
  const text = 'Existing draft';
  let writes = 0;
  const commit = createComposerTransaction({
    readState: request => ({
      target_id: 'thread-1',
      target_token: 'target-token-1',
      target_owned: true,
      text,
      text_sha256: sha(text),
      character_count: chars(text),
      caret_offset: chars(text),
      selections: [null],
      range_sha256: sha(slice(text, request.range.start, request.range.end)),
    }),
    writeState: () => { writes++; return true; },
    now: (() => { let t = 0; return () => ++t; })(),
  });
  const { state } = fixture();
  // Expected selections [] against an adapter [null]: a mismatch refusal,
  // never a TypeError from dereferencing the null entry.
  fail(() => commit(request(state, {})), 'draft_changed');
  const malformed = request(state, {});
  malformed.expected.selections = [null];
  fail(() => commit(malformed), 'invalid_operation');
  assert.equal(writes, 0, 'matching null selections must never authorize a write');
});
