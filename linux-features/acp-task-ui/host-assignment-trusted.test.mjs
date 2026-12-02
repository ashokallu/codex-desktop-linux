// Trusted-full-host assignment channel: OS-level trust (host-owned token),
// NOT sandbox isolation. Real socket + real lane + witness ledger; the
// wrong token is rejected, the child reads/reports only its own scope, and
// retirement revokes the token.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolveAssignmentStateRoot, startTrustedAssignment } from './host-assignment-trusted.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));

test('assignment state root rejects relative environment paths', () => {
  assert.equal(resolveAssignmentStateRoot({ XDG_STATE_HOME: 'relative', HOME: '/home/test' }), null);
  assert.equal(resolveAssignmentStateRoot({ HOME: 'relative' }, () => '/home/test'), null);
  assert.equal(resolveAssignmentStateRoot({ XDG_STATE_HOME: '/var/state' }), '/var/state/codex-desktop/acp-assignment');
  assert.equal(resolveAssignmentStateRoot({ HOME: '/home/test' }), '/home/test/.local/state/codex-desktop/acp-assignment');
});

function rawClient(socketPath, token, calls) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    socket.on('error', reject);
    const responses = new Map();
    let next = 1, buffer = '';
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('client timeout')); }, 8000);
    socket.once('connect', async () => {
      socket.write(JSON.stringify({ token }) + '\n');
      try {
        for (const [method, params] of calls) {
          const id = next++;
          socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
          await new Promise((res, rej) => {
            const deadline = setTimeout(() => rej(new Error('await timeout ' + method)), 8000);
            const onData = chunk => {
              buffer += chunk.toString('utf8');
              let newline;
              while ((newline = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, newline);
                buffer = buffer.slice(newline + 1);
                if (!line.trim()) continue;
                const message = JSON.parse(line);
                if (message.id === id) {
                  clearTimeout(deadline);
                  socket.removeListener('data', onData);
                  responses.set(id, message);
                  res();
                  return;
                }
              }
            };
            socket.on('data', onData);
          });
        }
        clearTimeout(timer);
        socket.end();
        resolve({ responses });
      } catch (error) { clearTimeout(timer); reject(error); }
    });
  });
}

test('trusted assignment serves token-holding peer and refuses forgeries', async t => {
  const workspaceRefresh = { baseCommit: 'a'.repeat(40), message: 'The prior checkout was reconstructed.',
    historyCommand: 'git log --oneline --decorate -20' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trusted-assign-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binding = { profile: dir, parentTask: 'parent-1', childId: 'trusted-child',
    assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'Trusted probe' };
  const assigned = await startTrustedAssignment({ featureDir, coreDir: path.resolve(featureDir, '../../scripts/acp'),
    childId: 'trusted-child', targetMode: 'read-only', binding, assertCurrent: () => {}, workspaceRefresh,
    socketDir: dir, nodePath: fs.realpathSync(process.execPath),
    clientPath: path.join(featureDir, 'host-assignment-mcp-client.mjs') });
  t.after(async () => { try { await assigned?.close(); } catch {} });
  assert.ok(assigned, 'trusted assignment starts');
  assert.deepEqual(assigned.mcpServers.map(s => s.name), ['codex-assignment']);
  assert.match(assigned.mcpServers[0].command, /resolveDesktopProjectToolsNode|node/u);
  assert.ok(assigned.mcpServers[0].env.some(e => e.name === 'ACP_ASSIGNMENT_MCP_SOCKET'));
  assert.ok(assigned.mcpServers[0].env.some(e => e.name === 'ACP_ASSIGNMENT_MCP_TOKEN'));
  const socketPath = assigned.socketPath;
  const beforeAttach = await rawClient(socketPath, assigned.token, [
    ['tools/call', { name: 'task_assignment_read', arguments: {} }],
  ]);
  const refusedBeforeAttach = JSON.parse(beforeAttach.responses.get(1).result.content[0].text);
  assert.equal(refusedBeforeAttach.code, 'mcp_peer_unverified');
  let state = { jobId: 'trusted-job', sessionId: 'trusted-session', phase: 'BOUND', stopIntent: 'NONE' };
  let settle;
  const core = {
    observe(jobId) { if (jobId !== state.jobId) throw Error('unknown job'); return { ...state }; },
    prompt(jobId) {
      assert.equal(jobId, state.jobId);
      state.phase = 'TURN_ACTIVE';
      return new Promise((resolve, reject) => { settle = { resolve, reject }; });
    },
  };
  assigned.attachJob({ jobId: 'trusted-job', sessionId: 'trusted-session', core });
  assert.throws(() => assigned.attachJob({ jobId: 'other-job', sessionId: 'trusted-session' }), /another job/);
  const beforePrompt = await rawClient(socketPath, assigned.token, [
    ['tools/call', { name: 'task_assignment_read', arguments: {} }],
  ]);
  assert.equal(JSON.parse(beforePrompt.responses.get(1).result.content[0].text).code, 'mcp_peer_unverified');
  const running = core.prompt('trusted-job', 'fixture');
  const allowed = await rawClient(socketPath, assigned.token, [
    ['initialize', { protocolVersion: '2024-11-05' }],
    ['tools/list', {}],
    ['tools/call', { name: 'task_assignment_read', arguments: {} }],
    ['tools/call', { name: 'task_assignment_report', arguments: {
      operation_id: 'trusted_report', expected_assignment_revision: 1, expected_report_revision: 0,
      status: 'in_progress', summary: 'TRUSTED_PEER' } }],
  ]);
  const texts = new Map(allowed.responses);
  const toolNames = [...texts.values()].find(m => m.result?.tools)?.result.tools.map(x => x.name) ?? [];
  assert.deepEqual(toolNames, ['task_assignment_read', 'task_assignment_report']);
  const readBody = JSON.parse([...texts.values()].find(m => m.result?.content)?.result.content[0].text ?? '{}');
  assert.equal(readBody.ok, true);
  assert.equal(readBody.assignmentSummary, 'Trusted probe');
  assert.deepEqual(readBody.workspaceRefresh, workspaceRefresh);
  assert.equal((await assigned.lane.read()).lastReport.summary, 'TRUSTED_PEER');
  const large = { operation_id: 'trusted_large', expected_assignment_revision: 1, expected_report_revision: 1,
    status: 'in_progress', summary: '🚀'.repeat(1200), evidence_refs: Array(4).fill('🚀'.repeat(400)) };
  const largeResult = await rawClient(socketPath, assigned.token, [
    ['tools/call', { name: 'task_assignment_report', arguments: large }],
  ]);
  assert.equal(JSON.parse(largeResult.responses.get(1).result.content[0].text).reportRevision, 2);
  assert.equal((await assigned.lane.read()).lastReport.summary, large.summary);
  state.phase = 'TERMINAL';
  settle.resolve({ outcome: 'SUCCEEDED' });
  await running;
  const afterSettlement = await rawClient(socketPath, assigned.token, [
    ['tools/call', { name: 'task_assignment_report', arguments: {
      operation_id: 'after_settlement', expected_assignment_revision: 1, expected_report_revision: 2,
      status: 'in_progress', summary: 'must not be stored' } }],
  ]);
  assert.equal(JSON.parse(afterSettlement.responses.get(1).result.content[0].text).code, 'mcp_peer_unverified');
  assert.equal((await assigned.lane.read()).reportRevision, 2);
  state = { jobId: 'trusted-next-job', sessionId: 'trusted-session', phase: 'BOUND', stopIntent: 'NONE' };
  const next = core.prompt('trusted-next-job', 'follow up');
  const followup = await rawClient(socketPath, assigned.token, [
    ['tools/call', { name: 'task_assignment_read', arguments: {} }],
  ]);
  assert.equal(JSON.parse(followup.responses.get(1).result.content[0].text).reportRevision, 2);
  state.stopIntent = 'USER_CANCEL';
  const cancelled = await rawClient(socketPath, assigned.token, [
    ['tools/call', { name: 'task_assignment_read', arguments: {} }],
  ]);
  assert.equal(JSON.parse(cancelled.responses.get(1).result.content[0].text).code, 'mcp_peer_unverified');
  state.phase = 'TERMINAL';
  settle.reject(Error('provider failed'));
  await assert.rejects(next, /provider failed/);
  // A wrong token is destroyed without a tool response.
  {
    const forged = net.connect(socketPath);
    let bytes = 0;
    forged.on('data', () => { bytes += 1; });
    forged.on('error', () => {});
    const outcome = await new Promise(resolve => {
      const timer = setTimeout(() => { forged.destroy(); resolve('open'); }, 4000);
      forged.once('close', () => { clearTimeout(timer); resolve('closed'); });
      forged.once('connect', () => forged.write(JSON.stringify({ token: '0'.repeat(64) }) + '\n'));
    });
    assert.equal(outcome, 'closed');
    assert.equal(bytes, 0, 'forgery gets no server bytes');
  }
  // Retiring a job revokes its token authority without ending the session.
  assigned.retire();
  const afterRetire = await rawClient(socketPath, assigned.token, [
    ['tools/call', { name: 'task_assignment_read', arguments: {} }],
  ]);
  assert.equal(JSON.parse(afterRetire.responses.get(1).result.content[0].text).code, 'mcp_peer_unverified');
  assert.throws(() => assigned.attachJob({ jobId: 'another', sessionId: 'another' }), /session changed/);
  assert.ok(fs.existsSync(socketPath));
  state = { jobId: 'after-retire', sessionId: 'trusted-session', phase: 'BOUND', stopIntent: 'NONE' };
  assigned.attachJob({ jobId: state.jobId, sessionId: state.sessionId });
  const afterRetirePrompt = core.prompt(state.jobId, 'continue');
  const afterRetireFollowup = await rawClient(socketPath, assigned.token, [
    ['tools/call', { name: 'task_assignment_read', arguments: {} }],
  ]);
  assert.equal(JSON.parse(afterRetireFollowup.responses.get(1).result.content[0].text).reportRevision, 2);
  state.phase = 'TERMINAL';
  settle.resolve({});
  await afterRetirePrompt;
  // Revocation: close fails new handshakes (socket unlinked, token dead).
  await assigned.close();
  await assigned.close();
  assert.equal(fs.existsSync(socketPath), false);
  await assert.rejects(rawClient(socketPath, assigned.token, []), /ENOENT|ECONNREFUSED|connect/i);
}, { timeout: 60000 });

test('real MCP client survives settlement and error for same-session follow-ups', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trusted-client-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binding = { profile: dir, parentTask: 'parent-1', childId: 'client-child',
    assignmentId: 'b'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'Client probe' };
  const assigned = await startTrustedAssignment({ featureDir, coreDir: path.resolve(featureDir, '../../scripts/acp'),
    childId: 'client-child', targetMode: 'read-only', binding, assertCurrent: () => {},
    socketDir: dir, nodePath: fs.realpathSync(process.execPath),
    clientPath: path.join(featureDir, 'host-assignment-mcp-client.mjs') });
  t.after(async () => { try { await assigned?.close(); } catch {} });
  assert.ok(assigned);
  let state = { jobId: 'client-job-1', sessionId: 'client-session', phase: 'BOUND', stopIntent: 'NONE' };
  let settle;
  const core = {
    observe(jobId) { if (jobId !== state.jobId) throw Error('unknown job'); return { ...state }; },
    prompt(jobId) {
      assert.equal(jobId, state.jobId);
      state.phase = 'TURN_ACTIVE';
      return new Promise((resolve, reject) => { settle = { resolve, reject }; });
    },
  };
  assigned.attachJob({ jobId: 'client-job-1', sessionId: 'client-session', core });
  const running = core.prompt('client-job-1', 'fixture');
  // Spawn the actual agent client process; it handshakes itself and pipes stdio.
  const client = spawn(process.execPath, [path.join(featureDir, 'host-assignment-mcp-client.mjs')], {
    env: { ...process.env, ACP_ASSIGNMENT_MCP_SOCKET: assigned.socketPath, ACP_ASSIGNMENT_MCP_TOKEN: assigned.token },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { try { client.kill('SIGTERM'); } catch {} });
  const lines = readline.createInterface({ input: client.stdout });
  const waitFor = (id) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('client call timeout')), 8000);
    const onLine = line => {
      const message = JSON.parse(line);
      if (message.id === id) {
        clearTimeout(timer);
        lines.off('line', onLine);
        resolve(message);
      }
    };
    lines.on('line', onLine);
  });
  const call = async (id, params) => {
    client.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params }) + '\n');
    return waitFor(id);
  };
  await new Promise(resolve => setTimeout(resolve, 100));
  const bodyOf = msg => JSON.parse(msg.result.content[0].text);
  assert.equal(bodyOf(await call(1, { name: 'task_assignment_read', arguments: {} })).ok, true);
  // Settlement: old job refused, client process stays alive (socket not closed).
  state.phase = 'TERMINAL';
  settle.resolve({ outcome: 'SUCCEEDED' });
  await running;
  assert.equal(bodyOf(await call(2, { name: 'task_assignment_read', arguments: {} })).code, 'mcp_peer_unverified');
  assert.equal(client.exitCode, null, 'client must survive settlement');
  // Follow-up on the same client process and socket.
  state = { jobId: 'client-job-2', sessionId: 'client-session', phase: 'BOUND', stopIntent: 'NONE' };
  const next = core.prompt('client-job-2', 'follow up');
  assert.equal(bodyOf(await call(3, { name: 'task_assignment_read', arguments: {} })).ok, true);
  assert.equal(client.exitCode, null, 'client must survive follow-up attach');
  // Error path: same refusal and survival.
  state.phase = 'TERMINAL';
  settle.reject(Error('provider failed'));
  await assert.rejects(next, /provider failed/);
  assert.equal(bodyOf(await call(4, { name: 'task_assignment_read', arguments: {} })).code, 'mcp_peer_unverified');
  assert.equal(client.exitCode, null, 'client must survive terminal error');
  state = { jobId: 'client-job-3', sessionId: 'client-session', phase: 'BOUND', stopIntent: 'NONE' };
  const third = core.prompt('client-job-3', 'after error');
  assert.equal(bodyOf(await call(5, { name: 'task_assignment_read', arguments: {} })).ok, true);
  assigned.retire();
  assert.equal(bodyOf(await call(6, { name: 'task_assignment_read', arguments: {} })).code, 'mcp_peer_unverified');
  assert.equal(client.exitCode, null, 'client must survive explicit job retirement');
  state.phase = 'TERMINAL';
  settle.resolve({ outcome: 'SUCCEEDED' });
  await third;
  state = { jobId: 'client-job-4', sessionId: 'client-session', phase: 'BOUND', stopIntent: 'NONE' };
  const fourth = core.prompt('client-job-4', 'after retirement');
  assert.equal(bodyOf(await call(7, { name: 'task_assignment_read', arguments: {} })).ok, true);
  state.phase = 'TERMINAL';
  settle.resolve({ outcome: 'SUCCEEDED' });
  await fourth;
  client.stdin.end();
  await once(client, 'exit');
}, { timeout: 60000 });
