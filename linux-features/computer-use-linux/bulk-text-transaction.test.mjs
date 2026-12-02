import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { createBulkTextTransactions } from './bulk-text-transaction.mjs';

const THREAD = '00000000-0000-7000-8000-000000000001';
const TURN_1 = '00000000-0000-7000-8000-000000000002';
const TURN_2 = '00000000-0000-7000-8000-000000000003';
const APP = 'linux-window:42';
const OTHER_APP = 'linux-window:43';
const CONTEXT = Object.freeze({ role: 'dialog', name: 'Message composer' });
const EDITOR = Object.freeze({ role: 'text', name: 'Draft message' });
const meta = turnId => ({ threadId: THREAD, turnId });
const sha = value => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
const bytes = value => Buffer.byteLength(value, 'utf8');
const characters = value => [...value].length;
const slice = (value, start, end) => [...value].slice(start, end).join('');
const rejects = async (fn, code) => { await assert.rejects(fn, error => error?.code === code || error?.message?.includes(code)); };
const rejectsSync = (fn, code) => assert.throws(fn, error => error?.code === code || error?.message?.includes(code));

function stateFor(state, params) {
  return {
    ok: true,
    text_sha256: sha(state.text),
    character_count: characters(state.text),
    caret_offset: state.caret,
    selections: state.selections,
    range_sha256: sha(slice(state.text, params.range_start, params.range_end)),
    target_owned_transaction: state.owned,
    practical_write_available: state.practical === true,
    ...(state.route === undefined ? {} : { write_route: state.route }),
    ...(params.include_text === true ? { text: state.text } : {}),
  };
}

function fixture({ text = 'Existing draft', selections = [], caret = characters(text), owned = true, practical = false, route = undefined, limits = undefined } = {}) {
  const calls = [];
  const state = { text, selections: selections.map(value => ({ ...value })), caret, owned, practical, route, apply: null };
  const transactions = createBulkTextTransactions({
    ...(limits ? { limits } : {}),
    inspectTarget: async ({ params }) => {
      calls.push({ kind: 'inspect', params });
      return stateFor(state, params);
    },
    applyTarget: async requestValue => {
      calls.push({ kind: 'apply', ...requestValue });
      if (state.apply) return state.apply(requestValue);
      return {
        ok: true,
        delivered: true,
        retired: true,
        commit_unknown: false,
        text_characters: characters(requestValue.text),
        text_bytes: bytes(requestValue.text),
        target_owned_transaction: state.owned,
        write_route: state.route ?? (state.owned ? 'target_owned' : 'selection_paste'),
      };
    },
  });
  return { transactions, calls, state };
}

test('bulk history stays bounded without reviving an earlier turn', async () => {
  const { transactions } = fixture({ limits: { retainedTurns: 1024, activeTasks: 2, targets: 2 } });
  const identity = n => `00000000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
  const inspect = turnId => transactions.inspect(meta(turnId), APP, {
    context: CONTEXT, editor: EDITOR, range_start: 0, range_end: 0,
  });
  for (let n = 1; n <= 1000; n++) await inspect(identity(n));
  await rejects(() => inspect(identity(1)), 'host_turn_unavailable');
  for (let n = 1001; n <= 1024; n++) await inspect(identity(n));
  await rejects(() => inspect(identity(1025)), 'host_turn_capacity');
  // Reaching capacity must not retire the current turn as a side effect.
  await inspect(identity(1024));
  await rejects(() => inspect(identity(1)), 'host_turn_unavailable');
});

test('bulk task and target capacity is reclaimed when a turn retires', async () => {
  const { transactions } = fixture({ limits: { retainedTurns: 10, activeTasks: 2, targets: 2 } });
  const first = { threadId: THREAD, turnId: TURN_1 };
  const second = { threadId: '00000000-0000-7000-8000-000000000004', turnId: TURN_1 };
  const third = { threadId: '00000000-0000-7000-8000-000000000005', turnId: TURN_1 };
  const inspect = (owner, name = 'Draft message') => transactions.inspect(owner, APP, {
    context: CONTEXT, editor: { role: 'text', name }, range_start: 0, range_end: 0,
  });
  await inspect(first);
  await inspect(second, 'Second editor');
  await rejects(() => inspect(first, 'Third editor'), 'host_target_capacity');
  await rejects(() => inspect(third), 'host_task_capacity');
  transactions.retireTurn(first);
  await inspect(third, 'Third editor');
  await rejects(() => inspect(first), 'host_turn_unavailable');
  await inspect(second, 'Second editor');
});

function request(text, {
  operationId = 'draft-1',
  mode = 'insert',
  start = characters(text),
  end = start,
  replaceAuthorized = false,
  caret = characters(text),
  selections = [],
  totalBytes = 1,
} = {}) {
  return {
    operation_id: operationId,
    mode,
    total_bytes: totalBytes,
    range_start: start,
    range_end: end,
    replace_authorized: replaceAuthorized,
    expected_text_sha256: sha(text),
    expected_character_count: characters(text),
    expected_caret_offset: caret,
    expected_selections: selections,
    expected_range_sha256: sha(slice(text, start, end)),
    context: CONTEXT,
    editor: EDITOR,
  };
}

test('staged Unicode is assembled and committed exactly through the host boundary', async () => {
  const draft = 'Existing e\u0301\r\nשלום';
  const first = 'A🚀e\u0301\r\n';
  const second = '\t👩‍💻 שלום';
  const { transactions, calls } = fixture({ text: draft });
  const prepared = await transactions.prepare(meta(TURN_1), APP, request(draft, {
    totalBytes: bytes(first + second),
  }));
  assert.equal(prepared.replayed, false);
  assert.equal(prepared.target_owned_transaction, true);
  assert.equal(JSON.stringify(prepared).includes('Message composer'), false);
  assert.equal(JSON.stringify(prepared).includes(draft), false);
  assert.equal(transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: first }).replayed, false);
  assert.equal(transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: first }).replayed, true);
  assert.equal(transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 1, text: second }).replayed, false);
  const committed = await transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id });
  assert.equal(committed.delivered, true);
  const applied = calls.find(call => call.kind === 'apply');
  assert.equal(applied.text, first + second);
  assert.equal(applied.text.includes('\r\n'), true);
  assert.equal(applied.text.includes('👩‍💻'), true);
});

test('each inspection uses its own snapshot and a staged edit retains its preparation snapshot', async () => {
  const { transactions, calls } = fixture();
  const inspect = snapshot_id => transactions.inspect(meta(TURN_1), APP, {
    context: CONTEXT, editor: EDITOR, range_start: 0, range_end: 0, snapshot_id,
  });
  await inspect('snapshot-one');
  await inspect('snapshot-two');
  const prepared = await transactions.prepare(meta(TURN_1), APP, {
    ...request('Existing draft'), snapshot_id: 'snapshot-two',
  });
  await rejects(() => transactions.prepare(meta(TURN_1), APP, {
    ...request('Existing draft'), snapshot_id: 'snapshot-three',
  }), 'operation_conflict');
  transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: 'x' });
  await inspect('snapshot-three');
  await transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id });
  assert.deepEqual(calls.filter(call => call.kind === 'inspect').map(call => call.params.snapshot_id),
    ['snapshot-one', 'snapshot-two', 'snapshot-two', 'snapshot-three', 'snapshot-three']);
  assert.equal(calls.find(call => call.kind === 'apply').snapshotId, 'snapshot-two');
});

test('practical delivery stages exact spaces, case, Unicode, combining marks, and newlines', async () => {
  const draft = 'Existing draft';
  const replacement = ' TEST Ω Ångström e\u0301 👩‍💻\nsecond line\r\n';
  const { transactions, calls } = fixture({ text: draft, owned: false, practical: true });
  const prepared = await transactions.prepare(meta(TURN_1), APP, request(draft, {
    mode: 'append',
    totalBytes: bytes(replacement),
  }));
  assert.equal(prepared.target_owned_transaction, false);
  transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: replacement });
  const committed = await transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id });
  assert.equal(committed.delivered, true);
  assert.equal(committed.write_route, 'selection_paste');
  const applied = calls.find(call => call.kind === 'apply');
  assert.equal(applied.text, replacement);
  assert.equal(applied.text.includes(' TEST Ω'), true);
  assert.equal(applied.text.includes('Ångström'), true);
  assert.equal(applied.text.includes('e\u0301'), true);
  assert.equal(applied.text.includes('👩‍💻'), true);
  assert.equal(applied.text.includes('\nsecond line\r\n'), true);
  assert.equal(JSON.stringify(committed).includes(replacement), false);
});

test('a staged operation is bound to one exact destination and cannot commit elsewhere', async () => {
  const { transactions, calls } = fixture();
  const prepared = await transactions.prepare(meta(TURN_1), APP, request('Existing draft'));
  transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: 'x' });
  await rejects(() => transactions.commit(meta(TURN_1), OTHER_APP, { stage_id: prepared.stage_id }), 'target_mismatch');
  assert.equal(calls.some(call => call.kind === 'apply'), false);
  await transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id });
  assert.equal(calls.filter(call => call.kind === 'apply').length, 1);
});

test('a changed draft is refused before staging and stale commit results are retired', async () => {
  const first = fixture({ text: 'Original draft' });
  first.state.text = 'Changed draft';
  await rejects(() => first.transactions.prepare(meta(TURN_1), APP, request('Original draft')), 'draft_changed_since_inspection');
  assert.equal(first.calls.some(call => call.kind === 'apply'), false);

  const second = fixture({ text: 'Original draft', caret: 8, selections: [{ start_offset: 8, end_offset: 8 }] });
  const prepared = await second.transactions.prepare(meta(TURN_1), APP, request('Original draft', {
    caret: 8, selections: [{ start_offset: 8, end_offset: 8 }],
  }));
  second.transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: 'x' });
  second.state.text = 'Original draft changed';
  second.state.apply = async () => ({
    ok: false, code: 'target_owned_transaction_rejected', message: 'stale selection',
  });
  await rejects(() => second.transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id }),
    'target_owned_transaction_rejected');
  await rejects(() => second.transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id }), 'stage_unavailable');
  assert.equal(second.calls.filter(call => call.kind === 'apply').length, 1);
});

test('a replace requires explicit authorization and a non-empty exact range', async () => {
  const { transactions } = fixture({ text: 'Replace me' });
  await rejects(() => transactions.prepare(meta(TURN_1), APP, request('Replace me', {
    mode: 'replace', start: 0, end: 10, replaceAuthorized: false,
  })), 'replacement_not_authorized');
  await rejects(() => transactions.prepare(meta(TURN_1), APP, request('Replace me', {
    mode: 'replace', start: 3, end: 3, replaceAuthorized: true,
  })), 'invalid_operation');
  await rejects(() => transactions.prepare(meta(TURN_1), APP, request('Replace me', {
    mode: 'insert', replaceAuthorized: true,
  })), 'invalid_operation');
  const prepared = await transactions.prepare(meta(TURN_1), APP, request('Replace me', {
    mode: 'replace', start: 0, end: 10, replaceAuthorized: true,
  }));
  assert.equal(prepared.target_owned_transaction, true);
});

test('an unqualified target never stages or applies text', async () => {
  const { transactions, calls } = fixture({ owned: false });
  await rejects(() => transactions.prepare(meta(TURN_1), APP, request('Existing draft')), 'editable_write_unavailable');
  assert.equal(calls.some(call => call.kind === 'apply'), false);
  await rejects(() => transactions.prepare(meta(TURN_1), 'Slack', request('Existing draft')), 'exact_target_required');
  await rejects(() => transactions.prepare(meta(TURN_1), APP, {
    ...request('Existing draft'), context: { states: ['focused'] },
  }), 'invalid_target');
});

test('a practical Text-only editor stages and reports its non-atomic route', async () => {
  const { transactions, calls } = fixture({ owned: false, practical: true });
  const prepared = await transactions.prepare(meta(TURN_1), APP, request('Existing draft'));
  assert.equal(prepared.target_owned_transaction, false);
  assert.equal(prepared.practical_write_available, true);
  assert.equal(prepared.write_route, 'selection_paste');
  transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: 'x' });
  const committed = await transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id });
  assert.equal(committed.delivered, true);
  assert.equal(committed.target_owned_transaction, false);
  assert.equal(committed.write_route, 'selection_paste');
  assert.match(committed.message, /not atomic/);
  const applied = calls.find(call => call.kind === 'apply');
  assert.equal(applied.text, 'x');
});

test('Sublime staging uses the same chunked operation without leaking path or payload', async () => {
  const { transactions, calls } = fixture({ text: 'Existing Sublime text', owned: false, practical: true, route: 'sublime_staged' });
  const secret = 'private-🚀-payload';
  const params = {
    ...request('Existing Sublime text', { totalBytes: bytes(secret) }),
    provider: 'sublime', file_path: '/tmp/private-fixture.py', save_for_readback: false,
  };
  delete params.context;
  delete params.editor;
  const prepared = await transactions.prepare(meta(TURN_1), APP, params);
  assert.equal(prepared.write_route, 'sublime_staged');
  assert.equal(prepared.practical_write_available, true);
  assert.equal(JSON.stringify(prepared).includes('private-fixture.py'), false);
  assert.equal((await transactions.prepare(meta(TURN_1), APP, params)).replayed, true);
  await rejects(() => transactions.prepare(meta(TURN_1), APP, { ...params, save_for_readback: true }),
    'operation_conflict');
  transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: secret });
  const committed = await transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id });
  assert.equal(committed.write_route, 'sublime_staged');
  const applied = calls.find(call => call.kind === 'apply');
  assert.equal(applied.text, secret);
  assert.equal(JSON.stringify(committed).includes(secret), false);
  assert.equal(JSON.stringify(committed).includes('private-fixture.py'), false);
  await rejects(() => transactions.prepare(meta(TURN_1), APP, {
    ...params, context: CONTEXT, operation_id: 'bad-sublime',
  }), 'invalid_target');
});

test('Sublime uses the bounded chunk path rather than a single oversized envelope', async () => {
  const { transactions, calls } = fixture({ text: 'Sublime baseline', owned: false, practical: true, route: 'sublime_staged' });
  const chunk = `${'a'.repeat(65532)}🚀`;
  const params = {
    ...request('Sublime baseline', { totalBytes: 1024 * 1024 }),
    provider: 'sublime', file_path: '/tmp/large-fixture.py', save_for_readback: false,
  };
  delete params.context;
  delete params.editor;
  const prepared = await transactions.prepare(meta(TURN_1), APP, params);
  for (let index = 0; index < 16; index += 1) {
    transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index, text: chunk });
  }
  const committed = await transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id });
  assert.equal(committed.write_route, 'sublime_staged');
  assert.equal(committed.text_bytes, 1024 * 1024);
  assert.equal(calls.find(call => call.kind === 'apply').text, chunk.repeat(16));
  assert.equal(JSON.stringify(committed).includes(chunk), false);
});

test('the host task and turn authority are required and stale turns cannot retire the current turn', async () => {
  const { transactions, calls } = fixture();
  await rejects(() => transactions.prepare({ threadId: THREAD }, APP, request('Existing draft')), 'host_turn_unavailable');
  await rejects(() => transactions.prepare({ turnId: TURN_1 }, APP, request('Existing draft')), 'host_task_unavailable');
  const turnOne = await transactions.prepare(meta(TURN_1), APP, request('Existing draft', { operationId: 'old' }));
  await transactions.inspect(meta(TURN_2), APP, {
    context: CONTEXT, editor: EDITOR, range_start: 0, range_end: 0,
  });
  await rejects(() => transactions.commit(meta(TURN_1), APP, { stage_id: turnOne.stage_id }), 'host_turn_unavailable');
  assert.equal(calls.some(call => call.kind === 'apply'), false);
  const turnTwo = await transactions.prepare(meta(TURN_2), APP, request('Existing draft', { operationId: 'new' }));
  transactions.append(meta(TURN_2), { stage_id: turnTwo.stage_id, index: 0, text: 'x' });
  await transactions.commit(meta(TURN_2), APP, { stage_id: turnTwo.stage_id });
  assert.equal(calls.filter(call => call.kind === 'apply').length, 1);
});

test('one commit is attempted, uncertain delivery is terminal, and replay is refused', async () => {
  const { transactions, calls, state } = fixture();
  state.apply = async () => { throw new Error('ambiguous transport'); };
  const prepared = await transactions.prepare(meta(TURN_1), APP, request('Existing draft'));
  transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: 'x' });
  await rejects(() => transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id }), 'commit_unknown');
  await rejects(() => transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id }), 'stage_unavailable');
  assert.equal(calls.filter(call => call.kind === 'apply').length, 1);

  const missingResult = fixture();
  missingResult.state.apply = async () => undefined;
  const missing = await missingResult.transactions.prepare(meta(TURN_1), APP,
    request('Existing draft', { operationId: 'missing-result' }));
  missingResult.transactions.append(meta(TURN_1), { stage_id: missing.stage_id, index: 0, text: 'x' });
  await rejects(() => missingResult.transactions.commit(meta(TURN_1), APP, { stage_id: missing.stage_id }),
    'commit_unknown');

  const rejectedResult = fixture();
  rejectedResult.state.apply = async () => ({ ok: false, code: 'target_owned_transaction_rejected', message: 'stale' });
  const second = await rejectedResult.transactions.prepare(meta(TURN_1), APP, request('Existing draft', { operationId: 'two' }));
  rejectedResult.transactions.append(meta(TURN_1), { stage_id: second.stage_id, index: 0, text: 'y' });
  await rejects(() => rejectedResult.transactions.commit(meta(TURN_1), APP, { stage_id: second.stage_id }),
    'target_owned_transaction_rejected');
  await rejects(() => rejectedResult.transactions.commit(meta(TURN_1), APP, { stage_id: second.stage_id }), 'stage_unavailable');
  assert.equal(rejectedResult.calls.filter(call => call.kind === 'apply').length, 1);
});

for (const uncertain of [false, true]) {
  test(`clipboard cleanup failure reaches the caller when a commit is ${uncertain ? 'uncertain' : 'rejected'}`, async () => {
    const { transactions, state } = fixture({ text: 'Existing draft', owned: false, practical: true });
    const payload = 'private fixture text';
    const prepared = await transactions.prepare(meta(TURN_1), APP, request('Existing draft', { totalBytes: bytes(payload) }));
    transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: payload });
    state.apply = async () => ({ ok: false, commit_unknown: uncertain, clipboard_restore: 'restore_failed',
      message: 'The edit did not finish. The previous clipboard could not be restored or cleared; the temporary payload may remain.' });
    await assert.rejects(() => transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id }), error => {
      assert.equal(error.code, uncertain ? 'commit_unknown' : 'commit_rejected');
      assert.match(error.message, /previous clipboard could not be restored/);
      assert.doesNotMatch(error.message, /private fixture text/);
      return true;
    });
    await rejects(() => transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id }), 'stage_unavailable');
  });
}

test('an unconfirmed paste reports the retained clipboard offer without replaying the edit', async () => {
  const { transactions, state, calls } = fixture({ text: 'Existing draft', owned: false, practical: true });
  const payload = 'private fixture text';
  const prepared = await transactions.prepare(meta(TURN_1), APP, request('Existing draft', { totalBytes: bytes(payload) }));
  transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: payload });
  state.apply = async () => ({
    ok: false, commit_unknown: true, clipboard_restore: 'delivery_unconfirmed',
    message: 'Paste consumption was not confirmed, so the clipboard was left in place; the temporary payload may remain.',
  });
  await assert.rejects(() => transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id }), error => {
    assert.equal(error.code, 'commit_unknown');
    assert.match(error.message, /clipboard was left in place/);
    assert.doesNotMatch(error.message, /private fixture text/);
    return true;
  });
  await rejects(() => transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id }), 'stage_unavailable');
  assert.equal(calls.filter(call => call.kind === 'apply').length, 1);
});

for (const status of ['restored', 'restore_failed', 'cleared', 'concurrent_change', 'delivery_unconfirmed']) {
  test(`commit surfaces the structured previous-clipboard status ${status}`, async () => {
    const { transactions, state } = fixture({ text: 'Existing draft', owned: false, practical: true });
    const prepared = await transactions.prepare(meta(TURN_1), APP, request('Existing draft'));
    transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: 'x' });
    state.apply = async requestValue => ({
      ok: true,
      delivered: true,
      retired: true,
      commit_unknown: false,
      text_characters: characters(requestValue.text),
      text_bytes: bytes(requestValue.text),
      target_owned_transaction: false,
      write_route: 'selection_paste',
      clipboard_restore: status,
    });
    const committed = await transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id });
    assert.equal(committed.clipboard_restore, status);
    assert.equal(committed.message.includes(status), false, 'status stays structured, not in prose');
    if (status === 'restore_failed') assert.match(committed.message, /temporary payload may remain/);
    if (status === 'concurrent_change') assert.match(committed.message, /ownership could not be confirmed.*temporary payload may remain/);
    if (status === 'delivery_unconfirmed') assert.match(committed.message, /Paste delivery was not confirmed.*payload may remain/);
  });
}

test('commit propagates a verified readback through the host boundary', async () => {
  const { transactions, state } = fixture({ text: 'Existing draft', owned: false, practical: true });
  const prepared = await transactions.prepare(meta(TURN_1), APP, request('Existing draft'));
  transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: 'x' });
  state.apply = async requestValue => ({
    ok: true,
    delivered: true,
    retired: true,
    commit_unknown: false,
    text_characters: characters(requestValue.text),
    text_bytes: bytes(requestValue.text),
    target_owned_transaction: false,
    write_route: 'selection_paste',
    readback_verified: true,
    selection_verified: true,
    saved: false,
  });
  const committed = await transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id });
  assert.equal(committed.readback_verified, true);
  assert.equal(committed.selection_verified, true);
  assert.equal(committed.saved, false);
});

test('sublime delivered-but-unverified results stay labelled as unverified', async () => {
  const { transactions, state } = fixture({ text: 'Existing draft', owned: false, practical: true, route: 'sublime_menu' });
  const prepared = await transactions.prepare(meta(TURN_1), APP, request('Existing draft'));
  transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: 'x' });
  state.apply = async requestValue => ({
    ok: true,
    delivered: true,
    retired: true,
    commit_unknown: false,
    text_characters: characters(requestValue.text),
    text_bytes: bytes(requestValue.text),
    target_owned_transaction: false,
    write_route: 'sublime_menu',
    readback_verified: false,
    selection_verified: false,
    saved: false,
  });
  const committed = await transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id });
  assert.equal(committed.delivered, true);
  assert.equal(committed.readback_verified, false);
  assert.equal(committed.commit_unknown, false);
});

test('commit counts describe the staged replacement, not the whole draft', async () => {
  const draft = 'Existing draft';
  const staged = 'XY';
  const { transactions, state } = fixture({ text: draft, owned: false, practical: true });
  const prepared = await transactions.prepare(meta(TURN_1), APP, request(draft, { totalBytes: bytes(staged) }));
  transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: staged });
  const committed = await transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id });
  assert.equal(committed.text_characters, 2, 'counts are the staged replacement length');
  assert.equal(committed.text_bytes, 2);
  assert.notEqual(committed.text_characters, characters(draft));
  assert.equal(state.apply, null, 'default Rust-shaped result needs no override');
});

test('commit and discard require the prepared target', async () => {
  const { transactions } = fixture({ text: 'Existing draft' });
  const prepared = await transactions.prepare(meta(TURN_1), APP, request('Existing draft'));
  transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: 'x' });
  await rejects(() => transactions.commit(meta(TURN_1), undefined, { stage_id: prepared.stage_id }), 'target_mismatch');
  rejectsSync(() => transactions.discard(meta(TURN_1), undefined, { stage_id: prepared.stage_id }), 'target_mismatch');
  // A refused targetless call retires nothing: the prepared operation still commits.
  const committed = await transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id });
  assert.equal(committed.ok, true);
});

test('commit maps an unknown restore value to null rather than forwarding free text', async () => {
  const { transactions, state } = fixture({ text: 'Existing draft', owned: false, practical: true });
  const prepared = await transactions.prepare(meta(TURN_1), APP, request('Existing draft'));
  transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: 'x' });
  state.apply = async requestValue => ({
    ok: true,
    delivered: true,
    retired: true,
    commit_unknown: false,
    text_characters: characters(requestValue.text),
    text_bytes: bytes(requestValue.text),
    target_owned_transaction: false,
    write_route: 'selection_paste',
    clipboard_restore: 'The previous text clipboard was restored.',
  });
  const committed = await transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id });
  assert.equal(committed.clipboard_restore, null);
  assert.equal(JSON.stringify(committed).includes('previous text clipboard'), false, 'prose note never crosses the boundary');
});

test('practical readback uncertainty is terminal and never claims a clean absence of input', async () => {
  const { transactions, calls, state } = fixture({ text: 'Existing draft', owned: false, practical: true });
  const prepared = await transactions.prepare(meta(TURN_1), APP, request('Existing draft', {
    mode: 'append', totalBytes: bytes(' TEST Ω'),
  }));
  transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: ' TEST Ω' });
  state.apply = async () => ({
    ok: false,
    delivered: false,
    commit_unknown: true,
    message: 'The text delivery was attempted but the complete readback did not match; delivery is uncertain.',
  });
  await rejects(() => transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id }), 'commit_unknown');
  await rejects(() => transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id }), 'stage_unavailable');
  assert.equal(calls.filter(call => call.kind === 'apply').length, 1);
});

test('a full one-MiB Unicode payload is staged in bounded chunks without alteration', async () => {
  const { transactions, calls } = fixture();
  const chunk = `${'a'.repeat(65532)}🚀`;
  assert.equal(bytes(chunk), 65536);
  const prepared = await transactions.prepare(meta(TURN_1), APP, request('Existing draft', {
    totalBytes: 1024 * 1024,
  }));
  for (let index = 0; index < 16; index += 1) {
    const receipt = transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index, text: chunk });
    assert.equal(receipt.receivedBytes, (index + 1) * 65536);
  }
  rejectsSync(() => transactions.append(meta(TURN_1), {
    stage_id: prepared.stage_id, index: 16, text: 'a'.repeat(65537),
  }), 'invalid_chunk');
  await transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id });
  const applied = calls.find(call => call.kind === 'apply');
  assert.equal(applied.text, chunk.repeat(16));
  assert.equal(bytes(applied.text), 1024 * 1024);
  assert.equal(characters(applied.text), 16 * 65533);
});

test('malformed chunks, out-of-order chunks, and incomplete stages are refused', async () => {
  const { transactions } = fixture();
  const prepared = await transactions.prepare(meta(TURN_1), APP, request('Existing draft', {
    totalBytes: 1024 * 1024,
  }));
  for (const text of ['\uD800', '\uDC00', 'a\0b']) {
    rejectsSync(() => transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text }), 'invalid_text');
  }
  rejectsSync(() => transactions.append(meta(TURN_1), {
    stage_id: prepared.stage_id, index: 1, text: 'out of order',
  }), 'chunk_out_of_order');
  rejectCommit(transactions, prepared.stage_id, 'stage_incomplete');
  transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: 'ok' });
  rejectCommit(transactions, prepared.stage_id, 'stage_incomplete');
});

function rejectCommit(transactions, stageId, code) {
  return assert.rejects(
    transactions.commit(meta(TURN_1), APP, { stage_id: stageId }),
    error => error?.code === code || error?.message?.includes(code),
  );
}

test('commit and failure results never expose staged text, selectors, or clipboard payloads', async () => {
  const secret = 'DO-NOT-LOG-🚀-private-draft';
  const { transactions, state } = fixture({ text: secret, owned: false, practical: true });
  const prepared = await transactions.prepare(meta(TURN_1), APP, request(secret, { totalBytes: bytes('private') }));
  transactions.append(meta(TURN_1), { stage_id: prepared.stage_id, index: 0, text: 'private' });
  const committed = await transactions.commit(meta(TURN_1), APP, { stage_id: prepared.stage_id });
  const encoded = JSON.stringify(committed);
  for (const forbidden of [secret, 'private', CONTEXT.name, EDITOR.name, 'wl-copy']) {
    assert.equal(encoded.includes(forbidden), false, `result leaked ${forbidden}`);
  }
  // The structured restore status is a closed vocabulary without contents.
  assert.equal(committed.clipboard_restore, null);
  const failure = fixture({ text: secret, owned: false, practical: false });
  await rejects(() => failure.transactions.prepare(meta(TURN_1), APP, request(secret)), 'editable_write_unavailable');
  assert.equal(JSON.stringify(failure.calls).includes(secret), false);
  assert.equal(state.text, secret);
});

test('inspection exposes no private text unless explicitly requested', async () => {
  const { transactions } = fixture({ text: 'Private draft', owned: true });
  const state = await transactions.inspect(meta(TURN_1), APP, {
    context: CONTEXT, editor: EDITOR, range_start: 0, range_end: 0,
  });
  assert.equal(state.text, undefined);
  assert.equal(state.target_owned_transaction, true);
  assert.equal(state.text_sha256, sha('Private draft'));
  const full = await transactions.inspect(meta(TURN_1), APP, {
    context: CONTEXT, editor: EDITOR, range_start: 0, range_end: 0, include_text: true,
  });
  assert.equal(full.text, 'Private draft');
});
