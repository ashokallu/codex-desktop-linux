// Offline probe only. A Qwen MCP stdio relay connects to a host test server;
// a kernel peer check and a same-UID negative control are exercised before
// passing calls to the source assignment lane. This is not production wiring.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { resolveQwenSystemInstall, qwenSandboxArgs, writeQwenGuestConfig } from './host-qwen-runtime.mjs';
import { startQwenBroker } from './host-qwen-broker.mjs';
import { createAssignmentLane } from './host-assignment-lane.mjs';
import { createAssignmentMcpHandlers } from './host-assignment-mcp.mjs';
import { createAssignmentWitnessLedger } from './host-assignment-witness.mjs';
import { startAssignmentMcpServer } from './host-assignment-launch.mjs';
import { AcpControlCore } from '../../scripts/acp/core.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { createTaskListCoordinator } = require('../live-task-list/coordinator.js');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function proc(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/u);
    const netNamespace = fs.readlinkSync(`/proc/${pid}/ns/net`);
    const exeStat = fs.statSync(`/proc/${pid}/exe`, { bigint: true });
    return { pid, parent: Number(fields[1]), startTicks: fields[19],
      executable: fs.readlinkSync(`/proc/${pid}/exe`), exeKey: `${exeStat.dev}:${exeStat.ino}`, netNamespace,
      args: fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean) };
  } catch { return null; }
}
function descendants(rootPid) {
  const queue = [rootPid], seen = new Set(), result = [];
  while (queue.length) {
    const pid = queue.shift(); if (seen.has(pid) || seen.size >= 128) throw Error('fixture process tree unavailable');
    seen.add(pid); const entry = proc(pid); if (entry) result.push(entry);
    let children = '';
    try { children = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim(); } catch { continue; }
    if (children && !/^\d+(?:\s+\d+)*$/u.test(children)) throw Error('fixture process tree unavailable');
    queue.push(...(children ? children.split(/\s+/u).map(Number) : []));
  }
  return result;
}

test('offline Qwen MCP relay has a kernel-verified sandbox peer and rejects a same-UID outsider', {
  skip: process.env.CODEX_QWEN_PROTOCOL_TEST !== '1', timeout: 120000,
}, async () => {
  const tmp = process.env.TMPDIR;
  assert.ok(path.isAbsolute(tmp ?? '') && Buffer.byteLength(tmp) <= 50);
  const root = await fsp.mkdtemp(path.join(tmp, 'qpeer-'));
  let transport, broker, core, job, server, cleanup, brokerCleanup, ledger, jobActive = false;
  const peers = new Set(), updates = [], requests = [], permissions = [];
  let verifiedPeer = null, verifiedCalls = 0, rejectedPeers = 0;
  const diagnostics = { qwenCandidates: 0, relayCandidates: 0, verifierRejected: 0, members: [] };
  try {
    for (const directory of ['.qwen', 'tmp', 'workspace', 'assignment-state', 'offline-policy/.qwen'])
      await fsp.mkdir(path.join(root, directory), { recursive: true, mode: 0o700 });
    await fsp.writeFile(path.join(root, 'workspace/nonce.txt'), 'ORIGINAL\n');
    const helper = path.join(root, 'peer-check');
    const compiled = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror',
      path.join(featureDir, 'agy-peercred/verify-test-driver.c'), '-o', helper], { encoding: 'utf8' });
    assert.equal(compiled.status, 0, 'test-only peer verifier must compile');
    const guestToken = randomBytes(32).toString('hex');
    const model = { id: 'qwen3.8-max', name: 'Qwen fixture',
      reasoning: { profile: 'dashscope-effort', efforts: ['xhigh'], defaultEffort: 'xhigh' } };
    const config = { guestToken, modelId: model.id, effortId: 'xhigh', models: [model], writable: false,
      projectTools: false, toolNetworkDisabled: true, maxOutputTokens: 2048 };
    for (const directory of [root, path.join(root, 'offline-policy')]) {
      await writeQwenGuestConfig(directory, config);
      const file = path.join(directory, '.qwen/settings.json'), profile = JSON.parse(await fsp.readFile(file, 'utf8'));
      profile.mcp.allowed = ['codex-assignment']; profile.tools.approvalMode = 'default';
      if (Array.isArray(profile.tools.exclude)) profile.tools.exclude = profile.tools.exclude.filter(name => !['tool_search', 'tool_call'].includes(name));
      await fsp.writeFile(file, JSON.stringify(profile), { mode: 0o600 });
    }
    const coordinator = createTaskListCoordinator({ root: path.join(root, 'assignment-state') });
    const binding = { profile: 'fixture', parentTask: 'parent', childId: 'child', assignmentId: 'a'.repeat(32),
      assignmentRevision: 1, jobGeneration: 1 };
    const lane = createAssignmentLane({ coordinator, binding, assertCurrent() { if (!jobActive) throw Error('job retired'); } });
    assert.equal((await lane.initialize('ASSIGNMENT_FIXTURE_ONLY', () => {})).ok, true);
    const socketPath = path.join(root, 'agy-connect.sock'), files = await resolveQwenSystemInstall();
    const exeKey = file => { const stat = fs.statSync(file, { bigint: true }); return `${stat.dev}:${stat.ino}`; };
    const socatKey = exeKey(files.socat ?? '/usr/bin/socat1'), nodeKey = exeKey(files.node);
    function candidateCurrent(candidate) {
      try {
        if (!transport?.hasExactLiveIdentity()) return false;
        const members = descendants(transport.identity.pid), qwen = members.find(row => row.pid === candidate.qwen.pid),
          peer = members.find(row => row.pid === candidate.peer.pid);
        if (!qwen || !peer || qwen.startTicks !== candidate.qwen.startTicks || peer.startTicks !== candidate.peer.startTicks ||
            qwen.exeKey !== nodeKey || peer.exeKey !== socatKey || qwen.netNamespace !== candidate.qwen.netNamespace ||
            peer.netNamespace !== qwen.netNamespace || !qwen.args.some(arg => arg.startsWith('/opt/qwen/')) ||
            !qwen.args.includes('--acp') || !peer.args.includes('STDIO') ||
            !peer.args.includes('UNIX-CONNECT:/sandbox-home/agy-connect.sock')) return false;
        let ancestor = peer;
        while (ancestor && ancestor.pid !== qwen.pid) ancestor = members.find(row => row.pid === ancestor.parent);
        return !!ancestor && transport.hasExactLiveIdentity();
      } catch { return false; }
    }
    function verify(socket, candidate) {
      const ancestor = proc(transport?.identity?.pid), qwen = candidate?.qwen, peer = candidate?.peer;
      const fd = socket?._handle?.fd;
      if (!candidate || !candidateCurrent(candidate) || !ancestor || !qwen || !peer || !Number.isInteger(fd) ||
          !/^net:\[\d+\]$/u.test(qwen.netNamespace)) return false;
      const result = spawnSync(helper, [socketPath, String(peer.pid), peer.startTicks, qwen.netNamespace.slice(5, -1),
        String(ancestor.pid), ancestor.startTicks, peer.executable, ancestor.executable],
      { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 2000 });
      if (result.status !== 0) diagnostics.verifierRejected++;
      return result.status === 0 && candidateCurrent(candidate);
    }
    async function findCandidate() {
      for (let attempt = 0; attempt < 50; attempt++) {
        if (!transport?.hasExactLiveIdentity()) return null;
        const members = descendants(transport.identity.pid);
        diagnostics.members = members.map(row => ({ executable: path.basename(row.executable),
          qwenArgs: row.args.some(arg => arg.startsWith('/opt/qwen/')) && row.args.includes('--acp'),
          relayArgs: row.args.includes('UNIX-CONNECT:/sandbox-home/agy-connect.sock') }));
        const qwen = members.filter(row => row.exeKey === nodeKey && row.args.some(arg => arg.startsWith('/opt/qwen/')) && row.args.includes('--acp'));
        const relays = members.filter(row => row.exeKey === socatKey && row.args.includes('STDIO') &&
          row.args.includes('UNIX-CONNECT:/sandbox-home/agy-connect.sock'));
        diagnostics.qwenCandidates = qwen.length; diagnostics.relayCandidates = relays.length;
        if (relays.length === 1) {
          let ancestor = relays[0];
          while (ancestor && ancestor.pid !== transport.identity.pid) {
            ancestor = members.find(row => row.pid === ancestor.parent);
            if (ancestor && qwen.some(row => row.pid === ancestor.pid)) return { qwen: ancestor, peer: relays[0] };
          }
        }
        await pause(20);
      }
      return null;
    }
    const handlers = createAssignmentMcpHandlers({ lane, authenticatePeer: async (context, call) => {
      const socket = context?.socket ?? context;
      if (!verifiedPeer || !verify(socket, verifiedPeer) || !ledger) return null;
      return ledger.consume(call.name, call.args, { assertCurrent(identity) {
        if (!jobActive || identity.jobId !== job?.jobId || identity.sessionId !== job?.sessionId || !verify(socket, verifiedPeer))
          throw Error('fixture peer retired');
      } });
    } });
    // Production launcher composition (host-assignment-launch.mjs): the
    // per-connection authenticatePeer here is the trusted candidate
    // discovery above; the launcher owns framing, counters, and close.
    server = await startAssignmentMcpServer({ socketPath, handlers,
      authenticatePeer: async (context) => {
        const socket = context.socket;
        const candidate = verifiedPeer ?? await findCandidate();
        if (!candidate || !verify(socket, candidate)) { rejectedPeers++; return null; }
        verifiedPeer = candidate; verifiedCalls++;
        peers.add(socket); socket.once('close', () => peers.delete(socket));
        return { assertCurrent() {} };
      },
      retireJob: () => ledger.retire(),
    });
    const calls = [
      ['tool_search', { query: 'task_assignment_read', max_results: 5 }],
      ['tool_call', { name: 'mcp__codex-assignment__task_assignment_read', arguments: {} }],
      ['tool_search', { query: 'task_assignment_report', max_results: 5 }],
      ['tool_call', { name: 'mcp__codex-assignment__task_assignment_report', arguments: {
        operation_id: 'fixture_report', expected_assignment_revision: 1, expected_report_revision: 0,
        status: 'in_progress', summary: 'REPORT_FIXTURE_ONLY' } }],
    ];
    broker = await startQwenBroker({ socketPath: path.join(root, 'b'), guestToken,
      credentialReader: async () => ({ key: 'SYNTHETIC_PARENT_ONLY' }), modelId: model.id,
      effortId: 'xhigh', maxOutputTokens: 2048, fetchUpstream: async (_url, options) => {
        requests.push(JSON.parse(options.body)); const call = calls[requests.length - 1];
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'fixture_' + requests.length,
          type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { role: 'assistant', content: 'OFFLINE_OK' };
        return new Response('data: ' + JSON.stringify({ id: 'offline', object: 'chat.completion.chunk', model: model.id,
          choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\ndata: ' + JSON.stringify({ id: 'offline',
          object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } }) + '\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } });
      } });
    const args = qwenSandboxArgs(files, root, { targetMode: 'read-only', projectRoot: path.join(root, 'workspace'),
      guestToken, projectTools: false, toolNetworkDisabled: true, maxOutputTokens: 2048 });
    let launch = args.at(-1);
    launch = launch.replace(/--core-tools ([\w ]+) --exclude-tools /u, (_match, list) =>
      `--core-tools ${list.split(' ').filter(name => !['write_file', 'edit', 'run_shell_command'].includes(name)).join(' ')} tool_search tool_call --exclude-tools `);
    launch = launch.replace(/--exclude-tools ([\w ]+) --allowed-mcp-server-names=/u, (_match, list) =>
      `--exclude-tools ${list.split(' ').filter(name => !['tool_search', 'tool_call'].includes(name)).join(' ')} --allowed-mcp-server-names=codex-assignment`);
    assert.match(launch, /--allowed-mcp-server-names=codex-assignment/u); args[args.length - 1] = launch;
    const inner = new StdioJsonRpcTransport({ command: files.bwrap, args, cwd: root,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, maxFrameBytes: 16 * 1024 * 1024,
      expectedExecutables: [files.bwrap, files.node] });
    transport = new Proxy(inner, { get(target, property) {
      if (property === 'send') return frame => target.send(frame?.method === 'session/new' ? { ...frame,
        params: { ...frame.params, mcpServers: [{ name: 'codex-assignment', command: '/opt/qwen-socat',
          args: ['STDIO', 'UNIX-CONNECT:/sandbox-home/agy-connect.sock'], env: [] }] } } : frame);
      const value = Reflect.get(target, property, target); return typeof value === 'function' ? value.bind(target) : value;
    } });
    core = new AcpControlCore({ transport, connectionId: 'offline-peer', coreInstanceId: 'offline-peer',
      hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close'],
      requestTimeoutMs: 30000, promptRequestTimeoutMs: 60000,
      onSessionUpdate: (update, owner) => updates.push({ jobId: owner.jobId, update }),
      permissionDecision: (permission, owner) => {
        const decision = ledger?.admit(permission, owner, updates) ?? null;
        permissions.push({ name: permission.toolCall?._meta?.toolName, accepted: !!decision }); return decision;
      }, clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout } });
    await transport.ready(); await core.initialize(); job = await core.createSession({ cwd: '/workspace' });
    job = await core.setConfigOption(job.jobId, 'reasoning_effort', 'xhigh');
    ledger = createAssignmentWitnessLedger({ binding: { ...binding, jobId: job.jobId, sessionId: job.sessionId },
      assertJobCurrent(identity) { if (!jobActive || identity.jobId !== job.jobId || identity.sessionId !== job.sessionId) throw Error('retired'); } });
    const rejectedBefore = rejectedPeers, outsider = net.connect(socketPath); outsider.on('error', () => {});
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { outsider.destroy(); reject(Error('outsider was not rejected')); }, 5000);
      outsider.once('close', () => { clearTimeout(timer); resolve(); });
    });
    assert.equal(rejectedPeers, rejectedBefore + 1, 'a same-UID host connection must be rejected');
    jobActive = true;
    const terminal = await core.prompt(job.jobId, 'Exercise the synthetic assignment read and report.');
    assert.equal(terminal.outcome, 'SUCCEEDED'); assert.ok(requests.length >= calls.length + 1);
    assert.ok(verifiedCalls >= 1 && permissions.filter(row => row.accepted).length === 2,
      JSON.stringify({ verifiedCalls, rejectedPeers, permissions, diagnostics }));
    assert.equal((await lane.read()).lastReport.summary, 'REPORT_FIXTURE_ONLY');
    assert.equal(await fsp.readFile(path.join(root, 'workspace/nonce.txt'), 'utf8'), 'ORIGINAL\n');
    const livePeer = [...peers].find(socket => verify(socket, verifiedPeer));
    assert.ok(livePeer, 'the accepted sandbox peer must still be live');
    jobActive = false; ledger.retire();
    const retired = await handlers.callTool('task_assignment_read', {}, livePeer);
    assert.equal(JSON.parse(retired.content[0].text).code, 'mcp_peer_unverified');
    livePeer.destroy();
    assert.equal(verify(livePeer, verifiedPeer), false, 'a closed peer cannot remain authorized');
  } finally {
    let releaseError, reapError, brokerError;
    jobActive = false; ledger?.retire();
    if (job && core) try { await core.release(job.jobId); } catch (error) { releaseError = error; }
    core?.shutdown();
    if (transport) try { cleanup = await transport.reap({ allowEscalated: true }); } catch (error) { reapError = error; }
    if (server) try { await server.close(); } catch {}
    if (broker) try { brokerCleanup = await broker.close(); } catch (error) { brokerError = error; }
    if ((!transport || cleanup?.status === 'CONFIRMED_EMPTY') && (!broker || brokerCleanup?.activePeers === 0))
      await fsp.rm(root, { recursive: true, force: false });
    if (reapError) throw reapError;
    if (brokerError) throw brokerError;
    if (releaseError) throw releaseError;
    if (transport) assert.equal(cleanup?.status, 'CONFIRMED_EMPTY');
    if (broker) assert.equal(brokerCleanup?.activePeers, 0);
  }
});
