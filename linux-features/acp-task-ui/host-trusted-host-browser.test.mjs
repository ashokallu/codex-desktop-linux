// The owner's sharedBrowser grant is a per-selection capability. These tests use
// the real selection factory and the real attach entry. Scratch lives on disk,
// because the project socket path must fit the Unix limit and /tmp is tmpfs.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { inspectProjectToolDependencies } from '../../scripts/acp/project-tools.mjs';
import { createTrustedHostSelection, trustedHostBrowserAccess } from './host-trusted-host-access.mjs';
import { attachTrustedHostMcp } from './host-trusted-host-mcp.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const CACHE = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'codex-desktop-dev', 'pt');
const AGENT = Object.freeze({ kind: 'test-agent', modelId: 'trusted-model', effortId: 'high' });
const ROUTE = Object.freeze({ routeId: 'test-agent-trusted-host', kind: 'test-agent',
  accessModes: ['trusted-full-host'], launchReady: true, runtimeDigest: 'a'.repeat(64) });

// A peer that records the frames the host sends, so the test can read the
// MCP server configuration the host handed to the agent.
class FixtureTransport {
  constructor() { this.frames = []; this.reaped = false; }
  send(frame) { this.frames.push(frame); }
  onMessage(handler) { this.messageHandler = handler; }
  onClose(handler) { this.closeHandler = handler; }
  close() { this.closeHandler?.({}); }
  async reap() { this.reaped = true; return { status: 'CONFIRMED_EMPTY' }; }
}

function selectionFor(sharedBrowser) {
  return createTrustedHostSelection({
    currentGrant: () => ({ active: true, taskId: 'browser-task', turnId: 'browser-turn', ownerEpoch: 1, agentConfigs: [AGENT] }),
    route: ROUTE, agentConfig: AGENT, osUid: process.getuid(), bootId: 'boot-browser-test',
    ...(sharedBrowser === undefined ? {} : { sharedBrowser }),
  });
}

test('only a granted, unrevoked selection yields browser access, and the grant is off by default', () => {
  const granted = selectionFor(true);
  assert.equal(granted.ok, true, granted.reason);
  const access = trustedHostBrowserAccess(granted.selection);
  assert.equal(access.sharedBrowser, true);
  assert.doesNotThrow(() => access.assertCurrent());
  assert.equal(trustedHostBrowserAccess(selectionFor().selection), null);
  assert.equal(selectionFor('yes').ok, false);
  assert.equal(trustedHostBrowserAccess({ snapshot: () => ({ sharedBrowser: true, revokedAt: null }) }), null,
    'a forged handle that the factory never created yields nothing');
  granted.selection.revoke('owner-revoked');
  assert.equal(trustedHostBrowserAccess(granted.selection), null, 'a revoked grant yields nothing');
  assert.throws(() => access.assertCurrent(), /revoked/, 'the browser check refuses after revocation');
});

test('the attach entry forwards browser access and refuses a forged value before any shell starts',
  { timeout: 60_000 }, async (t) => {
    await fs.mkdir(CACHE, { recursive: true, mode: 0o700 });
    const root = await fs.mkdtemp(path.join(CACHE, 'a-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const workspace = path.join(root, 'w');
    await fs.mkdir(workspace);
    const pair = createInMemoryTransportPair();
    pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY' });
    t.after(() => pair.agent?.close?.());
    await assert.rejects(attachTrustedHostMcp(pair.client, {
      featureDir, coreDir, workspaceClaim: { root: workspace, targetMode: 'read-only' },
      childId: 'browser-refusal-fixture', route: 'codex-acp',
      env: { HOME: root, XDG_CONFIG_HOME: path.join(root, 'config') },
      browserAccess: { sharedBrowser: 'yes' },
    }), /ACP_BROWSER_ACCESS_INVALID/);
  });

test('the trusted-host route opens a local site from the assigned target',
  { timeout: 180_000 }, async (t) => {
    await fs.mkdir(CACHE, { recursive: true, mode: 0o700 });
    const root = await fs.mkdtemp(path.join(CACHE, 'b-'));
    const workspace = path.join(root, 'workspace');
    await fs.mkdir(path.join(workspace, 'app'), { recursive: true });
    await fs.writeFile(path.join(workspace, 'app', 'index.html'),
      '<!doctype html><html><head><title>Trusted site</title></head><body><h1 id="heading">waiting</h1>' +
      '<script src="app.js"></script></body></html>');
    await fs.writeFile(path.join(workspace, 'app', 'app.js'),
      'document.getElementById("heading").textContent = "loaded by the workspace script";');
    const pair = createInMemoryTransportPair();
    pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY' });
    const inner = new FixtureTransport();
    let transport, project;
    t.after(async () => {
      await project?.close().catch(() => {});
      if (transport && !inner.reaped) await transport.reap().catch(() => {});
      await fs.rm(root, { recursive: true, force: true });
    });
    transport = await attachTrustedHostMcp(inner, {
      featureDir, coreDir, workspaceClaim: { root: workspace, targetMode: 'read-only' },
      childId: 'trusted-site-fixture', route: 'codex-acp',
      env: { HOME: root, XDG_CONFIG_HOME: path.join(root, 'config') },
      browserAccess: { sharedBrowser: true, assertCurrent: () => {} },
    });
    transport.send({ id: 1, method: 'session/new', params: { mcpServers: [],
      _meta: { claudeCode: { options: {} } } } });
    const configs = inner.frames[0].params.mcpServers;
    // The project-tool lease is held for a prompt, so the host sends one
    // before the agent may use a project tool.
    transport.send({ id: 2, method: 'session/prompt', params: { sessionId: 'trusted-site-session' } });
    const deps = await inspectProjectToolDependencies();
    const { Client } = deps.require('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = deps.require('@modelcontextprotocol/sdk/client/stdio.js');
    project = new Client({ name: 'trusted-site-fixture', version: '1' });
    await project.connect(new StdioClientTransport({ command: configs[0].command, args: configs[0].args,
      env: { PATH: '/usr/bin:/bin', ...Object.fromEntries(configs[0].env.map(entry => [entry.name, entry.value])) } }));
    const opened = await project.callTool({ name: 'browser', arguments: { op: 'open', site: 'app/index.html' } });
    assert.equal(opened.isError, undefined, JSON.stringify(opened.content));
    assert.equal(JSON.parse(opened.content[0].text).site, 'app/index.html');
    const text = await project.callTool({ name: 'browser', arguments: { op: 'text' } });
    assert.match(JSON.parse(text.content[0].text).text, /loaded by the workspace script/);
  });

test('the trusted-host route opens a running development server from the assigned target',
  { timeout: 180_000 }, async (t) => {
    await fs.mkdir(CACHE, { recursive: true, mode: 0o700 });
    const root = await fs.mkdtemp(path.join(CACHE, 'b-'));
    const workspace = path.join(root, 'workspace');
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(path.join(workspace, 'server.js'),
      'require("http").createServer((request, response) => {\n' +
      '  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });\n' +
      '  response.end("<!doctype html><h1 id=\\"heading\\">served by the target</h1>");\n' +
      '}).listen(39581, "127.0.0.1");\n');
    const pair = createInMemoryTransportPair();
    pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY' });
    const inner = new FixtureTransport();
    let transport, project;
    t.after(async () => {
      await project?.close().catch(() => {});
      if (transport && !inner.reaped) await transport.reap().catch(() => {});
      await fs.rm(root, { recursive: true, force: true });
    });
    transport = await attachTrustedHostMcp(inner, {
      featureDir, coreDir, workspaceClaim: { root: workspace, targetMode: 'read-only' },
      childId: 'trusted-dev-fixture', route: 'codex-acp',
      env: { HOME: root, XDG_CONFIG_HOME: path.join(root, 'config') },
      browserAccess: { sharedBrowser: true, assertCurrent: () => {} },
    });
    transport.send({ id: 1, method: 'session/new', params: { mcpServers: [],
      _meta: { claudeCode: { options: {} } } } });
    const configs = inner.frames[0].params.mcpServers;
    transport.send({ id: 2, method: 'session/prompt', params: { sessionId: 'trusted-dev-session' } });
    const deps = await inspectProjectToolDependencies();
    const { Client } = deps.require('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = deps.require('@modelcontextprotocol/sdk/client/stdio.js');
    project = new Client({ name: 'trusted-dev-fixture', version: '1' });
    await project.connect(new StdioClientTransport({ command: configs[0].command, args: configs[0].args,
      env: { PATH: '/usr/bin:/bin', ...Object.fromEntries(configs[0].env.map(entry => [entry.name, entry.value])) } }));
    const opened = await project.callTool({ name: 'browser', arguments: { op: 'open',
      dev: { command: ['/usr/bin/node', 'server.js', '39581'], cwd: '', port: 39581, path: '/' } } });
    assert.equal(opened.isError, undefined, JSON.stringify(opened.content));
    assert.equal(JSON.parse(opened.content[0].text).dev.port, 39581);
    const text = await project.callTool({ name: 'browser', arguments: { op: 'text' } });
    assert.match(JSON.parse(text.content[0].text).text, /served by the target/);
  });
