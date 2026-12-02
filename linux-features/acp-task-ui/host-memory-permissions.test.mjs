import test from 'node:test';
import assert from 'node:assert/strict';
import { validAcpMemoryToolArgs } from './host-memory-access.mjs';
import { agyProjectToolPermissionDecision } from './host-agy-adapter.mjs';
import { qwenProjectToolPermission } from './host-qwen-native.mjs';
import { vibeProjectToolPermission } from './host-vibe-adapter.mjs';
import { projectToolPermission as codexProjectToolPermission } from './host-codex-adapter.mjs';
import { isManagedClaudeProjectTool, claudeProjectToolPermission } from './host-claude-adapter.mjs';

test('memory arguments are bounded and reject extra fields', () => {
  assert.equal(validAcpMemoryToolArgs('memory_search', { query: 'topic', limit: 8 }), true);
  assert.equal(validAcpMemoryToolArgs('memory_search', { query: 'topic', limit: 9 }), false);
  assert.equal(validAcpMemoryToolArgs('memory_search', { query: ' ', limit: 1 }), false);
  assert.equal(validAcpMemoryToolArgs('memory_read', { file: 'MEMORY.md', start_line: 1, max_lines: 20 }), true);
  assert.equal(validAcpMemoryToolArgs('memory_read', { file: 'MEMORY.md', max_lines: 101 }), false);
  assert.equal(validAcpMemoryToolArgs('memory_read', { file: 'MEMORY.md', unexpected: true }), false);
  assert.equal(validAcpMemoryToolArgs('other', { file: 'MEMORY.md' }), false);
});

test('AGY permits only a well-formed managed memory request', () => {
  const args = { query: 'topic', limit: 2 };
  const permission = { toolCall: { kind: 'other', title: 'codex-project-tools_memory_search',
    _meta: { is_mcp_tool_call: true, mcp: { server: 'codex-project-tools', tool: 'memory_search' } },
    rawInput: { ...args, arguments: args } }, options: [{ kind: 'allow_once', optionId: 'once' }] };
  assert.equal(agyProjectToolPermissionDecision(permission), 'once');
  assert.equal(agyProjectToolPermissionDecision({ ...permission, toolCall: { ...permission.toolCall,
    _meta: { ...permission.toolCall._meta, mcp: { server: 'other', tool: 'memory_search' } } } }), null);
  assert.equal(agyProjectToolPermissionDecision({ ...permission, toolCall: { ...permission.toolCall,
    rawInput: { ...args, arguments: { ...args, limit: 9 } } } }), null);
});

test('Qwen memory approval is bound to one pending event and cannot replay', () => {
  const job = { sessionId: 'session', jobId: 'job' };
  const permission = { sessionId: job.sessionId, toolCall: { toolCallId: 'call', status: 'pending', kind: 'other',
    _meta: { toolName: 'mcp__codex-project-tools__memory_read' }, rawInput: { file: 'MEMORY.md' } },
    options: [{ kind: 'allow_once', optionId: 'once' }] };
  const updates = [{ jobId: job.jobId, update: { toolCallId: 'call', sessionUpdate: 'tool_call', status: 'pending',
    _meta: { toolName: 'tool_call', provenance: 'builtin', phase: 'preparing' }, rawInput: {} } }];
  const approved = new Set();
  assert.equal(qwenProjectToolPermission(permission, job, updates, approved), 'once');
  assert.equal(qwenProjectToolPermission(permission, job, updates, approved), null);
  assert.equal(qwenProjectToolPermission({ ...permission, toolCall: { ...permission.toolCall,
    rawInput: { file: 'MEMORY.md', max_lines: 101 } } }, job, updates, new Set()), null);
  assert.equal(qwenProjectToolPermission(permission, { ...job, sessionId: 'different' }, updates, new Set()), null);
});

test('Vibe memory approval requires the managed tool and current pending job', () => {
  const job = { sessionId: 'session', jobId: 'job', stopIntent: 'NONE' };
  const permission = { sessionId: job.sessionId, toolCall: { toolCallId: 'call' },
    options: [{ kind: 'allow_once', optionId: 'once' }] };
  const update = { toolCallId: 'call', kind: 'other', status: 'pending',
    _meta: { tool_name: 'codex-project-tools_memory_search', effect_kind: 'tool' }, rawInput: { query: 'topic' } };
  const updates = [{ jobId: job.jobId, update }], approved = new Set();
  const request = { permission, job, updates, approved, allowResearch: true };
  assert.equal(vibeProjectToolPermission(request), 'once');
  assert.equal(vibeProjectToolPermission(request), null);
  assert.equal(vibeProjectToolPermission({ ...request, approved: new Set(), allowResearch: false }), null);
  assert.equal(vibeProjectToolPermission({ ...request, approved: new Set(), updates: [{ jobId: job.jobId,
    update: { ...update, rawInput: { query: 'topic', limit: 9 } } }] }), null);
  assert.equal(vibeProjectToolPermission({ ...request, approved: new Set(), job: { ...job, stopIntent: 'STOP' } }), null);
});

test('Codex memory approval is tied to the current tool event and valid arguments', () => {
  const job = { sessionId: 'session', jobId: 'job', stopIntent: 'NONE' };
  const permission = { sessionId: job.sessionId, _meta: { is_mcp_tool_approval: true },
    toolCall: { toolCallId: 'call', kind: 'execute' }, options: [{ kind: 'allow_once', optionId: 'once' }] };
  const update = { toolCallId: 'call', kind: 'execute', status: 'in_progress', _meta: { is_mcp_tool_call: true },
    rawInput: { server: 'codex-project-tools', tool: 'memory_read', arguments: { file: 'MEMORY.md' } } };
  const updates = [{ jobId: job.jobId, update }], approved = new Set();
  assert.equal(codexProjectToolPermission(permission, job, updates, approved, false), 'once');
  assert.equal(codexProjectToolPermission(permission, job, updates, approved, false), null);
  assert.equal(codexProjectToolPermission(permission, job, [{ jobId: job.jobId, update: { ...update,
    rawInput: { ...update.rawInput, arguments: { file: 'MEMORY.md', max_lines: 101 } } } }], new Set(), false), null);
  assert.equal(codexProjectToolPermission(permission, job, [{ jobId: job.jobId, update: { ...update,
    rawInput: { ...update.rawInput, server: 'other' } } }], new Set(), false), null);
});

test('Claude only recognizes memory tools on its enabled managed transport', () => {
  for (const toolName of ['mcp__codex-project-tools__memory_search', 'mcp__codex-project-tools__memory_read']) {
    assert.equal(isManagedClaudeProjectTool({ enabled: true, server: 'codex-project-tools', toolName }), true);
    assert.equal(isManagedClaudeProjectTool({ enabled: false, server: 'codex-project-tools', toolName }), false);
    assert.equal(isManagedClaudeProjectTool({ enabled: true, server: 'other', toolName }), false);
  }
  assert.equal(isManagedClaudeProjectTool({ enabled: true, server: 'codex-project-tools',
    toolName: 'mcp__codex-project-tools__host_diagnostics' }), false);
});

test('every agent gate admits the browser tool only while the owner grant is on', () => {
  // AGY
  const agyArgs = { op: 'open', html: '<p>granted</p>' };
  const agyPermission = { toolCall: { kind: 'other', title: 'codex-project-tools_browser',
    _meta: { is_mcp_tool_call: true, mcp: { server: 'codex-project-tools', tool: 'browser' } },
    rawInput: { ...agyArgs, arguments: agyArgs } }, options: [{ kind: 'allow_once', optionId: 'once' }] };
  assert.equal(agyProjectToolPermissionDecision(agyPermission), null);
  assert.equal(agyProjectToolPermissionDecision(agyPermission, { browser: true }), 'once');
  assert.equal(agyProjectToolPermissionDecision({ ...agyPermission, toolCall: { ...agyPermission.toolCall,
    rawInput: { ...agyArgs, arguments: { ...agyArgs, op: 'evaluate' } } } }, { browser: true }), null);
  assert.equal(agyProjectToolPermissionDecision({ ...agyPermission, toolCall: { ...agyPermission.toolCall,
    rawInput: { op: 'open', html: 'x'.repeat(256 * 1024 + 1), arguments: { op: 'open', html: 'x'.repeat(256 * 1024 + 1) } } } },
  { browser: true }), null);

  // Qwen
  const job = { sessionId: 'session', jobId: 'job' };
  const qwenPermission = { sessionId: job.sessionId, toolCall: { toolCallId: 'call', status: 'pending', kind: 'other',
    _meta: { toolName: 'mcp__codex-project-tools__browser' }, rawInput: { op: 'text' } },
  options: [{ kind: 'allow_once', optionId: 'once' }] };
  const qwenUpdates = [{ jobId: job.jobId, update: { toolCallId: 'call', sessionUpdate: 'tool_call', status: 'pending',
    _meta: { toolName: 'tool_call', provenance: 'builtin', phase: 'preparing' }, rawInput: {} } }];
  assert.equal(qwenProjectToolPermission(qwenPermission, job, qwenUpdates, new Set()), null);
  assert.equal(qwenProjectToolPermission(qwenPermission, job, qwenUpdates, new Set(), null, true), 'once');

  // Codex
  const codexJob = { sessionId: 'session', jobId: 'job', stopIntent: 'NONE' };
  const codexPermission = { sessionId: codexJob.sessionId, _meta: { is_mcp_tool_approval: true },
    toolCall: { toolCallId: 'call', kind: 'execute' }, options: [{ kind: 'allow_once', optionId: 'once' }] };
  const codexUpdate = { toolCallId: 'call', kind: 'execute', status: 'in_progress', _meta: { is_mcp_tool_call: true },
    rawInput: { server: 'codex-project-tools', tool: 'browser', arguments: { op: 'text' } } };
  const codexUpdates = [{ jobId: codexJob.jobId, update: codexUpdate }];
  assert.equal(codexProjectToolPermission(codexPermission, codexJob, codexUpdates, new Set(), false), null);
  assert.equal(codexProjectToolPermission(codexPermission, codexJob, codexUpdates, new Set(), false, null, true), 'once');

  // Claude
  assert.equal(isManagedClaudeProjectTool({ enabled: true, server: 'codex-project-tools',
    toolName: 'mcp__codex-project-tools__browser' }), false);
  assert.equal(isManagedClaudeProjectTool({ enabled: true, browser: true, server: 'codex-project-tools',
    toolName: 'mcp__codex-project-tools__browser' }), true);

  // Vibe
  const vibeJob = { sessionId: 'session', jobId: 'job', stopIntent: 'NONE' };
  const vibePermission = { sessionId: vibeJob.sessionId, toolCall: { toolCallId: 'call' },
    options: [{ kind: 'allow_once', optionId: 'once' }] };
  const vibeUpdate = { toolCallId: 'call', kind: 'other', status: 'pending',
    _meta: { tool_name: 'codex-project-tools_browser', effect_kind: 'tool' }, rawInput: { op: 'text' } };
  const vibeRequest = { permission: vibePermission, job: vibeJob,
    updates: [{ jobId: vibeJob.jobId, update: vibeUpdate }], approved: new Set() };
  assert.equal(vibeProjectToolPermission(vibeRequest), null);
  assert.equal(vibeProjectToolPermission({ ...vibeRequest, allowBrowser: true }), 'once');
});

test('Claude permits a managed memory call only when its arguments verify', () => {
  const transport = { projectToolsEnabled: true, projectToolsDiagnosticsEnabled: false };
  const call = (toolName, rawInput) => ({ toolCall: { kind: 'other', title: toolName,
    _meta: { claudeCode: { mcpServer: { name: 'codex-project-tools' }, toolName } },
    ...(rawInput === undefined ? {} : { rawInput }) },
  options: [{ kind: 'allow_once', optionId: 'once' }] });

  assert.equal(claudeProjectToolPermission(call('mcp__codex-project-tools__memory_search',
    { query: 'topic', limit: 2 }), transport), 'once');
  assert.equal(claudeProjectToolPermission(call('mcp__codex-project-tools__memory_read',
    { file: 'MEMORY.md', start_line: 1, max_lines: 20 }), transport), 'once');
  // The MCP bridge wraps the tool arguments; the direct form is the argument
  // object itself.
  assert.equal(claudeProjectToolPermission(call('mcp__codex-project-tools__memory_search',
    { server: 'codex-project-tools', tool: 'memory_search', arguments: { query: 'topic' } }), transport), 'once');

  // An absent, malformed or out-of-range argument set is refused at the gate.
  assert.equal(claudeProjectToolPermission(call('mcp__codex-project-tools__memory_search'), transport), null);
  assert.equal(claudeProjectToolPermission(call('mcp__codex-project-tools__memory_search', null), transport), null);
  assert.equal(claudeProjectToolPermission(call('mcp__codex-project-tools__memory_search',
    { query: 'topic', limit: 9 }), transport), null);
  assert.equal(claudeProjectToolPermission(call('mcp__codex-project-tools__memory_search',
    { query: 'topic', unexpected: true }), transport), null);
  assert.equal(claudeProjectToolPermission(call('mcp__codex-project-tools__memory_read',
    { file: 'MEMORY.md', max_lines: 101 }), transport), null);
  assert.equal(claudeProjectToolPermission(call('mcp__codex-project-tools__memory_search',
    { server: 'codex-project-tools', tool: 'memory_search' }), transport), null);

  // A managed tool that is not a memory tool keeps its existing decision, and
  // a disabled transport admits no managed tool at all.
  assert.equal(claudeProjectToolPermission(call('mcp__codex-project-tools__shell',
    { command: 'ls' }), transport), 'once');
  assert.equal(claudeProjectToolPermission(call('mcp__codex-project-tools__memory_search',
    { query: 'topic' }), { projectToolsEnabled: false }), null);
  // An owner MCP server is not a managed tool, so its arguments are not
  // checked against the memory contract.
  assert.equal(claudeProjectToolPermission({ toolCall: { kind: 'other',
    _meta: { claudeCode: { mcpServer: { name: 'context7_remote' },
      toolName: 'mcp__context7_remote__resolve-library-id' } } },
  options: [{ kind: 'allow_once', optionId: 'once' }] }, transport, ['context7_remote']), 'once');
});
