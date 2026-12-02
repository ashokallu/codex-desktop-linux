// Exercise the installed harness over ACP with a synthetic local provider.
// The provider never contacts an account and the sandbox owns its test files.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveDeepSeekSystemInstall, deepSeekSandboxArgs, deepSeekProfilePatch,
  writeDeepSeekOfflinePolicy } from './host-deepseek-runtime.mjs';
import { startDeepSeekBroker } from './host-deepseek-broker.mjs';
import { createDeepSeekPromptBudget } from './host-deepseek-prompt-budget.mjs';
import { createProjectToolsTransport } from '../../scripts/acp/project-tools-research-transport.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { AcpControlCore } from '../../scripts/acp/core.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const response = (tool, id, model) => [
  ['message_start', { message: { id: 'offline', type: 'message', role: 'assistant', content: [], model,
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0 } } }],
  ['content_block_start', { index: 0, content_block: tool
    ? { type: 'tool_use', id: 'fixture-' + id, name: tool[0], input: {} } : { type: 'text', text: '' } }],
  ['content_block_delta', { index: 0, delta: tool
    ? { type: 'input_json_delta', partial_json: JSON.stringify(tool[1]) } : { type: 'text_delta', text: 'FIXTURE_DONE' } }],
  ['content_block_stop', { index: 0 }],
  ['message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }],
  ['message_stop', {}],
].map(([type, value]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`).join('');

for (const variant of ['standard', 'read-only', 'writable', 'writable-fork', 'writable-offline', 'writable-early-lead', 'writable-cancel']) {
  test(`DeepSeek ACP ${variant === 'standard' ? 'standard mode stays off' : `teamwork shares the board and respects ${variant} access`}`, {
    skip: process.env.CODEX_DEEPSEEK_NATIVE_PREPARATION !== '1'
      ? 'requires the installed DeepSeek harness and CODEX_DEEPSEEK_NATIVE_PREPARATION=1'
      : false, timeout: 120_000,
  }, async () => {
    const tmp = process.env.TMPDIR;
    assert.ok(path.isAbsolute(tmp ?? '') && Buffer.byteLength(tmp) <= 50);
    const root = await fs.mkdtemp(path.join(tmp, 'dteam-'));
    const runRoot = path.join(root, 'run'), workspace = path.join(root, 'workspace');
    const writable = variant !== 'read-only' && variant !== 'standard', offline = variant === 'writable-offline';
    let wire, broker, core, job, cleanup, brokerCleanup;
    const parent = [], child = [], missing = [];
    let resumeProbe = false, resumedTools = null;
    const budget = createDeepSeekPromptBudget();
    let leadFinishedAt, childFinishedAt;
    let resolveChildFinished;
    const childFinished = new Promise(resolve => { resolveChildFinished = resolve; });
    let resolveChildStarted;
    const childStarted = new Promise(resolve => { resolveChildStarted = resolve; });
    try {
      await fs.mkdir(runRoot); await fs.mkdir(path.join(runRoot, 'dsh')); await fs.mkdir(workspace);
      execFileSync('/usr/bin/git', ['init', '-q', workspace]);
      await fs.writeFile(path.join(workspace, 'marker.txt'), 'ORIGINAL\n');
      const options = { writable, toolNetworkDisabled: offline, teamwork: variant !== 'standard', maxOutputTokens: 2048 };
      await fs.writeFile(path.join(runRoot, 'profile.json'), JSON.stringify(deepSeekProfilePatch(options)));
      if (offline) await writeDeepSeekOfflinePolicy(runRoot, options);
      broker = await startDeepSeekBroker({ socketPath: path.join(runRoot, 'b'), key: 'SYNTHETIC_ONLY',
        modelId: 'deepseek-v4-pro', effortId: 'max', maxOutputTokens: 2048,
        reserveRequest: () => budget.reserve(),
        fetchUpstream: async (_url, request) => {
          const body = JSON.parse(request.body);
          const isChild = (body.messages ?? []).some(message => message.role === 'user' &&
            JSON.stringify(message.content).includes('CHILD_FIXTURE_REQUEST'));
          const calls = isChild ? child : parent;
          calls.push(body);
          if (isChild && calls.length === 1 && variant === 'writable-cancel') {
            resolveChildStarted();
            await new Promise((_, reject) => {
              const abort = () => reject(Error('synthetic child request cancelled'));
              if (request.signal.aborted) abort();
              else request.signal.addEventListener('abort', abort, { once: true });
            });
          }
          const names = (body.tools ?? []).map(item => item.name);
          if (resumeProbe) {
            resumedTools = names;
            return new Response(response(null, 'resumed', body.model),
              { status: 200, headers: { 'content-type': 'text/event-stream' } });
          }
          let tool = null;
          if (variant !== 'standard' && !isChild && calls.length === 1)
            tool = ['team_task_create', { subject: 'Fixture task', description: 'Shared board test' }];
          else if (!isChild && calls.length === 2)
            tool = [variant === 'writable-fork' ? 'subagent_fork' : 'subagent',
              { name: 'helper', description: 'Check fixture', prompt: 'CHILD_FIXTURE_REQUEST' }];
          else if (!isChild && calls.length === 3 && variant !== 'writable-early-lead')
            tool = ['wait_agent', { timeout_ms: 10_000 }];
          else if (!isChild && calls.length === 4 && offline) {
            await Promise.race([childFinished, new Promise(resolve => { const t = setTimeout(resolve, 15_000); t.unref(); })]);
            tool = [names.find(name => /codex.*project.*tools.*shell/i.test(name)),
              { command: 'printf LEAD > /workspace/marker.txt' }];
          }
          else if (isChild && calls.length === 1) tool = ['team_task_list', {}];
          else if (isChild && calls.length === 2) {
            tool = offline ? ['glob', { pattern: 'marker.txt' }]
              : ['write', { file_path: '/workspace/marker.txt', content: 'CHILD' }];
          } else if (isChild && calls.length === 3)
            tool = ['send_message', { agent: 'lead', message: 'CHILD_FIXTURE_FINISHED' }];
          if (tool && !names.includes(tool[0])) {
            missing.push({ child: isChild, requested: tool[0] ?? 'project shell', offered: names });
            tool = null;
            if (isChild) resolveChildFinished();
          }
          if (isChild && calls.length >= 4) { childFinishedAt = Date.now(); resolveChildFinished(); }
          if (!isChild && calls.length === 3 && variant === 'writable-early-lead') leadFinishedAt = Date.now();
          if (isChild && calls.length === 1 && variant === 'writable-early-lead')
            await new Promise(resolve => setTimeout(resolve, 400));
          if (!isChild && calls.length >= 4 && variant !== 'writable-early-lead') {
            await Promise.race([childFinished, new Promise(resolve => { const t = setTimeout(resolve, 15_000); t.unref(); })]);
          }
          return new Response(response(tool, `${isChild ? 'child' : 'parent'}-${calls.length}`, body.model),
            { status: 200, headers: { 'content-type': 'text/event-stream' } });
        } });
      const files = await resolveDeepSeekSystemInstall();
      const sandbox = writable
        ? { targetMode: 'isolated-worktree', target: workspace, worktree: { path: workspace, lifecycleState: 'active' } }
        : { targetMode: 'read-only', projectRoot: workspace };
      const args = deepSeekSandboxArgs(files, runRoot, { ...sandbox, toolNetworkDisabled: offline });
      wire = await createProjectToolsTransport(StdioJsonRpcTransport, { command: files.bwrap, args, cwd: featureDir,
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, maxFrameBytes: 16 * 1024 * 1024,
        expectedExecutables: [files.bwrap, files.node] }, { enabled: true, toolNetworkDisabled: offline });
      core = new AcpControlCore({ transport: wire, connectionId: 'team-fixture', coreInstanceId: 'team-fixture',
        hostCapabilities: ['session.new', 'session.resume', 'session.prompt', 'session.cancel', 'session.update', 'session.close'],
        requestTimeoutMs: 30_000, promptRequestTimeoutMs: 60_000,
        clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout } });
      await wire.ready(); await core.initialize(); job = await core.createSession({ cwd: '/workspace' });
      await core.setConfigOption(job.jobId, 'model', JSON.stringify(['deepseek-official', 'deepseek-v4-pro']));
      await core.setConfigOption(job.jobId, 'reasoning_effort', 'max');
      const token = budget.begin('fixture-prompt');
      const prompt = core.prompt(job.jobId, 'PARENT_FIXTURE_REQUEST');
      if (variant === 'writable-cancel') {
        await Promise.race([childStarted, new Promise((_, reject) => {
          const t = setTimeout(() => reject(Error('teammate did not start')), 15_000); t.unref();
        })]);
        budget.revoke(); broker.revokeRequests(); core.cancel(job.jobId);
        const terminal = await prompt;
        assert.equal(terminal.outcome, 'CANCELLED');
        assert.equal((await core.release(job.jobId)).released, true);
        job = null;
        assert.equal(await fs.readFile(path.join(workspace, 'marker.txt'), 'utf8'), 'ORIGINAL\n');
        return;
      }
      const terminal = await prompt;
      const settled = await broker.settleQuiescence(5_000, () => budget.end(token, broker.snapshot().activeRequests));
      assert.equal(settled.quiescent, true, 'team provider requests drain at the prompt boundary');
      assert.equal(terminal.outcome, 'SUCCEEDED', terminal.reason);
      const verifyResumedMode = async expected => {
        const sessionId = job.sessionId;
        assert.equal((await core.release(job.jobId)).released, true);
        job = await core.resumeSession({ sessionId, cwd: '/workspace' });
        assert.equal(job.sessionId, sessionId);
        resumeProbe = true;
        const resumedToken = budget.begin('fixture-resumed-prompt');
        const resumed = await core.prompt(job.jobId, 'RESUMED_FIXTURE_REQUEST');
        const drained = await broker.settleQuiescence(5_000,
          () => budget.end(resumedToken, broker.snapshot().activeRequests));
        assert.equal(drained.quiescent, true);
        assert.equal(resumed.outcome, 'SUCCEEDED', resumed.reason);
        assert.equal(resumedTools?.includes('team_task_create'), expected);
      };
      if (variant === 'standard') {
        const names = (parent[0]?.tools ?? []).map(tool => tool.name);
        assert.equal(names.includes('team_task_create'), false);
        assert.equal(names.includes('subagent'), false);
        assert.equal(child.length, 0);
        await verifyResumedMode(false);
        return;
      }
      assert.deepEqual(missing, [], 'each team tool is offered to its intended agent');
      assert.ok(parent.length >= (variant === 'writable-early-lead' ? 3 : 4), 'lead created a task and started a teammate');
      assert.ok(child.length >= 3, 'teammate ran and sent a message');
      if (variant === 'writable-early-lead')
        assert.ok(leadFinishedAt && childFinishedAt && childFinishedAt >= leadFinishedAt,
          'ACP kept the prompt active while a teammate finished after the lead');
      const toolResults = child.slice(1).flatMap(body => (body.messages ?? []).flatMap(message =>
        Array.isArray(message.content) ? message.content.filter(part => part.type === 'tool_result')
          .map(part => JSON.stringify(part.content)) : []));
      assert.ok(toolResults.some(value => value.includes('Fixture task')), 'teammate read the lead\'s shared board');
      assert.equal(await fs.readFile(path.join(workspace, 'marker.txt'), 'utf8'), offline ? 'LEAD' : writable ? 'CHILD' : 'ORIGINAL\n');
      if (variant === 'read-only') await verifyResumedMode(true);
      if (offline) {
        const names = child[0].tools.map(item => item.name);
        assert.ok(!names.some(name => /^(bash|powershell|pwsh|read|write|edit|apply_patch)$/i.test(name)));
        assert.ok(!names.some(name => /codex.*project.*tools.*shell/i.test(name)),
          'DeepSeek currently mounts ACP project tools only on the lead');
        assert.ok(toolResults.some(value => value.includes('marker.txt')), 'teammate can inspect the workspace');
      }
    } finally {
      if (job && core) await core.release(job.jobId).catch(() => {});
      core?.shutdown();
      if (wire) cleanup = await wire.reap({ allowEscalated: true });
      if (broker) brokerCleanup = await broker.close();
      if ((!wire || cleanup?.status === 'CONFIRMED_EMPTY') && (!broker || brokerCleanup?.activePeers === 0))
        await fs.rm(root, { recursive: true, force: false });
      if (wire) assert.equal(cleanup?.status, 'CONFIRMED_EMPTY');
      if (broker) assert.equal(brokerCleanup?.activePeers, 0);
    }
  });
}
