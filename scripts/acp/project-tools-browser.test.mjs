// The project tools expose the browser tool only under the owner's sharedBrowser
// grant. Tests drive the real authenticated socket. Browser-backed tests skip
// only when the shared system browser is absent.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { browserRouteAvailability } from './browser-confinement.mjs';
import { inspectProjectToolDependencies, startProjectTools } from './project-tools.mjs';
import { browserGrantSignal, revokeBrowserChild, revokeBrowserGrant } from '../../linux-features/acp-task-ui/host-browser-access.mjs';

const CORE = path.dirname(fileURLToPath(import.meta.url));
// Keep this base short: the project socket path must fit the 108-byte Unix limit.
const CACHE = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
  'codex-desktop-dev', 'pt');
fs.mkdirSync(CACHE, { recursive: true, mode: 0o700 });
const availability = await browserRouteAvailability({ temporaryRoot: CACHE });
const skip = availability.available ? false : availability.skipReason;

const deps = await inspectProjectToolDependencies(process.env.ACP_PROJECT_TOOL_TEST_HOME ?? os.homedir());
const { Client } = deps.require('@modelcontextprotocol/sdk/client/index.js');

// Node runs after-hooks in registration order, so the directory is removed only
// after startTools has registered the tools close hook (see removeAfter).
function stateDirectory() {
  const directory = path.join(CACHE, `s-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

function removeAfter(t, directory) {
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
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
  const client = new Client({ name: 'project-tools-browser-test', version: '1' });
  await client.connect(wire);
  return client;
}

async function startTools(t, options = {}) {
  const workspace = fs.mkdtempSync(path.join(CACHE, 'workspace-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const tools = await startProjectTools({
    workspace, dependencies: deps, coreDir: CORE, temporaryRoot: CACHE, ...options,
  });
  t.after(() => tools.close());
  tools.activate('session');
  const client = await connect(tools);
  t.after(() => client.close());
  return { tools, client, workspace };
}

// A development server the browser reaches inside its own namespace. Its port
// is unique per run, so the host can tell whether the server is still alive.
const DEV_SERVER = `
const http = require('node:http');
const port = Number(process.argv[2]);
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf8' });
  res.end('<!doctype html><html><head><title>dev server</title></head><body><p id="probe">dev-server</p></body></html>');
}).listen(port, '127.0.0.1');
`;

// The host-side view of a process that carries the port in its command line.
// The development server runs inside the browser's namespace, but the host can
// still see the process it owns.
function processWithPort(port) {
  const needle = String(port);
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^[0-9]+$/u.test(entry)) continue;
    let cmdline = '';
    try { cmdline = fs.readFileSync(path.join('/proc', entry, 'cmdline'), 'utf8'); } catch { continue; }
    if (cmdline.includes(needle)) return Number(entry);
  }
  return null;
}

async function waitFor(predicate, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test('without the owner grant the browser tool is absent and cannot be called', { timeout: 60_000 }, async (t) => {
  const { client } = await startTools(t);
  const { tools } = await client.listTools();
  assert.equal(tools.some((tool) => tool.name === 'browser'), false);
  const result = await client.callTool({ name: 'browser', arguments: { op: 'text' } });
  assert.equal(result.isError, true);
});

test('a malformed browser grant and a browser allowlist without the grant are refused before any launch',
  { timeout: 60_000 }, async (t) => {
    const workspace = fs.mkdtempSync(path.join(CACHE, 'workspace-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const base = { workspace, dependencies: deps, coreDir: CORE, temporaryRoot: CACHE };
    await assert.rejects(startProjectTools({ ...base, browserAccess: { sharedBrowser: 'yes' } }), /ACP_BROWSER_ACCESS_INVALID/);
    await assert.rejects(startProjectTools({ ...base, browserAccess: { sharedBrowser: true, playwrightCoreDirectory: '/x' } }),
      /ACP_BROWSER_ACCESS_INVALID/);
    await assert.rejects(startProjectTools({ ...base, allowedTools: ['browser'] }), /ACP_PROJECT_TOOLS_ALLOWLIST_INVALID/);
  });

test('a sharedBrowser grant lists the browser tool and runs only the offline operations',
  { skip, timeout: 120_000 }, async (t) => {
    const state = stateDirectory();
    const { client } = await startTools(t, { browserAccess: { sharedBrowser: true, assertCurrent: () => {} }, temporaryRoot: state });
    removeAfter(t, state);
    const listed = (await client.listTools()).tools.find((tool) => tool.name === 'browser');
    assert.ok(listed, 'the granted session lists the browser tool');
    assert.deepEqual(listed.inputSchema.properties.op.enum, ['open', 'text', 'title', 'snapshot', 'click', 'fill', 'screenshot', 'close']);
    const call = async (args) => {
      const result = await client.callTool({ name: 'browser', arguments: args });
      return { isError: result.isError === true, body: JSON.parse(result.content[0].text) };
    };
    const opened = await call({ op: 'open', html: '<title>Grant Probe</title><p>granted text</p>' });
    assert.equal(opened.isError, false, JSON.stringify(opened.body));
    assert.equal(opened.body.loaded, true, JSON.stringify(opened.body));
    assert.deepEqual((await call({ op: 'title' })).body, { title: 'Grant Probe' });
    assert.match((await call({ op: 'text' })).body.text, /granted text/);
    const refused = await call({ op: 'open', url: 'http://example.com/' });
    assert.equal(refused.isError, true);
    assert.equal(refused.body.reason, 'BROWSER_ARGUMENT_INVALID');
    await call({ op: 'close' });
    const afterClose = await call({ op: 'text' });
    assert.equal(afterClose.isError, true);
    assert.equal(afterClose.body.reason, 'BROWSER_CLOSED');
  });

test('closing the project tools stops the browser and removes its confinement root',
  { skip, timeout: 120_000 }, async (t) => {
    const state = stateDirectory();
    const { tools, client } = await startTools(t, { browserAccess: { sharedBrowser: true, assertCurrent: () => {} }, temporaryRoot: state });
    removeAfter(t, state);
    await client.callTool({ name: 'browser', arguments: { op: 'open', html: '<p>running</p>' } });
    assert.ok(fs.readdirSync(state).some((name) => name.startsWith('browser-')), 'a running browser has a root');
    await tools.close();
    assert.equal(fs.readdirSync(state).some((name) => name.startsWith('browser-')), false);
  });

test('an owner revocation refuses the next browser call and closes the browser',
  { skip, timeout: 120_000 }, async (t) => {
    let revoked = false;
    const state = stateDirectory();
    const { tools, client } = await startTools(t, { temporaryRoot: state, browserAccess: {
      sharedBrowser: true,
      assertCurrent: () => { if (revoked) throw Error('trusted-host selection was revoked'); },
    } });
    removeAfter(t, state);
    const opened = await client.callTool({ name: 'browser', arguments: { op: 'open', html: '<p>granted</p>' } });
    assert.notEqual(opened.isError, true);
    revoked = true;
    const refused = await client.callTool({ name: 'browser', arguments: { op: 'text' } });
    assert.equal(refused.isError, true);
    assert.equal(fs.readdirSync(state).some((name) => name.startsWith('browser-')), false,
      'the revoked grant closed the browser and removed its root');
    await tools.close();
  });

test('a peer without the session token receives no browser result and the browser is never touched',
  { skip, timeout: 120_000 }, async (t) => {
    const state = stateDirectory();
    const { tools, client } = await startTools(t, { temporaryRoot: state,
      browserAccess: { sharedBrowser: true, assertCurrent: () => {} } });
    removeAfter(t, state);
    const received = await new Promise((resolve) => {
      const socket = net.createConnection(tools.socketPath);
      let data = '';
      const finish = () => { socket.destroy(); resolve(data); };
      socket.setEncoding('utf8');
      socket.on('connect', () => {
        socket.write(`${JSON.stringify({ token: 'not-the-session-token' })}\n`);
        socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'browser', arguments: { op: 'open', html: '<p>unauthorized</p>' } } })}\n`);
      });
      socket.on('data', (chunk) => { data += chunk; });
      socket.on('error', finish);
      socket.on('close', finish);
      setTimeout(finish, 3000).unref();
    });
    assert.equal(received.includes('"result"'), false);
    assert.equal(received.includes('unauthorized'), false);
    const text = await client.callTool({ name: 'browser', arguments: { op: 'text' } });
    assert.equal(JSON.parse(text.content[0].text).text.includes('unauthorized'), false);
  });

test('prompt revocation during broker startup closes the broker and never adopts it',
  { skip, timeout: 120_000 }, async (t) => {
    const state = stateDirectory();
    const controller = new AbortController();
    let calls = 0;
    const { tools, client } = await startTools(t, { temporaryRoot: state,
      browserAccess: {
        sharedBrowser: true,
        signal: controller.signal,
        assertCurrent: () => {
          calls++;
          if (calls > 1) throw Error('trusted-host selection was revoked');
        },
      } });
    removeAfter(t, state);
    const callPromise = client.callTool({ name: 'browser', arguments: { op: 'open', html: '<p>aborting</p>' } });
    controller.abort();
  const firstClose = tools.revokeBrowser();
  const secondClose = tools.revokeBrowser();
  await Promise.allSettled([firstClose, secondClose]);
    const result = await callPromise;
    assert.equal(result.isError, true);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(fs.readdirSync(state).some((name) => name.startsWith('browser-')), false,
      'the aborted startup closed the broker and removed its confinement root');
    await tools.close();
  });

test('a revoked grant stops the running browser and its development server',
  { skip, timeout: 180_000 }, async (t) => {
    const state = stateDirectory();
    // The capability's revocation channel is the one the host uses: it is
    // bound to the exact grant that authorized the child.
    const signal = browserGrantSignal('browser-revocation-thread', 'browser-revocation-turn', 'browser-revocation-child');
    const port = 39611;
    const { tools, client, workspace } = await startTools(t, { temporaryRoot: state, browserAccess: {
      sharedBrowser: true,
      signal,
      assertCurrent: () => {},
    } });
    removeAfter(t, state);
    fs.writeFileSync(path.join(workspace, 'server.js'), DEV_SERVER);
    const opened = await client.callTool({ name: 'browser', arguments: { op: 'open', dev: {
      command: ['/usr/bin/node', 'server.js', String(port)], cwd: '', port, path: '/app',
    } } });
    assert.equal(JSON.parse(opened.content[0].text).loaded, true, opened.content[0].text);
    assert.ok(processWithPort(port) !== null, 'the development server runs beside the browser');

    // The owner revokes the grant. Nothing else is asked of the browser.
    assert.equal(revokeBrowserGrant('browser-revocation-thread', 'browser-revocation-turn'), true);
    const stopped = await waitFor(() =>
      !fs.readdirSync(state).some((name) => name.startsWith('browser-')) && processWithPort(port) === null);
    assert.equal(fs.readdirSync(state).some((name) => name.startsWith('browser-')), false,
      'the revoked grant removed the browser confinement root');
    assert.equal(processWithPort(port), null, 'the revoked grant stopped the development server');
    assert.equal(stopped, true, 'the browser and its development server stopped within a bounded time');
    const refused = await client.callTool({ name: 'browser', arguments: { op: 'text' } });
    assert.equal(refused.isError, true);
    await tools.close();
  });

test('a cancelled child stops the running browser and its development server',
  { skip, timeout: 180_000 }, async (t) => {
    const state = stateDirectory();
    const signal = browserGrantSignal('browser-cancel-thread', 'browser-cancel-turn', 'browser-cancel-child');
    const port = 39612;
    const { tools, client, workspace } = await startTools(t, { temporaryRoot: state, browserAccess: {
      sharedBrowser: true,
      signal,
      assertCurrent: () => {},
    } });
    removeAfter(t, state);
    fs.writeFileSync(path.join(workspace, 'server.js'), DEV_SERVER);
    const opened = await client.callTool({ name: 'browser', arguments: { op: 'open', dev: {
      command: ['/usr/bin/node', 'server.js', String(port)], cwd: '', port, path: '/app',
    } } });
    assert.equal(JSON.parse(opened.content[0].text).loaded, true, opened.content[0].text);
    assert.ok(processWithPort(port) !== null, 'the development server runs beside the browser');

    // The child is cancelled. Nothing else is asked of the browser.
    assert.equal(revokeBrowserChild('browser-cancel-child'), true);
    const stopped = await waitFor(() =>
      !fs.readdirSync(state).some((name) => name.startsWith('browser-')) && processWithPort(port) === null);
    assert.equal(fs.readdirSync(state).some((name) => name.startsWith('browser-')), false,
      'the cancelled child removed the browser confinement root');
    assert.equal(processWithPort(port), null, 'the cancelled child stopped the development server');
    assert.equal(stopped, true, 'the browser and its development server stopped within a bounded time');
    await tools.close();
  });

test('a replaced grant stops its own browser and leaves the newer grant running',
  { skip, timeout: 180_000 }, async (t) => {
    // Two turns of one thread, each with its own browser. The later turn
    // replaced the earlier one, so the earlier grant's browser stops and the
    // later grant keeps its own.
    const thread = 'browser-replacement-thread';
    const replaced = browserGrantSignal(thread, 'browser-replaced-turn', 'browser-replaced-child');
    const kept = browserGrantSignal(thread, 'browser-current-turn', 'browser-current-child');
    const replacedPort = 39613;
    const keptPort = 39614;
    const first = await startTools(t, { browserAccess: { sharedBrowser: true, signal: replaced,
      assertCurrent: () => {} } });
    const second = await startTools(t, { browserAccess: { sharedBrowser: true, signal: kept,
      assertCurrent: () => {} } });
    for (const [session, port] of [[first, replacedPort], [second, keptPort]]) {
      fs.writeFileSync(path.join(session.workspace, 'server.js'), DEV_SERVER);
      const opened = await session.client.callTool({ name: 'browser', arguments: { op: 'open', dev: {
        command: ['/usr/bin/node', 'server.js', String(port)], cwd: '', port, path: '/app',
      } } });
      assert.equal(JSON.parse(opened.content[0].text).loaded, true, opened.content[0].text);
      assert.ok(processWithPort(port) !== null, 'the development server runs beside the browser');
    }

    // The later turn replaced the earlier grant.
    assert.equal(revokeBrowserGrant(thread, 'browser-replaced-turn'), true);
    const stopped = await waitFor(() => processWithPort(replacedPort) === null);
    assert.equal(processWithPort(replacedPort), null, 'the replaced grant stopped its development server');
    assert.equal(stopped, true, 'the replaced browser and its server stopped within a bounded time');
    assert.notEqual(processWithPort(keptPort), null, 'the newer grant keeps its own browser and server');
  });

test('a broker that cannot be closed is an unconfirmed cleanup, and the session files are still removed',
  { skip, timeout: 180_000 }, async (t) => {
    const state = stateDirectory();
    removeAfter(t, state);
    const workspace = fs.mkdtempSync(path.join(CACHE, 'workspace-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const tools = await startProjectTools({
      workspace, dependencies: deps, coreDir: CORE, temporaryRoot: state, grok: true,
      browserAccess: { sharedBrowser: true, assertCurrent: () => {} },
    });
    // The close below reports an unconfirmed cleanup, so the after hook
    // tolerates the same refusal instead of failing the test with it.
    t.after(() => tools.close().catch(() => {}));
    tools.activate('session');
    const client = await connect(tools);
    t.after(() => client.close());
    const opened = await client.callTool({ name: 'browser', arguments: { op: 'open', html: '<p>running</p>' } });
    assert.notEqual(opened.isError, true);
    assert.ok(fs.readdirSync(state).some((name) => name.startsWith('browser-')), 'a running browser has a root');
    const policyFiles = tools.mounts
      .map((value, index) => (value.startsWith('/etc/grok/') ? tools.mounts[index - 1] : null))
      .filter((value) => typeof value === 'string');
    assert.equal(policyFiles.length, 2, 'the session carries its own policy files');

    // The confinement root cannot be removed: the close is not confirmed.
    const original = fs.rmSync;
    fs.rmSync = (target, options) => {
      if (typeof target === 'string' && target.startsWith(path.join(state, 'browser-'))) {
        const error = new Error('removal refused');
        error.code = 'EACCES';
        throw error;
      }
      return original(target, options);
    };
    t.after(() => { fs.rmSync = original; });
    await assert.rejects(() => tools.close(), (error) => {
      assert.equal(error?.reason ?? error?.code, 'BROWSER_CLEANUP_UNCONFIRMED');
      return true;
    });
    fs.rmSync = original;
    // The session's own files are removed even though the browser cleanup was
    // not confirmed: a close that cannot remove them leaks them on every
    // lease close.
    assert.equal(fs.existsSync(tools.socketPath), false, 'the project socket was removed');
    for (const file of policyFiles) {
      assert.equal(fs.existsSync(file), false, `${file} was removed`);
    }
    assert.equal(fs.readdirSync(state).some((name) => name.startsWith('browser-')), true,
      'the browser root is kept for reconciliation');
  });
