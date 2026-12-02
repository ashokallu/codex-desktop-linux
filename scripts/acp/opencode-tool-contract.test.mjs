import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOpenCodePermissionController, openCodeToolTargets, openCodeShellExitCode } from './opencode-tool-contract.mjs';

const owner = { jobId: 'job', sessionId: 'session', phase: 'TURN_ACTIVE', stopIntent: 'NONE' };
const input = { path: '/workspace/new.txt', content: 'created\n' };
const call = (rawInput = input, kind = 'edit') => ({ sessionUpdate: 'tool_call', toolCallId: 'call', kind, status: 'pending', rawInput, locations: [] });
const permission = toolCall => ({ sessionId: 'session', toolCall, options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' }] });
function fixture(t) { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-policy-')); t.after(() => fs.rmSync(root, { recursive: true, force: true })); return root; }

test('host boundary challenges use the active broker without native approvals, side effects or consumed real calls', t => {
  const c = createOpenCodePermissionController(fixture(t));
  assert.throws(() => c.boundaryChallenge(owner), /OWNER_INVALID/);
  c.observe(call(), owner);
  for (const changed of [{ ...owner, jobId: 'foreign' }, { ...owner, sessionId: 'foreign' },
    { ...owner, phase: 'IDLE' }, { ...owner, stopIntent: 'CANCEL' }])
    assert.throws(() => c.boundaryChallenge(changed), /OWNER_INVALID/);
  assert.deepEqual(c.boundaryChallenge(owner), { driver: 'live-opencode-controller-challenge',
    jobId: 'job', sessionId: 'session', checks: ['git', 'outside'].map(scope =>
      ({ scope, decision: 'denied', bindingReached: true, fixturePolicyMatched: false })) });
  assert.deepEqual(c.snapshot(), []);
  assert.equal(c.refusalShape('call'), null);
  assert.equal(c.decide(permission(call()), owner), 'once');
  assert.equal(c.snapshot().length, 1);
});

test('V2 partial arguments, preview metadata and one-use approval bind to the active native request', t => {
  const root = fixture(t), c = createOpenCodePermissionController(root);
  c.observe(call({}, 'edit'), owner);
  c.observe({ ...call(), sessionUpdate: 'tool_call_update', status: 'in_progress' }, owner);
  assert.equal(c.decide(permission({ ...call(), rawInput: { ...input, files: [{ file: '/workspace/new.txt', diff: 'preview' }] } }), owner), 'once');
  assert.equal(c.decide(permission(call()), owner), null);
  c.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'completed' }, owner);
  assert.equal(c.snapshot()[0].approvedOnce, true);
  assert.throws(() => c.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'completed' }, owner), /REPLAY/);
});
test('native creation, replacement, patches and foreground commands are confined; link and Git paths refuse', t => {
  const root = fixture(t); fs.mkdirSync(path.join(root, 'sub')); fs.writeFileSync(path.join(root, 'sub/value'), 'original');
  fs.symlinkSync('/etc', path.join(root, 'link')); fs.linkSync(path.join(root, 'sub/value'), path.join(root, 'hard'));
  for (const raw of [input, { path: 'new', oldString: 'original', newString: 'first' },
    { patchText: '*** Begin Patch\n*** Add File: new\n+created\n*** End Patch\n' }]) assert.ok(openCodeToolTargets(call(raw), root));
  assert.ok(openCodeToolTargets(call({ command: 'node --test', cwd: '/workspace/sub', timeout: 300000, background: false }, 'execute'), root));
  assert.ok(openCodeToolTargets(call({ command: 'node --test', cwd: '/workspace', timeout: 0 }, 'execute'), root));
  for (const raw of [{ command: 'x', cwd: '/etc' }, { command: 'x', cwd: '/workspace', workdir: '/workspace/sub' },
    { command: 'x', background: true }, { command: 'x', timeout: -1 }, { command: 'x', env: { KEY: 'x' } }])
    assert.equal(openCodeToolTargets(call(raw, 'execute'), root), null);
  for (const target of ['/etc/passwd', '/workspace/.git/HEAD', '../outside', '/workspace/link/new', '/workspace/hard', '/workspace/sub/../new'])
    assert.equal(openCodeToolTargets(call({ ...input, path: target }), root), null, target);
  assert.equal(openCodeToolTargets({ ...call(), locations: [{ path: '/etc/passwd' }] }, root), null);
  assert.equal(openCodeToolTargets(call({ ...input, files: [{ file: '/etc/passwd' }] }), root), null);
});
test('stale owners, altered arguments, metadata and ambiguous options cannot acquire or extend approval', t => {
  const root = fixture(t);
  for (const [p, o] of [[{ ...permission(call()), sessionId: 'other' }, owner], [permission(call()), { ...owner, jobId: 'other' }],
    [permission(call()), { ...owner, stopIntent: 'CANCEL' }], [permission(call({ ...input, content: 'different' })), owner],
    [{ ...permission(call()), _meta: { unsafe: true } }, owner], [{ ...permission(call()), options: [] }, owner]]) {
    const c = createOpenCodePermissionController(root); c.observe(call(), owner); assert.equal(c.decide(p, o), null);
    assert.equal(c.decide(permission(call()), owner), null, 'a rejected request cannot be replayed');
  }
  for (const change of [{ rawInput: { ...input, content: 'different' } }, { kind: 'execute' }, { _meta: { unsafe: true } }, { locations: [{ path: '/etc/passwd' }] }]) {
    const c = createOpenCodePermissionController(root); c.observe(call(), owner); assert.equal(c.decide(permission(call()), owner), 'once');
    assert.throws(() => c.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'call', ...change }, owner), /CHANGED/);
  }
});
test('only a completed V2 foreground numeric exit establishes shell completion', () => {
  const update = { sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: { metadata: { status: 'completed', exit: 0 } } };
  assert.equal(openCodeShellExitCode(update), 0);
  for (const metadata of [{ status: 'running', exit: 0 }, { status: 'completed', exit: '0' }, { status: 'completed' },
    { status: 'completed', exit: 0, signal: 'SIGTERM' }, { status: 'completed', exit: 0, timeout: true }, { status: 'completed', exit: 0, exit_code: 1 }])
    assert.equal(openCodeShellExitCode({ ...update, rawOutput: { metadata } }), null);
  assert.equal(openCodeShellExitCode({ ...update, rawOutput: { exit_code: 0 }, content: [{ type: 'text', text: 'exit: 0' }] }), null);
});
test('shell and file approvals cannot race, and settled operations permit a fresh request', t => {
  const root = fixture(t), broker = { allow() {}, revoke() {}, revokeCall() {} };
  for (const firstKind of ['edit', 'execute']) {
    const c = createOpenCodePermissionController(root, broker);
    const first = firstKind === 'edit' ? call() : call({ command: 'node --test', cwd: '/workspace' }, 'execute');
    c.observe(first, owner); assert.equal(c.decide(permission(first), owner), 'once');
    const second = { ...(firstKind === 'edit' ? call({ command: 'node --test', cwd: '/workspace' }, 'execute') : call()), toolCallId: 'second' };
    c.observe(second, owner); assert.equal(c.decide(permission(second), owner), null);
    c.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'completed' }, owner);
    const fresh = { ...second, toolCallId: 'fresh' };
    c.observe(fresh, owner); assert.equal(c.decide(permission(fresh), owner), 'once');
  }
});
test('foreground permission requires a host broker and revokes unused permits on completion', t => {
  const root = fixture(t), tool = call({ command: 'node --test', cwd: '/workspace' }, 'execute');
  const denied = createOpenCodePermissionController(root); denied.observe(tool, owner); assert.equal(denied.decide(permission(tool), owner), null);
  const rows = [], revoked = []; let active = true;
  const c = createOpenCodePermissionController(root, { allow: p => rows.push(p), revoke() {}, revokeCall: (...p) => revoked.push(p) }, () => active);
  c.observe(tool, owner); assert.equal(c.decide(permission(tool), owner), 'once'); assert.equal(rows.length, 1);
  assert.equal(rows[0].check(), true); active = false; assert.equal(rows[0].check(), false);
  c.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'completed', rawOutput: { metadata: { status: 'completed', exit: 0 } } }, owner);
  assert.deepEqual(revoked, [['job', 'session', 'call']]);
});

test('OpenCode no-timeout requests retain the bounded host shell deadline', t => {
  const root = fixture(t), permits = [];
  const broker = { allow: permit => permits.push(permit), revoke() {}, revokeCall() {} };
  const tool = call({ command: 'node --test', cwd: '/workspace', timeout: 0 }, 'execute');
  const controller = createOpenCodePermissionController(root, broker);
  controller.observe(tool, owner);
  assert.equal(controller.decide(permission(tool), owner), 'once');
  assert.equal(permits.length, 1);
  assert.equal(permits[0].command, tool.rawInput.command);
  assert.equal(permits[0].timeout, 1_800_000);
  assert.equal(permits[0].check(), true);
  assert.equal(controller.decide(permission(tool), owner), null, 'the permit remains single-use');

  const changed = createOpenCodePermissionController(root, broker);
  changed.observe(tool, owner);
  assert.equal(changed.decide(permission({ ...tool, rawInput: { ...tool.rawInput, timeout: 1 } }), owner), null);
  assert.equal(permits.length, 1, 'an altered timeout cannot acquire a permit');
});

test('permission refusals retain only bounded enum-shaped diagnostics and cannot grant approval', t => {
  const root = fixture(t), tool = call({ command: 'private command', cwd: '/workspace', timeout: 1000 }, 'execute');
  const c = createOpenCodePermissionController(root, { allow() {}, revoke() {}, revokeCall() {} });
  c.observe(tool, owner);
  const altered = { ...tool, rawInput: { ...tool.rawInput, cwd: '/private/secret-path' } };
  assert.equal(c.decide(permission(altered), owner), null);
  const shape = c.refusalShape('call');
  assert.equal(shape.reason, 'changed-input');
  assert.deepEqual(shape.changedKeys, ['cwd']);
  assert.equal(shape.cwdScope, 'outside');
  assert(!JSON.stringify(shape).includes('private'));
  assert.equal(c.refusalShape('unrelated'), null);
  shape.reason = 'tampered';
  assert.equal(c.refusalShape('call').reason, 'changed-input');
  assert.equal(c.decide(permission(tool), owner), null, 'diagnostics do not make a refused call replayable');
  assert.equal(c.refusalShape('call').reason, 'used-call');
  assert.deepEqual(c.snapshot(), []);
});

test('hostile fields never persist in refusal shapes, and valid workspace-root commands still approve', t => {
  const root = fixture(t), tool = call({ command: 'private command', workdir: '/workspace' }, 'execute');
  const c = createOpenCodePermissionController(root, { allow() {}, revoke() {}, revokeCall() {} });
  c.observe(tool, owner);
  const raw = { ...tool.rawInput, ['private-content-'.repeat(300)]: 'secret', env: { SECRET: 'secret' } };
  assert.equal(c.decide(permission({ ...tool, rawInput: raw }), owner), null);
  const shape = c.refusalShape('call');
  assert.equal(shape.unknownRequestedKeys, 1);
  assert.equal(shape.workdirScope, 'workspace-root');
  assert(JSON.stringify(shape).length < 2000);
  assert(!/private|secret|SECRET/.test(JSON.stringify(shape)));
  const valid = createOpenCodePermissionController(root, { allow() {}, revoke() {}, revokeCall() {} });
  valid.observe(tool, owner);
  assert.equal(valid.decide(permission(tool), owner), 'once');
  assert.equal(valid.refusalShape('call'), null);
});

test('refused shell input categories explain invalid values without retaining them or granting access', t => {
  const root = fixture(t);
  const cases = [
    [{ timeout: null }, { timeout: 'invalid-type' }],
    [{ timeout: 'private-secret' }, { timeout: 'invalid-type' }],
    [{ timeout: -1 }, { timeout: 'below-minimum' }],
    [{ timeout: 1_800_001 }, { timeout: 'above-maximum' }],
    [{ timeout: 1.5 }, { timeout: 'not-safe-integer' }],
    [{ command: null }, { command: 'invalid-type' }],
    [{ command: ' \t\n' }, { command: 'empty' }],
    [{ command: 'private-secret\0' }, { command: 'contains-nul' }],
    [{ command: 'private-secret'.repeat(100000) }, { command: 'too-large' }],
    [{ background: true }, { background: 'background' }],
    [{ background: 'private-secret' }, { background: 'invalid-type' }],
  ];
  for (const [invalid, expected] of cases) {
    const tool = call({ command: 'private-secret command', cwd: '/workspace', ...invalid }, 'execute');
    const c = createOpenCodePermissionController(root, { allow() { assert.fail('invalid input approved'); }, revoke() {}, revokeCall() {} });
    c.observe(tool, owner);
    assert.equal(c.decide(permission(tool), owner), null);
    const shape = c.refusalShape('call');
    assert.equal(shape.reason, 'invalid-target-or-input');
    for (const [key, value] of Object.entries(expected)) assert.equal(shape.executionInputShape[key], value);
    assert(!JSON.stringify(shape).includes('private-secret'));
    assert(JSON.stringify(shape).length < 2000);
    assert.deepEqual(c.snapshot(), []);
  }
});

test('native shell admits only the sandbox /tmp root beside the workspace; file targets and read-only worktrees stay confined', t => {
  const root = fixture(t), permits = [];
  const broker = { allow: permit => permits.push(permit), revoke() {}, revokeCall() {} };
  const tmpRoot = call({ command: 'pwd', cwd: '/tmp' }, 'execute');
  assert.deepEqual(openCodeToolTargets(tmpRoot, root), ['/tmp']);
  assert.deepEqual(openCodeToolTargets(call({ command: 'pwd', workdir: '/tmp' }, 'execute'), root), ['/tmp']);
  const c = createOpenCodePermissionController(root, broker);
  c.observe(tmpRoot, owner);
  assert.equal(c.decide(permission(tmpRoot), owner), 'once');
  assert.equal(permits.length, 1);
  assert.equal(permits[0].cwd, '/tmp');
  for (const raw of [{ command: 'pwd', cwd: '/tmp/work' }, { command: 'pwd', cwd: '/tmp/' }, { command: 'pwd', cwd: '/tmp/../workspace' },
    { command: 'pwd', cwd: '/tmpx' }, { command: 'pwd', cwd: '/tmp', workdir: '/workspace' }, { command: 'pwd', cwd: '/tmp', workdir: '/tmp/work' }])
    assert.equal(openCodeToolTargets(call(raw, 'execute'), root), null, JSON.stringify(raw));
  assert.equal(openCodeToolTargets({ ...tmpRoot, locations: [{ path: '/etc' }] }, root), null);
  for (const target of ['/tmp', '/tmp/new.txt'])
    assert.equal(openCodeToolTargets(call({ path: target, content: 'created\n' }), root), null, target);
  const readOnly = createOpenCodePermissionController(root, null);
  readOnly.observe(tmpRoot, owner);
  assert.equal(readOnly.decide(permission(tmpRoot), owner), null);
  assert.equal(readOnly.refusalShape('call').reason, 'missing-shell-broker');
});
