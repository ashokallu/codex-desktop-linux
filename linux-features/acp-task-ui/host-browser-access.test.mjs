// The sandboxed route receives the owner browser grant as a host capability in
// the launch context. These tests drive the real MCP server over its private
// socket and prove the grant boundary: a granted session lists the browser
// tool, an ungranted session does not, and a malformed capability is refused
// before any sandbox or browser exists.
//
// No browser is launched here. The live browser, its two confinement layers
// and its denied-access refusals are covered by scripts/acp/browser-broker.test.mjs
// and scripts/acp/project-tools-browser.test.mjs.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectProjectToolDependencies, startProjectTools } from '../../scripts/acp/project-tools.mjs';
import { museProjectToolAllowed } from '../../scripts/acp/project-tools-policy.mjs';
import { createAcpBrowserAccess, isCurrentBrowserGrant, withAcpBrowserAccess, browserGrantSignal, releaseBrowserChild, revokeBrowserChild, revokeBrowserGrant } from './host-browser-access.mjs';
import { createTrustedHostSelection, trustedHostBrowserAccess } from './host-trusted-host-access.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
// The project socket path must fit the 108-byte Unix limit, so the base stays
// short and the scratch lives on disk.
const CACHE = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
  'codex-desktop-dev', 'pt');
fs.mkdirSync(CACHE, { recursive: true, mode: 0o700 });

const deps = await inspectProjectToolDependencies(process.env.ACP_PROJECT_TOOL_TEST_HOME ?? os.homedir());
const { Client } = deps.require('@modelcontextprotocol/sdk/client/index.js');

function stateDirectory() {
  const directory = path.join(CACHE, `b-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

async function connect(tools) {
  const socket = net.createConnection(tools.socketPath);
  let buffer = '';
  socket.setEncoding('utf8');
  const wire = {
    start: () => new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.once('connect', () => { socket.write(`${JSON.stringify({ token: tools.token })}\n`); resolve(); });
    }),
    send: async (frame) => { socket.write(`${JSON.stringify(frame)}\n`); },
    close: async () => socket.destroy(),
  };
  socket.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const end = buffer.indexOf('\n');
      if (end < 0) break;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      wire.onmessage?.(JSON.parse(line));
    }
  });
  socket.on('error', (error) => wire.onerror?.(error));
  socket.once('close', () => wire.onclose?.());
  const client = new Client({ name: 'project-tools-browser-grant-test', version: '1' });
  await client.connect(wire);
  return client;
}

async function startTools(t, options = {}) {
  const workspace = fs.mkdtempSync(path.join(CACHE, 'workspace-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const tools = await startProjectTools({ workspace, dependencies: deps, coreDir, temporaryRoot: CACHE, ...options });
  t.after(() => tools.close());
  tools.activate('session');
  const client = await connect(tools);
  t.after(() => client.close());
  return { tools, client };
}

const AGENT = Object.freeze({ kind: 'agy', modelId: 'model-a', effortId: 'high' });
test('the owner capability in the launch context is the only source of the browser tool',
  { timeout: 120_000 }, async (t) => {
    // Outside the launch context there is no grant, so there is no browser.
    const ungranted = await startTools(t);
    assert.equal((await ungranted.client.listTools()).tools.some((tool) => tool.name === 'browser'), false);
    const refused = await ungranted.client.callTool({ name: 'browser', arguments: { op: 'text' } });
    assert.equal(refused.isError, true);

    // Inside it, the granted session lists the browser tool.
    const access = createAcpBrowserAccess({ isGranted: () => true });
    let granted = null;
    await withAcpBrowserAccess(access, async () => {
      granted = await startTools(t);
    });
    const listed = (await granted.client.listTools()).tools.find((tool) => tool.name === 'browser');
    assert.ok(listed, 'the granted session lists the browser tool');
    assert.deepEqual(listed.inputSchema.properties.op.enum, ['open', 'text', 'title', 'snapshot', 'click', 'fill', 'screenshot', 'close']);
  });

test('a malformed browser capability is refused before any launch', { timeout: 60_000 }, async (t) => {
  const workspace = fs.mkdtempSync(path.join(CACHE, 'workspace-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const base = { workspace, dependencies: deps, coreDir, temporaryRoot: CACHE };
  const storage = process[Symbol.for('codex-desktop.acp.browser-access.v1')];
  for (const malformed of [{ sharedBrowser: 'yes' }, { sharedBrowser: true, playwrightCoreDirectory: '/x' },
    { sharedBrowser: true }, { assertCurrent: () => {} }]) {
    await assert.rejects(storage.run(malformed, () => startProjectTools(base)), /ACP_BROWSER_ACCESS_INVALID/);
  }
});

test('the capability revalidates the owner grant on every call', () => {
  let granted = true;
  const access = createAcpBrowserAccess({ isGranted: () => granted });
  assert.equal(access.sharedBrowser, true);
  assert.doesNotThrow(() => access.assertCurrent());
  granted = false;
  assert.throws(() => access.assertCurrent(), /ACP_BROWSER_GRANT_UNAVAILABLE/);
  assert.throws(() => createAcpBrowserAccess({ isGranted: 'yes' }), /ACP_BROWSER_ACCESS_INVALID/);
});

test('the browser grant names exact agent tuples and follows the turn grant', () => {
  const grant = { revoked: false, projectRoot: '/workspace',
    browserAgents: [{ kind: 'agy', modelId: 'model-a', effortId: 'high' }] };
  const base = { enabled: true, pending: false, grant, config: AGENT,
    projectRoot: '/workspace', policyCurrent: true };
  assert.equal(isCurrentBrowserGrant(base), true);
  assert.equal(isCurrentBrowserGrant({ ...base, config: { ...AGENT, effortId: 'low' } }), false);
  assert.equal(isCurrentBrowserGrant({ ...base, config: { ...AGENT, kind: 'claude-code' } }), false);
  assert.equal(isCurrentBrowserGrant({ ...base, projectRoot: '/other' }), false);
  assert.equal(isCurrentBrowserGrant({ ...base, grant: { ...grant, revoked: true } }), false);
  assert.equal(isCurrentBrowserGrant({ ...base, pending: true }), false);
  assert.equal(isCurrentBrowserGrant({ ...base, enabled: false }), false);
  assert.equal(isCurrentBrowserGrant({ ...base, policyCurrent: false }), false);
  assert.equal(isCurrentBrowserGrant({ ...base, grant: { ...grant, browserAgents: [] } }), false);
});

test('the sandbox advertises the browser only when the server granted it', () => {
  const request = { toolName: 'mcp__codex-project-tools__browser', protectedWrite: false,
    judgeEscalated: false, subject: { kind: 'tool' } };
  assert.equal(museProjectToolAllowed(request, true, { ACP_PROJECT_TOOLS_ENABLED: '1' }), false);
  assert.equal(museProjectToolAllowed(request, true,
    { ACP_PROJECT_TOOLS_ENABLED: '1', ACP_PROJECT_BROWSER_ENABLED: '1' }), true);
});

test('createAcpBrowserAccess wires prompt signal and revoke callback', () => {
  const controller = new AbortController();
  const onRevoke = () => {};
  const access = createAcpBrowserAccess({
    isGranted: () => true,
    signal: controller.signal,
    onRevoke,
  });
  assert.equal(access.sharedBrowser, true);
  assert.equal(access.signal, controller.signal);
  assert.equal(access.onRevoke, onRevoke);
});

test('the browser capability is bound to one exact turn grant', () => {
  const thread = 'thread-revocation';
  const first = browserGrantSignal(thread, 'turn-one', 'child-one');
  assert.equal(first.aborted, false);
  // A later turn of the same thread is a different grant, so it has its own
  // channel. A channel that was keyed by the thread alone would stop the
  // browser that the newer grant authorized.
  const second = browserGrantSignal(thread, 'turn-two', 'child-two');
  assert.notEqual(second, first);
  assert.equal(second.aborted, false);
  assert.equal(revokeBrowserGrant(thread, 'turn-one'), true);
  assert.equal(first.aborted, true);
  assert.equal(second.aborted, false, 'the newer grant keeps its own browser');
  // A revoked grant forgets its channel, so a later grant on the same turn
  // starts with a fresh one.
  const third = browserGrantSignal(thread, 'turn-one', 'child-three');
  assert.equal(third.aborted, false);
  assert.equal(revokeBrowserGrant('thread-without-a-grant', 'turn-without-a-grant'), false);
  assert.throws(() => browserGrantSignal('', 'turn', 'child'), /ACP_BROWSER_ACCESS_INVALID/);
});

test('a cancelled child stops only its own browser', () => {
  const thread = 'thread-child-cancel';
  const kept = browserGrantSignal(thread, 'turn', 'child-kept');
  const cancelled = browserGrantSignal(thread, 'turn', 'child-cancelled');
  assert.equal(revokeBrowserChild('child-cancelled'), true);
  assert.equal(cancelled.aborted, true, 'the cancelled child stops its own browser');
  assert.equal(kept.aborted, false, 'another child of the same grant keeps its browser');
  assert.equal(revokeBrowserChild('child-without-a-grant'), false);
  // The grant still holds the other child.
  assert.equal(revokeBrowserGrant(thread, 'turn'), true);
  assert.equal(kept.aborted, true);
});

test('a child whose session ended forgets its revocation channel', () => {
  const thread = 'thread-release';
  const released = browserGrantSignal(thread, 'turn', 'child-released');
  assert.equal(releaseBrowserChild('child-released'), true);
  assert.equal(released.aborted, false, 'the ended session does not abort the channel');
  // The channel is gone, so the grant no longer holds a browser for it.
  assert.equal(revokeBrowserGrant(thread, 'turn'), false);
  assert.equal(releaseBrowserChild('child-without-a-grant'), false);
});

test('a revoked trusted-host selection aborts the browser capability of that selection', () => {
  const granted = createTrustedHostSelection({
    currentGrant: () => ({ active: true, taskId: 'browser-task', turnId: 'browser-turn',
      ownerEpoch: 1, agentConfigs: [AGENT] }),
    route: { routeId: 'agy-trusted-host', kind: AGENT.kind,
      accessModes: ['trusted-full-host'], launchReady: true, runtimeDigest: 'a'.repeat(64) },
    agentConfig: AGENT, osUid: process.getuid(), bootId: 'boot-browser-test', sharedBrowser: true,
  });
  assert.equal(granted.ok, true, granted.reason);
  const access = trustedHostBrowserAccess(granted.selection);
  assert.equal(access.sharedBrowser, true);
  assert.equal(access.signal.aborted, false);
  // The owner revokes the selection: the browser it authorized stops.
  granted.selection.revoke('owner-revoked');
  assert.equal(access.signal.aborted, true);
  assert.equal(trustedHostBrowserAccess(granted.selection), null);
});
