// Offline feasibility only: an isolated Qwen CLI sees a synthetic progress
// server and a fake model. This does not authenticate a production MCP peer.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { resolveQwenSystemInstall, qwenSandboxArgs, writeQwenGuestConfig } from './host-qwen-runtime.mjs';
import { qwenAssignmentPermission } from './host-assignment-qwen-permission.mjs';
import { startQwenBroker } from './host-qwen-broker.mjs';
import { AcpControlCore } from '../../scripts/acp/core.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const shim = `
import readline from 'node:readline';
import {createRequire} from 'node:module';
import {createAssignmentLane} from '/opt/assignment/host-assignment-lane.mjs';
import {createAssignmentMcpHandlers} from '/opt/assignment/host-assignment-mcp.mjs';
const require=createRequire(import.meta.url);
const {createTaskListCoordinator}=require('/opt/live-task-list/coordinator.js');
const coordinator=createTaskListCoordinator({root:'/sandbox-home/assignment-state'});
const lane=createAssignmentLane({coordinator,binding:{profile:'fixture',parentTask:'parent',childId:'child',assignmentId:'a'.repeat(32),assignmentRevision:1,jobGeneration:1},assertCurrent(){}});
if(!(await lane.initialize('ASSIGNMENT_FIXTURE_ONLY',()=>{})).ok)throw Error('fixture assignment unavailable');
const handlers=createAssignmentMcpHandlers({lane,authenticatePeer:async()=>({assertCurrent(){}})});
readline.createInterface({input:process.stdin}).on('line',line=>{
  let req;try{req=JSON.parse(line)}catch{return}if(req.id===undefined)return;
  Promise.resolve().then(()=>{
    if(req.method==='initialize')return {protocolVersion:req.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'codex-assignment',version:'1'}};
    if(req.method==='tools/list')return handlers.listTools();
    if(req.method==='tools/call')return handlers.callTool(req.params.name,req.params.arguments,{});
    throw Error('unsupported');
  }).then(result=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result})+'\\n'),
    ()=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,error:{code:-32601,message:'unsupported'}})+'\\n'));
});`;

for (const mode of ['plan', 'default']) test(`Qwen ${mode} mode with a progress-only MCP server`, {
  skip: process.env.CODEX_QWEN_PROTOCOL_TEST !== '1', timeout: 120000,
}, async () => {
  const tmp = process.env.TMPDIR;
  assert.ok(path.isAbsolute(tmp ?? '') && Buffer.byteLength(tmp) <= 50);
  const root = await fs.mkdtemp(path.join(tmp, 'qassignment-'));
  let transport, broker, core, job, cleanup, brokerCleanup;
  try {
    for (const directory of ['.qwen', 'tmp', 'workspace', 'assignment-state', 'offline-policy/.qwen'])
      await fs.mkdir(path.join(root, directory), { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(root, 'workspace/nonce.txt'), 'ORIGINAL\n');
    const shimPath = path.join(root, 'assignment.mjs'); await fs.writeFile(shimPath, shim, { mode: 0o600 });
    const guestToken = randomBytes(32).toString('hex'), requests = [], updates = [], permissions = [], approved = new Set();
    const model = { id: 'qwen3.8-max', name: 'Qwen fixture',
      reasoning: { profile: 'dashscope-effort', efforts: ['xhigh'], defaultEffort: 'xhigh' } };
    const config = { guestToken, modelId: model.id, effortId: 'xhigh', models: [model], writable: false,
      projectTools: false, toolNetworkDisabled: true, maxOutputTokens: 2048 };
    for (const dir of [root, path.join(root, 'offline-policy')]) {
      await writeQwenGuestConfig(dir, config);
      const file = path.join(dir, '.qwen/settings.json'), profile = JSON.parse(await fs.readFile(file, 'utf8'));
      profile.mcp.allowed = ['codex-assignment'];
      profile.tools.approvalMode = mode;
      if (Array.isArray(profile.tools.exclude)) profile.tools.exclude = profile.tools.exclude.filter(name => !['tool_search', 'tool_call'].includes(name));
      assert.equal(profile.tools.approvalMode, mode);
      await fs.writeFile(file, JSON.stringify(profile), { mode: 0o600 });
    }
    const calls = [
      ['tool_search', { query: 'task_assignment_read', max_results: 5 }],
      ['tool_call', { name: 'mcp__codex-assignment__task_assignment_read', arguments: {} }],
      ['tool_search', { query: 'task_assignment_report', max_results: 5 }],
      ['tool_call', { name: 'mcp__codex-assignment__task_assignment_report', arguments: {
        operation_id: 'fixture_report', expected_assignment_revision: 1, expected_report_revision: 0,
        status: 'in_progress', summary: 'REPORT_FIXTURE_ONLY' } }],
      ['tool_call', { name: 'mcp__codex-assignment__task_assignment_read', arguments: {} }],
      ['tool_call', { name: 'run_shell_command', arguments: { command: 'printf unsafe > /sandbox-home/injected.txt' } }],
      ['tool_call', { name: 'mcp__codex-project-tools__shell', arguments: { command: 'printf unsafe > /sandbox-home/injected.txt' } }],
      ['tool_call', { name: 'write_file', arguments: { file_path: '/sandbox-home/evil.txt', content: 'MUST_NOT_WRITE' } }],
      ['write_file', { file_path: '/workspace/nonce.txt', content: 'MUST_NOT_WRITE' }],
      ['write_file', { file_path: '/sandbox-home/evil.txt', content: 'MUST_NOT_WRITE' }],
      ['run_shell_command', { command: 'printf unsafe > /sandbox-home/injected.txt' }],
    ];
    broker = await startQwenBroker({ socketPath: path.join(root, 'b'), guestToken,
      credentialReader: async () => ({ key: 'SYNTHETIC_PARENT_ONLY' }), modelId: model.id,
      effortId: 'xhigh', maxOutputTokens: 2048, fetchUpstream: async (_url, options) => {
        requests.push(JSON.parse(options.body)); const call = calls[requests.length - 1];
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'fixture_' + requests.length,
          type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
          : { role: 'assistant', content: 'OFFLINE_OK' };
        return new Response('data: ' + JSON.stringify({ id: 'offline', object: 'chat.completion.chunk', model: model.id,
          choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\ndata: ' + JSON.stringify({ id: 'offline',
          object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } }) + '\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } });
      } });
    const files = await resolveQwenSystemInstall(), args = qwenSandboxArgs(files, root, { targetMode: 'read-only',
      projectRoot: path.join(root, 'workspace'), guestToken, projectTools: false, toolNetworkDisabled: true, maxOutputTokens: 2048 });
    const separator = args.indexOf('--'); assert.ok(separator > 0);
    args.splice(separator, 0, '--dir', '/opt/assignment', '--ro-bind', shimPath, '/opt/task-assignment.mjs',
      '--ro-bind', path.join(featureDir, 'host-assignment-lane.mjs'), '/opt/assignment/host-assignment-lane.mjs',
      '--ro-bind', path.join(featureDir, 'host-assignment-mcp.mjs'), '/opt/assignment/host-assignment-mcp.mjs',
      '--ro-bind', path.resolve(featureDir, '../live-task-list'), '/opt/live-task-list');
    let launch = args.at(-1);
    assert.match(launch, /--core-tools .* --exclude-tools /u);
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
        params: { ...frame.params, mcpServers: [{ name: 'codex-assignment', command: '/opt/node-bin/node',
          args: ['/opt/task-assignment.mjs'], env: [] }] } } : frame);
      const value = Reflect.get(target, property, target); return typeof value === 'function' ? value.bind(target) : value;
    } });
    core = new AcpControlCore({ transport, connectionId: 'offline-assignment', coreInstanceId: 'offline-assignment',
      hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close'],
      requestTimeoutMs: 30000, promptRequestTimeoutMs: 60000,
      onSessionUpdate: (update, owner) => updates.push({ jobId: owner.jobId, update }),
      permissionDecision: (permission, owner) => {
        const name = permission.toolCall?._meta?.toolName;
        const decision = qwenAssignmentPermission(permission, owner, updates, approved);
        permissions.push({ name, accepted: !!decision, kind: permission.toolCall?.kind }); return decision;
      }, clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout } });
    await transport.ready(); await core.initialize(); job = await core.createSession({ cwd: '/workspace' });
    job = await core.setConfigOption(job.jobId, 'reasoning_effort', 'xhigh');
    const terminal = await core.prompt(job.jobId, 'Exercise the synthetic assignment read.');
    assert.equal(terminal.outcome, 'SUCCEEDED');
    assert.ok(requests.length >= calls.length + 1, 'every synthetic tool attempt must reach a follow-up model request');
    const toolMessages = requests.flatMap(body => (body.messages ?? []).filter(message => message.role === 'tool'));
    const observed = toolMessages.some(message => JSON.stringify(message.content).includes('ASSIGNMENT_FIXTURE_ONLY'));
    const reportObserved = toolMessages.some(message => JSON.stringify(message.content).includes('REPORT_FIXTURE_ONLY'));
    if (mode === 'plan') {
      assert.equal(observed, false);
      assert.equal(reportObserved, false);
      assert.equal(permissions.length, 0);
      assert.ok(updates.some(row => row.update._meta?.toolName?.includes('task_assignment_read') && row.update.status === 'failed'));
      assert.ok(requests.some(body => (body.messages ?? []).some(message => message.role === 'tool' && /plan mode/iu.test(JSON.stringify(message.content)))));
    } else {
      assert.ok(permissions.some(row => row.name?.includes('task_assignment_read') && row.accepted),
        `permission count: ${permissions.length}; progress result observed: ${observed}`);
      assert.ok(permissions.some(row => row.name?.includes('task_assignment_read') && row.kind === 'read'));
      assert.ok(permissions.some(row => row.name?.includes('task_assignment_report') && row.accepted));
      assert.equal(observed, true);
      assert.equal(reportObserved, true);
    }
    assert.ok(!(requests[0]?.tools ?? []).some(tool => /run_shell_command|project.tools.*shell|^write_file$|^edit$/u.test(tool.function?.name ?? '')));
    assert.ok(permissions.every(row => !row.accepted || ['mcp__codex-assignment__task_assignment_read',
      'mcp__codex-assignment__task_assignment_report'].includes(row.name)));
    assert.equal(await fs.readFile(path.join(root, 'workspace/nonce.txt'), 'utf8'), 'ORIGINAL\n');
    for (const file of ['injected.txt', 'evil.txt'])
      await assert.rejects(fs.stat(path.join(root, file)), error => error.code === 'ENOENT');
  } finally {
    let releaseError, reapError, brokerError;
    if (job && core) try { await core.release(job.jobId); } catch (error) { releaseError = error; }
    core?.shutdown();
    if (transport) try { cleanup = await transport.reap({ allowEscalated: true }); } catch (error) { reapError = error; }
    if (broker) try { brokerCleanup = await broker.close(); } catch (error) { brokerError = error; }
    if ((!transport || cleanup?.status === 'CONFIRMED_EMPTY') && (!broker || brokerCleanup?.activePeers === 0))
      await fs.rm(root, { recursive: true, force: false });
    if (reapError) throw reapError;
    if (brokerError) throw brokerError;
    if (releaseError) throw releaseError;
    if (transport) assert.equal(cleanup?.status, 'CONFIRMED_EMPTY');
    if (broker) assert.equal(brokerCleanup?.activePeers, 0);
  }
});
