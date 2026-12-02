// Provider-free durability tests for the Mcode durable session home.
// These tests exercise only filesystem helpers and pure sandbox-arg
// construction: no retained CLI, no bwrap launch, no provider calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  mcodeInstallPaths,
  createMcodeRuntime,
  createMcodeCleanup,
  resolveMcodeSystemInstall,
  mcodeSandboxArgs,
  mcodeSessionHomePath,
  mcodeSessionHomesRoot,
  prepareMcodeSessionHome,
  prepareMcodeSessionHomeAt,
  removeMcodeRunRoot,
  writeMcodeGuestConfig,
} from './host-mcode-runtime.mjs';

test('cleanup retries a failed live-directory removal without repeating a completed run removal', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcode-cleanup-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runRoot = path.join(root, 'run'), liveHome = path.join(root, 'live');
  await mkdir(runRoot); await mkdir(liveHome);
  let runRemovals = 0, liveAttempts = 0, brokerClosures = 0;
  const cleanup = createMcodeCleanup({ runRoot, liveHome,
    closeBroker: async () => { brokerClosures++; return { activePeers: 0 }; },
    removeRun: async (...args) => { runRemovals++; return removeMcodeRunRoot(...args); },
    removeLive: async dir => { if (++liveAttempts === 1) throw Error('temporary removal failure');
      await rm(dir, { recursive: true, force: false }); } });
  await assert.rejects(cleanup(), /temporary removal failure/u);
  const result = await cleanup();
  assert.equal(result.runRootRemoved, true);
  assert.equal(result.liveRootRemoved, true);
  assert.equal(runRemovals, 1);
  assert.equal(brokerClosures, 1);
  assert.equal(liveAttempts, 2);
});

test('system MiniMax discovery follows the vendor release and accepts a newer version', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'mcode-system-'));
  try {
    const vendor = path.join(home, '.minimax-code');
    const cliRoot = path.join(vendor, 'releases', '0.8.0', 'lib/node_modules/@minimax-ai/code');
    await mkdir(path.join(vendor, 'bin'), { recursive: true });
    await mkdir(cliRoot, { recursive: true });
    await writeFile(path.join(vendor, 'bin/mcode'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(path.join(vendor, 'current'), '0.8.0\n');
    await writeFile(path.join(cliRoot, 'package.json'), JSON.stringify({ name: '@minimax-ai/code', version: '0.8.0' }));
    await writeFile(path.join(cliRoot, 'cli.js'), '// system installation\n');
    const found = await resolveMcodeSystemInstall(home, { PATH: '/usr/bin:/bin' });
    assert.equal(found.cliRoot, cliRoot);
    assert.equal(found.cliVersion, '0.8.0');
    assert.ok(path.isAbsolute(found.node));
    await writeFile(path.join(vendor, 'current'), '../escape\n');
    await assert.rejects(resolveMcodeSystemInstall(home, { PATH: '/usr/bin:/bin' }), /release pointer is invalid/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('MiniMax trusted-host identity changes when the selected installation changes', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'mcode-host-identity-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const vendor = path.join(home, '.minimax-code'), cliRoot = path.join(vendor, 'releases', '1.0.0', 'lib/node_modules/@minimax-ai/code');
  await mkdir(path.join(vendor, 'bin'), { recursive: true }); await mkdir(cliRoot, { recursive: true });
  await writeFile(path.join(vendor, 'bin/mcode'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(path.join(vendor, 'current'), '1.0.0\n');
  await writeFile(path.join(cliRoot, 'package.json'), JSON.stringify({ name: '@minimax-ai/code', version: '1.0.0' }));
  await writeFile(path.join(cliRoot, 'cli.js'), 'entry');
  await writeFile(path.join(cliRoot, 'dependency.js'), 'original');
  const runtime = createMcodeRuntime({ featureDir: path.resolve('linux-features/acp-task-ui'), home, env: { PATH: '/usr/bin:/bin' } });
  t.after(() => runtime.shutdown());
  const first = await runtime.trustedHostRuntimeDescriptor({ fresh: true });
  assert.equal(first.ok, true, first.reason);
  await writeFile(path.join(cliRoot, 'dependency.js'), 'changed dependency');
  const dependencyChanged = await runtime.trustedHostRuntimeDescriptor({ fresh: true });
  assert.equal(dependencyChanged.ok, true, dependencyChanged.reason);
  assert.notEqual(dependencyChanged.descriptor.runtimeDigest, first.descriptor.runtimeDigest);
  await writeFile(path.join(cliRoot, 'cli.js'), 'changed entry');
  const entryChanged = await runtime.trustedHostRuntimeDescriptor({ fresh: true });
  assert.notEqual(entryChanged.descriptor.runtimeDigest, dependencyChanged.descriptor.runtimeDigest);
});

test('durable home is per-child under acp-child-tasks and validates childId', () => {
  const home = '/owner-home';
  assert.equal(mcodeSessionHomesRoot(home, { XDG_STATE_HOME: '/private-state' }),
    '/private-state/codex-desktop/acp-child-tasks/session-homes');
  assert.equal(mcodeSessionHomesRoot(home, { CODEX_LINUX_ACP_CHILD_TASK_ROOT: '/private-root', XDG_STATE_HOME: '/ignored' }),
    '/private-root/session-homes');
  assert.equal(
    mcodeSessionHomesRoot(home, {}),
    path.join(home, '.local/state/codex-desktop/acp-child-tasks/session-homes'),
  );
  assert.equal(
    mcodeSessionHomePath(home, 'ct_abc123', {}),
    path.join(home, '.local/state/codex-desktop/acp-child-tasks/session-homes/ct_abc123'),
  );
  assert.equal(
    mcodeSessionHomePath(home, 'resume-source', {}),
    path.join(home, '.local/state/codex-desktop/acp-child-tasks/session-homes/resume-source'),
  );
  for (const bad of ['../escape', 'a/b', '', '/absolute', 'a\\b', '.', '..', 'a'.repeat(200), 42, null, undefined]) {
    assert.throws(() => mcodeSessionHomePath(home, bad, {}), /MCODE_SESSION_HOME_INVALID/);
  }
});

test('sandbox args mount the durable home at /sandbox-home and keep the broker ephemeral', () => {
  const files = mcodeInstallPaths('/owner', '/system/node', '/system/mcode');
  const legacy = mcodeSandboxArgs(files, '/run/private');
  assert.ok(legacy.includes('--unshare-net'));
  assert.ok(legacy.some((v, i) => v === '--bind' && legacy[i + 1] === '/run/private' && legacy[i + 2] === '/sandbox-home'));
  assert.ok(legacy.at(-1).includes('UNIX-CONNECT:/sandbox-home/b'));
  assert.equal(legacy.includes('/sandbox-broker'), false);

  const sessionHome = '/state/session-homes/ct_child';
  const durable = mcodeSandboxArgs(files, '/run/mc-ephem', { sessionHome });
  assert.ok(durable.some((v, i) => v === '--bind' && durable[i + 1] === sessionHome && durable[i + 2] === '/sandbox-home'));
  assert.ok(durable.some((v, i) => v === '--bind' && durable[i + 1] === '/run/mc-ephem' && durable[i + 2] === '/sandbox-broker'));
  assert.ok(durable.at(-1).includes('UNIX-CONNECT:/sandbox-broker/b'));
  // The ephemeral dir must not also be the home in durable mode.
  assert.equal(
    durable.some((v, i) => v === '--bind' && durable[i + 1] === '/run/mc-ephem' && durable[i + 2] === '/sandbox-home'),
    false,
  );

  assert.throws(() => mcodeSandboxArgs(files, '/run/x', { sessionHome: '/run/x' }), /MCODE_SESSION_HOME_INVALID/);
  assert.throws(() => mcodeSandboxArgs(files, '/run/x', { sessionHome: 'relative/home' }), /MCODE_SESSION_HOME_INVALID/);
});

test('reap removes the ephemeral runRoot but retains data/ for relaunch', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'mcode-home-'));
  try {
    const childId = 'ct_durable01';
    const sessionHome = await prepareMcodeSessionHome(home, childId, {});
    assert.equal(sessionHome, path.join(
      home, '.local/state/codex-desktop/acp-child-tasks/session-homes', childId));
    // Owner-only on the homes root, the per-child home, and data/.
    for (const dir of [
      mcodeSessionHomesRoot(home, {}),
      sessionHome,
      path.join(sessionHome, 'data'),
    ]) {
      assert.equal((await lstat(dir)).mode & 0o777, 0o700, dir);
    }

    const cacheRoot = path.join(home, '.cache/codex-desktop-dev');
    await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
    const runRoot = await mkdtemp(path.join(cacheRoot, 'mc-'));
    await writeMcodeGuestConfig(sessionHome, { writable: false });
    // Simulate the agent session store under MINIMAX_DATA_DIR.
    const marker = path.join(sessionHome, 'data/session-marker.txt');
    await writeFile(marker, 'durable-session-bytes', { mode: 0o600 });
    // The ephemeral dir holds only the bridge socket for this launch.
    await writeFile(path.join(runRoot, 'b'), 'socket-placeholder');

    const removed = await removeMcodeRunRoot(runRoot, { sessionHome });
    assert.equal(removed.runRootRemoved, true);
    assert.equal(removed.sessionHomeRetained, true);
    assert.equal(removed.sessionHome, sessionHome);
    await assert.rejects(lstat(runRoot));
    assert.equal(await readFile(marker, 'utf8'), 'durable-session-bytes');
    assert.ok((await lstat(path.join(sessionHome, 'data/config.yaml'))).isFile());

    // Relaunch for the same childId reuses the same home: prepare is
    // idempotent and guest config overwrites rather than failing.
    const runRoot2 = await mkdtemp(path.join(cacheRoot, 'mc-'));
    try {
      const relaunched = await prepareMcodeSessionHome(home, childId, {});
      assert.equal(relaunched, sessionHome);
      await writeMcodeGuestConfig(relaunched, { writable: false });
      assert.equal(await readFile(marker, 'utf8'), 'durable-session-bytes');
      // The relaunched mount still binds the same durable home.
      const args = mcodeSandboxArgs(mcodeInstallPaths(home, '/system/node', '/system/mcode'), runRoot2, { sessionHome: relaunched });
      assert.ok(args.some((v, i) => v === '--bind' && args[i + 1] === relaunched && args[i + 2] === '/sandbox-home'));
    } finally {
      await removeMcodeRunRoot(runRoot2, { sessionHome }).catch(() => {});
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('guest config overwrites on reuse and ephemeral-only reap retains nothing', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'mcode-home-'));
  try {
    const sessionHome = await prepareMcodeSessionHome(home, 'ct_config01', {});
    await writeMcodeGuestConfig(sessionHome, { writable: false });
    const marker = path.join(sessionHome, 'data/keep.txt');
    await writeFile(marker, 'keep', { mode: 0o600 });
    await writeMcodeGuestConfig(sessionHome, { writable: true });
    const config = JSON.parse(await readFile(path.join(sessionHome, 'data/config.yaml'), 'utf8'));
    assert.equal(config.permissionMode, 'bypassPermissions');
    assert.equal(await readFile(marker, 'utf8'), 'keep');

    // Loose pre-existing modes are tightened back to owner-only.
    await chmod(sessionHome, 0o755);
    await prepareMcodeSessionHome(home, 'ct_config01', {});
    assert.equal((await lstat(sessionHome)).mode & 0o777, 0o700);

    // A resume with a new childId reuses the prior home via the explicit
    // sessionHome path (prepareMcodeSessionHomeAt allows escaping the
    // childId-derived path only within the session-homes root).
    const priorHome = await prepareMcodeSessionHome(home, 'ct_prior01', {});
    await writeFile(path.join(priorHome, 'data/session-marker.txt'), 'prior-session', { mode: 0o600 });
    const viaAt = await prepareMcodeSessionHomeAt(home, priorHome, {});
    assert.equal(viaAt, priorHome);
    assert.equal(await readFile(path.join(viaAt, 'data/session-marker.txt'), 'utf8'), 'prior-session');
    await assert.rejects(prepareMcodeSessionHomeAt(home, '/etc/escape', {}), /MCODE_SESSION_HOME_INVALID/);
    // Discovery-style launches (no childId) stay fully ephemeral.
    const cacheRoot = path.join(home, '.cache/codex-desktop-dev');
    await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
    const runRoot = await mkdtemp(path.join(cacheRoot, 'mc-'));
    await mkdir(path.join(runRoot, 'data'));
    await writeMcodeGuestConfig(runRoot, { writable: false });
    const gone = await removeMcodeRunRoot(runRoot);
    assert.equal(gone.runRootRemoved, true);
    assert.equal(gone.sessionHomeRetained, false);
    await assert.rejects(lstat(runRoot));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Mcode guest config rejects a planted symlink temp (no follow-into-victim)", async () => {
  const { mkdtemp, writeFile, readFile, symlink } = await import("node:fs/promises");
  const os = (await import("node:os")).default;
  const path = (await import("node:path")).default;
  const home = await mkdtemp(path.join(os.tmpdir(), "mcode-sym-"));
  try {
    await writeFile(path.join(home, "victim.txt"), "victim-original", { mode: 0o644 });
    const target = path.join(home, "data/config.yaml");
    const temporary = target + ".new";
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await symlink(path.join(home, "victim.txt"), temporary);
    const { writeMcodeGuestConfig } = await import("./host-mcode-runtime.mjs");
    await writeMcodeGuestConfig(home, { writable: false });
    assert.equal(await readFile(path.join(home, "victim.txt"), "utf8"), "victim-original");
  } finally { const { rm } = await import("node:fs/promises"); await rm(home, { recursive: true, force: true }); }
});

test("Mcode guest auth rejects a planted symlink temp (no follow-into-victim)", async () => {
  const { mkdtemp, writeFile, readFile, symlink, mkdir } = await import("node:fs/promises");
  const os = (await import("node:os")).default;
  const path = (await import("node:path")).default;
  const home = await mkdtemp(path.join(os.tmpdir(), "mcode-auth-sym-"));
  try {
    const authDir = path.join(home, "data/auth/prod/en/mcode-public");
    await mkdir(authDir, { recursive: true, mode: 0o700 });
    const victim = path.join(home, "victim.txt");
    await writeFile(victim, "victim-original", { mode: 0o644 });
    await symlink(victim, path.join(authDir, "auth.json.new"));
    await symlink(victim, path.join(authDir, "auth-state.json.new"));
    const { writeMcodeGuestAuth } = await import("./host-mcode-runtime.mjs");
    const credential = { projection: { records: { a: {
      clientId: "c", scopes: [], audience: "a", generation: 1, expiresAtMs: 123 } } } };
    await writeMcodeGuestAuth(authDir, credential);
    assert.equal(await readFile(victim, "utf8"), "victim-original");
    const auth = JSON.parse(await readFile(path.join(authDir, "auth.json"), "utf8"));
    assert.equal(auth.records.a.generation, 1);
  } finally { const { rm } = await import("node:fs/promises"); await rm(home, { recursive: true, force: true }); }
});

test('Mcode guest writes refuse symlinked parent directories', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'mcode-parent-link-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sandbox = path.join(home, 'sandbox'), outside = path.join(home, 'outside');
  await mkdir(path.join(sandbox, 'data'), { recursive: true }); await mkdir(outside);
  const { symlink } = await import('node:fs/promises');
  await symlink(outside, path.join(sandbox, 'data', 'auth'));
  const { writeMcodeGuestAuth } = await import('./host-mcode-runtime.mjs');
  const credential = { projection: { records: { a: { clientId: 'c', scopes: [], audience: 'a', generation: 1, expiresAtMs: 123 } } } };
  await assert.rejects(writeMcodeGuestAuth(path.join(sandbox, 'data/auth/prod/en/mcode-public'), credential));
  await assert.rejects(lstat(path.join(outside, 'prod')), { code: 'ENOENT' });
  await rm(path.join(sandbox, 'data'), { recursive: true });
  await symlink(outside, path.join(sandbox, 'data'));
  await assert.rejects(writeMcodeGuestConfig(sandbox, { writable: false }));
  await assert.rejects(lstat(path.join(outside, 'config.yaml')), { code: 'ENOENT' });
});
