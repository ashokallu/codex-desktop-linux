// Broker tests. Unit tests need no browser. The live tests start the official
// Chromium inside the two-layer confinement and skip only when it is absent.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BROWSER_OPERATIONS, browserLaunchArguments, classifyBrowserLaunchFailure, devCommandRefusal,
  parseBrowserRequest, redactLaunchDiagnostic, startBrowserBroker,
} from './browser-broker.mjs';
import { browserRouteAvailability, removeConfinementRoot } from './browser-confinement.mjs';
import { descendantsOf, proveSharedBrowserIsolation, readProcessTable } from './browser-proof.mjs';

const CACHE = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
  'codex-desktop-dev', 'browser-broker-tests');
fs.mkdirSync(CACHE, { recursive: true, mode: 0o700 });
const availability = await browserRouteAvailability({ temporaryRoot: CACHE });
const skip = availability.available ? false : availability.skipReason;

function stateDirectory(t) {
  const directory = path.join(CACHE, randomUUID());
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('the broker accepts its fixed operations and refuses every other request shape', () => {
  assert.deepEqual([...BROWSER_OPERATIONS],
    ['open', 'text', 'title', 'snapshot', 'click', 'fill', 'screenshot', 'close']);
  assert.deepEqual(parseBrowserRequest({ op: 'title' }), { op: 'title' });
  assert.deepEqual(parseBrowserRequest({ op: 'open', html: '<p>ok</p>' }),
    { op: 'open', html: '<p>ok</p>', fixture: null, site: null, dev: null });
  assert.deepEqual(parseBrowserRequest({ op: 'open', site: 'app/index.html' }),
    { op: 'open', html: null, fixture: null, site: 'app/index.html', dev: null });
  assert.deepEqual(parseBrowserRequest({ op: 'open', dev: { command: ['run'], cwd: '', port: 5173 } }),
    { op: 'open', html: null, fixture: null, site: null,
      dev: { command: ['run'], cwd: '', port: 5173, path: '/' } });
  assert.deepEqual(parseBrowserRequest({ op: 'click', selector: '#go' }), { op: 'click', selector: '#go' });
  assert.deepEqual(parseBrowserRequest({ op: 'fill', selector: '#name', value: 'Ada' }),
    { op: 'fill', selector: '#name', value: 'Ada' });
  assert.deepEqual(parseBrowserRequest({ op: 'screenshot' }), { op: 'screenshot', selector: null });
  const refused = [
    [{ op: 'evaluate', expression: '1' }, 'BROWSER_OPERATION_UNKNOWN'],
    [{ op: 'OPEN', html: 'x' }, 'BROWSER_OPERATION_UNKNOWN'],
    [{ op: 'text', url: 'file:///etc/passwd' }, 'BROWSER_ARGUMENT_INVALID'],
    [{ op: 'open', url: 'file:///etc/passwd' }, 'BROWSER_ARGUMENT_INVALID'],
    [{ op: 'open', html: 5 }, 'BROWSER_ARGUMENT_INVALID'],
    [{ op: 'open', html: 'a\u0000b' }, 'BROWSER_ARGUMENT_INVALID'],
    [{ op: 'open', html: 'x'.repeat(256 * 1024 + 1) }, 'BROWSER_ARGUMENT_INVALID'],
    // An open names exactly one source.
    [{ op: 'open' }, 'BROWSER_ARGUMENT_INVALID'],
    [{ op: 'open', html: '<p>x</p>', fixture: 'a.html' }, 'BROWSER_ARGUMENT_INVALID'],
    [{ op: 'open', site: 'a.html', html: '<p>x</p>' }, 'BROWSER_ARGUMENT_INVALID'],
    [{ op: 'open', dev: { command: ['run'], cwd: '', port: 5173 }, html: '<p>x</p>' }, 'BROWSER_ARGUMENT_INVALID'],
    [{ op: 'open', dev: { command: ['run'], cwd: '..', port: 5173 } }, 'BROWSER_DEV_INVALID'],
    [{ op: 'open', dev: { command: ['run'], cwd: '', port: 80 } }, 'BROWSER_DEV_INVALID'],
    [{ op: 'open', dev: { command: [], cwd: '', port: 5173 } }, 'BROWSER_DEV_INVALID'],
    [{ op: 'open', site: '../escape.html' }, 'BROWSER_FIXTURE_INVALID'],
    [{ op: 'open', site: '/etc/passwd' }, 'BROWSER_FIXTURE_INVALID'],
    [{ op: 'open', site: 'app/index.txt' }, 'BROWSER_FIXTURE_INVALID'],
    [{ op: 'open', fixture: '../escape.html' }, 'BROWSER_FIXTURE_INVALID'],
    [{ op: 'open', fixture: '/etc/passwd' }, 'BROWSER_FIXTURE_INVALID'],
    [{ op: 'click' }, 'BROWSER_ARGUMENT_INVALID'],
    [{ op: 'click', selector: '!!' }, 'BROWSER_SELECTOR_INVALID'],
    [{ op: 'click', selector: 'x'.repeat(300) }, 'BROWSER_SELECTOR_INVALID'],
    [{ op: 'fill', selector: '#name', value: 'x'.repeat(5000) }, 'BROWSER_VALUE_INVALID'],
    ['text', 'BROWSER_ARGUMENT_INVALID'],
    [null, 'BROWSER_ARGUMENT_INVALID'],
    [[], 'BROWSER_ARGUMENT_INVALID'],
  ];
  for (const [request, code] of refused) {
    assert.throws(() => parseBrowserRequest(request), (error) => error.code === code, JSON.stringify(request).slice(0, 80));
  }
});

test('the launch argument list names no sandbox escape and no debugging socket', () => {
  const args = browserLaunchArguments();
  for (const forbidden of ['--no-sandbox', '--no-zygote', '--single-process', '--disable-setuid-sandbox',
    '--disable-namespace-sandbox', '--remote-debugging-port', '--remote-debugging-address', '--proxy-server']) {
    assert.equal(args.some((arg) => arg === forbidden || arg.startsWith(`${forbidden}=`)), false, forbidden);
  }
  assert.ok(args.includes('--remote-debugging-pipe'));
  assert.ok(args.includes('--user-data-dir=/tmp/codex-browser-profile'));
  assert.equal(args.at(-1), 'about:blank');
});

test('a setuid sandbox-helper abort is mapped to the typed refusal with a remedy', () => {
  const refused = classifyBrowserLaunchFailure({
    stderr: '[2:2:1116/142917.382295:FATAL:sandbox/linux/suid/client/setuid_sandbox_host.cc:172] '
      + 'The SUID sandbox helper binary was found, but is not configured correctly. '
      + 'You need to make sure that /opt/google/chrome/chrome-sandbox is owned by root and has mode 4755.',
    temporaryRoot: '/home/someone/.cache/session-1234',
  });
  assert.equal(refused.code, 'BROWSER_SANDBOX_UNPROVEN');
  assert.equal(refused.item, 'setuid-helper');
  assert.match(refused.remedy, /namespace sandbox|setuid/u);
  assert.equal(refused.message.includes('/home/someone'), false);
  assert.equal(refused.diagnostic.includes('/home/someone'), false);
  // A failure the broker cannot classify stays generic rather than claiming
  // the browser's sandbox was at fault.
  const generic = classifyBrowserLaunchFailure({ stderr: 'unexpected exit\n' });
  assert.equal(generic.code, 'BROWSER_LAUNCH_FAILED');
  assert.equal(generic.remedy, null);
  // The route-b setup names the exact failed property.
  const setup = classifyBrowserLaunchFailure({
    stderr: 'CODEX_CONFINEMENT_UNPROVEN scratch-seals\n',
  });
  assert.equal(setup.code, 'BROWSER_SANDBOX_UNPROVEN');
  assert.equal(setup.item, 'scratch-seals');
});

test('a launch diagnostic drops session and worktree paths before display', () => {
  const text = 'open /home/sandbox/work/ct_01abc/session-42/root/opt failed 1234567';
  const redacted = redactLaunchDiagnostic(text, ['/home/sandbox/work/ct_01abc/session-42']);
  assert.equal(redacted.includes('/home/sandbox'), false);
  assert.equal(redacted.includes('session-42'), false);
  assert.equal(redacted.includes('1234567'), false);
});

test('the development-server command check inspects wrappers and the full argv', () => {
  for (const command of [
    ['/opt/google/chrome/chrome'],
    ['google-chrome-stable'],
    ['chromium-browser', '--headless'],
    ['env', 'HOME=/tmp', 'google-chrome'],
    ['sh', '-c', 'exec google-chrome --no-sandbox'],
    ['npx', 'chrome-headless-shell'],
    ['/usr/bin/node', 'server.js', '--disable-setuid-sandbox'],
    ['bash', '-lc', 'npx playwright test'],
  ]) {
    assert.notEqual(devCommandRefusal(command), null, JSON.stringify(command));
  }
  for (const command of [
    ['/usr/bin/node', 'server.js', '5150'],
    ['npm', 'run', 'dev'],
    ['/bin/sh', '-c', 'node ./server.js'],
  ]) {
    assert.equal(devCommandRefusal(command), null, JSON.stringify(command));
  }
});

test('a state directory that is not absolute is refused before any launch', async () => {
  await assert.rejects(startBrowserBroker({ temporaryRoot: 'relative/state' }), { code: 'BROWSER_STATE_INVALID' });
});

test('the proof refuses a leader with no browser and an invalid leader', () => {
  assert.deepEqual(
    { ok: proveSharedBrowserIsolation({ leaderPid: process.pid, requireRenderer: false }).ok,
      code: proveSharedBrowserIsolation({ leaderPid: process.pid, requireRenderer: false }).code },
    { ok: false, code: 'BROWSER_PROCESS_NOT_FOUND' });
  assert.equal(proveSharedBrowserIsolation({ leaderPid: 0 }).code, 'BROWSER_PROOF_INPUT_INVALID');
});

test('the proof refuses a look-alike browser that is not the shared executable', async (t) => {
  // A plain node process with the debugging-pipe flag is not a confined browser.
  const leader = spawn('sh', ['-c', "node -e 'setTimeout(() => {}, 30000)' -- --remote-debugging-pipe & wait"],
    { stdio: 'ignore' });
  t.after(() => leader.kill('SIGKILL'));
  await new Promise((resolve) => setTimeout(resolve, 600));
  const result = proveSharedBrowserIsolation({ leaderPid: leader.pid, requireRenderer: false });
  assert.equal(result.ok, false);
  // The look-alike is not the shared browser's executable, so it is not
  // mistaken for the browser at all.
  assert.equal(result.code, 'BROWSER_PROCESS_NOT_FOUND');
});

test('a live browser proves its renderer sandbox and answers only the fixed operations',
  { skip, timeout: 120_000 }, async (t) => {
    const directory = stateDirectory(t);
    const broker = await startBrowserBroker({ temporaryRoot: directory });
    t.after(() => broker.close());
    const proof = await broker.proof();
    assert.equal(proof.route, availability.route);
    assert.equal(proof.rendererSeccompFiltered, true);
    assert.equal(proof.rendererUserNamespaceSeparate, true);
    assert.equal(proof.browserNamespacesSeparate, true);
    assert.equal(proof.networkDevicesLoopbackOnly, true);
    assert.equal(proof.listenerCount, 0);
    assert.equal(proof.noSandboxFlag, false);
    assert.ok(proof.rendererCount >= 1);

    await broker.call({ op: 'open', html: '<!doctype html><title>Probe Title</title><body><p>visible offline text</p></body>' });
    assert.deepEqual(await broker.call({ op: 'title' }), { title: 'Probe Title' });
    assert.match((await broker.call({ op: 'text' })).text, /visible offline text/);
    const shot = await broker.call({ op: 'screenshot' });
    assert.equal(shot.mimeType, 'image/png');
    assert.equal(Buffer.from(shot.base64, 'base64').subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

    await assert.rejects(broker.call({ op: 'evaluate', expression: '1' }), { code: 'BROWSER_OPERATION_UNKNOWN' });
    await assert.rejects(broker.call({ op: 'open', url: 'file:///etc/passwd' }), { code: 'BROWSER_ARGUMENT_INVALID' });
    assert.deepEqual(await broker.call({ op: 'title' }), { title: 'Probe Title' });

    await broker.call({ op: 'close' });
    await assert.rejects(broker.call({ op: 'text' }), { code: 'BROWSER_CLOSED' });
    assert.deepEqual(fs.readdirSync(directory), []);
  });

test('broker shutdown refuses to signal an already-exited child (WP3-13)',
  { skip, timeout: 120_000 }, async (t) => {
  const directory = stateDirectory(t);
  const broker = await startBrowserBroker({ temporaryRoot: directory });
  // Close the broker normally first so child exits
  await broker.close();

  // Mock process.kill to verify that closing an already exited/closed broker never signals
  const killedPids = [];
  t.mock.method(process, 'kill', (pid, sig) => {
    killedPids.push({ pid, sig });
    return true;
  });
  await broker.close();
  assert.equal(killedPids.length, 0, 'process.kill must not be called when child is already closed/null');
});

test('a failed broker cleanup can be retried to terminal proof and closes the pinned workspace',
  { skip, timeout: 120_000 }, async (t) => {
    const directory = stateDirectory(t);
    const workspace = fs.mkdtempSync(path.join(CACHE, 'workspace-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    let failCleanup = true;
    let cleanupCalls = 0;
    const broker = await startBrowserBroker({
      temporaryRoot: directory,
      workspaceRoot: workspace,
      removeRoot: (root, state) => {
        cleanupCalls += 1;
        if (failCleanup) throw Object.assign(Error('injected cleanup failure'), { code: 'BROWSER_CLEANUP_UNCONFIRMED' });
        return removeConfinementRoot(root, state);
      },
    });
    t.after(() => { failCleanup = false; return broker.close().catch(() => {}); });
    const pinnedFd = broker._pinnedWorkspaceFd();
    assert.ok(Number.isSafeInteger(pinnedFd) && pinnedFd >= 0);
    await assert.rejects(broker.close(), { code: 'BROWSER_CLEANUP_UNCONFIRMED' });
    assert.equal(broker.closed, false);
    assert.throws(() => fs.fstatSync(pinnedFd), (error) => error.code === 'EBADF',
      'the pinned workspace descriptor is closed on the failed exit path');
    await assert.rejects(broker.close(), { code: 'BROWSER_CLEANUP_UNCONFIRMED' });
    failCleanup = false;
    await broker.close();
    assert.equal(broker.closed, true);
    assert.ok(cleanupCalls >= 3);
    assert.deepEqual(fs.readdirSync(directory), []);
  });

test('the broker exit guard closes the session before the next operation',
  { skip, timeout: 120_000 }, async (t) => {
    const broker = await startBrowserBroker({ temporaryRoot: stateDirectory(t) });
    t.after(() => broker.close().catch(() => {}));
    const leaderPid = broker.pid;
    assert.ok(leaderPid);
    broker._closePipes();
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try { process.kill(leaderPid, 0); } catch { break; }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // With the exit guard the broker reports the closed session; without it,
    // proof would fall through to the launch proof and report
    // BROWSER_ISOLATION_UNPROVEN instead.
    await assert.rejects(broker.proof(), { code: 'BROWSER_CLOSED' });
    await assert.rejects(broker.call({ op: 'text' }), { code: 'BROWSER_CLOSED' });
    await broker.close().catch(() => {});
  });

test('the broker signals the live child group on close (signal guard positive)',
  { skip, timeout: 120_000 }, async (t) => {
    const broker = await startBrowserBroker({ temporaryRoot: stateDirectory(t) });
    t.after(() => broker.close().catch(() => {}));
    const leaderPid = broker.pid;
    assert.ok(leaderPid);
    const realKill = process.kill.bind(process);
    const calls = [];
    t.mock.method(process, 'kill', (pid, signal) => {
      calls.push([pid, signal]);
      return realKill(pid, signal);
    });
    await broker.close();
    assert.ok(calls.some(([pid, signal]) => pid === -leaderPid && signal === 'SIGKILL'),
      'a live close signals the browser process group');
  });

test('fault test: Chrome exits on CDP debugging pipe EOF without leaking orphans (WP3-20)',
  { skip, timeout: 60_000 }, async (t) => {
    const directory = stateDirectory(t);
    const broker = await startBrowserBroker({ temporaryRoot: directory });
    const leaderPid = broker.pid;
    assert.ok(leaderPid);
    const table = readProcessTable();
    const children = descendantsOf(leaderPid, table);

    // Simulate broker crash / EOF on debugging pipe
    broker._closePipes();

    let exited = false;
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        process.kill(leaderPid, 0);
      } catch {
        exited = true;
        break;
      }
    }
    assert.equal(exited, true, 'browser leader exited on debugging pipe EOF');

    const afterTable = readProcessTable();
    for (const pid of children) {
      assert.equal(afterTable.has(pid), false, `descendant ${pid} should have exited`);
    }
    await broker.close().catch(() => {});
  });
