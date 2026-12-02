// A local site is served to the browser from the session's own workspace, over
// one synthetic origin the host answers itself. The page therefore loads its
// own stylesheets, scripts and images, and reaches nothing else.
//
// These tests cover both clients, because the route must behave the same
// whether Chromium is driven by the route's own DevTools client or by the
// staged Playwright runtime. They also cover the tool surface: the agent
// names a workspace path, never a URL.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startBrowserBroker } from './browser-broker.mjs';
import { browserRouteAvailability } from './browser-confinement.mjs';
import { startPlaywrightBrowserBroker } from './browser-playwright.mjs';
import { piTreeDigest } from './pi-tree-digest.mjs';
import { inspectProjectToolDependencies, startProjectTools } from './project-tools.mjs';

const CORE = path.dirname(fileURLToPath(import.meta.url));
// Keep this base short: the project socket path must fit the 108-byte Unix limit.
const CACHE = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
  'codex-desktop-dev', 'pt');
fs.mkdirSync(CACHE, { recursive: true, mode: 0o700 });

const deps = await inspectProjectToolDependencies(process.env.ACP_PROJECT_TOOL_TEST_HOME ?? os.homedir());
const { Client } = deps.require('@modelcontextprotocol/sdk/client/index.js');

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
const availability = await browserRouteAvailability({ temporaryRoot: CACHE });
const browserMissing = availability.available ? false : availability.skipReason;
const playwrightMissing = browserMissing !== false
  ? browserMissing
  : modulesRoot === null ? 'no staged Playwright runtime is installed' : false;

// A local site whose own assets decide what the page shows: the stylesheet
// colours the heading, the script reports that colour and that the image
// decoded, and a request for another origin must never succeed.
const INDEX = `<!doctype html><html><head><meta charset="utf-8"><title>Local site</title>
<link rel="stylesheet" href="style.css"></head><body>
<h1 id="heading">waiting</h1>
<img id="logo" src="logo.svg">
<p id="net">pending</p>
<script src="app.js"></script>
</body></html>`;
const SCRIPT = `
document.getElementById('heading').textContent =
  'colour:' + getComputedStyle(document.getElementById('heading')).color
  + ' image:' + document.getElementById('logo').naturalWidth;
fetch('http://example.com/secret').then(
  function () { document.getElementById('net').textContent = 'LEAKED'; },
  function () { document.getElementById('net').textContent = 'blocked'; });
`;

function site(t) {
  const base = fs.mkdtempSync(path.join(CACHE, 'site-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'workspace');
  const state = path.join(base, 'state');
  fs.mkdirSync(path.join(workspace, 'app'), { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'app', 'index.html'), INDEX);
  fs.writeFileSync(path.join(workspace, 'app', 'style.css'), '#heading { color: rgb(1, 2, 3); }');
  fs.writeFileSync(path.join(workspace, 'app', 'app.js'), SCRIPT);
  fs.writeFileSync(path.join(workspace, 'app', 'logo.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"></svg>');
  return { workspace, state };
}

async function textOf(broker, id) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const snapshot = await broker.call({ op: 'snapshot' });
    const entry = snapshot.entries.find((item) => item.id === id);
    if (entry && entry.text !== '' && entry.text !== 'pending' && entry.text !== 'waiting') return entry.text;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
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
  const client = new Client({ name: 'browser-site-test', version: '1' });
  await client.connect(wire);
  return client;
}

test('the DevTools client serves a local site with its own assets and blocks every other origin',
  { skip: browserMissing, timeout: 180_000 }, async (t) => {
    const { workspace, state } = site(t);
    const broker = await startBrowserBroker({ temporaryRoot: state, workspaceRoot: workspace });
    t.after(() => broker.close());
    const opened = await broker.call({ op: 'open', site: 'app/index.html' });
    assert.equal(opened.loaded, true);
    assert.equal(opened.site, 'app/index.html');
    // The stylesheet and the script are the page's own workspace files: the
    // colour is the one the stylesheet set and the image decoded.
    const heading = await textOf(broker, 'heading');
    assert.match(heading ?? '', /colour:rgb\(1, 2, 3\) image:8/);
    // A request for another origin never succeeds.
    assert.equal(await textOf(broker, 'net'), 'blocked');
    const snapshot = await broker.call({ op: 'snapshot' });
    assert.equal(snapshot.url, 'http://127.0.0.1:39411/app/index.html');
  });

test('the Playwright client serves the same site the same way',
  { skip: playwrightMissing, timeout: 300_000 }, async (t) => {
    const { workspace, state } = site(t);
    const sha256 = await piTreeDigest(modulesRoot);
    const broker = await startPlaywrightBrowserBroker({
      temporaryRoot: state, workspaceRoot: workspace, modulesRoot, sha256,
    });
    t.after(() => broker.close());
    const opened = await broker.call({ op: 'open', site: 'app/index.html' });
    assert.equal(opened.loaded, true);
    assert.equal(opened.site, 'app/index.html');
    const heading = await textOf(broker, 'heading');
    assert.match(heading ?? '', /colour:rgb\(1, 2, 3\) image:8/);
    assert.equal(await textOf(broker, 'net'), 'blocked');
    const snapshot = await broker.call({ op: 'snapshot' });
    assert.equal(snapshot.url, 'http://127.0.0.1:39411/app/index.html');
  });

test('a site entry document outside the workspace is refused', { skip: browserMissing, timeout: 180_000 }, async (t) => {
  const { workspace, state } = site(t);
  const broker = await startBrowserBroker({ temporaryRoot: state, workspaceRoot: workspace });
  t.after(() => broker.close());
  for (const site of ['../outside.html', '/etc/passwd', 'app/index.txt', 'app/../../escape.html']) {
    await assert.rejects(broker.call({ op: 'open', site }),
      (error) => error?.code === 'BROWSER_FIXTURE_INVALID' || error?.code === 'BROWSER_ARGUMENT_INVALID',
      `the site is refused: ${site}`);
  }
});

test('the browser tool takes a site and refuses more than one source',
  { skip: browserMissing, timeout: 180_000 }, async (t) => {
    const workspace = fs.mkdtempSync(path.join(CACHE, 'workspace-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    fs.mkdirSync(path.join(workspace, 'app'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'app', 'index.html'), INDEX);
    fs.writeFileSync(path.join(workspace, 'app', 'style.css'), '#heading { color: rgb(1, 2, 3); }');
    fs.writeFileSync(path.join(workspace, 'app', 'app.js'), SCRIPT);
    fs.writeFileSync(path.join(workspace, 'app', 'logo.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"></svg>');
    const state = path.join(CACHE, `s-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(state, { recursive: true });
    const tools = await startProjectTools({
      workspace, dependencies: deps, coreDir: CORE, temporaryRoot: state,
      browserAccess: { sharedBrowser: true, assertCurrent: () => {} },
    });
    // The state directory is removed only after the server closed, because the
    // close removes the socket directory the server owns.
    t.after(() => tools.close());
    t.after(() => fs.rmSync(state, { recursive: true, force: true }));
    tools.activate('session');
    const client = await connect(tools);
    t.after(() => client.close());
    const call = async (args) => {
      const result = await client.callTool({ name: 'browser', arguments: args });
      return { isError: result.isError === true, body: JSON.parse(result.content[0].text) };
    };
    const opened = await call({ op: 'open', site: 'app/index.html' });
    assert.equal(opened.isError, false, JSON.stringify(opened.body));
    assert.equal(opened.body.site, 'app/index.html');
    // Two sources at once is not a request the route can answer.
    const both = await call({ op: 'open', site: 'app/index.html', html: '<p>x</p>' });
    assert.equal(both.isError, true);
    assert.equal(both.body.reason, 'BROWSER_ARGUMENT_INVALID');
  });
