// Production assignment wiring tests (adapter feed path). Uses the real
// lane, handlers, verifier, and socket server with a real child peer;
// the sandbox tree walk is the only injected seam (discover override).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverAssignmentCandidate, startQwenAssignment } from './host-qwen-assignment.mjs';
import { verifyAssignmentPeerSync } from './host-assignment-peer.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));

test('unresolvable assignment-root symlinks are refused before creating state', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-root-'));
  const previous = process.env.CODEX_QWEN_ASSIGNMENT_ROOT;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_QWEN_ASSIGNMENT_ROOT;
    else process.env.CODEX_QWEN_ASSIGNMENT_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const home = path.join(root, 'home'), verifier = path.join(root, 'verifier');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.writeFileSync(verifier, 'fixture', { mode: 0o700 });
  const dangling = path.join(root, 'dangling');
  fs.symlinkSync(path.join(root, 'missing'), dangling);
  process.env.CODEX_QWEN_ASSIGNMENT_ROOT = path.join(dangling, 'state');
  const result = await startQwenAssignment({ featureDir, childId: 'child', targetMode: 'read-only', usageHome: home,
    socketDir: home, writableHostPaths: [home], binding: { summary: 'test' }, assertCurrent() {},
    getVerifierPath: () => verifier });
  assert.equal(result, null);
  assert.equal(fs.existsSync(path.join(root, 'missing')), false);
  assert.equal(fs.existsSync(path.join(home, 'agy-connect.sock')), false);
  const shared = path.join(root, 'shared');
  fs.mkdirSync(shared, { mode: 0o777 });
  fs.chmodSync(shared, 0o777);
  process.env.CODEX_QWEN_ASSIGNMENT_ROOT = shared;
  assert.equal(await startQwenAssignment({ featureDir, childId: 'child', targetMode: 'read-only', usageHome: home,
    socketDir: home, writableHostPaths: [home], binding: { summary: 'test' }, assertCurrent() {},
    getVerifierPath: () => verifier }), null, 'shared parents cannot hold host-private state');
  assert.equal(await startQwenAssignment({ featureDir, childId: '../escape', targetMode: 'read-only', usageHome: home,
    socketDir: home, binding: { summary: 'test' }, assertCurrent() {}, getVerifierPath: () => verifier }), null);
});

test('a resumed Qwen assignment retains reports across TMPDIR changes and refuses missing state', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-retain-'));
  const socketDir = fs.mkdtempSync(path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'qwen-sock-'));
  const previousState = process.env.XDG_STATE_HOME, previousTmp = process.env.TMPDIR;
  const previousOverride = process.env.CODEX_QWEN_ASSIGNMENT_ROOT;
  let assigned;
  t.after(async () => {
    await assigned?.close();
    for (const [key, value] of [['XDG_STATE_HOME', previousState], ['TMPDIR', previousTmp], ['CODEX_QWEN_ASSIGNMENT_ROOT', previousOverride]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(socketDir, { recursive: true, force: true });
  });
  const home = path.join(root, 'home'), state = path.join(root, 'state'), newTmp = path.join(root, 'other-tmp');
  for (const dir of [home, state, newTmp]) fs.mkdirSync(dir, { mode: 0o700 });
  const verifier = path.join(root, 'verifier'); fs.writeFileSync(verifier, 'fixture', { mode: 0o700 });
  process.env.XDG_STATE_HOME = state; delete process.env.CODEX_QWEN_ASSIGNMENT_ROOT;
  const binding = { profile: 'profile', parentTask: 'parent', childId: 'child',
    assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'Retain this' };
  const options = { featureDir, childId: 'child', targetMode: 'read-only', usageHome: home, socketDir,
    writableHostPaths: [home], binding, assertCurrent() {}, getVerifierPath: () => verifier, discover: () => null };
  assigned = await startQwenAssignment(options);
  assert.ok(assigned);
  const report = await assigned.lane.report({ operation_id: 'progress', expected_assignment_revision: 1,
    expected_report_revision: 0, status: 'in_progress', summary: 'Work retained' });
  assert.equal(report.ok, true);
  await assigned.close(); assigned = null;
  process.env.TMPDIR = newTmp;
  assigned = await startQwenAssignment({ ...options, resume: true });
  assert.equal((await assigned.lane.read()).reportRevision, 1);
  assert.equal((await assigned.lane.read()).lastReport.summary, 'Work retained');
  await assigned.close(); assigned = null;
  assigned = await startQwenAssignment({ ...options, childId: 'successor', storageChildId: 'child',
    binding: { ...binding, childId: 'successor' }, resume: true });
  assert.equal((await assigned.lane.read()).reportRevision, 1, 'a resumed successor retains the original assignment scope');
  await assigned.close(); assigned = null;
  const store = path.join(state, 'codex-desktop', 'qwen-assignments', 'child');
  const record = fs.readdirSync(store).find(name => name.endsWith('.json'));
  assert.ok(record);
  fs.unlinkSync(path.join(store, record));
  assert.equal(await startQwenAssignment({ ...options, resume: true }), null);
  assert.equal(fs.readdirSync(store).some(name => name.endsWith('.json')), false);
});

test('a confined process cannot read or modify the host-only assignment store', async t => {
  const bwrap = '/usr/bin/bwrap';
  if (!fs.existsSync(bwrap) || spawnSync(bwrap, ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
    '--unshare-pid', '--unshare-net', '/bin/true'], { stdio: 'ignore' }).status !== 0)
    return t.skip('this host cannot start a bwrap sandbox');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-private-'));
  const socketDir = fs.mkdtempSync(path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'qwen-sock-'));
  const previous = process.env.CODEX_QWEN_ASSIGNMENT_ROOT;
  let assignment;
  t.after(async () => {
    await assignment?.close();
    if (previous === undefined) delete process.env.CODEX_QWEN_ASSIGNMENT_ROOT;
    else process.env.CODEX_QWEN_ASSIGNMENT_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(socketDir, { recursive: true, force: true });
  });
  const home = path.join(root, 'sandbox-home'), privateRoot = path.join(root, 'private'), verifier = path.join(root, 'verifier');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(privateRoot, { mode: 0o700 });
  fs.writeFileSync(verifier, 'fixture', { mode: 0o700 });
  process.env.CODEX_QWEN_ASSIGNMENT_ROOT = privateRoot;
  assignment = await startQwenAssignment({ featureDir, childId: 'child', targetMode: 'read-only', usageHome: home,
    socketDir, writableHostPaths: [home], binding: { profile: 'p', parentTask: 'p', childId: 'child',
      assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'test' },
    assertCurrent() {}, getVerifierPath: () => verifier, discover: () => null });
  assert.ok(assignment);
  const sentinel = path.join(privateRoot, 'child', 'sentinel');
  fs.writeFileSync(sentinel, 'host-owned', { mode: 0o600 });
  const probe = spawnSync(bwrap, ['--die-with-parent', '--unshare-pid', '--unshare-net',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
    '--ro-bind', '/lib64', '/lib64', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
    '--bind', home, '/sandbox-home', '/bin/sh', '-c',
    'test -w /sandbox-home && ! test -e "$1" && ! (echo changed > "$1")', 'probe', sentinel], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'host-owned');
  assert.equal((await assignment.lane.read()).ok, true);
});

const CLIENT = `
const net = require('node:net');
const readline = require('node:readline');
const socket = net.connect(process.argv[1]);
const lines = readline.createInterface({ input: socket, crlfDelay: Infinity });
const pending = new Map();
let next = 1;
function call(method, params) {
  return new Promise((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve, reject });
    socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
    setTimeout(() => reject(new Error('client timeout ' + method)), 8000);
  });
}
socket.on('error', () => {});
(async () => {
  await new Promise((res, rej) => { socket.once('connect', res); socket.once('error', rej); });
  lines.on('line', line => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id).resolve(msg.result ?? msg.error);
      pending.delete(msg.id);
    }
  });
  const read = await call('tools/call', { name: 'task_assignment_read', arguments: {} });
  const report = await call('tools/call', { name: 'task_assignment_report', arguments: {
    operation_id: 'wired_report', expected_assignment_revision: 1, expected_report_revision: 0,
    status: 'in_progress', summary: 'WIRED_PEER' } });
  process.stdout.write(JSON.stringify({ read, report }) + '\\n');
  socket.end();
  setTimeout(() => process.exit(0), 500);
})().catch(e => { process.stdout.write(JSON.stringify({ error: String(e.message) }) + '\\n'); process.exit(1); });
`;

function readProc(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/u);
  return { startTicks: fields[19], executable: fs.readlinkSync(`/proc/${pid}/exe`),
    netNamespace: fs.readlinkSync(`/proc/${pid}/ns/net`) };
}

test('discovers a live relay descended from the Qwen process', async t => {
  const qwenScript = `
    const { spawn } = require('node:child_process');
    const relay = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--',
      'STDIO', 'UNIX-CONNECT:/sandbox-assignment/agy-connect.sock'], { stdio: 'ignore' });
    process.stdout.write(String(relay.pid) + '\\n');
    process.on('SIGTERM', () => { relay.kill(); process.exit(0); });
    setInterval(() => {}, 1000);
  `;
  const qwen = spawn(process.execPath, ['-e', qwenScript, '--', '/opt/qwen/fixture.js', '--acp'],
    { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { if (qwen.exitCode === null) qwen.kill('SIGTERM'); });
  const relayPid = Number(await new Promise((resolve, reject) => {
    qwen.stdout.once('data', chunk => resolve(chunk.toString('utf8').trim()));
    qwen.once('error', reject);
    qwen.once('exit', code => reject(Error(`Qwen fixture exited ${code}`)));
  }));
  const transport = { identity: { pid: process.pid }, hasExactLiveIdentity: () => true };
  const files = { node: process.execPath, socat: process.execPath, bwrap: process.execPath };
  let candidate = null;
  for (let attempt = 0; attempt < 100 && candidate === null; attempt++) {
    candidate = discoverAssignmentCandidate({ transport, files, socketPath: '/fixture/agy-connect.sock' });
    if (candidate === null) await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(candidate?.peerPid, relayPid);
  assert.equal(candidate?.ancestorPid, process.pid);
  assert.equal(discoverAssignmentCandidate({ transport: { ...transport, hasExactLiveIdentity: () => false },
    files, socketPath: '/fixture/agy-connect.sock' }), null);
  qwen.kill('SIGTERM');
  await new Promise(resolve => qwen.once('exit', resolve));
});

test('production verifier accepts the real confined Qwen relay and pins bwrap', async t => {
  const bwrap = '/usr/bin/bwrap';
  const socat = '/usr/bin/socat';
  if (!fs.existsSync(bwrap) || !fs.existsSync(socat)) return t.skip('bwrap and socat are required');
  const probe = spawnSync(bwrap, ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
    '--unshare-pid', '--unshare-net', '/bin/true'], { stdio: 'ignore' });
  if (probe.status !== 0) return t.skip('this host cannot start a bwrap sandbox');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-qwen-peer-'));
  const socketDir = fs.mkdtempSync(path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'qwen-sock-'));
  fs.chmodSync(directory, 0o700);
  let accepted, sandbox, server;
  t.after(async () => {
    accepted?.destroy();
    if (sandbox?.exitCode === null && sandbox?.signalCode === null) {
      const exited = once(sandbox, 'exit');
      sandbox.kill('SIGTERM');
      await exited;
    }
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(socketDir, { recursive: true, force: true });
  });
  const helper = path.join(directory, 'verifier');
  const alternateBwrap = path.join(directory, 'bwrap-fixture');
  fs.copyFileSync(bwrap, alternateBwrap);
  fs.chmodSync(alternateBwrap, 0o755);
  const copiedProbe = spawnSync(alternateBwrap, ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
    '--unshare-pid', '--unshare-net', '/bin/true'], { stdio: 'ignore' });
  if (copiedProbe.status !== 0) return t.skip('the copied bwrap cannot create a sandbox on this host');
  const compiled = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror',
    path.join(featureDir, 'agy-peercred/verify.c'), '-o', helper], { encoding: 'utf8' });
  assert.equal(compiled.status, 0, compiled.error?.message ?? compiled.stderr);
  const socketPath = path.join(socketDir, 'agy-connect.sock');
  server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  const qwenScript = `
    const { spawn } = require('node:child_process');
    const relay = spawn('/usr/bin/socat', ['STDIO', 'UNIX-CONNECT:/sandbox-assignment/agy-connect.sock'],
      { stdio: ['pipe', 'ignore', 'ignore'] });
    process.on('SIGTERM', () => { relay.kill(); process.exit(0); });
    setInterval(() => {}, 1000);
  `;
  const incoming = once(server, 'connection');
  sandbox = spawn(alternateBwrap, ['--die-with-parent', '--unshare-pid', '--unshare-net',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
    '--ro-bind', '/lib64', '/lib64', '--ro-bind', '/etc', '/etc', '--dev', '/dev', '--proc', '/proc',
    '--tmpfs', '/tmp', '--dir', '/opt/node-bin', '--ro-bind', process.execPath, '/opt/node-bin/node',
    '--bind', socketDir, '/sandbox-assignment',
    '/opt/node-bin/node', '-e', qwenScript, '--', '/opt/qwen/fixture.js', '--acp'],
  { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  sandbox.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  let timeout;
  try {
    [accepted] = await Promise.race([
      incoming,
      new Promise((_, reject) => sandbox.once('exit', code => reject(Error(`sandbox exited ${code}: ${stderr}`)))),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(Error(`sandbox peer timed out: ${stderr}`)), 5000); }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
  const transport = { identity: { pid: sandbox.pid }, hasExactLiveIdentity: () => true };
  const candidate = discoverAssignmentCandidate({ transport, files: { node: process.execPath, socat, bwrap: alternateBwrap }, socketPath });
  assert.ok(candidate, 'the production tree walk finds the live Qwen relay');
  assert.equal(discoverAssignmentCandidate({ transport, files: { node: process.execPath, socat, bwrap }, socketPath }), null);
  assert.equal(verifyAssignmentPeerSync({ verifierPath: helper, socket: accepted, candidate }), true);
  assert.equal(verifyAssignmentPeerSync({ verifierPath: helper, socket: accepted,
    candidate: { ...candidate, ancestorExe: process.execPath } }), false);
});

test('startQwenAssignment stays null without a verifier, home, or valid binding', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-assign-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const binding = { profile: 'p', parentTask: 'parent', childId: 'c',
    assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'S' };
  assert.equal(await startQwenAssignment({ featureDir, targetMode: 'read-only',
    usageHome: '/definitely/missing-home', files: {}, transport: null, binding,
    assertCurrent() {} }), null);
  assert.equal(await startQwenAssignment({ featureDir, targetMode: 'read-only',
    usageHome: home, files: {}, transport: null, binding: null, assertCurrent() {} }), null);
});

test('wired assignment serves a real peer through lane and verifier, then retires', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-assign-'));
  const socketDir = fs.mkdtempSync(path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'qwen-sock-'));
  const home = path.join(root, 'home'); fs.mkdirSync(home, { mode: 0o700 });
  const previous = process.env.CODEX_QWEN_ASSIGNMENT_ROOT;
  process.env.CODEX_QWEN_ASSIGNMENT_ROOT = path.join(root, 'private');
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_QWEN_ASSIGNMENT_ROOT;
    else process.env.CODEX_QWEN_ASSIGNMENT_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(socketDir, { recursive: true, force: true });
  });
  const helper = path.join(home, 'peer-check');
  const compiled = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror',
    path.join(featureDir, 'agy-peercred/verify-test-driver.c'), '-o', helper], { encoding: 'utf8' });
  assert.equal(compiled.status, 0, 'test verifier must compile');
  const socketPath = path.join(socketDir, 'agy-connect.sock');
  const binding = { profile: 'p', parentTask: 'parent', childId: 'qwen-child',
    assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'WIRED_ASSIGNMENT' };
  let peerPid = null;
  const peerExe = fs.realpathSync(process.execPath);
  const assigned = await startQwenAssignment({ featureDir, targetMode: 'read-only',
    usageHome: home, socketDir, files: {}, transport: null, binding,
    assertCurrent() {},
    getVerifierPath: () => helper,
    discover: ({ socketPath: sp }) => {
      if (!peerPid) return null;
      try {
        const peer = readProc(peerPid), ancestor = readProc(process.pid);
        const netInode = /^net:\[(\d+)\]$/u.exec(peer.netNamespace)?.[1];
        if (!netInode) return null;
        return { socketPath: sp, peerPid, peerStartTicks: peer.startTicks, netInode,
          ancestorPid: process.pid, ancestorStartTicks: ancestor.startTicks,
          peerExe: peer.executable, ancestorExe: ancestor.executable };
      } catch { return null; }
    } });
  assert.ok(assigned, 'assignment must start with a staged verifier');
  assert.deepEqual(assigned.mcpServers, [{ name: 'codex-assignment', command: '/opt/qwen-socat',
    args: ['STDIO', 'UNIX-CONNECT:/sandbox-assignment/agy-connect.sock'], env: [] }]);
  try {
    assigned.attachJob({ jobId: 'wired-job', sessionId: 'wired-session' });
    const admit = (toolCallId, tool, input) => {
      const job = { jobId: 'wired-job', sessionId: 'wired-session' };
      const updates = [{ jobId: job.jobId, update: { toolCallId, sessionUpdate: 'tool_call',
        status: 'pending', rawInput: {}, _meta: { toolName: 'tool_call', provenance: 'builtin', phase: 'preparing' } } }];
      const permission = { sessionId: job.sessionId,
        toolCall: { toolCallId, status: 'pending', kind: tool === 'task_assignment_read' ? 'read' : 'other',
          _meta: { toolName: `mcp__codex-assignment__${tool}` }, rawInput: input },
        options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] };
      assert.equal(assigned.ledger.admit(permission, job, updates), 'allow');
    };
    admit('wired-read', 'task_assignment_read', {});
    admit('wired-report', 'task_assignment_report', { operation_id: 'wired_report',
      expected_assignment_revision: 1, expected_report_revision: 0, status: 'in_progress', summary: 'WIRED_PEER' });
    const child = spawn(process.execPath, ['-e', CLIENT, socketPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    peerPid = child.pid;
    let output = '';
    child.stdout.on('data', chunk => { output += chunk.toString(); });
    child.stderr.on('data', () => {});
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('peer timed out')), 20000);
      child.once('exit', code => { clearTimeout(timer); resolve(code); });
    });
    assert.notEqual(output.trim(), '');
    const result = JSON.parse(output.trim().split('\n').at(-1));
    assert.equal(result.error, undefined, JSON.stringify(result).slice(0, 400));
    const readBody = JSON.parse(result.read.content[0].text);
    assert.equal(readBody.assignmentSummary, 'WIRED_ASSIGNMENT');
    assert.equal((await assigned.lane.read()).lastReport.summary, 'WIRED_PEER');
    admit('retired-pending', 'task_assignment_read', {});
    const previous = assigned.ledger;
    assigned.retire();
    assert.equal(previous.consume('task_assignment_read', {}, { assertCurrent() {}, release() {} }), null,
      'per-job retirement invalidates an already admitted witness');
    assert.equal(assigned.ledger, null);
    assert.ok(fs.existsSync(socketPath), 'per-job retirement keeps the session socket');
    assert.throws(() => assigned.attachJob({ jobId: 'different', sessionId: 'different' }), /session changed/);
    const next = assigned.attachJob({ jobId: 'next-job', sessionId: 'wired-session' });
    assert.notEqual(next, previous, 'a later job gets a new witness ledger');
  } finally {
    // Retirement: close unlinks the socket; a second call is a no-op.
    await assigned.close();
    await assigned.close();
    assert.throws(() => assigned.attachJob({ jobId: 'later', sessionId: 'wired-session' }), /assignment retired/);
    assert.equal(fs.existsSync(socketPath), false);
  }
}, { timeout: 60000 });
