import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startTrustedAssignment } from '../../linux-features/acp-task-ui/host-assignment-trusted.mjs';
import { createMcpServerCore, validateAssignmentSocketPath } from '../../linux-features/acp-task-ui/host-assignment-launch.mjs';
import { startQwenAssignment } from '../../linux-features/acp-task-ui/host-qwen-assignment.mjs';
import { qwenInstallPaths, qwenRunSocketWorkspace, qwenSandboxArgs } from '../../linux-features/acp-task-ui/host-qwen-runtime.mjs';

const featureDir = fileURLToPath(new URL('../../linux-features/acp-task-ui/', import.meta.url));

test('assignment socket validation counts UTF-8 bytes before opening a socket', () => {
  assert.doesNotThrow(() => validateAssignmentSocketPath(`/${'a'.repeat(106)}`));
  assert.throws(() => validateAssignmentSocketPath(`/${'a'.repeat(107)}`), /Unix socket limit/);
  assert.throws(() => validateAssignmentSocketPath(`/${'é'.repeat(54)}`), /Unix socket limit/);
  assert.throws(() => validateAssignmentSocketPath('/bad\0socket'), /invalid assignment socket path/);
});

test('assignment sockets never replace an existing file or a live server', async t => {
  // Only this small socket fixture needs a short path; all large test state
  // continues to use the caller's disk-backed TMPDIR.
  const root = fs.mkdtempSync('/tmp/acp-collision-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const socketPath = path.join(root, 'server.sock');
  const options = { socketPath, handlers: { listTools() {}, callTool() {} },
    resolvePeer: () => ({ assertCurrent() {} }) };
  fs.writeFileSync(socketPath, 'keep me');
  await assert.rejects(createMcpServerCore(options), { code: 'EADDRINUSE' });
  assert.equal(fs.readFileSync(socketPath, 'utf8'), 'keep me');
  fs.unlinkSync(socketPath);
  const first = await createMcpServerCore(options);
  t.after(() => first.close());
  await assert.rejects(createMcpServerCore(options), { code: 'EADDRINUSE' });
  await new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath);
    client.once('connect', () => { client.destroy(); resolve(); });
    client.once('error', reject);
  });
});

test('the maximum-length path is bound without truncation', async t => {
  // Only a tiny private socket fixture is stored here; the short base also
  // makes the boundary independent of a test runner's TMPDIR length.
  const root = fs.mkdtempSync('/tmp/acp-boundary-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const name = 'boundary.sock';
  const dir = path.join(root, 'x'.repeat(107 - Buffer.byteLength(root) - 2 - name.length));
  fs.mkdirSync(dir, { mode: 0o700 });
  const socketPath = path.join(dir, name);
  assert.equal(Buffer.byteLength(socketPath), 107);
  const server = await createMcpServerCore({ socketPath,
    handlers: { listTools() {}, callTool() {} }, resolvePeer: () => ({ assertCurrent() {} }) });
  t.after(() => server.close());
  assert.ok(fs.existsSync(socketPath));
  await new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath);
    client.once('connect', () => { client.destroy(); resolve(); });
    client.once('error', reject);
  });
});

test('assignment components keep socket creation in the validated launcher', () => {
  for (const entry of fs.readdirSync(featureDir)) {
    if (!/^host-assignment-.*\.(?:mjs|js)$/.test(entry) || /\.test\./.test(entry) || entry === 'host-assignment-launch.mjs') continue;
    const source = fs.readFileSync(path.join(featureDir, entry), 'utf8');
    assert.doesNotMatch(source, /\b(?:net\.)?createServer\s*\(/, `${entry} must use the validated assignment launcher`);
  }
});

test('Qwen keeps its retained home while placing the assignment socket in a short mounted directory', async t => {
  const root = fs.mkdtempSync('/tmp/acp-qwen-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'h'.repeat(100));
  const runtime = path.join(root, 'runtime');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(runtime, { mode: 0o700 });
  const runBase = await qwenRunSocketWorkspace({ home, runtimeDir: runtime });
  assert.equal(runBase, path.join(runtime, 'codex-qwen'));
  const runRoot = fs.mkdtempSync(path.join(runBase, 'qw-'));
  const socketDir = path.join(runRoot, 'a');
  fs.mkdirSync(socketDir, { mode: 0o700 });
  const args = qwenSandboxArgs(qwenInstallPaths(home), runRoot, {
    guestToken: 'a'.repeat(64), sessionHome: home, assignment: true,
  });
  assert.ok(args.some((value, index) => value === '--bind' && args[index + 1] === socketDir &&
    args[index + 2] === '/sandbox-assignment'));
  assert.ok(Buffer.byteLength(path.join(home, 'agy-connect.sock')) > 107);
  const binding = { profile: home, parentTask: 'parent', childId: 'child',
    assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'Qwen task' };
  const assigned = await startQwenAssignment({ featureDir, targetMode: 'read-only', usageHome: home,
    socketDir, binding, assertCurrent() {}, getVerifierPath: () => process.execPath });
  t.after(() => assigned?.close());
  assert.ok(assigned);
  assert.ok(fs.statSync(path.join(socketDir, 'agy-connect.sock')).isSocket());
  assert.equal(assigned.mcpServers[0].args[1], 'UNIX-CONNECT:/sandbox-assignment/agy-connect.sock');
  await assert.rejects(qwenRunSocketWorkspace({ home, runtimeDir: path.join(root, 'missing') }),
    /shorter private XDG_RUNTIME_DIR/);
});

test('trusted assignments work under normal state paths without replacing another socket', async t => {
  const root = fs.mkdtempSync('/tmp/acp-trusted-path-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const padding = Math.max(1, 54 - Buffer.byteLength(root) - 1);
  const dir = path.join(root, 'x'.repeat(padding));
  fs.mkdirSync(dir, { mode: 0o700 });
  assert.ok(Buffer.byteLength(dir) >= 54, 'test covers a normal state-directory length');

  const common = { featureDir, coreDir: path.resolve(featureDir, '../../scripts/acp'),
    targetMode: 'read-only', assertCurrent: () => {}, socketDir: dir,
    nodePath: fs.realpathSync(process.execPath),
    clientPath: path.join(featureDir, 'host-assignment-mcp-client.mjs') };
  const binding = { profile: dir, parentTask: 'parent-1', childId: `ct_${'a'.repeat(32)}`,
    assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'First probe' };
  const first = await startTrustedAssignment({ ...common, binding });
  t.after(async () => { try { await first?.close(); } catch {} });
  assert.ok(first, 'a realistic state path can start an assignment');
  const second = await startTrustedAssignment({ ...common, binding: { ...binding,
    childId: `ct_${'a'.repeat(31)}b`, assignmentId: 'b'.repeat(32), summary: 'Second probe' } });
  t.after(async () => { try { await second?.close(); } catch {} });
  assert.ok(second, 'a second assignment can start alongside the first');
  assert.notEqual(first.socketPath, second.socketPath);
  assert.ok(Buffer.byteLength(first.socketPath) < 100);
  assert.ok(fs.existsSync(first.socketPath), 'the first socket remains available');
  assert.ok(fs.existsSync(second.socketPath), 'the second socket is available');

  const longRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trusted-long-state-'));
  t.after(() => fs.rmSync(longRoot, { recursive: true, force: true }));
  const longState = path.join(longRoot, 's'.repeat(80));
  fs.mkdirSync(longState, { mode: 0o700 });
  // The state fixture may be under a long disk-backed TMPDIR. Keep the tiny
  // socket-only fallback fixture separate, private, and short enough to bind.
  const shortRuntime = fs.mkdtempSync('/tmp/acp-runtime-');
  t.after(() => fs.rmSync(shortRuntime, { recursive: true, force: true }));
  assert.equal(fs.statSync(shortRuntime).mode & 0o777, 0o700);
  assert.ok(Buffer.byteLength(path.join(shortRuntime, 'codex-acp-assignment', `a-${'0'.repeat(24)}.sock`)) <= 107,
    'fallback fixture must fit the Unix socket path limit');
  const third = await startTrustedAssignment({ ...common, socketDir: longState, runtimeDir: shortRuntime,
    binding: { ...binding, profile: 'long-state-profile', childId: `ct_${'c'.repeat(32)}`,
      assignmentId: 'c'.repeat(32), summary: 'Long state path' } });
  t.after(async () => { try { await third?.close(); } catch {} });
  assert.ok(third, 'a long state path uses the private runtime directory for its socket');
  assert.equal(path.dirname(third.socketPath), path.join(shortRuntime, 'codex-acp-assignment'));
  assert.ok(fs.existsSync(third.socketPath));

  const unsafeRuntime = path.join(root, 'public-runtime');
  fs.mkdirSync(unsafeRuntime, { mode: 0o755 });
  fs.chmodSync(unsafeRuntime, 0o755);
  const warnings = [];
  const originalWarning = process.emitWarning;
  let denied;
  try {
    process.emitWarning = (message, options) => warnings.push({ message, code: options?.code });
    denied = await startTrustedAssignment({ ...common, socketDir: longState, runtimeDir: unsafeRuntime,
      binding: { ...binding, profile: 'long-state-profile', childId: `ct_${'d'.repeat(32)}`,
        assignmentId: 'd'.repeat(32), summary: 'Unsafe runtime' } });
  } finally { process.emitWarning = originalWarning; }
  assert.equal(denied, null, 'a non-private runtime directory cannot host the socket');
  assert.equal(warnings[0]?.code, 'ACP_ASSIGNMENT_SOCKET_PATH_UNAVAILABLE');
});
