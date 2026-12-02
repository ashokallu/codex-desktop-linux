import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { ensureGrokAuth, safeGrokAuthFailure, runGrokAuthCommand, querySystemGrokModels, grokAuthProcessIdentity, grokAuthSignalOwnedGroup, grokGroupHasMembers, grokGroupIsEmpty, grokGroupIsRecycled } from './host-grok-auth.mjs';
import { createGrokAuthMirror } from './host-grok-runtime.mjs';

test('one supported Grok login remains usable beside an unrelated issuer', async t => {
  const { home, file } = await fixture(t);
  const store = JSON.parse(await fs.readFile(file, 'utf8'));
  const [account] = Object.keys(store);
  const unrelated = 'https://example.invalid::another-account';
  store[unrelated] = { ...store[account] };
  const original = JSON.stringify(store);
  await fs.writeFile(file, original);

  const auth = await ensureGrokAuth({ home, runCommand: () => assert.fail('unexpected refresh') });
  assert.equal(auth.ok, true);
  assert.equal(auth.refreshed, false);

  const target = path.join(home, 'sandbox-auth.json');
  const mirror = createGrokAuthMirror({ source: file, target, watchSource: false });
  t.after(() => mirror.close());
  await mirror.sync();
  const projected = JSON.parse(await fs.readFile(target, 'utf8'));
  assert.equal(Object.keys(projected).length, 1);
  assert.equal(Object.hasOwn(projected, account), true);
  assert.equal((await fs.readFile(file, 'utf8')) === original, true);

  store['https://auth.x.ai::other-account'] = { ...store[account] };
  await fs.writeFile(file, JSON.stringify(store));
  await assert.rejects(ensureGrokAuth({ home }), { code: 'GROK_AUTH_OWNER_LOGIN_REQUIRED' });
});

test('Grok renewal cannot overwrite other issuer entries', async t => {
  const { home, file } = await fixture(t, 30_000);
  const bin = path.join(home, '.local/bin');
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, 'grok'), '#!/bin/sh\nprintf "%s\\n" "grok 1.0.98"\n', { mode: 0o700 });
  const cacheRoot = await fs.mkdtemp(path.join(os.homedir(), '.cache', 'gi-'));
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }));
  const store = JSON.parse(await fs.readFile(file, 'utf8'));
  const [account] = Object.keys(store);
  const unrelated = 'https://example.invalid::another-account';
  store[unrelated] = { ...store[account] };
  const original = JSON.stringify(store);
  await fs.writeFile(file, original);

  let ran = false;
  await assert.rejects(ensureGrokAuth({ home, cacheRoot, runCommand: async (_cli, { workspace }) => {
    ran = true;
    const nextLogin = { ...store[account], expires_at: new Date(Date.now() + 3600_000).toISOString() };
    await fs.writeFile(path.join(workspace, 'grok-home/auth.json'), JSON.stringify({ [account]: nextLogin }));
  } }), { code: 'GROK_AUTH_RECOVERY_CONFLICT' });
  assert.equal(ran, true);
  assert.equal((await fs.readFile(file, 'utf8')) === original, true);
});

// A leader that exits while a descendant stays in its process group. The
// group is what the cleanup has to account for: the leader's identity is
// gone, but the group may still hold a process of ours.
function leaderWithSurvivingDescendant() {
  const child = spawn('/bin/sh', ['-c', 'sleep 30 & exit 0'], { detached: true, stdio: 'ignore' });
  // The exit is observed from the moment the child exists, so a leader that
  // exits immediately is never waited for twice.
  const exited = new Promise((resolve) => child.once('exit', resolve));
  return { child, exited };
}

async function waitFor(predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

async function fixture(t, remaining = 3600_000) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-auth-test-'));
  await fs.mkdir(path.join(home, '.grok'), { mode: 0o700 });
  await fs.mkdir(path.join(home, '.cache'), { mode: 0o700 });
  const login = { 'https://auth.x.ai::synthetic': { auth_mode: 'oidc', refresh_token: 'FAKE_REFRESH',
    expires_at: new Date(Date.now() + remaining).toISOString() } };
  const file = path.join(home, '.grok/auth.json');
  const save = () => fs.writeFile(file, JSON.stringify(login), { mode: 0o600 });
  await save(); t.after(() => fs.rm(home, { recursive: true, force: true }));
  return { home, login, file, save };
}

test('a sufficiently fresh login makes no command or network request and returns no secrets', async t => {
  const f = await fixture(t); const before = await fs.readFile(f.file);
  const report = await ensureGrokAuth({ home: f.home, runCommand: () => { throw Error('must not execute'); } });
  assert.equal(report.refreshed, false); assert.equal(report.providerModelPrompts, 0);
  assert.deepEqual(await fs.readFile(f.file), before);
  assert(!JSON.stringify(report).includes('FAKE_REFRESH'));
});

test('private catalog capture is bounded and a cancelled command never starts', async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-models-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  await fs.mkdir(path.join(workspace, 'grok-home'), { mode: 0o700 });
  const cli = path.join(workspace, 'catalog');
  await fs.writeFile(cli, '#!/bin/sh\ntest ! -e /home || exit 7\nprintf "grok-4.7-fast\\n"\n', { mode: 0o700 });
  assert.equal(await runGrokAuthCommand(cli, { home: workspace, workspace, minValidityMs: 0, captureModels: true }), 'grok-4.7-fast\n');
  await fs.rm(path.join(workspace, 'launch-ready'));
  const abort = new AbortController(); abort.abort();
  await assert.rejects(runGrokAuthCommand('/must-not-exist', { signal: abort.signal }), /GROK_AUTH_CANCELLED/);
  await fs.writeFile(cli, '#!/bin/sh\nhead -c 33000 /dev/zero\n', { mode: 0o700 });
  await assert.rejects(runGrokAuthCommand(cli, { home: workspace, workspace, minValidityMs: 0, captureModels: true }), /GROK_AUTH_REFRESH_FAILED/);
});

test('Grok catalog executes with a scoped auth file and no owner home', async t => {
  const f = await fixture(t);
  const bin = path.join(f.home, 'bin'); await fs.mkdir(bin);
  await fs.writeFile(path.join(f.home, 'private'), 'not visible');
  await fs.writeFile(path.join(bin, 'grok'), '#!/bin/sh\ntest ! -e /home || exit 5\ntest -r "$HOME/.grok/auth.json" || exit 6\nprintf "Available models:\\n* fixture-model (default)\\n"\n', { mode: 0o700 });
  const cacheRoot = await fs.mkdtemp(path.join(os.homedir(), '.cache/ga-test-'));
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }));
  const result = await querySystemGrokModels({ home: f.home, cacheRoot,
    env: { PATH: `${bin}:/usr/bin:/bin` } });
  assert.match(result, /fixture-model/);
});

test('missing authorization and unsafe auth stores fail before CLI execution', async t => {
  const f = await fixture(t);
  delete f.login['https://auth.x.ai::synthetic'].refresh_token; await f.save();
  await assert.rejects(ensureGrokAuth({ home: f.home }), error => safeGrokAuthFailure(error).ownerLoginRequired);
  await fs.chmod(f.file, 0o644);
  await assert.rejects(ensureGrokAuth({ home: f.home }), /GROK_AUTH_UNSAFE_PATH/);
});

test('an overdue login reports a missing system executable without starting a command', async t => {
  const f = await fixture(t, -1000);
  await assert.rejects(ensureGrokAuth({ home: f.home, env: { PATH: '/usr/bin:/bin' } }), /GROK_AUTH_RUNTIME_UNAVAILABLE/);
});

test('overdue renewal uses the system CLI and requires a newer expiry for the same account', async t => {
  const f = await fixture(t, -1000);
  const bin = path.join(f.home, '.local/bin'); await fs.mkdir(bin, { recursive: true });
  const cli = path.join(bin, 'grok-1.0.60-linux-x86_64');
  await fs.writeFile(cli, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await fs.symlink(cli, path.join(bin, 'grok'));
  const cacheRoot = await fs.mkdtemp(path.join(os.homedir(), '.cache/ga-test-'));
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }));
  let attempts = 0;
  const options = { home: f.home, cacheRoot, env: { PATH: '/usr/bin:/bin' } };
  const result = await ensureGrokAuth({ ...options, runCommand: async (selected, command) => {
    attempts++; assert.equal(selected, cli); assert(Buffer.byteLength(command.workspace) <= 50);
    assert.equal(command.minValidityMs, 900_000);
    f.login['https://auth.x.ai::synthetic'].expires_at = new Date(Date.now() + 6 * 3600_000).toISOString();
    await fs.writeFile(path.join(command.workspace, 'grok-home/auth.json'), JSON.stringify(f.login), { mode: 0o600 });
  } });
  assert.equal(attempts, 1); assert.equal(result.refreshed, true); assert.equal(result.providerModelPrompts, 0);
  f.login['https://auth.x.ai::synthetic'].expires_at = new Date(Date.now() - 1000).toISOString(); await f.save();
  await assert.rejects(ensureGrokAuth({ ...options, runCommand: async () => {} }), /INSUFFICIENT_VALIDITY/);
});

test('concurrent Grok renewals share the CLI lock and do not rotate twice', async t => {
  const f = await fixture(t, -1000), bin = path.join(f.home, '.local/bin');
  await fs.mkdir(bin, { recursive: true });
  const cli = path.join(bin, 'grok-1.0.79-linux-x86_64');
  await fs.writeFile(cli, '#!/bin/sh\nexit 0\n', { mode: 0o700 }); await fs.symlink(cli, path.join(bin, 'grok'));
  const cacheRoot = await fs.mkdtemp(path.join(os.homedir(), '.cache/ga-test-'));
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }));
  const entered = Promise.withResolvers(), finish = Promise.withResolvers(); let calls = 0;
  const options = { home: f.home, cacheRoot, env: { PATH: '/usr/bin:/bin' }, runCommand: async (_cli, command) => {
    calls++; entered.resolve(); await finish.promise;
    f.login['https://auth.x.ai::synthetic'].expires_at = new Date(Date.now() + 3600_000).toISOString();
    await fs.writeFile(path.join(command.workspace, 'grok-home/auth.json'), JSON.stringify(f.login), { mode: 0o600 });
  } };
  const first = ensureGrokAuth(options); await entered.promise;
  const second = ensureGrokAuth(options); await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(calls, 1); finish.resolve();
  assert.equal((await first).refreshed, true);
  assert.equal((await second).refreshed, false);
  assert.equal(calls, 1);
});

test('a retained rotated credential is recovered after the exact process group exits', async t => {
  const f = await fixture(t, -1000), bin = path.join(f.home, '.local/bin');
  await fs.mkdir(bin, { recursive: true });
  const cli = path.join(bin, 'grok-1.0.79-linux-x86_64');
  await fs.writeFile(cli, '#!/bin/sh\nexit 0\n', { mode: 0o700 }); await fs.symlink(cli, path.join(bin, 'grok'));
  const cacheRoot = await fs.mkdtemp(path.join(os.homedir(), '.cache/ga-test-'));
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }));
  const child = spawn('/bin/sh', ['-c', 'sleep 60'], { detached: true, stdio: 'ignore' });
  const closed = new Promise(resolve => child.once('close', resolve));
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} });
  const options = { home: f.home, cacheRoot, env: { PATH: '/usr/bin:/bin' }, runCommand: async (_cli, command) => {
    await command.onStart(child.pid);
    f.login['https://auth.x.ai::synthetic'].expires_at = new Date(Date.now() + 3600_000).toISOString();
    await fs.writeFile(path.join(command.workspace, 'grok-home/auth.json'), JSON.stringify(f.login), { mode: 0o600 });
    throw Object.assign(Error('unconfirmed cleanup'), { code: 'GROK_AUTH_CLEANUP_UNCONFIRMED' });
  } };
  await assert.rejects(ensureGrokAuth(options), error => safeGrokAuthFailure(error).cleanupUnconfirmed === true);
  const before = JSON.parse(await fs.readFile(f.file, 'utf8'));
  assert.notEqual(before['https://auth.x.ai::synthetic'].expires_at, f.login['https://auth.x.ai::synthetic'].expires_at);
  process.kill(-child.pid, 'SIGKILL'); await closed;
  const recovered = await ensureGrokAuth({ ...options, runCommand: () => assert.fail('recovery must not rotate again') });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.recovered, true);
  assert.equal(JSON.parse(await fs.readFile(f.file, 'utf8'))['https://auth.x.ai::synthetic'].expires_at,
    f.login['https://auth.x.ai::synthetic'].expires_at);
  await assert.rejects(fs.stat(path.join(f.home, '.config/codex-desktop/grok-auth-renewal.json')), /ENOENT/);
});

test('a concurrently replaced Grok login is never overwritten by a sandbox rotation', async t => {
  const f = await fixture(t, -1000), bin = path.join(f.home, '.local/bin');
  await fs.mkdir(bin, { recursive: true });
  const cli = path.join(bin, 'grok-1.0.79-linux-x86_64');
  await fs.writeFile(cli, '#!/bin/sh\nexit 0\n', { mode: 0o700 }); await fs.symlink(cli, path.join(bin, 'grok'));
  const cacheRoot = await fs.mkdtemp(path.join(os.homedir(), '.cache/ga-test-'));
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }));
  const replacement = { 'https://auth.x.ai::other-account': { auth_mode: 'oidc', refresh_token: 'OTHER_FAKE',
    expires_at: new Date(Date.now() + 3600_000).toISOString() } };
  await assert.rejects(ensureGrokAuth({ home: f.home, cacheRoot, env: { PATH: '/usr/bin:/bin' },
    runCommand: async (_cli, command) => {
      f.login['https://auth.x.ai::synthetic'].expires_at = new Date(Date.now() + 3600_000).toISOString();
      await fs.writeFile(path.join(command.workspace, 'grok-home/auth.json'), JSON.stringify(f.login), { mode: 0o600 });
      await fs.writeFile(f.file, JSON.stringify(replacement), { mode: 0o600 });
      throw Object.assign(Error('refresh interrupted'), { code: 'GROK_AUTH_REFRESH_FAILED' });
    } }), error => safeGrokAuthFailure(error).state === 'GROK_AUTH_RECOVERY_CONFLICT');
  assert.deepEqual(JSON.parse(await fs.readFile(f.file, 'utf8')), replacement);
  assert.ok((await fs.stat(path.join(f.home, '.config/codex-desktop/grok-auth-renewal.json'))).isFile());
});

test('recovery finishes cleanup after a published credential workspace was already removed', async t => {
  const f = await fixture(t), cacheRoot = await fs.mkdtemp(path.join(os.homedir(), '.cache/ga-test-'));
  t.after(() => fs.rm(cacheRoot, { recursive: true, force: true }));
  const dir = path.join(f.home, '.config/codex-desktop'); await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const bytes = await fs.readFile(f.file), digest = createHash('sha256').update(bytes).digest('hex');
  await fs.writeFile(path.join(dir, 'grok-auth-renewal.json'), JSON.stringify({ version: 1,
    workspace: path.join(cacheRoot, 'ga-ABC123'), workspaceDevice: 1, workspaceInode: 1,
    beforeDigest: digest, publishedDigest: digest, phase: 'published', pid: null }), { mode: 0o600 });
  const result = await ensureGrokAuth({ home: f.home, cacheRoot, runCommand: () => assert.fail('no rotation required') });
  assert.equal(result.recovered, true);
  await assert.rejects(fs.stat(path.join(dir, 'grok-auth-renewal.json')), /ENOENT/);
  assert.deepEqual(await fs.readFile(f.file), bytes);
});

test('catalog auth invocation cannot carry a prompt and has a bounded process group', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-command-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'grok-home'), { mode: 0o700 });
  const cli = path.join(root, 'fake-cli');
  await fs.writeFile(cli, '#!/bin/sh\ntest ! -e /home || exit 7\nprintf "%s\\n" "$@" > "$GROK_HOME/args"\nprintf "%s" "$GROK_AUTH_EARLY_INVALIDATION_SECS" > "$GROK_HOME/buffer"\n', { mode: 0o700 });
  await runGrokAuthCommand(cli, { home: root, workspace: root, minValidityMs: 900_000 });
  assert.deepEqual((await fs.readFile(path.join(root, 'grok-home/args'), 'utf8')).trim().split('\n'), ['--leader-socket', '/tmp/leader.sock', 'models']);
  assert.equal(await fs.readFile(path.join(root, 'grok-home/buffer'), 'utf8'), '902');
  await fs.rm(path.join(root, 'launch-ready'));
  await fs.writeFile(cli, '#!/bin/sh\nsleep 60\n', { mode: 0o700 });
  await assert.rejects(runGrokAuthCommand(cli, { home: root, workspace: root, minValidityMs: 900_000, timeoutMs: 50 }), /GROK_AUTH_TIMEOUT/);
});

test('unexpected errors are reduced to a safe status without upstream bodies', () => {
  const report = safeGrokAuthFailure(Error('secret token and provider body'));
  assert.equal(report.ownerLoginRequired, false); assert(!JSON.stringify(report).includes('secret'));
});

test('a reaped leader whose group was recycled receives no auth group signal', async t => {
  const child = spawn('sleep', ['5'], { detached: true, stdio: 'ignore' });
  child.unref();
  t.after(async () => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    await new Promise(resolve => child.once('exit', resolve));
  });
  const identity = grokAuthProcessIdentity(child.pid);
  assert.ok(identity && identity.processGroupId > 0 && /^\d+$/.test(identity.startTicks));
  const kills = [];
  const original = process.kill;
  process.kill = (pid, signal) => {
    if (typeof pid === 'number' && pid < 0) {
      kills.push([pid, signal]);
      const error = new Error('group kill');
      error.code = 'ESRCH';
      throw error;
    }
    return original.call(process, pid, signal);
  };
  try {
    assert.equal(grokAuthSignalOwnedGroup(child.pid, identity.processGroupId, identity.startTicks, 0), true);
    assert.deepEqual(kills, [[-identity.processGroupId, 0]]);
    kills.length = 0;
    assert.equal(grokAuthSignalOwnedGroup(child.pid, identity.processGroupId, '999999999', 0), false);
    assert.deepEqual(kills, []);
    assert.equal(grokAuthProcessIdentity(999999999), null);
  } finally {
    process.kill = original;
  }
});

test('a group whose leader was reaped but whose descendant lives is not a confirmed cleanup', async t => {
  const { child, exited } = leaderWithSurvivingDescendant();
  child.unref();
  t.after(async () => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    await exited;
  });
  const identity = grokAuthProcessIdentity(child.pid);
  assert.ok(identity && identity.processGroupId > 0 && /^\d+$/.test(identity.startTicks));
  // The leader is gone. The group is what is left to account for.
  await exited;
  assert.equal(grokAuthProcessIdentity(child.pid), null, 'the leader was reaped');
  assert.equal(grokGroupHasMembers(identity.processGroupId), true,
    'the group still holds the descendant of the leader');
  // A group that still holds a member of ours is not a confirmed cleanup.
  assert.equal(grokGroupIsEmpty(identity.processGroupId, identity.startTicks), false,
    'a descendant that outlived the leader keeps the cleanup unconfirmed');
  // Once the group is empty, the cleanup is confirmed.
  try { process.kill(-identity.processGroupId, 'SIGKILL'); } catch {}
  assert.equal(await waitFor(() => grokGroupIsEmpty(identity.processGroupId, identity.startTicks)), true,
    'the emptied group is a confirmed cleanup');
});

test('a group whose leader identity was never read is unproven, not empty', async t => {
  const { child, exited } = leaderWithSurvivingDescendant();
  child.unref();
  t.after(async () => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    await exited;
  });
  const identity = grokAuthProcessIdentity(child.pid);
  assert.ok(identity);
  await exited;
  // The identity was unreadable at spawn, so the group cannot be matched to
  // a leader. The group probe is the only evidence left.
  assert.equal(grokGroupIsRecycled(identity.processGroupId, null), false);
  assert.equal(grokGroupIsEmpty(identity.processGroupId, null), false,
    'an unknown leader identity falls back to the group probe');
  try { process.kill(-identity.processGroupId, 'SIGKILL'); } catch {}
  assert.equal(await waitFor(() => grokGroupIsEmpty(identity.processGroupId, null)), true);
});

test('a group id that was taken over by another process is not ours', async t => {
  const { child, exited } = leaderWithSurvivingDescendant();
  child.unref();
  t.after(async () => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    await exited;
  });
  const identity = grokAuthProcessIdentity(child.pid);
  assert.ok(identity);
  await exited;
  // A leader that is still there is our own group, not a recycled one.
  assert.equal(grokGroupIsRecycled(identity.processGroupId, identity.startTicks), false);
  assert.equal(grokGroupIsRecycled(identity.processGroupId, '999999999'), false,
    'a start time that does not match is not a recycled leader, it is an unknown one');
});
