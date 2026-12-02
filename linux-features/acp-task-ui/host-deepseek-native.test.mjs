import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDeepSeekNativeUpdate, deepSeekNativePermission } from './host-deepseek-native.mjs';

const update = (title, rawInput) => ({ sessionUpdate: 'tool_call', toolCallId: 'call-1',
  title, kind: 'other', status: 'in_progress', rawInput });
test('native DSH input normalization binds exact file and shell semantics', () => {
  const write = normalizeDeepSeekNativeUpdate(update('write', { file_path: 'file.txt', content: 'nonce' }));
  assert.equal(write.kind, 'edit'); assert.equal(write.status, 'pending');
  assert.deepEqual(write.rawInput, { file_path: '/workspace/file.txt', content: 'nonce' });
  const edit = normalizeDeepSeekNativeUpdate(update('edit', { file_path: '/workspace/file.txt', old_string: 'x', new_string: 'y' }));
  assert.equal(edit.kind, 'edit');
  const bash = normalizeDeepSeekNativeUpdate(update('bash', { command: 'node check.cjs', description: 'local check', timeoutMs: 1000, workdir: '/workspace' }));
  assert.deepEqual(bash.rawInput, { command: 'node check.cjs', description: 'local check', timeout: 1000 });
  assert.equal(bash.kind, 'execute');
  assert.equal(normalizeDeepSeekNativeUpdate(update('read', { file_path: 'file.txt' })).kind, 'read');
  const finished = { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' };
  assert.equal(normalizeDeepSeekNativeUpdate(finished), finished);
  for (const bad of [update('write', { file_path: 'x', content: 'y', overwrite_outside: true }),
    update('bash', { command: 'x', workdir: '/elsewhere' }), update('bash', { command: 'x', run_in_background: true }),
    update('bash', { command: 'x', env: { UNTRUSTED: '1' } }), update('unknown', {}), update('__proto__', {}),
    { ...update('write', { file_path: 'x' }), status: 'completed' }]) {
    assert.throws(() => normalizeDeepSeekNativeUpdate(bad), /TOOL_INVALID/);
  }
});

test('an ID-only DSH permission must join one exact current-job tool observation', () => {
  const call = normalizeDeepSeekNativeUpdate(update('write', { file_path: 'file.txt', content: 'nonce' }));
  const job = { jobId: 'j1', sessionId: 's1' };
  const permission = { sessionId: 's1', toolCall: { toolCallId: 'call-1' },
    options: [{ optionId: 'once', kind: 'allow_once' }] };
  const rows = [{ jobId: job.jobId, update: call }];
  assert.equal(deepSeekNativePermission(permission, job, rows).toolCall.name, 'Write');
  for (const [p, j, u] of [
    [{ ...permission, sessionId: 'foreign' }, job, rows],
    [permission, { ...job, jobId: 'foreign' }, rows], [permission, job, []], [permission, job, [...rows, ...rows]],
    [{ ...permission, toolCall: { toolCallId: 'call-1', rawInput: {} } }, job, rows],
    [{ ...permission, _meta: {} }, job, rows],
  ]) assert.equal(deepSeekNativePermission(p, j, u), null);
});

test('native planning tools do not grant write authority', () => {
  const job = { jobId: 'j1', sessionId: 's1' };
  const permission = { sessionId: 's1', toolCall: { toolCallId: 'call-1' },
    options: [{ optionId: 'once', kind: 'allow_once' }] };
  for (const call of [update('todo_write', { todos: [{ content: 'Inspect', status: 'in_progress' }] }),
    update('skill', { name: 'fixture-probe' }), update('glob', { pattern: '*.md' }),
    update('grep', { pattern: 'fixture', path: 'AGENTS.md' }), update('read_image', { file_path: 'image.png' })]) {
    const observed = normalizeDeepSeekNativeUpdate(call);
    assert.equal(observed.kind, 'other');
    assert.equal(deepSeekNativePermission(permission, job, [{ jobId: job.jobId, update: observed }]), null);
  }
  for (const call of [update('todo_write', { todos: [], command: 'touch /workspace/file' }),
    update('skill', { name: 'fixture-probe', file_path: '/workspace/file', content: 'untrusted' }),
    update('grep', { pattern: 'x', command: 'touch /workspace/file' })]) {
    assert.throws(() => normalizeDeepSeekNativeUpdate(call), /TOOL_INVALID/);
  }
});
