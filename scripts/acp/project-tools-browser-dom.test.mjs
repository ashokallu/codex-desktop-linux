// Focused proof for the browser tool's UI-testing operations.
//
// The browser is still the shared system Chromium inside the same two-layer
// confinement. These tests check that the operations a UI test needs work,
// that both transports answer identically, and that the surface stays
// bounded: the agent names a selector, a value or a workspace fixture, and
// never a URL, a script, a host path or a protocol method.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SHARED_BROWSER_EXECUTABLE } from './browser-confinement.mjs';
import { piTreeDigest } from './pi-tree-digest.mjs';
import { inspectProjectToolDependencies, startProjectTools } from './project-tools.mjs';

const CORE = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
  'codex-desktop-dev', 'pt');
fs.mkdirSync(CACHE, { recursive: true, mode: 0o700 });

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
const browserMissing = !fs.existsSync(SHARED_BROWSER_EXECUTABLE)
  ? 'the shared system browser is not installed' : false;
const playwrightMissing = modulesRoot === null ? 'no Playwright runtime is installed' : false;

const deps = await inspectProjectToolDependencies(process.env.ACP_PROJECT_TOOL_TEST_HOME ?? os.homedir());
const { Client } = deps.require('@modelcontextprotocol/sdk/client/index.js');

const FIXTURE = `<!doctype html><meta charset="utf-8"><title>UI fixture</title>
<style>#box{width:220px;height:140px;background:#cde}</style>
<h1>Fixture</h1>
<label for="name">Name</label><input id="name" name="name" placeholder="Your name">
<input id="agree" type="checkbox">
<button id="go" type="button">Go</button>
<div id="box"></div>
<p id="out">idle</p>
<script>
  document.getElementById('go').addEventListener('click', function () {
    document.getElementById('out').textContent = 'clicked:' + document.getElementById('name').value;
  });
</script>`;

function stateDirectory() {
  const directory = path.join(CACHE, `dom-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

// A workspace with one fixture file, one file that is not a fixture, and a
// symlink that points outside the workspace.
function workspace(t) {
  const root = fs.mkdtempSync(path.join(CACHE, 'ws-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'fixture.html'), '<!doctype html><title>File fixture</title><p>from a file</p>');
  fs.writeFileSync(path.join(root, 'notes.txt'), 'not a fixture');
  fs.writeFileSync(path.join(path.dirname(root), 'outside.html'), '<!doctype html><title>Outside</title>');
  try {
    fs.symlinkSync(path.join(path.dirname(root), 'outside.html'), path.join(root, 'escape.html'));
  } catch { /* a host without symlinks simply has no escape fixture */ }
  return root;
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
  const client = new Client({ name: 'project-tools-browser-dom-test', version: '1' });
  await client.connect(wire);
  return client;
}

async function session(t, transport, root) {
  const state = stateDirectory();
  const browserAccess = transport.kind === 'playwright'
    ? { sharedBrowser: true, assertCurrent: () => {},
      transport: { kind: 'playwright', modulesRoot, sha256: await piTreeDigest(modulesRoot) } }
    : { sharedBrowser: true, assertCurrent: () => {} };
  const tools = await startProjectTools({ workspace: root, dependencies: deps, coreDir: CORE,
    temporaryRoot: state, browserAccess });
  t.after(() => tools.close());
  tools.activate('session');
  const client = await connect(tools);
  t.after(() => client.close());
  // The server closes before its state directory is removed.
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const call = async (args) => {
    const result = await client.callTool({ name: 'browser', arguments: args });
    return { isError: result.isError === true, body: JSON.parse(result.content[0].text) };
  };
  return { call };
}

const TRANSPORTS = [
  { name: 'the DevTools transport', kind: 'cdp', skip: browserMissing },
  { name: 'the Playwright transport', kind: 'playwright', skip: browserMissing || playwrightMissing },
];

for (const transport of TRANSPORTS) {
  test(`${transport.name} answers the UI-testing operations`, { skip: transport.skip, timeout: 300_000 }, async (t) => {
    const root = workspace(t);
    const { call } = await session(t, transport, root);

    const opened = await call({ op: 'open', html: FIXTURE });
    assert.equal(opened.isError, false, JSON.stringify(opened.body));
    assert.equal((await call({ op: 'title' })).body.title, 'UI fixture');

    // A DOM snapshot names the elements a test can address.
    const snapshot = await call({ op: 'snapshot' });
    assert.equal(snapshot.isError, false, JSON.stringify(snapshot.body));
    const entries = snapshot.body.entries;
    assert.ok(Array.isArray(entries) && entries.length > 0, 'the snapshot lists elements');
    const button = entries.find((entry) => entry.id === 'go');
    assert.ok(button, 'the snapshot names the button');
    assert.equal(button.tag, 'button');
    assert.equal(button.text, 'Go');
    const field = entries.find((entry) => entry.id === 'name');
    assert.ok(field, 'the snapshot names the field');
    assert.equal(field.tag, 'input');
    assert.equal(field.value, '');

    // Filling a field sets the value the page sees.
    const filled = await call({ op: 'fill', selector: '#name', value: 'Ada' });
    assert.equal(filled.isError, false, JSON.stringify(filled.body));
    assert.equal(filled.body.value, 'Ada');
    const afterFill = await call({ op: 'snapshot' });
    assert.equal(afterFill.body.entries.find((entry) => entry.id === 'name').value, 'Ada');

    // Clicking dispatches a real pointer event at the element.
    const clicked = await call({ op: 'click', selector: '#go' });
    assert.equal(clicked.isError, false, JSON.stringify(clicked.body));
    assert.match((await call({ op: 'text' })).body.text, /clicked:Ada/);

    // A screenshot of one element is smaller than the whole page.
    const full = await call({ op: 'screenshot' });
    assert.equal(full.isError, false, JSON.stringify(full.body));
    const element = await call({ op: 'screenshot', selector: '#box' });
    assert.equal(element.isError, false, JSON.stringify(element.body));
    assert.ok(Buffer.byteLength(element.body.base64, 'utf8') < Buffer.byteLength(full.body.base64, 'utf8'),
      'the element screenshot is smaller than the full page');

    // A fixture is read from this session's own workspace.
    const fixture = await call({ op: 'open', fixture: 'fixture.html' });
    assert.equal(fixture.isError, false, JSON.stringify(fixture.body));
    assert.equal((await call({ op: 'title' })).body.title, 'File fixture');
    assert.match((await call({ op: 'text' })).body.text, /from a file/);
  });

  test(`${transport.name} refuses every unbounded request`, { skip: transport.skip, timeout: 180_000 }, async (t) => {
    const root = workspace(t);
    const { call } = await session(t, transport, root);
    await call({ op: 'open', html: FIXTURE });

    const refused = async (args, reason) => {
      const result = await call(args);
      assert.equal(result.isError, true, JSON.stringify(result.body));
      assert.equal(result.body.reason, reason, JSON.stringify(result.body));
    };
    // The agent may not name a URL, a script or a protocol method.
    await refused({ op: 'open', url: 'http://example.com/' }, 'BROWSER_ARGUMENT_INVALID');
    await refused({ op: 'open', html: '<p>x</p>', fixture: 'fixture.html' }, 'BROWSER_ARGUMENT_INVALID');
    await refused({ op: 'navigate' }, 'BROWSER_OPERATION_UNKNOWN');
    // A selector is bounded and must exist in the page.
    await refused({ op: 'click', selector: '!!' }, 'BROWSER_SELECTOR_INVALID');
    await refused({ op: 'click', selector: 'x'.repeat(300) }, 'BROWSER_SELECTOR_INVALID');
    await refused({ op: 'click' }, 'BROWSER_ARGUMENT_INVALID');
    await refused({ op: 'click', selector: '#missing' }, 'BROWSER_SELECTOR_NOT_FOUND');
    await refused({ op: 'fill', selector: '#missing', value: 'x' }, 'BROWSER_SELECTOR_NOT_FOUND');
    await refused({ op: 'screenshot', selector: '#missing' }, 'BROWSER_SELECTOR_NOT_FOUND');
    // A value is bounded.
    await refused({ op: 'fill', selector: '#name', value: 'x'.repeat(5000) }, 'BROWSER_VALUE_INVALID');
    // A fixture stays inside this session's workspace.
    await refused({ op: 'open', fixture: '../outside.html' }, 'BROWSER_FIXTURE_INVALID');
    await refused({ op: 'open', fixture: '/etc/passwd' }, 'BROWSER_FIXTURE_INVALID');
    await refused({ op: 'open', fixture: 'notes.txt' }, 'BROWSER_FIXTURE_INVALID');
    await refused({ op: 'open', fixture: 'escape.html' }, 'BROWSER_FIXTURE_INVALID');
    await refused({ op: 'open', fixture: 'missing.html' }, 'BROWSER_FIXTURE_INVALID');

    // The page is untouched by a refused request.
    assert.match((await call({ op: 'text' })).body.text, /Fixture/);
  });
}
