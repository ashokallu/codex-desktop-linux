import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  BROWSER_DEV_ROUTE_UNAVAILABLE, BROWSER_SANDBOX_UNPROVEN, BWRAP, CONFINED_UID, ConfinementRefusal,
  SHARED_BROWSER_DIRECTORY, SHARED_BROWSER_EXECUTABLE, admitConfinementRoute,
  assertBrowserConfinementAdmission, assertDevelopmentServerRoute, assertRootOwnedExecutable,
  assertSharedBrowserExecutable, browserRouteAvailability, buildCompanionPlan, buildConfinedCommand,
  cleanupAdmissionRoot, createConfinementRoot, normalizeWriteAuthority, normalizeBinds,
  probeBwrapChromiumSandbox, probeConfinementCapabilities, removeConfinementRoot, spawnConfinedCommand,
} from './browser-confinement.mjs';
import { bwrapMountTable, parseBwrapArgv } from './bubblewrap-argv.mjs';

const STATE = path.join(os.homedir(), '.cache', 'codex-desktop-dev', 'browser-confinement-tests');
fs.mkdirSync(STATE, { recursive: true, mode: 0o700 });
const probe = probeConfinementCapabilities();
const availability = await browserRouteAvailability({ temporaryRoot: STATE });
const skipConfined = availability.available ? false : availability.skipReason;
const skipBrowser = fs.existsSync(SHARED_BROWSER_EXECUTABLE) ? false
  : 'the shared system browser is not installed at its verified path';

function runConfined(root, command, args, binds = []) {
  return new Promise((resolve, reject) => {
    const child = spawnConfinedCommand({ root, command, args, binds, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('a confined command sees a narrow, read-only root: no host home, loopback only, uid 1000, no-exec scratch', { skip: skipConfined }, async (t) => {
  const stateDirectory = fs.mkdtempSync(path.join(STATE, 'narrow-'));
  const root = path.join(stateDirectory, 'root');
  createConfinementRoot(root);
  t.after(() => {
    removeConfinementRoot(root, stateDirectory);
    fs.rmSync(stateDirectory, { recursive: true, force: true });
  });
  const check = [
    'echo uid=$(id -u)',
    '[ -e /home ] && echo home=present || echo home=absent',
    `[ -e ${os.homedir()} ] && echo host-home=present || echo host-home=absent`,
    'sed -n "3,\\$p" /proc/net/dev | cut -d: -f1 | tr -d " "',
    '( : > /usr/codex-probe ) 2>/dev/null && echo usr=writable || echo usr=read-only',
    '( : > /codex-root-probe ) 2>/dev/null && echo root=writable || echo root=read-only',
    'grep " /tmp " /proc/self/mountinfo | grep -q noexec && echo tmp=noexec || echo tmp=exec',
    'grep " /usr " /proc/self/mountinfo | grep -q noexec && echo usr-exec=noexec || echo usr-exec=exec',
    '[ -x /opt/google/chrome/chrome ] && echo chrome=present',
    '[ -e /opt/google/chrome/chrome-sandbox ] && echo chrome-sandbox=present || echo chrome-sandbox=absent',
    '[ -e /dev/pts ] && echo dev-pts=present || echo dev-pts=absent',
    'cut -d: -f1,3 /etc/passwd',
    'grep -q "^sandbox:x:1000:$" /etc/group && echo group=ok || echo group=missing',
  ].join('; ');
  const result = await runConfined(root, '/bin/sh', ['-c', check]);
  assert.equal(result.code, 0, result.stderr.slice(0, 400));
  const lines = result.stdout.trim().split('\n');
  assert.ok(lines.includes('uid=1000'), result.stdout);
  assert.ok(lines.includes('home=absent'), result.stdout);
  assert.ok(lines.includes('host-home=absent'), result.stdout);
  assert.deepEqual(lines.filter((line) => /^[a-z0-9]+$/u.test(line) && !line.includes('=')), ['lo'], result.stdout);
  assert.ok(lines.includes('usr=read-only'), result.stdout);
  assert.ok(lines.includes('root=read-only'), result.stdout);
  assert.ok(lines.includes('tmp=noexec'), result.stdout);
  assert.ok(lines.includes('usr-exec=exec'), result.stdout);
  assert.ok(lines.includes('chrome=present'), result.stdout);
  assert.ok(lines.includes('chrome-sandbox=absent'), result.stdout);
  assert.ok(lines.includes('dev-pts=absent'), result.stdout);
  assert.ok(lines.includes('sandbox:1000'), result.stdout);
  assert.ok(lines.includes('group=ok'), result.stdout);
});

test('the shared browser path is the root-owned system install and nothing else', { skip: skipBrowser }, () => {
  assert.doesNotThrow(() => assertSharedBrowserExecutable());
  assert.throws(() => assertSharedBrowserExecutable('/bin/sh'), (error) => error instanceof ConfinementRefusal
    && error.code === 'BROWSER_EXECUTABLE_REFUSED');
  assert.throws(() => assertSharedBrowserExecutable('/opt/google/chrome/../chrome/chrome'), ConfinementRefusal);
});

test('confinement roots are removed only inside the broker state directory', { skip: skipConfined }, () => {
  const stateDirectory = fs.mkdtempSync(path.join(STATE, 'guard-'));
  assert.throws(() => removeConfinementRoot('/etc', stateDirectory), (error) => error instanceof ConfinementRefusal
    && error.code === 'BROWSER_CLEANUP_REFUSED');
  assert.ok(fs.existsSync('/etc/passwd'));
  fs.rmSync(stateDirectory, { recursive: true, force: true });
});

test('binds are read-only and limited to /opt, so no writable path reaches the shared browser', () => {
  const refused = [
    { source: '/home/user', target: '/opt/home', writable: true },
    { source: '/home/user', target: '/job/out', writable: true },
    { source: '/home/user', target: '/home/user', writable: false },
    { source: '/home/user/../etc', target: '/opt/etc' },
  ];
  for (const bind of refused) {
    assert.throws(() => normalizeBinds([bind]),
      (error) => error instanceof ConfinementRefusal && error.code === 'BROWSER_BIND_INVALID', JSON.stringify(bind));
  }
  assert.deepEqual(normalizeBinds([{ source: '/usr/share/fonts', target: '/opt/fonts' }]),
    [{ source: '/usr/share/fonts', target: '/opt/fonts', writable: false }]);
});

test('the session write authority is read-only unless the session granted a write', () => {
  // A missing authority is read-only, so an unknown caller never gains a
  // write grant by accident.
  for (const missing of [null, undefined]) {
    const authority = normalizeWriteAuthority(missing);
    assert.equal(authority.workspace, null);
    assert.equal(authority.mode, 'ro');
    assert.deepEqual([...authority.overlays], []);
  }
  const granted = normalizeWriteAuthority({
    workspace: '/work',
    mode: 'rw',
    overlays: [{ source: '/work/.git', relative: '.git', mode: 'ro' }],
  });
  assert.equal(granted.workspace, '/work');
  assert.equal(granted.mode, 'rw');
  assert.deepEqual([...granted.overlays], [{ source: '/work/.git', relative: '.git', mode: 'ro', optional: false }]);
  // A malformed authority is refused rather than guessed at.
  for (const refused of [
    { mode: 'yes' },
    { workspace: 'relative' },
    { workspace: '/work', mode: 'rw', overlays: 'app' },
    { workspace: '/work', mode: 'rw', overlays: [{ source: '/work/app', relative: '../escape', mode: 'rw' }] },
    { workspace: '/work', mode: 'rw', overlays: [{ source: '/work/app', relative: '/absolute', mode: 'rw' }] },
    { workspace: '/work', mode: 'rw', overlays: [{ source: 'relative', relative: 'app', mode: 'rw' }] },
    { workspace: '/work', mode: 'rw', overlays: [{ source: '/work/app', relative: 'app' }] },
  ]) {
    assert.throws(() => normalizeWriteAuthority(refused),
      (error) => error instanceof ConfinementRefusal && error.code === 'BROWSER_WRITE_AUTHORITY_INVALID',
      JSON.stringify(refused));
  }
});

test('the development server mount table is the session table and nothing more', () => {
  const stateDirectory = fs.mkdtempSync(path.join(STATE, 'plan-'));
  const workspace = path.join(stateDirectory, 'workspace');
  fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'locked'), { recursive: true });
  // A read-only session gets a read-only workspace and a read-only Git entry.
  const readOnly = buildCompanionPlan({
    authority: {
      workspace,
      mode: 'ro',
      overlays: [{ source: path.join(workspace, '.git'), relative: '.git', mode: 'ro' }],
    },
  });
  assert.equal(readOnly.mode, 'ro');
  assert.deepEqual(readOnly.overlays.map((entry) => entry.relative), ['.git']);
  // A writable session gets a writable workspace, but the Git entry stays
  // read-only, exactly as in the session's own sandbox, and a read-only
  // overlay keeps its own mode and its place in the order.
  const writable = buildCompanionPlan({
    authority: {
      workspace,
      mode: 'rw',
      overlays: [
        { source: path.join(workspace, '.git'), relative: '.git', mode: 'ro' },
        { source: '/elsewhere/locked', relative: 'locked', mode: 'ro' },
      ],
    },
  });
  assert.equal(writable.mode, 'rw');
  assert.deepEqual(writable.overlays.map((entry) => [entry.relative, entry.mode]), [['.git', 'ro'], ['locked', 'ro']]);
  // A grant that cannot be expressed refuses the route instead of widening it.
  const bare = path.join(stateDirectory, 'bare');
  fs.mkdirSync(bare, { recursive: true });
  assert.throws(() => buildCompanionPlan({
    authority: {
      workspace: bare,
      mode: 'rw',
      overlays: [{ source: path.join(bare, '.git'), relative: '.git', mode: 'ro' }],
    },
  }), (error) => error instanceof ConfinementRefusal && error.code === 'BROWSER_DEV_SCOPE_REFUSED');
  assert.throws(() => buildCompanionPlan({ authority: null }),
    (error) => error instanceof ConfinementRefusal && error.code === 'BROWSER_DEV_SCOPE_REFUSED');
  // A mount point that is not in the workspace cannot be mounted there.
  assert.throws(() => buildCompanionPlan({
    authority: {
      workspace,
      mode: 'ro',
      overlays: [{ source: '/elsewhere/app', relative: 'app', mode: 'rw' }],
    },
  }), (error) => error instanceof ConfinementRefusal && error.code === 'BROWSER_DEV_SCOPE_REFUSED');
  fs.rmSync(stateDirectory, { recursive: true, force: true });
});

test('a linked-worktree session mount table includes read-only git common directory overlay (WP3-22)', () => {
  const stateDirectory = fs.mkdtempSync(path.join(STATE, 'plan-linked-'));
  const mainRepo = path.join(stateDirectory, 'main');
  const commonGitDir = path.join(mainRepo, '.git');
  const worktree = path.join(stateDirectory, 'worktree');
  fs.mkdirSync(commonGitDir, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.mkdirSync(path.join(worktree, '.git-common'), { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(commonGitDir, 'worktrees', 'worktree')}\n`);

  const plan = buildCompanionPlan({
    authority: {
      workspace: worktree,
      mode: 'rw',
      overlays: [
        { source: path.join(worktree, '.git'), relative: '.git', mode: 'ro' },
        { source: commonGitDir, relative: '.git-common', mode: 'ro', optional: true },
      ],
    },
  });
  assert.equal(plan.mode, 'rw');
  assert.equal(plan.overlays.length, 2);
  assert.equal(plan.overlays[0].relative, '.git');
  assert.equal(plan.overlays[0].mode, 'ro');
  assert.equal(plan.overlays[1].relative, '.git-common');
  assert.equal(plan.overlays[1].mode, 'ro');

  // The broker mirrors the session's table; it never synthesizes an overlay.
  // A linked-worktree session that did not mount its common Git directory
  // therefore produces no .git-common overlay. The runtime that stages the
  // session must supply it if the server needs it (WP3-22).
  const withoutCommon = buildCompanionPlan({
    authority: {
      workspace: worktree,
      mode: 'rw',
      overlays: [{ source: path.join(worktree, '.git'), relative: '.git', mode: 'ro' }],
    },
  });
  assert.deepEqual(withoutCommon.overlays.map((entry) => entry.relative), ['.git']);
  fs.rmSync(stateDirectory, { recursive: true, force: true });
});

test('a mount point with a symbolic link in its path is refused', () => {
  const stateDirectory = fs.mkdtempSync(path.join(STATE, 'link-'));
  const workspace = path.join(stateDirectory, 'workspace');
  fs.mkdirSync(path.join(workspace, 'real'), { recursive: true });
  fs.symlinkSync('real', path.join(workspace, 'link'));
  fs.symlinkSync('/tmp', path.join(workspace, 'escape'));
  // The kernel resolves a mount destination through the mounted tree, so a
  // symbolic link in the path would put the mount somewhere the session
  // never granted.
  for (const relative of ['link/sub', 'escape/sub', 'link']) {
    assert.throws(() => buildCompanionPlan({
      authority: {
        workspace,
        mode: 'rw',
        overlays: [{ source: '/elsewhere/app', relative, mode: 'rw' }],
      },
    }), (error) => error instanceof ConfinementRefusal && error.code === 'BROWSER_DEV_SCOPE_REFUSED',
    `the mount point is refused: ${relative}`);
  }
  // A real ancestor is not refused. The mount point itself exists by the
  // time the session runs: the session's own sandbox creates it.
  fs.mkdirSync(path.join(workspace, 'real', 'sub'), { recursive: true });
  assert.doesNotThrow(() => buildCompanionPlan({
    authority: {
      workspace,
      mode: 'rw',
      overlays: [{ source: '/elsewhere/app', relative: 'real/sub', mode: 'rw' }],
    },
  }));
  fs.rmSync(stateDirectory, { recursive: true, force: true });
});

test('capability probe classifies host into a, b, or c and selects appropriate route', () => {
  // Case (a): direct unshare works
  const probeA = probeConfinementCapabilities({
    probeUnshare: () => true,
    probeBwrap: () => false,
  });
  assert.equal(probeA.classification, 'a');
  assert.equal(probeA.route, 'unshare');
  assert.equal(probeA.directUserNs, true);

  // Case (b): unshare blocked, bwrap works
  const probeB = probeConfinementCapabilities({
    probeUnshare: () => false,
    probeBwrap: () => true,
  });
  assert.equal(probeB.classification, 'b');
  assert.equal(probeB.route, 'bwrap');
  assert.equal(probeB.directUserNs, false);
  assert.equal(probeB.bwrapUserNs, true);

  // Case (c): neither works
  const probeC = probeConfinementCapabilities({
    probeUnshare: () => false,
    probeBwrap: () => false,
  });
  assert.equal(probeC.classification, 'c');
  assert.equal(probeC.route, null);
  assert.equal(probeC.directUserNs, false);
  assert.equal(probeC.bwrapUserNs, false);

  // bwrap route buildConfinedCommand includes required namespaces and no unsafe
  // flags. The plan names the installed browser tree, so this half needs it.
  if (skipBrowser === false) {
    const root = path.join(STATE, `bwrap-test-root-${process.pid}-${Date.now()}`);
    createConfinementRoot(root);
    try {
      const plan = buildConfinedCommand({
        root,
        command: SHARED_BROWSER_EXECUTABLE,
        args: ['--headless=new'],
        route: 'bwrap',
      });
      assert.equal(plan.route, 'bwrap');
      assert.equal(plan.file, BWRAP);
      assert.equal(plan.args.includes('--unshare-user'), true);
      assert.equal(plan.args.includes('--unshare-pid'), true);
      assert.equal(plan.args.includes('--unshare-net'), true);
      assert.equal(plan.args.includes('--unshare-ipc'), true);
      assert.equal(plan.args.includes('--unshare-uts'), true);
      assert.equal(plan.args.some((a) => a.includes('--no-sandbox')), false);
      assert.equal(plan.args.some((a) => a.includes('--remote-debugging-port')), false);
    } finally {
      removeConfinementRoot(root, STATE);
    }
  } else {
    assert.equal(typeof skipBrowser, 'string');
  }
});

test('confinement helper tools must be root-owned and unwritable', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-helper-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fakeHelper = path.join(dir, 'fake-unshare');
  fs.writeFileSync(fakeHelper, '#!/bin/sh\nexit 0\n', { mode: 0o777 });
  assert.throws(
    () => assertRootOwnedExecutable(fakeHelper),
    (error) => error instanceof ConfinementRefusal && error.code === 'BROWSER_EXECUTABLE_REFUSED'
  );
});

test('the bubblewrap plan declares the full parity table and hides the setuid helper',
  { skip: skipBrowser }, (t) => {
  const stateDirectory = fs.mkdtempSync(path.join(STATE, 'bwrap-parity-'));
  const root = path.join(stateDirectory, 'root');
  createConfinementRoot(root);
  t.after(() => {
    try { removeConfinementRoot(root, stateDirectory); } catch { /* unmounted already */ }
    fs.rmSync(stateDirectory, { recursive: true, force: true });
  });
  const plan = buildConfinedCommand({
    root, route: 'bwrap', command: SHARED_BROWSER_EXECUTABLE,
    args: ['--headless=new', '--remote-debugging-pipe'],
    binds: [{ source: '/opt/example-stage', target: '/opt/example-stage' }],
  });
  assert.equal(plan.route, 'bwrap');
  assert.equal(plan.sandboxHelperHidden, true);
  assert.equal(plan.nestedUid, CONFINED_UID);
  const args = plan.args;
  for (const namespace of ['--unshare-user', '--unshare-ipc', '--unshare-pid', '--unshare-net', '--unshare-uts']) {
    assert.ok(args.includes(namespace), namespace);
  }
  for (const forbidden of ['--no-sandbox', '--disable-setuid-sandbox', '--disable-userns', '--dev']) {
    assert.equal(args.includes(forbidden), false, forbidden);
  }
  // The four device nodes are usable, but the /dev directory is sealed and
  // there is no /dev/pts.
  assert.equal(args.filter((value) => value === '--dev-bind').length, 4);
  const scratchTargets = args.flatMap((value, index) => (value === '--perms' && args[index + 1] === '1777'
    && args[index + 2] === '--tmpfs' ? [args[index + 3]] : []));
  assert.deepEqual(scratchTargets, ['/dev/shm', '/tmp']);
  assert.ok(args.includes('/tmp'));
  assert.ok(args.includes('/dev/shm'));
  assert.ok(args.includes('--remount-ro'));
  assert.deepEqual(args.slice(args.indexOf('--remount-ro'), args.indexOf('--remount-ro') + 2), ['--remount-ro', '/dev']);
  assert.equal(args.filter((value) => value === '--remount-ro').length, 2);
  assert.equal(args.includes('--uid'), true);
  assert.equal(args[args.indexOf('--uid') + 1], '0');
  assert.equal(args[args.indexOf('--cap-add') + 1], 'CAP_SYS_ADMIN');
  // The staged root supplies the synthetic identity and the staged transport
  // files; it is bound read-only rather than exposing the host /etc or /opt.
  assert.deepEqual(args.slice(args.indexOf('--ro-bind', 0), args.indexOf('--ro-bind', 0) + 3), ['--ro-bind', '/usr', '/usr']);
  assert.ok(args.some((value, index) => value === '--ro-bind' && args[index + 1] === path.join(root, 'etc')
    && args[index + 2] === '/etc'));
  assert.ok(args.some((value, index) => value === '--ro-bind' && args[index + 1] === path.join(root, 'opt')
    && args[index + 2] === '/opt'));
  assert.ok(args.some((value, index) => value === '--ro-bind' && args[index + 1] === '/opt/example-stage'
    && args[index + 2] === '/opt/example-stage'));
  assert.ok(args.includes(`${SHARED_BROWSER_DIRECTORY}/chrome`));
  assert.ok(args.includes(SHARED_BROWSER_EXECUTABLE));
  const script = args[args.indexOf('-c') + 1];
  assert.match(script, /CODEX_CONFINEMENT_UNPROVEN/u);
  for (const marker of ['root-read-only', 'scratch-writable', 'scratch-permissions', 'scratch-seals',
    'scratch-executable', 'device-seals', 'device-writable', 'device-pts', 'identity', 'network',
    'session-bind-seals', 'nested-user-namespace']) {
    assert.match(script, new RegExp(marker, 'u'), marker);
  }
  assert.match(script, /--map-user=1000/u);
  assert.match(script, /\/opt\/example-stage/u);
  assert.equal(fs.readFileSync(path.join(root, 'etc', 'passwd'), 'utf8'), 'sandbox:x:1000:1000:Sandbox:/tmp:/bin/sh\n');
  assert.equal(fs.readFileSync(path.join(root, 'etc', 'group'), 'utf8'), 'sandbox:x:1000:\n');
  // The route plan names no helper whether or not the host install has one.
  assert.equal(args.some((value) => typeof value === 'string' && value.includes('chrome-sandbox')), false);
  assert.equal(fs.existsSync(path.join(root, 'opt', 'google', 'chrome', 'chrome-sandbox')), false);
});

test('the bubblewrap plan binds the staged Playwright transport files read-only',
  { skip: skipBrowser }, (t) => {
  const stateDirectory = fs.mkdtempSync(path.join(STATE, 'bwrap-playwright-'));
  const root = path.join(stateDirectory, 'root');
  createConfinementRoot(root);
  t.after(() => {
    try { removeConfinementRoot(root, stateDirectory); } catch { /* unmounted already */ }
    fs.rmSync(stateDirectory, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(root, 'opt', 'browser-playwright-child.mjs'), '// staged executor\n', { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'opt', 'pi-tree-digest.mjs'), '// staged digest helper\n', { mode: 0o644 });
  fs.writeFileSync(path.join(root, 'etc', 'browser-playwright.json'), '{}\n', { mode: 0o644 });
  const plan = buildConfinedCommand({
    root, route: 'bwrap', command: '/usr/bin/node',
    args: ['/opt/browser-playwright-child.mjs', '/etc/browser-playwright.json'],
    binds: [{ source: '/opt/playwright-core', target: '/opt/playwright-core' }],
  });
  assert.equal(plan.rootEtcBound, true);
  assert.equal(plan.rootOptBound, true);
  const args = plan.args;
  assert.ok(args.some((value, index) => value === '--ro-bind' && args[index + 1] === path.join(root, 'opt')
    && args[index + 2] === '/opt'));
  assert.ok(args.some((value, index) => value === '--ro-bind' && args[index + 1] === path.join(root, 'etc')
    && args[index + 2] === '/etc'));
  assert.ok(args.some((value, index) => value === '--ro-bind' && args[index + 1] === '/opt/playwright-core'
    && args[index + 2] === '/opt/playwright-core'));
  // The executor, digest helper and configuration are inside the staged root
  // that is bound at /opt and /etc, so the route plan carries both transports.
  assert.equal(fs.existsSync(path.join(root, 'opt', 'browser-playwright-child.mjs')), true);
  assert.equal(fs.existsSync(path.join(root, 'etc', 'browser-playwright.json')), true);
});

test('the bubblewrap route refuses a development-server companion before launch', () => {
  const stateDirectory = fs.mkdtempSync(path.join(STATE, 'bwrap-dev-'));
  const root = path.join(stateDirectory, 'root');
  createConfinementRoot(root);
  try {
    assert.throws(() => buildConfinedCommand({
      root, route: 'bwrap', command: SHARED_BROWSER_EXECUTABLE,
      companion: { workspace: stateDirectory, mode: 'ro', overlays: [] },
    }), (error) => error instanceof ConfinementRefusal && error.code === BROWSER_DEV_ROUTE_UNAVAILABLE);
    assert.throws(() => buildConfinedCommand({
      root, route: 'bwrap', command: '/usr/bin/node',
      args: ['/opt/browser-playwright-child.mjs', '/etc/browser-playwright.json'],
      companion: { workspace: stateDirectory, mode: 'ro', overlays: [] },
    }), (error) => error instanceof ConfinementRefusal && error.code === BROWSER_DEV_ROUTE_UNAVAILABLE);
    assert.throws(() => assertDevelopmentServerRoute('bwrap'),
      (error) => error instanceof ConfinementRefusal && error.code === BROWSER_DEV_ROUTE_UNAVAILABLE);
    assert.equal(assertDevelopmentServerRoute('unshare'), 'unshare');
  } finally {
    removeConfinementRoot(root, stateDirectory);
    fs.rmSync(stateDirectory, { recursive: true, force: true });
  }
});

test('a failed sandbox proof refuses route b with a typed, actionable code', async () => {
  const failed = await admitConfinementRoute({
    route: 'bwrap',
    sandboxProbe: () => ({
      ok: false, item: 'scratch-seals', message: 'the private scratch filesystems are not sealed',
      remedy: 'use a host where the mount table can be reproduced',
    }),
  });
  assert.equal(failed.admitted, false);
  assert.equal(failed.code, BROWSER_SANDBOX_UNPROVEN);
  assert.equal(failed.item, 'scratch-seals');
  assert.match(failed.remedy, /host/u);
  const passed = await admitConfinementRoute({
    route: 'bwrap',
    sandboxProbe: () => ({ ok: true, evidence: { route: 'bwrap', rendererSeccompFiltered: true } }),
  });
  assert.equal(passed.admitted, true);
  assert.equal(passed.sandboxProven, true);
  assert.equal(passed.evidence.route, 'bwrap');
});

test('the capability admission refuses with the failed item and remedy',
  { skip: skipBrowser }, async () => {
    await assert.rejects(assertBrowserConfinementAdmission({
      route: 'bwrap',
      sandboxProbe: () => ({ ok: false, item: 'nested-user-namespace', message: 'nested user namespaces are blocked', remedy: 'use direct user namespaces' }),
    }), (error) => error instanceof ConfinementRefusal && error.code === BROWSER_SANDBOX_UNPROVEN
      && /nested-user-namespace/u.test(error.message) && /use direct user namespaces/u.test(error.message));
  });

test('route-b admission either proves the exact plan or refuses with the failed item',
  { skip: fs.existsSync(BWRAP) && fs.existsSync(SHARED_BROWSER_EXECUTABLE) ? false : 'bubblewrap or the shared browser is not installed', timeout: 120_000 },
  async () => {
    const result = await probeBwrapChromiumSandbox({ temporaryRoot: STATE, timeoutMs: 30_000 });
    if (result.ok) {
      assert.equal(result.route, 'bwrap');
      assert.equal(result.evidence.route, 'bwrap');
      assert.equal(result.evidence.rendererSeccompFiltered, true);
      assert.equal(result.evidence.rendererUserNamespaceSeparate, true);
      assert.equal(result.evidence.networkDevicesLoopbackOnly, true);
    } else {
      // A cleanup refusal is also a typed refusal, and it preserves the root
      // it could not prove gone. The ordinary path names the sandbox item.
      assert.ok([BROWSER_SANDBOX_UNPROVEN, 'BROWSER_CLEANUP_UNCONFIRMED'].includes(result.code), result.code);
      assert.equal(typeof result.item, 'string');
      assert.ok(result.item.length > 0);
      assert.equal(typeof result.remedy, 'string');
      assert.ok(result.remedy.length > 0);
      assert.equal(result.message.includes(STATE), false, 'the refusal carries no state path');
      assert.equal(result.message.includes(os.homedir()), false, 'the refusal carries no host home path');
      if (result.code === 'BROWSER_CLEANUP_UNCONFIRMED') {
        assert.equal(result.cleanupConfirmed, false);
        assert.equal(typeof result.cleanupRoot, 'string');
        assert.equal(fs.existsSync(result.cleanupRoot), true, 'the unconfirmed root is preserved');
        try { removeConfinementRoot(result.cleanupRoot, STATE); } catch { /* leave it for inspection */ }
        try { fs.rmSync(result.cleanupRoot, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    }
  });

test('admission cleanup awaits an asynchronous remover and preserves the root on refusal', async () => {
  const parent = fs.mkdtempSync(path.join(STATE, 'cleanup-'));
  const root = path.join(parent, 'root');
  fs.mkdirSync(root, { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'marker'), 'preserve me\n');
  const calls = [];
  const refused = await cleanupAdmissionRoot({
    root,
    parent,
    removeRoot: async (target, state) => {
      calls.push([target, state]);
      throw Object.assign(Error('injected cleanup refusal'), { code: 'BROWSER_CLEANUP_UNCONFIRMED' });
    },
  });
  assert.deepEqual(calls, [[root, parent]], 'the remover is awaited with the probe root and parent');
  assert.equal(refused.confirmed, false);
  assert.equal(refused.code, 'BROWSER_CLEANUP_UNCONFIRMED');
  assert.equal(refused.root, root);
  assert.equal(fs.existsSync(path.join(root, 'marker')), true, 'a refused removal preserves the root');
  // A later attempt that succeeds removes the same root and reports proof.
  const confirmed = await cleanupAdmissionRoot({
    root,
    parent,
    removeRoot: async (target, state) => {
      await Promise.resolve();
      return removeConfinementRoot(target, state);
    },
  });
  assert.equal(confirmed.confirmed, true);
  assert.equal(confirmed.root, null);
  assert.equal(fs.existsSync(root), false);
  fs.rmSync(parent, { recursive: true, force: true });
});

test('a refused admission cleanup preserves the probe root and its owned parent',
  {
    skip: fs.existsSync(BWRAP) && fs.existsSync(SHARED_BROWSER_EXECUTABLE) ? false
      : 'bubblewrap or the shared browser is not installed',
    timeout: 60_000,
  }, async () => {
    const result = await probeBwrapChromiumSandbox({
      timeoutMs: 5_000,
      removeRoot: async () => {
        throw Object.assign(Error('injected cleanup refusal'), { code: 'BROWSER_CLEANUP_UNCONFIRMED' });
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'BROWSER_CLEANUP_UNCONFIRMED');
    assert.equal(result.item, 'cleanup');
    assert.equal(result.cleanupConfirmed, false);
    assert.equal(typeof result.cleanupRoot, 'string');
    assert.equal(path.isAbsolute(result.cleanupRoot), true);
    assert.ok(result.admission !== null && typeof result.admission === 'object',
      'the original admission result is retained beside the cleanup state');
    const parent = path.dirname(result.cleanupRoot);
    assert.equal(fs.existsSync(result.cleanupRoot), true, 'the unconfirmed root is preserved');
    assert.equal(fs.existsSync(parent), true, 'the probe-owned parent is not recursively removed');
    try { removeConfinementRoot(result.cleanupRoot, parent); } catch { /* leave for inspection */ }
    try { fs.rmSync(parent, { recursive: true, force: true }); } catch { /* best effort */ }
  });

test('an unconfirmed probe process exit preserves the root and parent without cleanup',
  {
    skip: fs.existsSync(BWRAP) && fs.existsSync(SHARED_BROWSER_EXECUTABLE) ? false
      : 'bubblewrap or the shared browser is not installed',
    timeout: 60_000,
  }, async () => {
    let cleanupCalls = 0;
    const result = await probeBwrapChromiumSandbox({
      timeoutMs: 5_000,
      waitForExit: async () => false,
      removeRoot: async (root, parent) => {
        cleanupCalls += 1;
        return removeConfinementRoot(root, parent);
      },
    });
    assert.equal(cleanupCalls, 0, 'cleanup is not attempted while the process exit is unconfirmed');
    assert.equal(result.ok, false);
    assert.equal(result.code, 'BROWSER_CLEANUP_UNCONFIRMED');
    assert.equal(result.item, 'cleanup');
    assert.equal(result.cleanupConfirmed, false);
    assert.equal(result.cleanupAttempted, false);
    assert.equal(result.processExitConfirmed, false);
    assert.equal(typeof result.cleanupRoot, 'string');
    assert.equal(path.isAbsolute(result.cleanupRoot), true);
    const parent = path.dirname(result.cleanupRoot);
    assert.equal(fs.existsSync(result.cleanupRoot), true, 'the root is preserved');
    assert.equal(fs.existsSync(parent), true, 'the probe-owned parent is preserved');
    // The probe still signalled and killed its child group; give it a moment,
    // then remove the preserved state with the real remover.
    await new Promise((resolve) => setTimeout(resolve, 500));
    try { removeConfinementRoot(result.cleanupRoot, parent); } catch { /* leave for inspection */ }
    try { fs.rmSync(parent, { recursive: true, force: true }); } catch { /* best effort */ }
  });

test('an exception after spawn confirms exit before removing the probe root',
  {
    skip: fs.existsSync(BWRAP) && fs.existsSync(SHARED_BROWSER_EXECUTABLE) ? false
      : 'bubblewrap or the shared browser is not installed',
    timeout: 60_000,
  }, async (t) => {
    let childExited = false;
    let removedRoot = null;
    let removedParent = null;
    t.after(() => {
      if (removedRoot === null) return;
      try { removeConfinementRoot(removedRoot, removedParent); } catch { /* already gone */ }
      try { fs.rmSync(removedParent, { recursive: true, force: true }); } catch { /* best effort */ }
    });
    const result = await probeBwrapChromiumSandbox({
      timeoutMs: 5_000,
      afterSpawn: ({ child }) => {
        child.once('exit', () => { childExited = true; });
        throw Error('injected post-spawn failure');
      },
      removeRoot: async (root, parent) => {
        assert.equal(childExited, true, 'the root is removed only after the child exit is observed');
        removedRoot = root;
        removedParent = parent;
        return removeConfinementRoot(root, parent);
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, BROWSER_SANDBOX_UNPROVEN);
    assert.equal(result.cleanupConfirmed, true);
    assert.equal(result.cleanupAttempted, true);
    assert.equal(result.processExitConfirmed, true);
    assert.equal(result.cleanupRoot, null);
    assert.equal(typeof removedRoot, 'string');
    assert.equal(fs.existsSync(removedRoot), false, 'the confirmed root is removed');
    assert.equal(fs.existsSync(removedParent), false, 'the probe-owned parent is removed after confirmed cleanup');
  });

test('unreproducible bubblewrap mounts are refused before the workspace filter', () => {
  const options = parseBwrapArgv([
    '--ro-bind-data', '3', '/outside/data', '--', '/bin/true',
  ]).options;
  assert.throws(() => bwrapMountTable(options, { root: '/workspace' }),
    /ACP_BWRAP_WORKSPACE_MOUNT_UNREPRODUCIBLE/u);
  // A descriptor mount outside the subtree still changes the table and is not
  // dropped by the inside() filter.
  const fdOptions = parseBwrapArgv(['--bind-fd', '3', '/elsewhere', '--', '/bin/true']).options;
  assert.throws(() => bwrapMountTable(fdOptions, { root: '/workspace' }),
    /ACP_BWRAP_WORKSPACE_MOUNT_UNREPRODUCIBLE/u);
});

test('a mount at an ancestor of the workspace after the workspace is refused', () => {
  const hidden = parseBwrapArgv([
    '--bind', '/work', '/workspace', '--bind', '/host', '/', '--', '/bin/true',
  ]).options;
  assert.throws(() => bwrapMountTable(hidden, { root: '/workspace' }),
    /ACP_BWRAP_WORKSPACE_MOUNT_UNREPRODUCIBLE/u);
  // A fresh filesystem at an ancestor hides the workspace just as a bind does.
  const wiped = parseBwrapArgv([
    '--bind', '/work', '/workspace', '--tmpfs', '/', '--', '/bin/true',
  ]).options;
  assert.throws(() => bwrapMountTable(wiped, { root: '/workspace' }),
    /ACP_BWRAP_WORKSPACE_MOUNT_UNREPRODUCIBLE/u);
  // An ancestor mount before the workspace mount is hidden by the later
  // workspace mount, so the table is still reproducible.
  const shadowed = parseBwrapArgv([
    '--bind', '/host', '/', '--bind', '/work', '/workspace', '--', '/bin/true',
  ]).options;
  const table = bwrapMountTable(shadowed, { root: '/workspace' });
  assert.equal(table.base.source, '/work');
  assert.deepEqual(table.overlays, []);
});

test('optional overlay with missing source is skipped without false refusal', (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-companion-optional-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  fs.mkdirSync(path.join(workspace, 'present'), { recursive: true });
  const missingSource = path.join(workspace, 'nonexistent-source');

  // Should succeed by ignoring the missing optional overlay
  const plan = buildCompanionPlan({
    authority: {
      workspace,
      mode: 'rw',
      overlays: [
        { source: missingSource, relative: 'missing-mount', mode: 'ro', optional: true },
        { source: path.join(workspace, 'present'), relative: 'present', mode: 'ro', optional: false },
      ],
    },
  });
  assert.equal(plan.overlays.length, 1);
  assert.equal(plan.overlays[0].relative, 'present');
});
