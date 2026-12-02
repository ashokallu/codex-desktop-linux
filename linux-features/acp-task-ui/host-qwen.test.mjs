import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { qwenInstallPaths, qwenProfilePatch, qwenSandboxArgs, qwenLaunchPermissionMode, qwenSocketWorkspace } from './host-qwen-runtime.mjs';
import { normalizeQwenNativeUpdate, qwenNativePermission, qwenProjectToolPermission } from './host-qwen-native.mjs';

test('normal Qwen sessions own a private socket directory beneath a shared build cache', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'qwh-'));
  try {
    const parent = path.join(home, '.cache/codex-desktop-dev');
    await fs.mkdir(parent, { recursive: true }); await fs.chmod(parent, 0o755);
    const root = await qwenSocketWorkspace({ home });
    assert.equal(root, path.join(parent, 'qwen'));
    assert.equal((await fs.stat(root)).mode & 0o777, 0o700);
    assert.equal((await fs.stat(parent)).mode & 0o777, 0o755, 'do not change the shared cache permissions');
    await fs.chmod(root, 0o755);
    await assert.rejects(qwenSocketWorkspace({ home }), /SOCKET_WORKSPACE_UNSAFE/);
    await fs.rm(root, { recursive: true });
    const other = path.join(home, 'other'); await fs.mkdir(other, { mode: 0o700 });
    await fs.symlink(other, root);
    await assert.rejects(qwenSocketWorkspace({ home }), /SOCKET_WORKSPACE_UNSAFE/);
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});

test('Qwen uses the standalone system layout and keeps credentials out of guest policy', () => {
  const files = qwenInstallPaths('/fake-home');
  assert.equal(files.cliRoot, '/fake-home/.local/lib/qwen-code');
  assert.equal(files.node, files.cliRoot + '/node/bin/node');
  const guestToken = 'a'.repeat(64), options = { guestToken, writable: true,
    models: [{ id: 'fixture-model', name: 'Fixture' }], modelId: 'fixture-model' };
  const cfg = qwenProfilePatch(options);
  assert.equal(cfg.general.enableAutoUpdate, false);
  assert.equal(cfg.disableAllHooks, true);
  assert.equal(cfg.memory.enableManagedAutoMemory, false);
  assert.deepEqual(cfg.mcp.allowed, []);
  assert.deepEqual(cfg.permissions.ask, []);
  assert.equal(cfg.tools.approvalMode, 'yolo');
  assert.ok(!JSON.stringify(cfg).includes('QWENCLOUD_TOKEN_PLAN_API_KEY'));
  const args = qwenSandboxArgs(files, '/private/run', { guestToken });
  assert.ok(args.includes('--clearenv') && args.includes('--unshare-net'));
  assert.equal(args[args.indexOf('QWEN_CODE_SYSTEM_SETTINGS_PATH') + 1], '/sandbox-home/.qwen/settings.json');
  assert.ok(args.at(-1).includes('--allowed-mcp-server-names='));
  assert.throws(() => qwenSandboxArgs(files, '/private/run', { guestToken: 'not-random' }), /TOKEN_INVALID/);
  assert.equal(qwenLaunchPermissionMode({ writable: true }), 'yolo');
  assert.equal(qwenLaunchPermissionMode({ writable: false }), 'plan');
  assert.equal(qwenLaunchPermissionMode({ writable: false, projectTools: true }), 'default');
  assert.throws(() => qwenProfilePatch({ ...options, effortId: 'invalid\nvalue' }), /PROFILE_INVALID/);
});

test('Qwen guest catalog preserves configured models and their own effort choices without host credentials', () => {
  const models = [
    { id: 'qwen3.8-max', name: 'Qwen Max', reasoning: { profile: 'dashscope-effort', efforts: ['low', 'xhigh'], defaultEffort: 'xhigh' } },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek Flash', reasoning: { profile: 'deepseek-openai', efforts: ['high', 'max', 'future-effort'], defaultEffort: 'high' } },
    { id: 'glm-5.3', name: 'GLM' },
  ];
  const cfg = qwenProfilePatch({ guestToken: 'a'.repeat(64), models, modelId: 'deepseek-v4.1-flash', effortId: 'max' });
  assert.deepEqual(cfg.modelProviders.openai.map(row => row.id), models.map(row => row.id));
  assert.deepEqual(cfg.modelProviders.openai[1].capabilities.reasoning.efforts, ['high', 'max', 'future-effort']);
  assert.equal(cfg.model.name, 'deepseek-v4.1-flash');
  assert.ok(cfg.modelProviders.openai.every(row => row.envKey === 'DESKTOP_QWEN_GUEST_TOKEN'));
  assert.throws(() => qwenProfilePatch({ guestToken: 'a'.repeat(64), models, modelId: 'deepseek-v4.1-flash', effortId: 'xhigh' }), /PROFILE_INVALID/);
  assert.equal(qwenProfilePatch({ guestToken: 'a'.repeat(64), models, modelId: 'deepseek-v4.1-flash', effortId: 'future-effort' }).model.reasoningEffort, 'future-effort');
});

test('Qwen network-off uses a protected policy and excludes native network-capable tools', () => {
  const guestToken = 'a'.repeat(64), models = [{ id: 'fixture', name: 'Fixture' }];
  const config = qwenProfilePatch({ guestToken, models, modelId: 'fixture', projectTools: true, toolNetworkDisabled: true });
  assert.ok(config.tools.exclude.includes('run_shell_command'));
  assert.ok(config.tools.exclude.includes('web_fetch'));
  assert.ok(config.tools.exclude.includes('web_search'));
  assert.ok(!config.tools.exclude.includes('tool_call'));
  const files = qwenInstallPaths('/fake-home');
  const args = qwenSandboxArgs(files, '/private/run', { guestToken, projectTools: true, toolNetworkDisabled: true });
  assert.ok(args.includes('/private/run/offline-policy/.qwen/settings.json'));
  assert.match(args.at(-1), /--core-tools /);
  assert.match(args.at(-1), /--exclude-tools .*run_shell_command/);
  const resumed = qwenSandboxArgs(files, '/private/run', { guestToken, projectTools: true,
    sessionHome: '/private/session', toolNetworkDisabled: true });
  assert.ok(resumed.includes('/sandbox-broker/offline-policy'));
  assert.throws(() => qwenSandboxArgs(files, '/private/run', { guestToken, toolNetworkDisabled: 'yes' }), /POLICY_INVALID/);
  assert.throws(() => qwenProfilePatch({ guestToken, models, modelId: 'fixture', toolNetworkDisabled: 'yes' }), /POLICY_INVALID/);
});

test('Qwen approves only the trusted MCP tool bound to its current preparing call', () => {
  const job = { jobId: 'job', sessionId: 'session' };
  const start = { sessionUpdate: 'tool_call', toolCallId: 'call', status: 'pending', rawInput: {},
    _meta: { toolName: 'tool_call', provenance: 'builtin', phase: 'preparing' } };
  const updates = [{ jobId: job.jobId, update: start }];
  const permission = { sessionId: job.sessionId, toolCall: { toolCallId: 'call', kind: 'other', status: 'pending',
    _meta: { toolName: 'mcp__codex-project-tools__web_search' }, rawInput: { query: 'public research' } },
    options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] };
  const approved = new Set();
  assert.equal(qwenProjectToolPermission(permission, job, updates, approved), 'allow-once');
  assert.equal(qwenProjectToolPermission(permission, job, updates, approved), null, 'a decision is single-use');
  for (const invalid of [
    { ...permission, sessionId: 'other' },
    { ...permission, _meta: { unknown: true } },
    { ...permission, toolCall: { ...permission.toolCall, _meta: { toolName: 'mcp__foreign__web_search' } } },
    { ...permission, toolCall: { ...permission.toolCall, _meta: { ...permission.toolCall._meta, unknown: true } } },
    { ...permission, toolCall: { ...permission.toolCall, rawInput: { query: 'public', extra: true } } },
    { ...permission, toolCall: { ...permission.toolCall, rawInput: { query: 'x\ny' } } },
    { ...permission, toolCall: { ...permission.toolCall, _meta: { toolName: 'mcp__codex-project-tools__shell' },
      rawInput: { command: 'pwd', cwd: '/outside' } } },
  ]) assert.equal(qwenProjectToolPermission(invalid, job, updates, new Set()), null);
  assert.equal(qwenProjectToolPermission(permission, { ...job, jobId: 'other' }, updates, new Set()), null);
  assert.equal(qwenProjectToolPermission(permission, job, [...updates, updates[0]], new Set()), null);
  assert.equal(qwenProjectToolPermission(permission, job, [{ jobId: job.jobId, update: { ...start, status: 'completed' } }], new Set()), null);
  const shell = { ...permission, toolCall: { ...permission.toolCall,
    _meta: { toolName: 'mcp__codex-project-tools__shell' }, rawInput: { command: 'pwd' } } };
  assert.equal(qwenProjectToolPermission(shell, job, updates, new Set()), 'allow-once');
  const diagnostics = { ...permission, toolCall: { ...permission.toolCall,
    _meta: { toolName: 'mcp__codex-project-tools__host_diagnostics' }, rawInput: { operation: 'host-resource-summary' } } };
  assert.equal(qwenProjectToolPermission(diagnostics, job, updates, new Set()), 'allow-once');
  const remote = { ...permission, toolCall: { ...permission.toolCall,
    _meta: { toolName: 'mcp__context7_remote__resolve-library-id' },
    rawInput: { query: 'library docs' } } };
  assert.equal(qwenProjectToolPermission(remote, job, updates, new Set(), ['context7_remote']), 'allow-once');
  assert.equal(qwenProjectToolPermission(remote, job, updates, new Set(), ['parallel-search']), null);
  assert.equal(qwenProjectToolPermission(remote, job, updates, new Set()), null);
  const docs = { ...permission, toolCall: { ...permission.toolCall,
    _meta: { toolName: 'mcp__openai_developer_docs__search' },
    rawInput: { query: 'docs' } } };
  assert.equal(qwenProjectToolPermission(docs, job, updates, new Set(), ['openaiDeveloperDocs']), 'allow-once');
});



test('Qwen native permissions join the same live tool id, normalized input and current job', () => {
  const job = { jobId: 'job', sessionId: 'session' };
  const start = { sessionUpdate: 'tool_call', toolCallId: 'call', status: 'pending', kind: 'edit', rawInput: {},
    _meta: { toolName: 'write_file', provenance: 'builtin' } };
  const progress = { ...start, sessionUpdate: 'tool_call_update', status: 'in_progress', rawInput: { file_path: 'created.txt', content: 'value' } };
  const updates = [start, progress].map(update => ({ jobId: job.jobId, update: normalizeQwenNativeUpdate(update) }));
  const permission = { sessionId: job.sessionId, toolCall: { ...start, rawInput: progress.rawInput,
    _meta: { toolName: 'write_file' } } };
  const exact = qwenNativePermission(permission, job, updates);
  assert.equal(exact.toolCall.toolCallId, 'call'); assert.equal(exact.toolCall.name, 'Write');
  assert.equal(exact.toolCall.rawInput.file_path, '/workspace/created.txt');
  assert.equal(exact.toolCall._meta, undefined, 'vendor identity is validated before the strict host policy request');
  assert.equal(qwenNativePermission({ ...permission, _meta: { unknown: true } }, job, updates), null);
  assert.equal(qwenNativePermission({ ...permission, toolCall: { ...permission.toolCall,
    _meta: { toolName: 'write_file', unknown: true } } }, job, updates), null);
  assert.equal(qwenNativePermission({ ...permission, sessionId: 'other' }, job, updates), null);
  assert.equal(qwenNativePermission(permission, { ...job, jobId: 'other' }, updates), null);
  assert.equal(qwenNativePermission(permission, job, [...updates, { jobId: 'job', update: { ...progress, status: 'completed' } }]), null);
  assert.equal(qwenNativePermission(permission, job, [updates[1]]), null);
  const preparing = { jobId: job.jobId, update: normalizeQwenNativeUpdate({ ...start,
    _meta: { ...start._meta, phase: 'preparing' } }) };
  const boundPreparing = qwenNativePermission(permission, job, [preparing]);
  assert.deepEqual(boundPreparing.pendingUpdate.rawInput, exact.toolCall.rawInput);
  assert.equal(boundPreparing.pendingUpdate.status, 'pending');
  assert.equal(boundPreparing.pendingUpdate._meta.source, 'session/request_permission');
  const noArtifact = { ...permission, toolCall: { ...permission.toolCall,
    rawInput: { ...permission.toolCall.rawInput, record_as_artifact: false } } };
  assert.deepEqual(qwenNativePermission(noArtifact, job, [preparing]).toolCall.rawInput, exact.toolCall.rawInput);
  assert.deepEqual(normalizeQwenNativeUpdate({ ...progress,
    rawInput: noArtifact.toolCall.rawInput }).rawInput, exact.toolCall.rawInput);
  for (const value of [true, null, 'false', 0]) {
    const rawInput = { ...permission.toolCall.rawInput, record_as_artifact: value };
    assert.equal(qwenNativePermission({ ...permission, toolCall: { ...permission.toolCall, rawInput } }, job, [preparing]), null);
    assert.throws(() => normalizeQwenNativeUpdate({ ...progress, rawInput }), /INPUT_INVALID/);
  }
  assert.equal(qwenNativePermission(permission, job, [updates[0]]), null, 'missing preparing provenance cannot supply input');
  assert.equal(qwenNativePermission(permission, job, [preparing, preparing]), null, 'duplicate starts are not bound');
  assert.equal(qwenNativePermission({ ...permission, toolCall: { ...permission.toolCall, rawInput: {} } }, job, [preparing]), null);
  assert.equal(qwenNativePermission({ ...permission, toolCall: { ...permission.toolCall,
    _meta: { ...permission.toolCall._meta, provenance: 'mcp' } } }, job, [preparing]), null);
  assert.equal(qwenNativePermission({ ...permission, toolCall: { ...permission.toolCall,
    rawInput: { file_path: 'other.txt', content: 'changed' } } }, job, updates), null, 'existing full input cannot be replaced');
  assert.throws(() => normalizeQwenNativeUpdate({ ...start, _meta: { toolName: 'agent', provenance: 'builtin' } }), /UNSUPPORTED/);
  assert.throws(() => normalizeQwenNativeUpdate({ ...start, _meta: { toolName: 'write_file', provenance: 'mcp' } }), /UNSUPPORTED/);
});

test('Qwen native shell options preserve foreground workspace semantics in the canonical host request', () => {
  const job = { jobId: 'shell-job', sessionId: 'shell-session' };
  const start = { sessionUpdate: 'tool_call', toolCallId: 'shell', status: 'pending', rawInput: {},
    _meta: { toolName: 'run_shell_command', provenance: 'builtin', phase: 'preparing' } };
  const rawInput = { command: 'printf CHECK', is_background: false, directory: '/workspace',
    timeout: 120000, description: 'Check foreground execution' };
  const permission = { sessionId: job.sessionId, toolCall: { ...start, rawInput,
    _meta: { toolName: 'run_shell_command' } } };
  const updates = [{ jobId: job.jobId, update: normalizeQwenNativeUpdate(start) }];
  const exact = qwenNativePermission(permission, job, updates);
  assert.deepEqual(exact.toolCall.rawInput, { command: rawInput.command, description: rawInput.description,
    run_in_background: false, timeout: rawInput.timeout });
  assert.deepEqual(exact.pendingUpdate.rawInput, exact.toolCall.rawInput);
  assert.deepEqual(normalizeQwenNativeUpdate({ ...start, rawInput }).rawInput, exact.toolCall.rawInput);
  for (const patch of [{ is_background: true }, { is_background: null }, { is_background: 'false' },
    { is_background: 0 }, { directory: '/outside' }, { directory: '/workspace/subdir' },
    { directory: null }, { run_in_background: false }, { record_as_artifact: false }]) {
    const rawInput = { ...permission.toolCall.rawInput, ...patch };
    assert.equal(qwenNativePermission({ ...permission, toolCall: { ...permission.toolCall, rawInput } }, job, updates), null);
    assert.throws(() => normalizeQwenNativeUpdate({ ...start, rawInput }), /INPUT_INVALID/);
  }
});
