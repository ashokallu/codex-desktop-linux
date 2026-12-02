// A running development server, hosted beside the browser.
//
// The server runs inside the browser's own namespace, in a root of its own
// with the workspace in it. The browser reaches it over that namespace's
// loopback, so the page is served by a live process rather than by bytes the
// host injected. These tests cover both clients, because the route must
// behave the same way whichever one drives the browser, and they cover the
// boundary the route must not move.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildCompanionPlan, browserRouteAvailability, createConfinementRoot, removeConfinementRoot,
  spawnConfinedCommand, stageCompanion,
} from './browser-confinement.mjs';
import { startBrowserBroker } from './browser-broker.mjs';
import { startPlaywrightBrowserBroker } from './browser-playwright.mjs';
import { piTreeDigest } from './pi-tree-digest.mjs';

const CORE = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
  'codex-desktop-dev', 'pt');
fs.mkdirSync(CACHE, { recursive: true, mode: 0o700 });

// The server answers with its own name and reports whether it can reach the
// network. Inside the browser's namespace it cannot: the namespace has one
// loopback device and no route out.
const SERVER = `
const http = require('http');
const port = Number(process.argv[2]);
http.createServer((req, res) => {
  let reachable = 'blocked';
  try {
    const socket = require('net').connect(80, '93.184.216.34');
    socket.on('connect', () => { reachable = 'reached'; socket.destroy(); });
    socket.on('error', () => {});
  } catch { reachable = 'blocked'; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><head><title>dev server</title></head><body>' +
    '<h1 id="heading">dev-server</h1><p id="path">' + req.url + '</p>' +
    '<script>fetch("http://example.com/secret").then(function(){document.getElementById("net").textContent="LEAKED"},' +
    'function(){document.getElementById("net").textContent="blocked"})</script>' +
    '<p id="net">pending</p></body></html>');
}).listen(port, '127.0.0.1');
`;

// The server the agent asks for also tries to write, so the page reports
// exactly what the route let it do. A read-only session sees the refusal.
const WRITING_SERVER = `
const fs = require('fs');
const http = require('http');
const port = Number(process.argv[2]);
let outcome = 'wrote';
try { fs.writeFileSync('/opt/workspace/server-probe', 'probe'); }
catch (error) { outcome = error.code === 'EROFS' ? 'refused' : 'failed'; }
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><head><title>dev server</title></head><body>' +
    '<h1 id="heading">dev-server</h1><p id="probe">' + outcome + '</p></body></html>');
}).listen(port, '127.0.0.1');
`;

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
// Route b refuses the development server at route selection: it has no
// second mount namespace for the companion and cannot bring its loopback up.
// The route-aware suites therefore skip with the typed reason instead of
// failing after a launch.
const browserMissing = availability.available
  ? (availability.route === 'bwrap'
    ? 'the development server is refused on the bubblewrap route (BROWSER_DEV_ROUTE_UNAVAILABLE)'
    : false)
  : availability.skipReason;
const playwrightMissing = browserMissing !== false
  ? browserMissing
  : modulesRoot === null ? 'no staged Playwright runtime is installed' : false;

function workspaceFor(t) {
  const base = fs.mkdtempSync(path.join(CACHE, 'dev-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'workspace');
  const state = path.join(base, 'state');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'server.js'), SERVER);
  return { workspace, state };
}

async function textOf(broker, id) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const snapshot = await broker.call({ op: 'snapshot' });
    const entry = snapshot.entries.find((item) => item.id === id);
    if (entry && entry.text !== '' && entry.text !== 'pending') return entry.text;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

// The host must not be able to reach the server: its socket lives in the
// browser's namespace, not on the host.
function hostCannotReach(port) {
  return new Promise((resolve) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/', timeout: 2000 }, (response) => {
      response.resume();
      resolve(false);
    });
    request.on('timeout', () => { request.destroy(); resolve(true); });
    request.on('error', () => resolve(true));
  });
}

test('the DevTools client opens a running development server beside the browser',
  { skip: browserMissing, timeout: 180_000 }, async (t) => {
    const { workspace, state } = workspaceFor(t);
    const port = 39571;
    const broker = await startBrowserBroker({
      temporaryRoot: state, workspaceRoot: workspace,
      writeAuthority: { workspace, mode: 'rw', overlays: [] },
    });
    t.after(() => broker.close());
    const opened = await broker.call({
      op: 'open',
      dev: { command: ['/usr/bin/node', 'server.js', String(port)], cwd: '', port, path: '/app' },
    });
    assert.equal(opened.loaded, true);
    assert.equal(opened.dev.port, port);
    // The page is served by the live server, not by bytes the host injected.
    assert.match(await textOf(broker, 'heading') ?? '', /dev-server/);
    assert.match(await textOf(broker, 'path') ?? '', /\/app/);
    // The page cannot reach the network: the namespace has no route out.
    assert.equal(await textOf(broker, 'net'), 'blocked');
    // The browser's own tree still holds no listening socket, and the server
    // that does listen is bound to the namespace's loopback.
    const evidence = await broker.proof();
    assert.equal(evidence.listenerCount, 0);
    assert.ok(evidence.companionListenerCount >= 1, 'the development server listens inside the namespace');
    // The host cannot reach the server from outside the namespace.
    assert.equal(await hostCannotReach(port), true);
  });

test('the Playwright client opens the same running development server',
  { skip: playwrightMissing, timeout: 300_000 }, async (t) => {
    const { workspace, state } = workspaceFor(t);
    const port = 39572;
    const sha256 = await piTreeDigest(modulesRoot);
    const broker = await startPlaywrightBrowserBroker({
      temporaryRoot: state, workspaceRoot: workspace, modulesRoot, sha256,
      writeAuthority: { workspace, mode: 'rw', overlays: [] },
    });
    t.after(() => broker.close());
    const opened = await broker.call({
      op: 'open',
      dev: { command: ['/usr/bin/node', 'server.js', String(port)], cwd: '', port, path: '/app' },
    });
    assert.equal(opened.loaded, true);
    assert.match(await textOf(broker, 'heading') ?? '', /dev-server/);
    assert.match(await textOf(broker, 'path') ?? '', /\/app/);
    assert.equal(await textOf(broker, 'net'), 'blocked');
    const evidence = await broker.proof();
    assert.equal(evidence.listenerCount, 0);
    assert.ok(evidence.companionListenerCount >= 1, 'the development server listens inside the namespace');
    assert.equal(await hostCannotReach(port), true);
  });

test('a development server outside the workspace, or on a privileged port, is refused',
  { skip: browserMissing, timeout: 180_000 }, async (t) => {
    const { workspace, state } = workspaceFor(t);
    const broker = await startBrowserBroker({ temporaryRoot: state, workspaceRoot: workspace });
    t.after(() => broker.close());
    const refused = [
      { command: ['/usr/bin/node', 'server.js', '39573'], cwd: '../..', port: 39573 },
      { command: ['/usr/bin/node', 'server.js', '39574'], cwd: '', port: 80 },
      { command: [], cwd: '', port: 39574 },
      { command: ['/usr/bin/node', 'server.js', '39575'], cwd: '', port: 39575, extra: 'field' },
    ];
    for (const dev of refused) {
      await assert.rejects(broker.call({ op: 'open', dev }),
        (error) => error?.code === 'BROWSER_DEV_INVALID',
        `the development server is refused: ${JSON.stringify(dev)}`);
    }
    // A source that mixes a server with another source is refused too.
    await assert.rejects(broker.call({ op: 'open', html: '<p>x</p>',
      dev: { command: ['/usr/bin/node', 'server.js', '39576'], cwd: '', port: 39576 } }),
    (error) => error?.code === 'BROWSER_ARGUMENT_INVALID');
  });

// The development server is the agent's own command, so a probe inside it is
// exactly what an agent could do through the route. Each case writes under
// its own name, so one case never answers for another.
function probeCommand(tag) {
  const script = [
    `if (: > /opt/workspace/${tag}-root) 2>/dev/null; then echo root=wrote; else echo root=refused; fi`,
    `if (: > /opt/workspace/.git/${tag}-git) 2>/dev/null; then echo git=wrote; else echo git=refused; fi`,
    `if (: > /opt/workspace/scoped/${tag}-scoped) 2>/dev/null; then echo scoped=wrote; else echo scoped=refused; fi`,
    `if (: > /opt/workspace/locked/${tag}-locked) 2>/dev/null; then echo locked=wrote; else echo locked=refused; fi`,
    `if (: > /opt/workspace/scoped/inner/${tag}-inner) 2>/dev/null; then echo inner=wrote; else echo inner=refused; fi`,
    `if (: > /opt/${tag}-opt) 2>/dev/null; then echo opt=wrote; else echo opt=refused; fi`,
  ].join('; ');
  return ['/bin/sh', '-c', script];
}

// Runs the confinement with a development server beside it and reports what
// the server could write.
async function runCompanion(t, { authority, command }) {
  const stateDirectory = fs.mkdtempSync(path.join(CACHE, 'confine-'));
  const root = path.join(stateDirectory, 'root');
  createConfinementRoot(root);
  t.after(() => {
    try { removeConfinementRoot(root, stateDirectory); } catch { /* the mount is already gone */ }
    fs.rmSync(stateDirectory, { recursive: true, force: true });
  });
  const plan = buildCompanionPlan({ authority });
  stageCompanion(root, { command, cwd: '', plan });
  const child = spawnConfinedCommand({
    root, command: '/bin/sh', args: ['-c', 'sleep 2; echo browser-done'],
    companion: plan, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  return { code, stdout, stderr };
}

test('the development server holds the session write authority, and no more',
  { skip: browserMissing, timeout: 180_000 }, async (t) => {
    const base = fs.mkdtempSync(path.join(CACHE, 'scope-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const workspace = path.join(base, 'workspace');
    const locked = path.join(base, 'locked');
    const scoped = path.join(base, 'scoped');
    fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'locked'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'scoped'), { recursive: true });
    fs.mkdirSync(locked, { recursive: true });
    fs.mkdirSync(path.join(scoped, 'inner'), { recursive: true });

    // A read-only session: the workspace, the Git entry and the narrow root
    // are all read-only, so the server cannot write anything.
    const readOnly = await runCompanion(t, {
      command: probeCommand('readonly'),
      authority: {
        workspace, mode: 'ro',
        overlays: [{ source: path.join(workspace, '.git'), relative: '.git', mode: 'ro' }],
      },
    });
    assert.equal(readOnly.code, 0, readOnly.stderr.slice(0, 400));
    assert.match(readOnly.stdout, /browser-done/);
    assert.match(readOnly.stdout, /root=refused/);
    assert.match(readOnly.stdout, /git=refused/);
    assert.match(readOnly.stdout, /scoped=refused/);
    assert.match(readOnly.stdout, /opt=refused/);
    assert.equal(fs.existsSync(path.join(workspace, 'readonly-root')), false);
    assert.equal(fs.existsSync(path.join(workspace, '.git', 'readonly-git')), false);
    assert.equal(fs.existsSync(path.join(workspace, 'scoped', 'readonly-scoped')), false);

    // A writable session: the workspace is writable, the Git entry is not.
    const writable = await runCompanion(t, {
      command: probeCommand('writable'),
      authority: {
        workspace, mode: 'rw',
        overlays: [{ source: path.join(workspace, '.git'), relative: '.git', mode: 'ro' }],
      },
    });
    assert.equal(writable.code, 0, writable.stderr.slice(0, 400));
    assert.match(writable.stdout, /root=wrote/);
    assert.match(writable.stdout, /git=refused/);
    assert.match(writable.stdout, /scoped=wrote/);
    assert.match(writable.stdout, /opt=refused/);
    assert.equal(fs.existsSync(path.join(workspace, 'writable-root')), true);
    assert.equal(fs.existsSync(path.join(workspace, '.git', 'writable-git')), false);

    // A restricted session: only the granted path is writable, and the
    // workspace around it stays read-only.
    const restricted = await runCompanion(t, {
      command: probeCommand('restricted'),
      authority: {
        workspace, mode: 'ro',
        overlays: [
          { source: path.join(workspace, '.git'), relative: '.git', mode: 'ro' },
          { source: scoped, relative: 'scoped', mode: 'rw' },
        ],
      },
    });
    assert.equal(restricted.code, 0, restricted.stderr.slice(0, 400));
    assert.match(restricted.stdout, /root=refused/);
    assert.match(restricted.stdout, /git=refused/);
    assert.match(restricted.stdout, /scoped=wrote/);
    assert.match(restricted.stdout, /opt=refused/);
    assert.equal(fs.existsSync(path.join(workspace, 'restricted-root')), false);
    assert.equal(fs.existsSync(path.join(workspace, '.git', 'restricted-git')), false);
    assert.equal(fs.existsSync(path.join(scoped, 'restricted-scoped')), true);
  });

test('a read-only overlay the session mounts keeps its mode, in the session order',
  { skip: browserMissing, timeout: 180_000 }, async (t) => {
    const base = fs.mkdtempSync(path.join(CACHE, 'overlay-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const workspace = path.join(base, 'workspace');
    const locked = path.join(base, 'locked');
    const scoped = path.join(base, 'scoped');
    fs.mkdirSync(path.join(workspace, 'locked'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'scoped'), { recursive: true });
    fs.mkdirSync(locked, { recursive: true });
    fs.mkdirSync(path.join(scoped, 'inner'), { recursive: true });
    // The session mounts a read-only directory over one place in a writable
    // workspace, a writable one over another, and a read-only one inside
    // that. The order is the session's: the read-only mount is applied after
    // the writable one, so it covers it.
    const result = await runCompanion(t, {
      command: probeCommand('overlay'),
      authority: {
        workspace, mode: 'rw',
        overlays: [
          { source: locked, relative: 'locked', mode: 'ro' },
          { source: scoped, relative: 'scoped', mode: 'rw' },
          { source: path.join(scoped, 'inner'), relative: 'scoped/inner', mode: 'ro' },
        ],
      },
    });
    assert.equal(result.code, 0, result.stderr.slice(0, 400));
    // The workspace itself is writable.
    assert.match(result.stdout, /root=wrote/);
    // The read-only overlay is not, even though the workspace around it is.
    assert.match(result.stdout, /locked=refused/);
    // The writable overlay is, and the read-only mount inside it still wins.
    assert.match(result.stdout, /scoped=wrote/);
    assert.match(result.stdout, /inner=refused/);
    assert.equal(fs.existsSync(path.join(workspace, 'overlay-root')), true);
    assert.equal(fs.existsSync(path.join(locked, 'overlay-locked')), false);
    assert.equal(fs.existsSync(path.join(scoped, 'overlay-scoped')), true);
    assert.equal(fs.existsSync(path.join(scoped, 'inner', 'overlay-inner')), false);
  });

test('a mount point with a symbolic link in its path refuses the development server',
  { skip: browserMissing, timeout: 180_000 }, async (t) => {
    const { workspace, state } = workspaceFor(t);
    fs.symlinkSync('/tmp', path.join(workspace, 'escape'));
    const broker = await startBrowserBroker({
      temporaryRoot: state, workspaceRoot: workspace,
      writeAuthority: {
        workspace, mode: 'rw',
        overlays: [{ source: '/elsewhere/app', relative: 'escape/sub', mode: 'rw' }],
      },
    });
    t.after(() => broker.close());
    await assert.rejects(broker.call({
      op: 'open',
      dev: { command: ['/usr/bin/node', 'server.js', '39584'], cwd: '', port: 39584, path: '/' },
    }), (error) => error?.code === 'BROWSER_DEV_SCOPE_REFUSED');
  });

test('a read-only session cannot write through its own development server',
  { skip: browserMissing, timeout: 180_000 }, async (t) => {
    const { workspace, state } = workspaceFor(t);
    fs.writeFileSync(path.join(workspace, 'server.js'), WRITING_SERVER);
    const broker = await startBrowserBroker({
      temporaryRoot: state, workspaceRoot: workspace,
      writeAuthority: { workspace, mode: 'ro', overlays: [] },
    });
    t.after(() => broker.close());
    const opened = await broker.call({
      op: 'open',
      dev: { command: ['/usr/bin/node', 'server.js', '39581'], cwd: '', port: 39581, path: '/' },
    });
    assert.equal(opened.loaded, true);
    assert.equal(await textOf(broker, 'probe'), 'refused');
    // The host workspace never saw the write.
    assert.equal(fs.existsSync(path.join(workspace, 'server-probe')), false);
  });

test('the development server is refused when the session write authority cannot be enforced',
  { skip: browserMissing, timeout: 180_000 }, async (t) => {
    const { workspace, state } = workspaceFor(t);
    // A malformed authority is refused rather than guessed at.
    const malformed = await startBrowserBroker({
      temporaryRoot: state, workspaceRoot: workspace, writeAuthority: { workspace, mode: 'yes', overlays: [] },
    });
    t.after(() => malformed.close());
    await assert.rejects(malformed.call({
      op: 'open',
      dev: { command: ['/usr/bin/node', 'server.js', '39582'], cwd: '', port: 39582, path: '/' },
    }), (error) => error?.code === 'BROWSER_DEV_SCOPE_REFUSED');
    // A Git entry that cannot be mounted read-only is refused too.
    const unmountable = await startBrowserBroker({
      temporaryRoot: state, workspaceRoot: workspace,
      writeAuthority: {
        workspace, mode: 'rw',
        overlays: [{ source: path.join(workspace, '.git'), relative: '.git', mode: 'ro' }],
      },
    });
    t.after(() => unmountable.close());
    await assert.rejects(unmountable.call({
      op: 'open',
      dev: { command: ['/usr/bin/node', 'server.js', '39583'], cwd: '', port: 39583, path: '/' },
    }), (error) => error?.code === 'BROWSER_DEV_SCOPE_REFUSED');
  });
