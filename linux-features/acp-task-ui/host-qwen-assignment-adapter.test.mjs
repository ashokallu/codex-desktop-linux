// End-to-end offline test through the real adapter session path: parent
// minting -> createSession registers the tools agent-facing -> a real peer
// reads its own assignment and reports progress -> sibling/parent untouched
// -> lost peer and retirement refuse. Uses the production composition
// (startQwenAssignment + send interception) with only the sandbox tree walk
// injected (discover override); all sockets, certificates, and lane state
// are real.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { ScriptedAgent } from '../../scripts/acp/lab/scripted-agent.mjs';
import { createQwenAdapter } from './host-qwen-adapter.mjs';
import { startQwenAssignment } from './host-qwen-assignment.mjs';
import { mintAssignmentBinding } from './host-child-task-service.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');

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
  const tools = await call('tools/list', {});
  const read = await call('tools/call', { name: 'task_assignment_read', arguments: {} });
  const report = await call('tools/call', { name: 'task_assignment_report', arguments: {
    operation_id: 'adapter_report', expected_assignment_revision: 1, expected_report_revision: 0,
    status: 'in_progress', summary: 'ADAPTER_PEER' } });
  process.stdout.write(JSON.stringify({ tools, read, report }) + '\\n');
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

for (const failCore of [false, true]) test(failCore
  ? 'Qwen closes the assignment socket when core construction fails'
  : 'assignment session registers tools, serves a real peer, and retires with the job', { timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-assignment-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { mode: 0o700 });
  const socketDir = fs.mkdtempSync(path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'qwen-sock-'));
  const previousRoot = process.env.CODEX_QWEN_ASSIGNMENT_ROOT;
  process.env.CODEX_QWEN_ASSIGNMENT_ROOT = path.join(root, 'assignment-state');
  let adapter;
  t.after(async () => {
    await adapter?.shutdown();
    if (previousRoot === undefined) delete process.env.CODEX_QWEN_ASSIGNMENT_ROOT;
    else process.env.CODEX_QWEN_ASSIGNMENT_ROOT = previousRoot;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(socketDir, { recursive: true, force: true });
  });
  const helper = path.join(home, 'peer-check');
  const compiled = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror',
    path.join(featureDir, 'agy-peercred/verify-test-driver.c'), '-o', helper], { encoding: 'utf8' });
  assert.equal(compiled.status, 0, 'test verifier must compile');
  const revision = 'a'.repeat(64);
  const proof = { eligible: true, cliVersion: 'fixture', runtimeRevision: revision,
    files: { cliRoot: '/fixture', node: process.execPath, bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat1' },
    admission: { readOnlyRole: { roleId: 'fixture', admittedBy: 'fixture' },
      nativeTuples: [{ modelId: 'qwen3.8-max', effortId: 'xhigh' }] } };
  let newSessionParams = null, promptCalls = 0, peerPid = null, socketAtFailure = false, sessionReaps = 0;
  let retiredAtPromptEnd = false;
  const runtime = {
    configuredModels: async () => ['qwen3.8-max'],
    verifyRuntime: async () => proof,
    createConfinedTransport: async (options) => {
      const pair = createInMemoryTransportPair();
      pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => {
        if (!options.discovery) sessionReaps++;
        return { status: 'CONFIRMED_EMPTY', runRootRemoved: true };
      };
      if (failCore && !options.discovery) pair.client.onMessage = () => {
        socketAtFailure = fs.existsSync(path.join(socketDir, 'agy-connect.sock'));
        throw Error('CORE_SETUP_BOOM');
      };
      const values = { model: 'qwen3.8-max(openai)', reasoning_effort: 'xhigh' };
      const selections = () => Object.entries(values).map(([id, value]) => ({ id, name: id,
        type: 'select', currentValue: value, options: [{ value, name: value }] }));
      new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, agent) { agent.sendResult(frame.id, { protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } }); },
        'session/new'(frame, agent) {
          newSessionParams = frame.params;
          agent.sendResult(frame.id, { sessionId: 'wired-fixture', configOptions: selections() });
        },
        'session/resume'(frame, agent) {
          newSessionParams = frame.params;
          agent.sendResult(frame.id, { configOptions: selections() });
        },
        'session/set_config_option'(frame, agent) {
          values[frame.params.configId] = frame.params.value;
          agent.sendResult(frame.id, { configOptions: selections() });
        },
        'session/prompt'(frame, agent) { promptCalls += 1; agent.sendResult(frame.id, { stopReason: 'end_turn' }); },
        'session/close'(frame, agent) { agent.sendResult(frame.id, {}); },
      } });
      return { transport: pair.client, confined: true, usageHome: home,
        requestSpeed: () => ({ meanTokensPerSecond: 75, medianTokensPerSecond: 75, requestCount: 2 }),
        revokeBrokerRequests() {}, async beginPrompt(_jobId, beforeOpen) { await beforeOpen?.(); return {}; },
        endPrompt() { if (assignmentRef) retiredAtPromptEnd = assignmentRef.ledger === null; }, brokerSnapshot() { return {}; } };
    },
    shutdown: async () => ({ confirmedEmpty: true }),
  };
  let factoryCalls = 0, attachedJob = null, assignmentRef = null;
  adapter = await createQwenAdapter({ featureDir, coreDir, runtime,
    createAssignmentTransport: async ({ childId, targetMode, usageHome, transport, binding }) => {
      factoryCalls += 1;
      assert.equal(childId, 'assign-child');
      assert.equal(usageHome, home);
      const assigned = await startQwenAssignment({ featureDir, childId, targetMode,
        usageHome, socketDir, files: {}, transport, binding,
        assertCurrent: () => {},
        getVerifierPath: () => helper,
        discover: ({ socketPath }) => {
          if (!peerPid) return null;
          try {
            const peer = readProc(peerPid), ancestor = readProc(process.pid);
            const netInode = /^net:\[(\d+)\]$/u.exec(peer.netNamespace)?.[1];
            if (!netInode) return null;
            return { socketPath, peerPid, peerStartTicks: peer.startTicks, netInode,
              ancestorPid: process.pid, ancestorStartTicks: ancestor.startTicks,
              peerExe: peer.executable, ancestorExe: ancestor.executable };
          } catch { return null; }
        } });
      assert.ok(assigned, 'assignment starts with a staged verifier');
      assignmentRef = assigned;
      return {
        mcpServers: assigned.mcpServers,
        attachJob(info) { attachedJob = info; return assigned.attachJob(info); },
        get ledger() { return assigned.ledger; },
        get lane() { return assigned.lane; },
        close: () => assigned.close(),
        retire: () => assigned.retire(),
      };
    } });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const binding = mintAssignmentBinding({ rootDir: home, parentTaskId: 'parent-1',
    childId: 'assign-child', label: 'Probe the relay' });
  assert.ok(binding);
  const options = { childId: 'assign-child', targetMode: 'read-only',
    target: '/workspace', projectRoot: '/fixture/project', assignment: { binding },
    selection: { modelId: 'qwen3.8-max', effortId: 'xhigh',
      runtimeRevision: revision, catalogRevision: ready.catalogRevision } };
  if (failCore) {
    await assert.rejects(adapter.createSession(options), /CORE_SETUP_BOOM/);
    assert.equal(socketAtFailure, true, 'the assignment socket existed before core construction');
    assert.equal(fs.existsSync(path.join(socketDir, 'agy-connect.sock')), false);
    assert.equal(sessionReaps, 1);
    return;
  }
  const session = await adapter.createSession(options);
  assert.equal(factoryCalls, 1, 'assignment starts for the requested session');
  assert.deepEqual(newSessionParams.mcpServers, [{ name: 'codex-assignment', command: '/opt/qwen-socat',
    args: ['STDIO', 'UNIX-CONNECT:/sandbox-assignment/agy-connect.sock'], env: [] }]);
  assert.deepEqual(attachedJob, { jobId: session.jobId, sessionId: session.sessionId });
  const socketPath = path.join(socketDir, 'agy-connect.sock');
  const admit = (toolCallId, tool, input, jobId = session.jobId, ledger = assignmentRef.ledger) => {
    const job = { jobId, sessionId: session.sessionId };
    const updates = [{ jobId: job.jobId, update: { toolCallId, sessionUpdate: 'tool_call',
      status: 'pending', rawInput: {}, _meta: { toolName: 'tool_call', provenance: 'builtin', phase: 'preparing' } } }];
    const permission = { sessionId: job.sessionId,
      toolCall: { toolCallId, status: 'pending', kind: tool === 'task_assignment_read' ? 'read' : 'other',
        _meta: { toolName: `mcp__codex-assignment__${tool}` }, rawInput: input },
      options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] };
    return ledger.admit(permission, job, updates);
  };
  assert.equal(admit('adapter-read', 'task_assignment_read', {}), 'allow');
  assert.equal(admit('adapter-report', 'task_assignment_report', {
    operation_id: 'adapter_report', expected_assignment_revision: 1, expected_report_revision: 0,
    status: 'in_progress', summary: 'ADAPTER_PEER' }), 'allow');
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
  assert.deepEqual(result.tools.tools.map(tool => tool.name),
    ['task_assignment_read', 'task_assignment_report']);
  assert.equal(JSON.parse(result.read.content[0].text).assignmentSummary, 'Probe the relay');
  assert.equal(JSON.parse(result.report.content[0].text).reportRevision, 1);
  assert.equal((await assignmentRef.lane.read()).lastReport.summary, 'ADAPTER_PEER');
  // Lost peer: a fresh verifier run against the dead peer fails.
  const candidateAfter = await startQwenAssignment({ featureDir, targetMode: 'read-only',
    usageHome: home, files: {}, transport: null,
    binding: { ...binding, childId: 'assign-child' }, assertCurrent: () => {} }).catch(() => null);
  assert.equal(candidateAfter, null, 'dead peer cannot re-select');
  const previousLedger = assignmentRef.ledger;
  const completed = await adapter.sendMessage({ ...session, childId: 'assign-child', text: 'probe' });
  assert.equal(promptCalls, 1);
  assert.equal(retiredAtPromptEnd, true, 'the old witness is retired before prompt cleanup');
  assert.deepEqual(attachedJob, { jobId: completed.nextJobId, sessionId: session.sessionId });
  assert.notEqual(assignmentRef.ledger, previousLedger);
  assert.equal(admit('old-read', 'task_assignment_read', {}, session.jobId, previousLedger), null);
  assert.equal(admit('next-read', 'task_assignment_read', {}, completed.nextJobId), 'allow');
  assert.equal(admit('next-report', 'task_assignment_report', {
    operation_id: 'adapter_report', expected_assignment_revision: 1, expected_report_revision: 0,
    status: 'in_progress', summary: 'ADAPTER_PEER' }, completed.nextJobId), 'allow');
  const nextPeer = spawn(process.execPath, ['-e', CLIENT, socketPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  peerPid = nextPeer.pid;
  let nextOutput = '';
  nextPeer.stdout.on('data', chunk => { nextOutput += chunk.toString(); });
  nextPeer.stderr.on('data', () => {});
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('continued peer timed out')), 20000);
    nextPeer.once('exit', code => { clearTimeout(timer); resolve(code); });
  });
  const nextResult = JSON.parse(nextOutput.trim().split('\n').at(-1));
  assert.equal(nextResult.error, undefined);
  assert.equal(JSON.parse(nextResult.read.content[0].text).assignmentSummary, 'Probe the relay');
  assert.equal(JSON.parse(nextResult.report.content[0].text).reportRevision, 1);
  const cancelled = await adapter.cancel({ childId: 'assign-child', sessionId: session.sessionId, jobId: completed.nextJobId });
  assert.equal(cancelled.cancelled, true);
  assert.equal(fs.existsSync(socketPath), false, 'retirement unlinks the socket');
});

test('the confined adapter registers one assignment using the short socket directory', { timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-default-assignment-'));
  const socketDir = fs.mkdtempSync(path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'qwen-sock-'));
  const previousRoot = process.env.CODEX_QWEN_ASSIGNMENT_ROOT;
  process.env.CODEX_QWEN_ASSIGNMENT_ROOT = path.join(root, 'assignment-state');
  let adapter;
  t.after(async () => {
    await adapter?.shutdown();
    if (previousRoot === undefined) delete process.env.CODEX_QWEN_ASSIGNMENT_ROOT;
    else process.env.CODEX_QWEN_ASSIGNMENT_ROOT = previousRoot;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(socketDir, { recursive: true, force: true });
  });
  const stagedFeature = path.join(root, 'feature'), home = path.join(root, 'h'.repeat(90));
  fs.mkdirSync(stagedFeature, { mode: 0o700 });
  fs.mkdirSync(home, { mode: 0o700 });
  const helper = path.join(stagedFeature, 'agy-peercred-verify');
  const compiled = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror',
    path.join(featureDir, 'agy-peercred/verify-test-driver.c'), '-o', helper], { encoding: 'utf8' });
  assert.equal(compiled.status, 0);
  const revision = 'b'.repeat(64);
  const proof = { eligible: true, cliVersion: 'fixture', runtimeRevision: revision,
    files: { cliRoot: '/fixture', node: process.execPath, bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat1' },
    admission: { readOnlyRole: { roleId: 'fixture', admittedBy: 'fixture' },
      nativeTuples: [{ modelId: 'qwen3.8-max', effortId: 'xhigh' }] } };
  let observed, forceLongSocket = false, reaped = 0;
  const runtime = {
    configuredModels: async () => ['qwen3.8-max'], verifyRuntime: async () => proof,
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => { reaped++; return { status: 'CONFIRMED_EMPTY', runRootRemoved: true }; };
      const values = { model: 'qwen3.8-max(openai)', reasoning_effort: 'xhigh' };
      const options = () => Object.entries(values).map(([id, value]) => ({ id, name: id,
        type: 'select', currentValue: value, options: [{ value, name: value }] }));
      new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, agent) { agent.sendResult(frame.id, { protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {} } } }); },
        'session/new'(frame, agent) { observed = frame.params; agent.sendResult(frame.id,
          { sessionId: 'fixture', configOptions: options() }); },
        'session/set_config_option'(frame, agent) {
          values[frame.params.configId] = frame.params.value;
          agent.sendResult(frame.id, { configOptions: options() });
        },
        'session/close'(frame, agent) { agent.sendResult(frame.id, {}); },
      } });
      return { transport: pair.client, confined: true, usageHome: home,
        assignmentSocketDir: forceLongSocket ? home : socketDir,
        revokeBrokerRequests() {}, async beginPrompt() {}, endPrompt() {}, brokerSnapshot() { return {}; } };
    },
    shutdown: async () => ({ confirmedEmpty: true }),
  };
  adapter = await createQwenAdapter({ featureDir: stagedFeature, coreDir, runtime });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const binding = mintAssignmentBinding({ rootDir: root, parentTaskId: 'parent', childId: 'child', label: 'Task' });
  const session = await adapter.createSession({ childId: 'child', targetMode: 'read-only',
    target: '/workspace', projectRoot: '/fixture/project', assignment: { binding },
    selection: { modelId: 'qwen3.8-max', effortId: 'xhigh', runtimeRevision: revision,
      catalogRevision: ready.catalogRevision } });
  assert.equal(observed.mcpServers.length, 1);
  assert.equal(observed.mcpServers[0].args[1], 'UNIX-CONNECT:/sandbox-assignment/agy-connect.sock');
  assert.ok(fs.statSync(path.join(socketDir, 'agy-connect.sock')).isSocket());
  await adapter.cancel({ childId: 'child', sessionId: session.sessionId, jobId: session.jobId });
  const reapedBeforeFailure = reaped;
  forceLongSocket = true;
  const second = mintAssignmentBinding({ rootDir: root, parentTaskId: 'parent', childId: 'child2', label: 'Task' });
  await assert.rejects(adapter.createSession({ childId: 'child2', targetMode: 'read-only',
    target: '/workspace', projectRoot: '/fixture/project', assignment: { binding: second },
    selection: { modelId: 'qwen3.8-max', effortId: 'xhigh', runtimeRevision: revision,
      catalogRevision: ready.catalogRevision } }), /Unix socket limit/);
  assert.equal(reaped, reapedBeforeFailure + 1, 'a socket setup failure reaps the launched transport');
});
