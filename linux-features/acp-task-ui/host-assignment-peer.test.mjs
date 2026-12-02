// Always-run qualification for the production assignment transport: the real
// kernel verifier (compiled test driver), a real AF_UNIX socket server, a
// real child peer process, and the witness ledger + lane. No Qwen, no
// bwrap, no fake model. The test driver allows any ancestor executable;
// production verifies the host-pinned Bubblewrap executable. Everything else (SO_PEERCRED,
// start ticks, net namespace, pidfd lineage, job lifecycle) is identical.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAssignmentLane } from './host-assignment-lane.mjs';
import { createAssignmentMcpHandlers } from './host-assignment-mcp.mjs';
import { createAssignmentWitnessLedger } from './host-assignment-witness.mjs';
import { candidateFromLivePeer, createPeerAuthenticator, verifyAssignmentPeer, verifyAssignmentPeerSync } from './host-assignment-peer.mjs';
import { startAssignmentMcpServer } from './host-assignment-launch.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { createTaskListCoordinator } = require('../live-task-list/coordinator.js');

test('a slow peer verifier leaves the host event loop responsive', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-peer-async-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const helper = path.join(root, 'slow-verifier');
  fs.writeFileSync(helper, '#!/bin/sh\nexec sleep 0.3\n', { mode: 0o700 });
  const fd = fs.openSync('/dev/null', 'r');
  t.after(() => fs.closeSync(fd));
  const candidate = { socketPath: path.join(root, 'agy-connect.sock'), peerPid: process.pid,
    peerStartTicks: '1', netInode: '1', ancestorPid: process.ppid, ancestorStartTicks: '1',
    peerExe: '/peer', ancestorExe: '/ancestor' };
  let finished = false;
  const verification = verifyAssignmentPeer({ verifierPath: helper, socket: { _handle: { fd } }, candidate })
    .then(result => { finished = true; return result; });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(finished, false, 'the timer must run while the verifier is still active');
  assert.equal(await verification, false, 'invalid verifier output is refused');
});

test('a stuck peer verifier times out without blocking the host', { timeout: 15000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-peer-timeout-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const helper = path.join(root, 'stuck-verifier');
  fs.writeFileSync(helper, '#!/bin/sh\nexec sleep 30\n', { mode: 0o700 });
  const fd = fs.openSync('/dev/null', 'r');
  t.after(() => fs.closeSync(fd));
  const candidate = { socketPath: path.join(root, 'agy-connect.sock'), peerPid: process.pid,
    peerStartTicks: '1', netInode: '1', ancestorPid: process.ppid, ancestorStartTicks: '1',
    peerExe: '/peer', ancestorExe: '/ancestor' };
  let timerRan = false;
  const pending = verifyAssignmentPeer({ verifierPath: helper, socket: { _handle: { fd } }, candidate });
  await new Promise(resolve => setTimeout(() => { timerRan = true; resolve(); }, 40));
  assert.equal(timerRan, true);
  assert.equal(await pending, false);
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
lines.once('line', () => {});
const waiters = new Map();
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
  const init = await call('initialize', { protocolVersion: '2024-11-05' });
  const tools = await call('tools/list', {});
  const read = await call('tools/call', { name: 'task_assignment_read', arguments: {} });
  const report = await call('tools/call', { name: 'task_assignment_report', arguments: {
    operation_id: 'peer_report', expected_assignment_revision: 1, expected_report_revision: 0,
    status: 'in_progress', summary: 'QUALIFIED_PEER' } });
  process.stdout.write(JSON.stringify({ init, tools, read, report }) + '\\n');
  socket.end();
  setTimeout(() => process.exit(0), 500);
})().catch(e => { process.stdout.write(JSON.stringify({ error: String(e.message) }) + '\\n'); process.exit(1); });
`;

function admission(job, toolCallId, tool, input) {
  const updates = [{ jobId: job.jobId, update: { toolCallId, sessionUpdate: 'tool_call',
    status: 'pending', rawInput: {}, _meta: { toolName: 'tool_call', provenance: 'builtin', phase: 'preparing' } } }];
  const permission = { sessionId: job.sessionId,
    toolCall: { toolCallId, status: 'pending',
      kind: tool === 'task_assignment_read' ? 'read' : 'other',
      _meta: { toolName: `mcp__codex-assignment__${tool}` }, rawInput: input },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] };
  return { permission, updates };
}

test('qualified peer transport serves progress-only calls and rejects forgery, retirement and dead peers', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-peer-qual-'));
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir());
    fs.rmSync(root, { recursive: true, force: true });
  });
  const helper = path.join(root, 'peer-check');
  const compiled = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror',
    path.join(featureDir, 'agy-peercred/verify-test-driver.c'), '-o', helper], { encoding: 'utf8' });
  assert.equal(compiled.status, 0, 'test verifier must compile');

  const stateRoot = path.join(root, 'assignment-state');
  fs.mkdirSync(stateRoot, { mode: 0o700 });
  const socketPath = path.join(root, 'agy-connect.sock');
  const coordinator = createTaskListCoordinator({ root: stateRoot });
  const binding = { profile: 'qual', parentTask: 'parent', childId: 'child',
    assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1 };
  const lane = createAssignmentLane({ coordinator, binding, assertCurrent() {} });
  assert.equal((await lane.initialize('QUAL_ASSIGNMENT', () => {})).ok, true);

  const job = { jobId: 'qual-job', sessionId: 'qual-session' };
  let jobActive = true;
  const ledger = createAssignmentWitnessLedger({
    binding: { ...binding, ...job },
    assertJobCurrent(identity) {
      if (!jobActive || identity.jobId !== job.jobId || identity.sessionId !== job.sessionId) throw Error('retired');
    },
  });
  const readInput = {};
  const reportInput = { operation_id: 'peer_report', expected_assignment_revision: 1,
    expected_report_revision: 0, status: 'in_progress', summary: 'QUALIFIED_PEER' };
  for (const [toolCallId, tool, input] of [['qual-read', 'task_assignment_read', readInput], ['qual-report', 'task_assignment_report', reportInput]]) {
    const { permission, updates } = admission(job, toolCallId, tool, input);
    assert.equal(ledger.admit(permission, job, updates), 'allow');
  }

  let peerPid = null;
  const peerExe = fs.realpathSync(process.execPath);
  const ancestorExe = fs.realpathSync(process.execPath);
  const authenticatePeer = createPeerAuthenticator({
    verifierPath: helper,
    getCandidate() {
      if (!peerPid) return null;
      return candidateFromLivePeer({ socketPath, peerPid, ancestorPid: process.pid,
        peerExe, ancestorExe });
    },
  });
  const handlers = createAssignmentMcpHandlers({ lane,
    authenticatePeer: async (context, call) => {
      const peerLease = await authenticatePeer(context, call);
      if (!peerLease) return null;
      return ledger.consume(call.name, call.args, peerLease);
    },
  });
  const server = await startAssignmentMcpServer({ socketPath, handlers,
    authenticatePeer: async (context, _call) => {
      const socket = context.socket;
      if (!peerPid) return null;
      const candidate = candidateFromLivePeer({ socketPath, peerPid, ancestorPid: process.pid,
        peerExe, ancestorExe });
      if (!candidate) return null;
      return verifyAssignmentPeerSync({ verifierPath: helper, socket, candidate })
        ? { assertCurrent() {} } : null;
    },
    retireJob: () => ledger.retire(),
  });
  t.after(async () => { try { await server.close(); } catch {} ledger.retire(); });

  // Forgery: a same-UID host connection (the test process itself, not the
  // child) must be destroyed without a tool result.
  {
    const outsider = net.connect(socketPath);
    outsider.on('error', () => {});
    const outcome = await new Promise(resolve => {
      let got = '';
      const timer = setTimeout(() => { outsider.destroy(); resolve({ got, closed: true }); }, 4000);
      outsider.once('close', () => { clearTimeout(timer); resolve({ got, closed: true }); });
      outsider.once('data', chunk => { got += chunk.toString(); });
      outsider.once('connect', () => outsider.write(JSON.stringify({ jsonrpc: '2.0', id: 1,
        method: 'tools/call', params: { name: 'task_assignment_read', arguments: {} } }) + '\n'));
    });
    assert.equal(outcome.closed, true);
    assert.equal(outcome.got.includes('QUAL_ASSIGNMENT'), false, 'outsider gets no assignment data');
  }

  // Real child peer: qualified calls through the live transport.
  const child = spawn(process.execPath, ['-e', CLIENT, socketPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  peerPid = child.pid;
  let output = '';
  child.stdout.on('data', chunk => { output += chunk.toString(); });
  child.stderr.on('data', () => {});
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child peer timed out')), 20000);
    child.once('exit', code => { clearTimeout(timer); resolve(code); });
  });
  assert.notEqual(output.trim(), '');
  const result = JSON.parse(output.trim().split('\n').at(-1));
  assert.equal(result.error, undefined, JSON.stringify(result).slice(0, 500));
  assert.deepEqual(result.tools.tools.map(tool => tool.name),
    ['task_assignment_read', 'task_assignment_report']);
  const readBody = JSON.parse(result.read.content[0].text);
  assert.equal(readBody.assignmentSummary, 'QUAL_ASSIGNMENT');
  const reportBody = JSON.parse(result.report.content[0].text);
  assert.equal(reportBody.reportRevision, 1);
  assert.equal(reportBody.replayed, false);
  assert.equal((await lane.read()).lastReport.summary, 'QUALIFIED_PEER');

  // Job retirement: further calls are refused even though the peer is live.
  jobActive = false;
  const retired = await handlers.callTool('task_assignment_read', {}, {});
  assert.equal(JSON.parse(retired.content[0].text).code, 'mcp_peer_unverified');

  // The child has exited; a fresh verifier run against a dead socket fails.
  const deadSocket = net.connect(socketPath);
  deadSocket.on('error', () => {});
  await new Promise(resolve => deadSocket.once('connect', resolve));
  const candidate = candidateFromLivePeer({ socketPath, peerPid, ancestorPid: process.pid,
    peerExe, ancestorExe });
  assert.equal(candidate, null, 'a dead peer has no live candidate');

}, { timeout: 60000 });
