import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProjectToolsTransport } from '../../scripts/acp/project-tools-transport.mjs';

import {
  EGRESS_MODES, MAIN_ACP_TOOLS, PROJECT_MCP_TOOLS, ROUTE_TOOL_MATRIX, SUPPORT_STATES,
  TOOL_TRANSPORTS, effectiveTools, inventoryFor, supportSummary, verifyToolInventory,
} from './host-tool-inventory.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('child tool inventory follows the actual managed transport, not Main tools', async t => {
  class CaptureTransport {
    constructor() { this.sent = []; }
    send(frame) { this.sent.push(frame); }
    async reap() { return { status: 'CONFIRMED_EMPTY' }; }
  }
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'tool-inventory-'));
  let bound;
  t.after(async () => {
    if (bound) assert.equal((await bound.reap()).status, 'CONFIRMED_EMPTY');
    await rm(workspace, { recursive: true, force: true });
  });
  const options = { command: '/usr/bin/bwrap', args: ['--tmpfs', '/workspace', '--', '/bin/echo'],
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } };
  const empty = await createProjectToolsTransport(CaptureTransport, options);
  assert.notEqual(empty.projectToolsEnabled, true);
  assert.deepEqual(effectiveTools({ agentKind: 'codex-acp', projectToolsEnabled: empty.projectToolsEnabled }), []);

  const disabled = await createProjectToolsTransport(CaptureTransport, { ...options,
    args: ['--ro-bind', workspace, '/workspace', '--', '/bin/echo'] }, { enabled: false });
  assert.notEqual(disabled.projectToolsEnabled, true);
  assert.deepEqual(effectiveTools({ agentKind: 'codex-acp', projectToolsEnabled: disabled.projectToolsEnabled }), []);

  bound = await createProjectToolsTransport(CaptureTransport, { ...options,
    args: ['--ro-bind', workspace, '/workspace', '--', '/bin/echo'] });
  assert.equal(bound.projectToolsEnabled, true);
  bound.send({ method: 'session/new', params: { mcpServers: [] } });
  assert.deepEqual(bound.sent[0].params.mcpServers.map(server => server.name), ['codex-project-tools']);
  assert.deepEqual(effectiveTools({ agentKind: 'codex-acp', projectToolsEnabled: bound.projectToolsEnabled })
    .map(tool => tool.name), ['shell', 'web_search']);
  assert.equal(inventoryFor('codex-acp').tools.some(tool => tool.name.startsWith('acp_')), false);
  assert.deepEqual(effectiveTools({ agentKind: 'opencode', projectToolsEnabled: true, diagnosticsEndpoint: true })
    .map(tool => tool.name), ['shell', 'web_search', 'host_diagnostics']);
  assert.deepEqual(effectiveTools({ agentKind: 'codex-acp', projectToolsEnabled: true, diagnosticsEndpoint: true })
    .map(tool => tool.name), ['shell', 'web_search', 'host_diagnostics']);
});

test('every declared tool marker exists in the source it names', async () => {
  const result = await verifyToolInventory({ readFile, root: REPO_ROOT });
  assert.deepEqual(result.problems, []);
  assert.equal(result.ok, true);
  assert.equal(result.routes, ROUTE_TOOL_MATRIX.length);
  // Project tools, route wiring and lifecycle markers are checked separately.
  assert.ok(result.checked > 60);
});

test('a tool that is not in the source fails verification instead of being claimed', async () => {
  const fake = async (file) => (file.includes('project-tools.mjs') ? 'const x = 1;' : '');
  const result = await verifyToolInventory({ readFile: fake, matrix: [{
    agentKind: 'fake', transports: ['mcp-project'],
    tools: [{ name: 'shell', transport: 'mcp-project', support: 'declared',
      source: { file: 'scripts/acp/project-tools.mjs', marker: "'shell'" } }],
    cancellation: { support: 'declared' }, denial: { support: 'declared' }, cleanup: { support: 'declared' },
  }] });
  assert.equal(result.ok, false);
  assert.equal(result.problems[0].problem, "marker-missing:'shell'");
});

test('a missing route-specific wrapper marker is detected independently', async () => {
  const codex = ROUTE_TOOL_MATRIX.find(route => route.agentKind === 'codex-acp');
  const result = await verifyToolInventory({ root: REPO_ROOT, matrix: [codex],
    readFile: async (file, encoding) => file.endsWith('/host-codex-runtime.mjs')
      ? '' : readFile(file, encoding) });
  assert.equal(result.ok, false);
  assert.ok(result.problems.some(problem => problem.agentKind === 'codex-acp' &&
    problem.field === 'routeSource' && problem.problem === 'marker-missing'));
});

test('an unreadable source is a problem, not a pass', async () => {
  const result = await verifyToolInventory({
    readFile: async () => { const error = new Error('missing'); error.code = 'ENOENT'; throw error; },
    matrix: [{
      agentKind: 'fake', transports: ['mcp-project'],
      tools: [{ name: 'shell', transport: 'mcp-project', support: 'declared',
        source: { file: 'gone.mjs', marker: "'shell'" } }],
      cancellation: { support: 'declared' }, denial: { support: 'declared' }, cleanup: { support: 'declared' },
    }],
  });
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((problem) => problem.problem === 'unreadable:ENOENT'));
});

test('the Main ACP control list matches its injected dispatcher table exactly', async () => {
  const source = await readFile(path.join(REPO_ROOT, 'linux-features/acp-task-ui/host-agent-tools.js'), 'utf8');
  for (const name of MAIN_ACP_TOOLS) {
    assert.ok(source.includes(`["${name}"`), `${name} is not in TOOL_CASES`);
  }
  // The table has no tool the inventory omits.
  const declared = [...source.matchAll(/\["(acp_[a-z_]+)",/gu)].map((match) => match[1]);
  assert.deepEqual([...new Set(declared)].sort(), [...MAIN_ACP_TOOLS].sort());
});

test('MiMo and Vibe expose managed project tools for a selected diagnostics endpoint', async () => {
  const mimoRuntime = await readFile(path.join(REPO_ROOT, 'linux-features/acp-task-ui/host-mimo-runtime.mjs'), 'utf8');
  assert.match(mimoRuntime, /createProjectToolsTransport/u);
  // The runtime no longer builds a transport of its own: the shared factory
  // owns the managed route and its plain fallback, so a project-free session
  // keeps its granted services instead of losing them.
  const projectToolsTransport = await readFile(path.join(REPO_ROOT, 'scripts/acp/project-tools-transport.mjs'), 'utf8');
  assert.match(projectToolsTransport, /new Transport\(options\)/u);
  const mimo = inventoryFor('mimo');
  assert.equal(mimo.transports.includes('mcp-project'), true);
  assert.deepEqual(effectiveTools({ agentKind: 'mimo', projectToolsEnabled: true, diagnosticsEndpoint: true })
    .map(tool => tool.name), ['shell', 'web_search', 'host_diagnostics']);
  assert.equal(mimo.native.support, 'unverified');
  assert.deepEqual(effectiveTools({ agentKind: 'vibe', projectToolsEnabled: true, diagnosticsEndpoint: true })
    .map(tool => tool.name), ['shell', 'web_search', 'host_diagnostics']);
  assert.deepEqual(effectiveTools({ agentKind: 'vibe', projectToolsEnabled: true }).map(tool => tool.name), ['shell', 'web_search']);
});

test('Vibe inventory describes its managed project tools without claiming live verification', async () => {
  const vibe = inventoryFor('vibe');
  assert.equal(vibe.egress.mode, 'proxied-host');
  assert.match(vibe.egress.note, /live route is unverified/u);
  assert.equal(vibe.cancellation.support, 'declared');
  assert.equal(vibe.cleanup.support, 'declared');
  assert.equal(vibe.denial.support, 'declared');
  assert.equal(vibe.native.support, 'unverified');
  assert.deepEqual(vibe.tools.filter(tool => tool.support !== 'unsupported').map(tool => tool.name),
    ['shell', 'web_search', 'host_diagnostics', 'memory_search', 'memory_read']);
  const route = ROUTE_TOOL_MATRIX.find(entry => entry.agentKind === 'vibe');
  const missingBridge = await verifyToolInventory({ root: REPO_ROOT, matrix: [route],
    readFile: async (file, encoding) => file.endsWith('/host-vibe-runtime.mjs')
      ? '' : readFile(file, encoding) });
  assert.equal(missingBridge.ok, false);
  assert.ok(missingBridge.problems.some(problem => problem.field === 'clientSource'));
});

test('Main ACP controls are not advertised as child-session tools', () => {
  for (const kind of ['codex-acp', 'claude-code', 'deepseek', 'grok-build', 'agy', 'muse', 'opencode', 'pi', 'qwen-code',
    'mcode', 'mimo', 'cursor', 'vibe']) {
    const route = inventoryFor(kind);
    assert.deepEqual(route.transports, ['mcp-project'], kind);
    assert.equal(route.tools.some((tool) => MAIN_ACP_TOOLS.includes(tool.name)), false, kind);
  }
  assert.deepEqual(inventoryFor('mimo').transports, ['mcp-project']);
  assert.deepEqual(inventoryFor('vibe').transports, ['mcp-project']);
});

test('host diagnostics requires the wired route and an actual enabled endpoint', () => {
  const without = effectiveTools({ agentKind: 'codex-acp', projectToolsEnabled: true });
  const withEndpoint = effectiveTools({ agentKind: 'codex-acp', projectToolsEnabled: true, diagnosticsEndpoint: true });
  assert.equal(without.some((tool) => tool.name === 'host_diagnostics'), false);
  assert.equal(withEndpoint.some((tool) => tool.name === 'host_diagnostics'), true);
  assert.deepEqual(effectiveTools({ agentKind: 'codex-acp', diagnosticsEndpoint: true }), []);
  assert.deepEqual(without.map((tool) => tool.name).sort(), ['shell', 'web_search']);
  assert.equal(effectiveTools({ agentKind: 'claude-code', projectToolsEnabled: true, diagnosticsEndpoint: true })
    .some((tool) => tool.name === 'host_diagnostics'), true);
  assert.equal(effectiveTools({ agentKind: 'claude-code', projectToolsEnabled: true })
    .some((tool) => tool.name === 'host_diagnostics'), false);
  assert.equal(effectiveTools({ agentKind: 'deepseek', projectToolsEnabled: true, diagnosticsEndpoint: true })
    .some((tool) => tool.name === 'host_diagnostics'), true);
  assert.equal(effectiveTools({ agentKind: 'deepseek', projectToolsEnabled: true })
    .some((tool) => tool.name === 'host_diagnostics'), false);
  for (const agentKind of ['agy', 'grok-build']) {
    assert.equal(effectiveTools({ agentKind, projectToolsEnabled: true, diagnosticsEndpoint: true })
      .some((tool) => tool.name === 'host_diagnostics'), true);
    assert.equal(effectiveTools({ agentKind, projectToolsEnabled: true })
      .some((tool) => tool.name === 'host_diagnostics'), false);
  }
  assert.deepEqual(effectiveTools({ agentKind: 'vibe', projectToolsEnabled: true, diagnosticsEndpoint: true })
    .map(tool => tool.name), ['shell', 'web_search', 'host_diagnostics']);
  assert.deepEqual(effectiveTools({ agentKind: 'vibe', projectToolsEnabled: true }).map(tool => tool.name), ['shell', 'web_search']);
  assert.equal(effectiveTools({ agentKind: 'pi', projectToolsEnabled: true, diagnosticsEndpoint: true })
    .some((tool) => tool.name === 'host_diagnostics'), true);
  assert.deepEqual(effectiveTools({ agentKind: 'muse' }), []);
  assert.deepEqual(effectiveTools({ agentKind: 'muse', projectToolsEnabled: true }).map((tool) => tool.name), ['shell', 'web_search']);
  assert.equal(effectiveTools({ agentKind: 'muse', projectToolsEnabled: true, diagnosticsEndpoint: true })
    .some((tool) => tool.name === 'host_diagnostics'), true);
  assert.equal(inventoryFor('muse').tools.find(tool => tool.name === 'host_diagnostics').support, 'declared');
});

test('a native toolset that cannot be enumerated stays unverified with a reason', () => {
  const summary = supportSummary();
  const vibe = summary.find((entry) => entry.agentKind === 'vibe');
  assert.equal(vibe.native, 'unverified');
  assert.match(vibe.nativeReason, /not been verified/u);
  for (const entry of summary) {
    assert.ok(SUPPORT_STATES.includes(entry.native), entry.agentKind);
    assert.ok(TOOL_TRANSPORTS.includes(entry.transports[0]), entry.agentKind);
    assert.ok(EGRESS_MODES.includes(entry.egress), entry.agentKind);
  }
  // Every route keeps its conditional tools visible in the matrix.
  for (const entry of summary) {
    const expected = ['codex-acp', 'claude-code', 'deepseek', 'pi', 'vibe', 'mcode', 'qwen-code', 'muse', 'opencode', 'mimo', 'agy', 'grok-build'].includes(entry.agentKind)
      ? ['shell', 'web_search', 'host_diagnostics', 'memory_search', 'memory_read']
      : ['shell', 'web_search', 'memory_search', 'memory_read'];
    assert.deepEqual(entry.conditional, expected,
      entry.agentKind);
    assert.deepEqual(entry.unsupported, ['mimo', 'codex-acp', 'claude-code', 'deepseek', 'pi', 'vibe', 'mcode', 'qwen-code', 'muse', 'opencode', 'agy', 'grok-build'].includes(entry.agentKind)
      ? [] : ['host_diagnostics'], entry.agentKind);
    assert.equal(entry.toolCount, expected.length, entry.agentKind);
  }
});

test('the project tool list is exactly what the sandbox server advertises', async () => {
  const inventory = inventoryFor('codex-acp');
  for (const name of PROJECT_MCP_TOOLS) {
    const tool = inventory.tools.find((entry) => entry.name === name);
    const source = await readFile(path.join(REPO_ROOT, tool.source.file), 'utf8');
    assert.ok(source.includes(tool.source.marker), `${name} is not advertised`);
  }
});

test('the bounded memory tools need a granted memory route before they are effective', () => {
  assert.deepEqual(PROJECT_MCP_TOOLS.includes('memory_search'), true);
  assert.deepEqual(PROJECT_MCP_TOOLS.includes('memory_read'), true);
  // Without a memory grant the route carries the project tools only.
  assert.deepEqual(effectiveTools({ agentKind: 'codex-acp', projectToolsEnabled: true })
    .map((tool) => tool.name), ['shell', 'web_search']);
  assert.deepEqual(effectiveTools({ agentKind: 'codex-acp', projectToolsEnabled: true, memoryGrant: true })
    .map((tool) => tool.name), ['shell', 'web_search', 'memory_search', 'memory_read']);
  assert.deepEqual(effectiveTools({ agentKind: 'codex-acp', memoryGrant: true }), []);
});

test('an unknown harness has no inventory rather than a default one', () => {
  assert.equal(inventoryFor('not-a-harness'), null);
  assert.equal(effectiveTools({ agentKind: 'not-a-harness' }), null);
});
