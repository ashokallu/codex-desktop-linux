import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { museProjectMcpConfig, museProjectToolAllowed } from './project-tools-policy.mjs';
test('Muse accepts only the exact host-owned MCP definition and private launch nonce', () => {
  const env = { ACP_PROJECT_TOOLS_ENABLED: '1', ACP_PROJECT_TOOLS_TOKEN: 'a'.repeat(64) };
  const server = { name: 'codex-project-tools', command: '/opt/acp-project-tools/client', args: [],
    env: [{ name: 'ACP_PROJECT_TOOLS_TOKEN', value: env.ACP_PROJECT_TOOLS_TOKEN }] };
  assert.equal(museProjectMcpConfig([], env), null);
  assert.equal(museProjectMcpConfig([server], env)['codex-project-tools'].transport, 'stdio');
  for (const value of [[{ ...server, name: 'rogue' }], [server, server], [{ ...server, command: '/bin/bash' }],
    [{ ...server, args: ['-e', 'code'] }], [{ ...server, extra: true }], [{ ...server, env: [] }]])
    assert.throws(() => museProjectMcpConfig(value, env), /UNTRUSTED/);
  assert.throws(() => museProjectMcpConfig([server], {}), /UNTRUSTED/);
});
test('Muse accepts only Desktop-bound trusted-host MCP clients', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'muse-host-mcp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const client = path.join(root, 'host-owner-mcp-client.mjs');
  const copy = path.join(root, 'client');
  writeFileSync(client, 'fixture-client');
  writeFileSync(copy, 'fixture-client');
  const node = '/usr/bin/node';
  const config = (name, file) => ({ name, command: node, args: [file], env: [
    { name: 'ACP_OWNER_MCP_SOCKET', value: path.join(root, 'socket') },
    { name: 'ACP_OWNER_MCP_TOKEN', value: 'a'.repeat(64) },
  ] });
  const servers = [config('codex-project-tools', client), config('fixture', copy)];
  const selected = museProjectMcpConfig(servers, {}, { node, client });
  assert.deepEqual(Object.keys(selected), ['codex-project-tools', 'fixture']);
  assert.equal(selected.fixture.args[0], copy);
  const staged = path.join(root, 'staged'), alias = path.join(root, 'temp-alias');
  mkdirSync(staged);
  writeFileSync(path.join(staged, 'client'), 'fixture-client');
  symlinkSync(staged, alias);
  const viaAlias = museProjectMcpConfig([servers[0], config('fixture', path.join(alias, 'client'))], {}, { node, client });
  assert.equal(viaAlias.fixture.args[0], path.join(staged, 'client'));
  for (const invalid of [
    [servers[1]],
    [servers[0], { ...servers[1], command: '/bin/sh' }],
    [servers[0], { ...servers[1], args: ['/etc/passwd'] }],
    [servers[0], { ...servers[1], name: 'codex-project-tools' }],
    [servers[0], { ...servers[1], env: [] }],
  ]) assert.throws(() => museProjectMcpConfig(invalid, {}, { node, client }), /UNTRUSTED/);
  assert.throws(() => museProjectMcpConfig(servers, {}), /UNTRUSTED/);
  writeFileSync(copy, 'other-client');
  assert.throws(() => museProjectMcpConfig(servers, {}, { node, client }), /UNTRUSTED/);
});
test('Muse host tools do not approve native shell, unknown tools or escalated approvals', () => {
  const request = { toolName: 'mcp__codex-project-tools__shell', protectedWrite: false, judgeEscalated: false,
    subject: { kind: 'tool', workspaceRoot: '/workspace' } };
  assert.equal(museProjectToolAllowed(request, true), true);
  for (const change of [{ toolName: 'shell' }, { toolName: 'mcp__other__shell' }, { protectedWrite: true },
    { judgeEscalated: true }, { subagentOrigin: {} }, { subject: { kind: 'shell' } },
    { subject: { kind: 'tool', path: '/outside' } }, { subject: { kind: 'tool', workspaceRoot: '/outside' } }])
    assert.equal(museProjectToolAllowed({ ...request, ...change }, true), false);
  assert.equal(museProjectToolAllowed(request, false), false);
  const diagnostics = { ...request, toolName: 'mcp__codex-project-tools__host_diagnostics' };
  assert.equal(museProjectToolAllowed(diagnostics, true, {}), false);
  assert.equal(museProjectToolAllowed(diagnostics, true, { ACP_PROJECT_DIAGNOSTICS_ENABLED: '1' }), true);
});
test('Muse admits the bounded memory tools only when the host granted that route', () => {
  const request = { toolName: 'mcp__codex-project-tools__memory_search', protectedWrite: false, judgeEscalated: false,
    subject: { kind: 'tool', workspaceRoot: '/workspace' } };
  assert.equal(museProjectToolAllowed(request, true), false, 'the memory route must be granted by the host');
  assert.equal(museProjectToolAllowed(request, true, { ACP_PROJECT_MEMORY_TOOLS: '' }), false);
  assert.equal(museProjectToolAllowed(request, true, { ACP_PROJECT_MEMORY_TOOLS: 'memory_read' }), false);
  assert.equal(museProjectToolAllowed(request, true, { ACP_PROJECT_MEMORY_TOOLS: 'memory_search,memory_read' }), true);
  const read = { ...request, toolName: 'mcp__codex-project-tools__memory_read' };
  assert.equal(museProjectToolAllowed(read, true, { ACP_PROJECT_MEMORY_TOOLS: 'memory_search,memory_read' }), true);
  // The memory grant never withdraws a project tool the route already offers.
  assert.equal(museProjectToolAllowed({ ...request, toolName: 'mcp__codex-project-tools__shell' }, true,
    { ACP_PROJECT_MEMORY_TOOLS: 'memory_search,memory_read' }), true);
});
