import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { AcpControlCore } from '../../scripts/acp/core.mjs';
import { resolveDesktopProjectToolsNode } from '../../scripts/acp/project-tools.mjs';
import {
  consumeDeepSeekLaunchProof,
  parseDeepSeekCredential,
  readDeepSeekApiKey,
  createDeepSeekRuntime,
  resolveDeepSeekSystemInstall,
  deepSeekInstallPaths,
  deepSeekSandboxArgs,
  deepSeekSessionHomePath,
  deepSeekSessionHomesRoot,
  deepSeekWriterScopeArgs,
  prepareDeepSeekSessionHome,
  prepareDeepSeekSessionHomeAt,
  removeDeepSeekRunRoot,
  writeDeepSeekGuestProfile,
  assertDeepSeekOfflineMountpoints,
} from './host-deepseek-runtime.mjs';

test('network-off policy mount targets refuse links and malformed prior state', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'deepseek-policy-target-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'dsh'));
  await assertDeepSeekOfflineMountpoints(root);
  const profiles = path.join(root, 'dsh/profiles');
  await symlink('/tmp', profiles);
  await assert.rejects(assertDeepSeekOfflineMountpoints(root), /DEEPSEEK_TOOL_NETWORK_POLICY_TARGET_INVALID/);
  await rm(profiles);
  await mkdir(profiles);
  const patch = path.join(root, 'dsh/cordis.patch.yml');
  await symlink('/tmp/nonexistent-policy', patch);
  await assert.rejects(assertDeepSeekOfflineMountpoints(root), /DEEPSEEK_TOOL_NETWORK_POLICY_TARGET_INVALID/);
  await rm(patch);
  await writeFile(patch, '[]');
  await assertDeepSeekOfflineMountpoints(root);
});

test('network-off projectless reads mount an isolated empty workspace without a writable alias', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'deepseek-empty-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'empty-workspace');
  await mkdir(workspace);
  const files = deepSeekInstallPaths('/owner', '/system/node', '/system/dsh');
  const args = deepSeekSandboxArgs(files, root, { projectRoot: workspace, projectlessWorkspace: workspace,
    toolNetworkDisabled: true });
  const mounts = args.join('\0');
  assert.ok(mounts.includes(`--ro-bind\0${workspace}\0/workspace`));
  assert.ok(mounts.includes(`--ro-bind\0${workspace}\0/sandbox-home/empty-workspace`));
  assert.throws(() => deepSeekSandboxArgs(files, root, { projectRoot: workspace,
    projectlessWorkspace: workspace, toolNetworkDisabled: false }), /DEEPSEEK_PROJECTLESS_WORKSPACE_INVALID/);
});

test('DeepSeek credentials are parsed without executing installed dependencies', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'deepseek-credential-parser-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const credential = path.join(root, 'credential.yaml');
  await writeFile(credential, 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: "fixture-key"\n', { mode: 0o600 });
  assert.equal(await readDeepSeekApiKey({ credential, cliRoot: '/not-a-package' }), 'fixture-key');
  assert.equal(parseDeepSeekCredential("refs:\n  DEEPSEEK_API_KEY: 'fixture-key'\n"), 'fixture-key');
  assert.throws(() => parseDeepSeekCredential('refs:\n  DEEPSEEK_API_KEY: one\n  DEEPSEEK_API_KEY: two\n'));
  assert.throws(() => parseDeepSeekCredential('refs:\n  DEEPSEEK_API_KEY: *alias\n'));
});

test('DeepSeek launch proof is current, short-lived and single-use', () => {
  const proof = { eligible: true }, other = { eligible: true }, used = new WeakSet();
  assert.equal(consumeDeepSeekLaunchProof(other, proof, 1000, 1001, used), false);
  assert.equal(consumeDeepSeekLaunchProof(proof, proof, 1000, 6001, used), false);
  assert.equal(consumeDeepSeekLaunchProof(proof, proof, 1000, 999, used), false);
  assert.equal(consumeDeepSeekLaunchProof(proof, proof, 1000, 1001, used), true);
  assert.equal(consumeDeepSeekLaunchProof(proof, proof, 1000, 1002, used), false);
  assert.equal(consumeDeepSeekLaunchProof({ eligible: false }, proof, 1000, 1001, used), false);
});

// Explicit machine integration, still with a zero-request broker. It is not
// a provider test and is not required on hosts without the pinned DSH closure.
// These fixtures supply their own home. Do not inherit a real Desktop state
// root, which could put synthetic session homes in the user's state directory.
delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
delete process.env.XDG_STATE_HOME;

function requireDesktopNode(t) {
  try { resolveDesktopProjectToolsNode(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/acp')); return true; }
  catch { t.skip('requires the pinned Desktop Node runtime or the pinned source-test Node'); return false; }
}

async function fixtureRuntimeEnv(home) {
  const installed = await resolveDeepSeekSystemInstall();
  const bin = path.join(home, 'fixture-bin');
  await mkdir(bin, { mode: 0o700 });
  await symlink(installed.command, path.join(bin, 'dsh'));
  await symlink(installed.node, path.join(bin, 'node'));
  return { PATH: `${bin}:/usr/bin:/bin`, HOME: home, LANG: 'C.UTF-8' };
}

test('network-off projectless discovery starts with the real confined runtime', {
  skip: process.env.CODEX_DEEPSEEK_RUNTIME_INTEGRATION !== '1', timeout: 120000,
}, async t => {
  if (!requireDesktopNode(t)) return;
  const home = await mkdtemp(path.join(os.tmpdir(), 'deepseek-projectless-runtime-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const featureDir = path.dirname(fileURLToPath(import.meta.url));
  const runtime = createDeepSeekRuntime({ featureDir, coreDir: path.resolve(featureDir, '../../scripts/acp'),
    home, env: await fixtureRuntimeEnv(home) });
  let transport, core, job;
  try {
    const launched = await runtime.createConfinedTransport({ discovery: true, targetMode: 'read-only',
      target: '/workspace', selection: { toolNetworkDisabled: true } });
    transport = launched.transport;
    assert.equal(transport.projectToolsEnabled, true);
    core = new AcpControlCore({ transport, connectionId: 'projectless-fixture', coreInstanceId: 'projectless-fixture',
      clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: timer => clearTimeout(timer) } });
    await transport.ready();
    await core.initialize();
    job = await core.createSession({ cwd: '/workspace' });
    assert.equal(job.phase, 'BOUND');
    await core.release(job.jobId);
    job = null;
    core.shutdown();
    assert.equal((await transport.reap({ allowEscalated: true })).status, 'CONFIRMED_EMPTY');
    transport = null;
    assert.equal(runtime.usageSummary().requests, 0);
  } finally {
    if (job && core) await core.release(job.jobId).catch(() => {});
    try { core?.shutdown(); } catch {}
    if (transport) await transport.reap({ allowEscalated: true }).catch(() => {});
    await runtime.shutdown();
    await rm(home, { recursive: true, force: true });
  }
});

test('an unproven owned cleanup blocks the next launch until runtime reconciliation', {
  skip: process.env.CODEX_DEEPSEEK_RUNTIME_INTEGRATION !== '1', timeout: 120000,
}, async t => {
  if (!requireDesktopNode(t)) return;
  const featureDir = path.dirname(fileURLToPath(import.meta.url));
  const coreDir = path.resolve(featureDir, '../../scripts/acp');
  const home = await mkdtemp(path.join(os.tmpdir(), 'deepseek-runtime-cleanup-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const runtime = createDeepSeekRuntime({ featureDir, coreDir, home,
    env: await fixtureRuntimeEnv(home) });
  const original = StdioJsonRpcTransport.prototype.reap;
  let refuseOnce = true;
  StdioJsonRpcTransport.prototype.reap = async function (options) {
    if (refuseOnce) { refuseOnce = false; return { status: 'UNPROVEN', runRootRemoved: false }; }
    return original.call(this, options);
  };
  try {
    const launched = await runtime.createConfinedTransport({ discovery: true });
    StdioJsonRpcTransport.prototype.reap = original;
    assert.equal((await launched.transport.reap()).status, 'UNPROVEN');
    assert.equal((await runtime.verifyRuntime()).eligible, false);
    await assert.rejects(runtime.createConfinedTransport({ discovery: true }), /cleanup remains unproven/);
    assert.equal(runtime.usageSummary().requests, 0);
  } finally {
    StdioJsonRpcTransport.prototype.reap = original;
    assert.equal((await runtime.shutdown()).confirmedEmpty, true);
    await rm(home, { recursive: true, force: true });
  }
});



test('DeepSeek writer scope mounts the gate without changing its sandbox command', () => {
  const args = ['--unshare-pid', '--', '/bin/sh', '-c', 'exec /opt/node-bin/node /opt/deepseek/lib/bin.js'];
  assert.deepEqual(deepSeekWriterScopeArgs(args, '/feature/host-scope-gate'), [
    '--unshare-pid', '--ro-bind', '/feature/host-scope-gate', '/opt/acp-writer-scope-gate',
    '--', '/opt/acp-writer-scope-gate', '/bin/sh', '-c',
    'exec /opt/node-bin/node /opt/deepseek/lib/bin.js',
  ]);
  assert.deepEqual(args, ['--unshare-pid', '--', '/bin/sh', '-c',
    'exec /opt/node-bin/node /opt/deepseek/lib/bin.js']);
  for (const invalid of [['--unshare-pid'], ['--', '/usr/bin/node', '-e', 'x'],
    ['--', '/bin/sh', '-c', 'x', 'extra']]) {
    assert.throws(() => deepSeekWriterScopeArgs(invalid, '/feature/host-scope-gate'),
      /DEEPSEEK_WRITER_SCOPE_COMMAND_CHANGED/u);
  }
  assert.throws(() => deepSeekWriterScopeArgs(args, 'relative'), /DEEPSEEK_WRITER_SCOPE_ARGS_INVALID/u);
});

test('DeepSeek runtime requires an absolute project for diagnostics before launch', async () => {
  const runtime = createDeepSeekRuntime({ featureDir: path.dirname(fileURLToPath(import.meta.url)),
    coreDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/acp') });
  const diagnostics = { request: async () => ({ ok: true, result: {} }), close: async () => ({ closed: true }) };
  try {
    for (const options of [
      { targetMode: 'read-only', target: '/workspace', diagnostics },
      { targetMode: 'isolated-worktree', target: '/exact/clone', projectRoot: 'relative', diagnostics },
    ]) await assert.rejects(runtime.createConfinedTransport(options), /ACP_DIAGNOSTICS_PROJECT_REQUIRED/);
  } finally { assert.equal((await runtime.shutdown()).confirmedEmpty, true); }
});

test('a fabricated startup discovery proof cannot bypass the fresh runtime check', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'deepseek-startup-proof-'));
  const featureDir = path.dirname(fileURLToPath(import.meta.url));
  const runtime = createDeepSeekRuntime({ featureDir, coreDir: path.resolve(featureDir, '../../scripts/acp'),
    home: root, env: { PATH: '/usr/bin:/bin' }, appRoot: root });
  try {
    await assert.rejects(runtime.createStartupDiscoveryTransport({ eligible: true }), /unavailable|ENOENT|missing|not found/i);
  } finally {
    assert.equal((await runtime.shutdown()).confirmedEmpty, true);
    await rm(root, { recursive: true, force: true });
  }
});

// Provider-free durability tests for the DeepSeek durable session home.
// These tests exercise only filesystem helpers and pure sandbox-arg
// construction: no DSH closure, no bwrap launch, no provider calls.
test('durable home is per-child under acp-child-tasks and validates childId', () => {
  const home = '/owner-home';
  assert.equal(
    deepSeekSessionHomesRoot(home),
    path.join(home, '.local/state/codex-desktop/acp-child-tasks/session-homes'),
  );
  assert.equal(
    deepSeekSessionHomePath(home, 'ct_abc123'),
    path.join(home, '.local/state/codex-desktop/acp-child-tasks/session-homes/ct_abc123'),
  );
  assert.equal(
    deepSeekSessionHomePath(home, 'resume-source'),
    path.join(home, '.local/state/codex-desktop/acp-child-tasks/session-homes/resume-source'),
  );
  for (const bad of ['../escape', 'a/b', '', '/absolute', 'a\\b', '.', '..', 'a'.repeat(200), 42, null, undefined]) {
    assert.throws(() => deepSeekSessionHomePath(home, bad), /DEEPSEEK_SESSION_HOME_INVALID/);
  }
});

test('sandbox args mount the durable home at /sandbox-home and keep the broker ephemeral', () => {
  const files = deepSeekInstallPaths('/owner', '/system/node', '/system/dsh');
  const legacy = deepSeekSandboxArgs(files, '/run/private');
  assert.ok(legacy.includes('--unshare-net'));
  assert.ok(legacy.some((v, i) => v === '--bind' && legacy[i + 1] === '/run/private' && legacy[i + 2] === '/sandbox-home'));
  assert.ok(legacy.at(-1).includes('UNIX-CONNECT:/sandbox-home/b'));
  assert.equal(legacy.includes('/sandbox-broker'), false);
  // HOME and DSH_HOME stay inside the sandbox home in both layouts.
  const homeIndex = legacy.indexOf('HOME');
  assert.equal(legacy[homeIndex + 1], '/sandbox-home');
  const dshIndex = legacy.indexOf('DSH_HOME');
  assert.equal(legacy[dshIndex + 1], '/sandbox-home/dsh');

  const sessionHome = '/state/session-homes/ct_child';
  const durable = deepSeekSandboxArgs(files, '/run/ds-ephem', { sessionHome });
  assert.ok(durable.some((v, i) => v === '--bind' && durable[i + 1] === sessionHome && durable[i + 2] === '/sandbox-home'));
  assert.ok(durable.some((v, i) => v === '--bind' && durable[i + 1] === '/run/ds-ephem' && durable[i + 2] === '/sandbox-broker'));
  assert.ok(durable.at(-1).includes('UNIX-CONNECT:/sandbox-broker/b'));
  // The ephemeral dir must not also be the home in durable mode.
  assert.equal(
    durable.some((v, i) => v === '--bind' && durable[i + 1] === '/run/ds-ephem' && durable[i + 2] === '/sandbox-home'),
    false,
  );
  const durableHome = durable.indexOf('HOME');
  assert.equal(durable[durableHome + 1], '/sandbox-home');

  assert.throws(() => deepSeekSandboxArgs(files, '/run/x', { sessionHome: '/run/x' }), /DEEPSEEK_SESSION_HOME_INVALID/);
  assert.throws(() => deepSeekSandboxArgs(files, '/run/x', { sessionHome: 'relative/home' }), /DEEPSEEK_SESSION_HOME_INVALID/);
});

test('reap removes the ephemeral runRoot but retains data/ for relaunch', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'deepseek-home-'));
  try {
    const childId = 'ct_durable01';
    const sessionHome = await prepareDeepSeekSessionHome(home, childId);
    assert.equal(sessionHome, path.join(
      home, '.local/state/codex-desktop/acp-child-tasks/session-homes', childId));
    // Owner-only on the homes root, the per-child home, data/ and dsh/.
    for (const dir of [
      deepSeekSessionHomesRoot(home),
      sessionHome,
      path.join(sessionHome, 'data'),
      path.join(sessionHome, 'dsh'),
    ]) {
      assert.equal((await lstat(dir)).mode & 0o777, 0o700, dir);
    }

    const cacheRoot = path.join(home, '.cache/codex-desktop-dev');
    await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
    const runRoot = await mkdtemp(path.join(cacheRoot, 'ds-'));
    await writeDeepSeekGuestProfile(sessionHome, { writable: false, maxOutputTokens: 128 });
    // Simulate the agent session store under data/ and DSH_HOME.
    const marker = path.join(sessionHome, 'data/session-marker.txt');
    await writeFile(marker, 'durable-session-bytes', { mode: 0o600 });
    const dshMarker = path.join(sessionHome, 'dsh/session-marker.txt');
    await writeFile(dshMarker, 'durable-dsh-bytes', { mode: 0o600 });
    // The ephemeral dir holds only the bridge socket for this launch.
    await writeFile(path.join(runRoot, 'b'), 'socket-placeholder');

    const removed = await removeDeepSeekRunRoot(runRoot, { sessionHome });
    assert.equal(removed.runRootRemoved, true);
    assert.equal(removed.sessionHomeRetained, true);
    assert.equal(removed.sessionHome, sessionHome);
    await assert.rejects(lstat(runRoot));
    assert.equal(await readFile(marker, 'utf8'), 'durable-session-bytes');
    assert.equal(await readFile(dshMarker, 'utf8'), 'durable-dsh-bytes');
    const profile = JSON.parse(await readFile(path.join(sessionHome, 'profile.json'), 'utf8'));
    assert.ok(Array.isArray(profile));
    assert.equal(profile.find(r => r.id === 'tool-bash')?.disabled, true);

    // Relaunch for the same childId reuses the same home: prepare is
    // idempotent and guest profile overwrites rather than failing.
    const runRoot2 = await mkdtemp(path.join(cacheRoot, 'ds-'));
    try {
      const relaunched = await prepareDeepSeekSessionHome(home, childId);
      assert.equal(relaunched, sessionHome);
      await writeDeepSeekGuestProfile(relaunched, { writable: false, maxOutputTokens: 128 });
      assert.equal(await readFile(marker, 'utf8'), 'durable-session-bytes');
      // The relaunched mount still binds the same durable home.
      const args = deepSeekSandboxArgs(deepSeekInstallPaths(home, '/system/node', '/system/dsh'), runRoot2, { sessionHome: relaunched });
      assert.ok(args.some((v, i) => v === '--bind' && args[i + 1] === relaunched && args[i + 2] === '/sandbox-home'));
      assert.ok(args.some((v, i) => v === '--bind' && args[i + 1] === runRoot2 && args[i + 2] === '/sandbox-broker'));
    } finally {
      await removeDeepSeekRunRoot(runRoot2, { sessionHome }).catch(() => {});
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('guest profile overwrites on reuse and ephemeral-only reap retains nothing', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'deepseek-home-'));
  try {
    const sessionHome = await prepareDeepSeekSessionHome(home, 'ct_config01');
    await writeDeepSeekGuestProfile(sessionHome, { writable: false, maxOutputTokens: 128 });
    const marker = path.join(sessionHome, 'data/keep.txt');
    await writeFile(marker, 'keep', { mode: 0o600 });
    await writeDeepSeekGuestProfile(sessionHome, { writable: true, maxOutputTokens: 128 });
    const profile = JSON.parse(await readFile(path.join(sessionHome, 'profile.json'), 'utf8'));
    // Writable profiles re-enable the shell tool the read-only patch disabled.
    assert.equal(profile.some(r => r.id === 'tool-bash' && r.disabled), false);
    assert.equal(await readFile(marker, 'utf8'), 'keep');

    // Loose pre-existing modes are tightened back to owner-only.
    await chmod(sessionHome, 0o755);
    await prepareDeepSeekSessionHome(home, 'ct_config01');
    assert.equal((await lstat(sessionHome)).mode & 0o777, 0o700);

    // A resume with a new childId reuses the prior home via the explicit
    // sessionHome path (prepareDeepSeekSessionHomeAt allows escaping the
    // childId-derived path only within the session-homes root).
    const priorHome = await prepareDeepSeekSessionHome(home, 'ct_prior01');
    await writeFile(path.join(priorHome, 'data/session-marker.txt'), 'prior-session', { mode: 0o600 });
    const viaAt = await prepareDeepSeekSessionHomeAt(home, priorHome);
    assert.equal(viaAt, priorHome);
    assert.equal(await readFile(path.join(viaAt, 'data/session-marker.txt'), 'utf8'), 'prior-session');
    await assert.rejects(prepareDeepSeekSessionHomeAt(home, '/etc/escape'), /DEEPSEEK_SESSION_HOME_INVALID/);
    // Discovery-style launches (no childId) stay fully ephemeral.
    const cacheRoot = path.join(home, '.cache/codex-desktop-dev');
    await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
    const runRoot = await mkdtemp(path.join(cacheRoot, 'ds-'));
    await mkdir(path.join(runRoot, 'data'), { recursive: true, mode: 0o700 });
    await mkdir(path.join(runRoot, 'dsh'), { recursive: true, mode: 0o700 });
    await writeDeepSeekGuestProfile(runRoot, { writable: false, maxOutputTokens: 128 });
    const gone = await removeDeepSeekRunRoot(runRoot);
    assert.equal(gone.runRootRemoved, true);
    assert.equal(gone.sessionHomeRetained, false);
    await assert.rejects(lstat(runRoot));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("DeepSeek guest profile rejects a planted symlink temp", async () => {
  const { mkdtemp, writeFile, readFile, symlink, rm } = await import("node:fs/promises");
  const os = (await import("node:os")).default;
  const path = (await import("node:path")).default;
  const home = await mkdtemp(path.join(os.tmpdir(), "ds-sym-"));
  try {
    await writeFile(path.join(home, "victim.txt"), "victim-original");
    await symlink(path.join(home, "victim.txt"), path.join(home, "profile.json.new"));
    const { writeDeepSeekGuestProfile } = await import("./host-deepseek-runtime.mjs");
    await writeDeepSeekGuestProfile(home, { writable: false });
    assert.equal(await readFile(path.join(home, "victim.txt"), "utf8"), "victim-original");
  } finally { await rm(home, { recursive: true, force: true }); }
});
