// Focused proof for the Playwright transport of the shared browser.
//
// The transport changes which client drives Chromium, not what the browser is
// allowed to do. Chromium is still the shared system browser inside the same
// two-layer confinement, with its renderer sandbox active, no debugging
// endpoint, no host reach and a disposable profile. The agent-facing surface
// is unchanged: a fixed operation set over offline HTML.
//
// Playwright cannot attach to an existing browser, so it launches Chromium
// from inside the confinement. That makes the staged Playwright runtime the
// browser's parent, which is why its tree is pinned.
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
import { piTreeDigest } from './pi-tree-digest.mjs';
import { inspectProjectToolDependencies, startProjectTools } from './project-tools.mjs';

const CORE = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
  'codex-desktop-dev', 'pt');
fs.mkdirSync(CACHE, { recursive: true, mode: 0o700 });

// The staged Playwright runtime is host deployment state. The test uses the
// first install it can find and pins it by content, exactly like the route.
function findPlaywrightModules() {
  const override = process.env.CODEX_PLAYWRIGHT_MODULES;
  const candidates = [
    ...(typeof override === 'string' && override !== '' ? [override] : []),
    '/opt/playwright-core',
    '/usr/lib/node_modules/playwright-core',
    path.join(os.homedir(), 'node_modules', 'playwright-core'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory() && fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
    } catch { /* try the next candidate */ }
  }
  return null;
}

const modulesRoot = findPlaywrightModules();
// The shared skip predicate first: the route that was demonstrated, or a typed
// reason naming the route that could not be. The staged Playwright runtime is
// the second reason, because the transport cannot start without it.
const availability = await browserRouteAvailability({ temporaryRoot: CACHE });
const skip = !availability.available
  ? availability.skipReason
  : modulesRoot === null ? 'no Playwright runtime is installed' : false;

const deps = await inspectProjectToolDependencies(process.env.ACP_PROJECT_TOOL_TEST_HOME ?? os.homedir());
const { Client } = deps.require('@modelcontextprotocol/sdk/client/index.js');

function stateDirectory() {
  const directory = path.join(CACHE, `pw-${crypto.randomBytes(4).toString('hex')}`);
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
  const client = new Client({ name: 'project-tools-browser-playwright-test', version: '1' });
  await client.connect(wire);
  return client;
}

async function session(t, temporaryRoot, browserAccess) {
  const workspace = fs.mkdtempSync(path.join(CACHE, 'workspace-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const tools = await startProjectTools({ workspace, dependencies: deps, coreDir: CORE, temporaryRoot,
    browserAccess });
  t.after(() => tools.close());
  tools.activate('session');
  const client = await connect(tools);
  t.after(() => client.close());
  const call = async (args) => {
    const result = await client.callTool({ name: 'browser', arguments: args });
    return { isError: result.isError === true, body: JSON.parse(result.content[0].text) };
  };
  const list = await client.listTools();
  return { tools, client, call, names: list.tools.map((tool) => tool.name) };
}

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
    let raw = null;
    try { raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; }
    if (info !== null) found.push({ info, raw });
  }
  return found;
}

test('the Playwright transport keeps both sandbox layers and the same operation set',
  { skip, timeout: 300_000 }, async (t) => {
    const state = stateDirectory();
    const sha256 = await piTreeDigest(modulesRoot);
    const access = {
      sharedBrowser: true,
      assertCurrent: () => {},
      transport: { kind: 'playwright', modulesRoot, sha256 },
    };
    const { call, names } = await session(t, state, access);
    t.after(() => fs.rmSync(state, { recursive: true, force: true }));
    assert.ok(names.includes('browser'), 'the granted session lists the browser tool');

    const opened = await call({ op: 'open', html: '<!doctype html><title>Playwright</title><p>confined text</p>' });
    assert.equal(opened.isError, false, JSON.stringify(opened.body));
    assert.match((await call({ op: 'text' })).body.text, /confined text/);
    assert.equal((await call({ op: 'title' })).body.title, 'Playwright');
    const shot = await call({ op: 'screenshot' });
    assert.equal(shot.isError, false, JSON.stringify(shot.body));
    assert.equal(shot.body.mimeType, 'image/png');

    const processes = browserProcesses();
    assert.ok(processes.length > 0, 'the shared browser is running');
    for (const { info } of processes) {
      // Chromium's own sandbox stays on. Playwright launches Chromium with
      // --no-sandbox unless chromiumSandbox is set, so this is the check that
      // the transport did not weaken it.
      assert.equal(info.noSandboxFlag, false);
      assert.equal(info.debugPortFlag, false);
      // The browser never shares the host network: loopback only, no listener.
      assert.deepEqual(info.netDevices.filter((name) => name !== 'lo'), []);
      assert.equal(info.listeners, 0);
      // The browser runs in its own user namespace, never the host's.
      assert.notEqual(info.userNamespace, fs.readlinkSync('/proc/self/ns/user'));
    }

    // The host profile is never reused. The only profile the browser may name
    // is the disposable one inside its confined temporary filesystem.
    for (const { raw } of processes) {
      const profile = /--user-data-dir=([^\s\0]+)/u.exec(raw)?.[1] ?? null;
      if (profile !== null) assert.equal(profile, '/tmp/codex-browser-profile');
      assert.equal(raw.includes('/.config/google-chrome/Default'), false);
      assert.equal(/--user-data-dir=\/(home|root|snap|media|opt)\//u.test(raw), false);
    }

    // A denied request never reaches the browser.
    const refused = await call({ op: 'open', url: 'http://example.com/' });
    assert.equal(refused.isError, true);
    assert.equal(refused.body.reason, 'BROWSER_ARGUMENT_INVALID');
    const unknown = await call({ op: 'navigate' });
    assert.equal(unknown.isError, true);
    assert.equal(unknown.body.reason, 'BROWSER_OPERATION_UNKNOWN');
    assert.match((await call({ op: 'text' })).body.text, /confined text/);
  });

test('a staged Playwright tree that does not match its pin is refused',
  { skip, timeout: 120_000 }, async (t) => {
    const state = stateDirectory();
    const access = {
      sharedBrowser: true,
      assertCurrent: () => {},
      transport: { kind: 'playwright', modulesRoot, sha256: '0'.repeat(64) },
    };
    const { call } = await session(t, state, access);
    // The server closes before its state directory is removed.
    t.after(() => fs.rmSync(state, { recursive: true, force: true }));
    const refused = await call({ op: 'open', html: '<p>never</p>' });
    assert.equal(refused.isError, true);
    assert.equal(refused.body.reason, 'BROWSER_PLAYWRIGHT_INTEGRITY');
  });

test('an ungranted session has no browser tool and cannot call one',
  { skip: false, timeout: 60_000 }, async (t) => {
    const state = stateDirectory();
    const { call, names } = await session(t, state, null);
    // The server closes before its state directory is removed.
    t.after(() => fs.rmSync(state, { recursive: true, force: true }));
    assert.equal(names.includes('browser'), false);
    const refused = await call({ op: 'title' });
    assert.equal(refused.isError, true);
  });
