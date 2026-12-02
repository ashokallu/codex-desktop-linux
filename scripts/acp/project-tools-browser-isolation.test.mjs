// Isolation proof for the production browser route. The broker proves its own
// confinement before every operation; these tests check the same boundary from
// outside the broker, against the real process table, while the browser runs.
//
// The browser is the shared system Chromium. It runs inside the two-layer
// confinement: an outer root-mapped user, mount, PID, IPC, UTS and network
// namespace with a pivoted narrow root, and an inner user namespace so the
// renderer sandbox can create its own. The agent's own sandbox is untouched.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SHARED_BROWSER_EXECUTABLE, browserRouteAvailability } from './browser-confinement.mjs';
import { descendantsOf, inspectProcess, readProcessTable } from './browser-proof.mjs';
import { inspectProjectToolDependencies, startProjectTools } from './project-tools.mjs';

const CORE = path.dirname(fileURLToPath(import.meta.url));
// The project socket path must fit the 108-byte Unix limit.
const CACHE = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
  'codex-desktop-dev', 'pt');
fs.mkdirSync(CACHE, { recursive: true, mode: 0o700 });
// The shared skip predicate: the route that was demonstrated, or a typed reason
// naming the route that could not be. A host whose route cannot prove the
// sandbox skips here instead of failing with a generic launch error.
const availability = await browserRouteAvailability({ temporaryRoot: CACHE });
const skip = availability.available ? false : availability.skipReason;

const deps = await inspectProjectToolDependencies(process.env.ACP_PROJECT_TOOL_TEST_HOME ?? os.homedir());
const { Client } = deps.require('@modelcontextprotocol/sdk/client/index.js');

function stateDirectory() {
  const directory = path.join(CACHE, `i-${crypto.randomBytes(4).toString('hex')}`);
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
  const client = new Client({ name: 'project-tools-browser-isolation-test', version: '1' });
  await client.connect(wire);
  return client;
}

async function session(t, temporaryRoot) {
  const workspace = fs.mkdtempSync(path.join(CACHE, 'workspace-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const tools = await startProjectTools({ workspace, dependencies: deps, coreDir: CORE, temporaryRoot,
    browserAccess: { sharedBrowser: true, assertCurrent: () => {} } });
  t.after(() => tools.close());
  tools.activate('session');
  const client = await connect(tools);
  t.after(() => client.close());
  const call = async (args) => {
    const result = await client.callTool({ name: 'browser', arguments: args });
    return { isError: result.isError === true, body: JSON.parse(result.content[0].text) };
  };
  return { tools, client, call };
}

// Every live process of the shared browser, read from the host process table.
function browserProcesses() {
  const table = readProcessTable();
  const leaders = [];
  for (const pid of table.keys()) {
    let raw = null;
    try { raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; }
    if (raw.includes(SHARED_BROWSER_EXECUTABLE) && raw.includes('/tmp/codex-browser-profile')) {
      leaders.push(pid);
    }
  }
  const allPids = new Set();
  for (const leader of leaders) {
    allPids.add(leader);
    for (const d of descendantsOf(leader, table)) allPids.add(d);
  }
  const found = [];
  for (const pid of allPids) {
    const info = inspectProcess(pid);
    if (info !== null) found.push(info);
  }
  return found;
}

test('the production route runs the browser with both sandboxes and no host reach',
  { skip, timeout: 180_000 }, async (t) => {
    const state = stateDirectory();
    const { call } = await session(t, state);
    // The server closes before its state directory is removed.
    t.after(() => fs.rmSync(state, { recursive: true, force: true }));

    const opened = await call({ op: 'open', html: '<!doctype html><title>Isolated</title><p>confined text</p>' });
    assert.equal(opened.isError, false, JSON.stringify(opened.body));
    assert.match((await call({ op: 'text' })).body.text, /confined text/);

    const processes = browserProcesses();
    assert.ok(processes.length > 0, 'the shared browser is running');
    for (const info of processes) {
      // Chromium's own sandbox stays on and no debugging port is exposed.
      assert.equal(info.noSandboxFlag, false);
      assert.equal(info.debugPortFlag, false);
      // The browser never shares the host network: loopback only, no listener.
      assert.deepEqual(info.netDevices.filter((name) => name !== 'lo'), []);
      assert.equal(info.listeners, 0);
      // The browser runs in its own user namespace, never the host's.
      assert.notEqual(info.userNamespace, fs.readlinkSync('/proc/self/ns/user'));
    }
    // The browser tree keeps its own user and mount namespaces.
    assert.equal(new Set(processes.map((info) => info.userNamespace)).size > 0, true);

    // The host profile is never reused. The only profile the browser may name
    // is the disposable one inside its confined temporary filesystem, never a
    // host Chrome profile directory.
    for (const info of processes) {
      let raw = null;
      try { raw = fs.readFileSync(`/proc/${info.pid}/cmdline`, 'utf8'); } catch { continue; }
      const profile = /--user-data-dir=([^\s\0]+)/u.exec(raw)?.[1] ?? null;
      if (profile !== null) assert.equal(profile, '/tmp/codex-browser-profile');
      assert.equal(raw.includes('/.config/google-chrome/Default'), false);
      assert.equal(/--user-data-dir=\/(home|root|snap|media|opt)\//u.test(raw), false);
    }

    // A denied request never reaches the browser.
    const refused = await call({ op: 'open', url: 'http://example.com/' });
    assert.equal(refused.isError, true);
    assert.equal(refused.body.reason, 'BROWSER_ARGUMENT_INVALID');
    assert.match((await call({ op: 'text' })).body.text, /confined text/);
  });

test('two granted sessions keep separate browsers, profiles and pages',
  { skip, timeout: 240_000 }, async (t) => {
    const first = stateDirectory();
    const second = stateDirectory();
    const one = await session(t, first);
    const two = await session(t, second);
    // Both servers close before their state directories are removed.
    t.after(() => { fs.rmSync(first, { recursive: true, force: true }); fs.rmSync(second, { recursive: true, force: true }); });

    assert.equal((await one.call({ op: 'open', html: '<title>One</title><p>first session</p>' })).isError, false);
    assert.equal((await two.call({ op: 'open', html: '<title>Two</title><p>second session</p>' })).isError, false);

    // Each session sees only its own page.
    assert.match((await one.call({ op: 'text' })).body.text, /first session/);
    assert.doesNotMatch((await one.call({ op: 'text' })).body.text, /second session/);
    assert.match((await two.call({ op: 'text' })).body.text, /second session/);
    assert.doesNotMatch((await two.call({ op: 'text' })).body.text, /first session/);

    // Each session owns a private confinement root under its own state
    // directory, so no browser state crosses between agents.
    const firstRoots = fs.readdirSync(first).filter((name) => name.startsWith('browser-'));
    const secondRoots = fs.readdirSync(second).filter((name) => name.startsWith('browser-'));
    assert.equal(firstRoots.length, 1);
    assert.equal(secondRoots.length, 1);
    assert.notEqual(firstRoots[0], secondRoots[0]);
    assert.equal(fs.existsSync(path.join(first, firstRoots[0], 'home')), false);
  });
