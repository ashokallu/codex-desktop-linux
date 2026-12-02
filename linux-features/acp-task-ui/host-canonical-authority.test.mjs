import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { link, lstat, mkdtemp, mkdir, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const repo = path.resolve(new URL('../..', import.meta.url).pathname);

async function accountFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'canonical-authority-'));
  const home = path.join(root, 'home'); await mkdir(home, { mode: 0o700 });
  const passwd = path.join(root, 'passwd'), nss = path.join(root, 'nsswitch.conf');
  await writeFile(passwd, 'fixture:x:0:0:Fixture:/home/fixture:/bin/sh\n');
  await writeFile(nss, 'passwd: files\ngroup: files\n');
  t.after(() => rm(root, { recursive: true, force: true }));
  async function invoke({ homeEnv = '/wrong', stateEnv = '/wrong-state', taskRoot = '/tmp/task-a', initialize = true,
    transaction = null, volatileHome = false } = {}) {
    const source = `import { createChildTransferLedger } from '/repo/linux-features/acp-task-ui/host-child-transfer-ledger.mjs';\n` +
      `import { promises as fs } from 'node:fs';\n` +
      `const ledger = createChildTransferLedger({rootDir:${JSON.stringify(taskRoot)}});\n` +
      (transaction === null
        ? `try { console.log(JSON.stringify(await ledger.observeCanonicalAuthority({initialize:${initialize}}))); }\n`
        : `const spec = ${JSON.stringify(transaction)};\n` +
          `const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));\n` +
          `try {\n` +
          ` await fs.mkdir('/home/fixture/contenders', {recursive:true});\n` +
          ` await fs.writeFile('/home/fixture/contenders/' + spec.id, 'ready');\n` +
          ` const deadline = Date.now() + 10000;\n` +
          ` while ((await fs.readdir('/home/fixture/contenders')).length < spec.count) {\n` +
          `  if (Date.now() > deadline) throw Error('fixture-barrier-timeout'); await sleep(10);\n` +
          ` }\n` +
          ` const operation = async () => {\n` +
          `  if (spec.nested) return ledger.withObservedCanonicalAuthorityLock({initialize:false}, async () => null);\n` +
          `  if (spec.bypass) {\n` +
          `   await fs.mkdir('/home/fixture/in-operation', {recursive:true});\n` +
          `   await fs.writeFile('/home/fixture/in-operation/' + spec.id, 'ready');\n` +
          `   while ((await fs.readdir('/home/fixture/in-operation')).length < spec.count) {\n` +
          `    if (Date.now() > deadline) throw Error('fixture-barrier-timeout'); await sleep(10);\n` +
          `   }\n` +
          `  }\n` +
          `  const active = '/home/fixture/transaction-active';\n` +
          `  let file; try { file = await fs.open(active, 'wx', 0o600); }\n` +
          `  catch (error) { if (error.code === 'EEXIST') return {overlap:true}; throw error; }\n` +
          `  try {\n` +
          `   if (spec.hold) {\n` +
          `    await fs.writeFile('/home/fixture/transaction-entered', 'ready');\n` +
          `    while (!await fs.stat('/home/fixture/transaction-release').then(() => true, () => false)) {\n` +
          `     if (Date.now() > deadline) throw Error('fixture-release-timeout'); await sleep(10);\n` +
          `    }\n` +
          `   } else await sleep(150);\n` +
          `  } finally { await file.close(); await fs.unlink(active); }\n` +
          `  return {overlap:false};\n` +
          ` };\n` +
          ` const result = spec.bypass ? {value:await operation()} :\n` +
          `  await ledger.withObservedCanonicalAuthorityLock({initialize:false}, operation);\n` +
          ` console.log(JSON.stringify(result));\n` +
          `}\n`) +
      `catch (error) { console.log(JSON.stringify({error:error.code ?? error.message})); }`;
    const args = ['--die-with-parent', '--unshare-all', '--unshare-user', '--uid', '0', '--gid', '0',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
      '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
      '--dir', '/etc', '--ro-bind', passwd, '/etc/passwd', '--ro-bind', nss, '/etc/nsswitch.conf',
      '--dir', '/home', ...(volatileHome ? ['--dir', '/home/fixture', '--tmpfs', '/home/fixture']
        : ['--bind', home, '/home/fixture']), '--ro-bind', repo, '/repo',
      '--dir', '/opt', '--ro-bind', process.execPath, '/opt/node', '--clearenv',
      '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
      '--setenv', 'HOME', homeEnv, '--setenv', 'XDG_STATE_HOME', stateEnv,
      '--', '/opt/node', '--input-type=module', '-e', source];
    const result = await exec('/usr/bin/bwrap', args, { timeout: 20000, maxBuffer: 8192,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
    return JSON.parse(result.stdout);
  }
  return { root, home, invoke };
}

test('canonical authority rejects a volatile tmpfs account home', { timeout: 30000 }, async t => {
  const f = await accountFixture(t);
  const result = await f.invoke({ volatileHome: true });
  assert.equal(result.error, 'CANONICAL_AUTHORITY_FILESYSTEM_UNSUPPORTED');
});

test('canonical authority anchor follows the OS account across task roots and ambient homes', { timeout: 30000 }, async t => {
  const f = await accountFixture(t);
  assert.deepEqual(await f.invoke({ initialize: false }), {
    ok: false, authoritative: false, ready: false, reason: 'authority-not-initialized',
  });
  const first = await f.invoke();
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.authoritative, false, 'anchor discovery cannot authorize a writer');
  assert.equal(first.ready, false, 'legacy cutover and scope proof remain required');
  assert.equal(first.uid, 0);
  assert.equal(first.root, '/home/fixture/.local/state/codex-desktop/acp-authority-v1');
  assert.match(first.authorityId, /^[a-f0-9-]{36}$/u);
  const [second, third] = await Promise.all([
    f.invoke({ homeEnv: '/tmp/other-home', stateEnv: '/tmp/other-state', taskRoot: '/tmp/task-b' }),
    f.invoke({ homeEnv: '/tmp/third-home', stateEnv: '/tmp/third-state', taskRoot: '/tmp/task-c' }),
  ]);
  for (const result of [second, third]) {
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.root, first.root);
    assert.equal(result.authorityId, first.authorityId);
    assert.equal(result.lockIdentity, first.lockIdentity);
  }
});

test('canonical account lock serializes independent history roots without granting authority', { timeout: 30000 }, async t => {
  const f = await accountFixture(t);
  const initial = await f.invoke(); assert.equal(initial.ok, true, JSON.stringify(initial));
  const results = await Promise.all(['a', 'b', 'c'].map(id => f.invoke({ taskRoot: `/tmp/${id}`,
    transaction: { id, count: 3 } })));
  for (const result of results) {
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.authoritative, false);
    assert.equal(result.ready, false);
    assert.equal(result.authorityId, initial.authorityId);
    assert.deepEqual(result.value, { overlap: false });
  }
});

test('canonical lock fixture detects overlapping operations when the lock is bypassed', { timeout: 30000 }, async t => {
  const f = await accountFixture(t);
  const results = await Promise.all(['a', 'b', 'c'].map(id => f.invoke({ taskRoot: `/tmp/${id}`,
    transaction: { id, count: 3, bypass: true } })));
  assert.ok(results.some(result => result.value?.overlap === true), JSON.stringify(results));
});

test('an uninitialized authority does not run a locked operation', { timeout: 30000 }, async t => {
  const f = await accountFixture(t);
  const result = await f.invoke({ transaction: { id: 'uninitialized', count: 1 } });
  assert.deepEqual(result, { ok: false, authoritative: false, ready: false, reason: 'authority-not-initialized' });
  await assert.rejects(lstat(path.join(f.home, 'transaction-active')), { code: 'ENOENT' });
});

test('canonical lock rejects replacement while held and refuses nested acquisition', { timeout: 30000 }, async t => {
  const f = await accountFixture(t);
  assert.equal((await f.invoke()).ok, true);
  const running = f.invoke({ transaction: { id: 'holder', count: 1, hold: true } });
  const entered = path.join(f.home, 'transaction-entered');
  try {
    const deadline = Date.now() + 10000;
    while (!await lstat(entered).then(() => true, () => false)) {
      assert.ok(Date.now() < deadline, 'the lock holder did not enter');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const lock = path.join(f.home, '.local/state/codex-desktop/acp-authority-v1/authority.lock');
    const original = await readFile(lock);
    await rename(lock, path.join(f.root, 'original-lock'));
    await writeFile(lock, original, { mode: 0o600, flag: 'wx' });
  } finally {
    await writeFile(path.join(f.home, 'transaction-release'), 'continue');
  }
  assert.equal((await running).error, 'CANONICAL_AUTHORITY_CHANGED');

  const nested = await accountFixture(t);
  assert.equal((await nested.invoke()).ok, true);
  assert.equal((await nested.invoke({ transaction: { id: 'nested', count: 1, nested: true } })).error,
    'CANONICAL_AUTHORITY_REENTRANT');
  const retry = await nested.invoke({ transaction: { id: 'retry', count: 1 } });
  assert.equal(retry.ok, true, JSON.stringify(retry));
});

test('canonical authority refuses a replaced lock or a symlinked account-state path', { timeout: 30000 }, async t => {
  const f = await accountFixture(t);
  const first = await f.invoke(); assert.equal(first.ok, true, JSON.stringify(first));
  const lock = path.join(f.home, '.local/state/codex-desktop/acp-authority-v1/authority.lock');
  await unlink(lock); await writeFile(lock, '', { mode: 0o600, flag: 'wx' });
  const replaced = await f.invoke();
  assert.equal(replaced.error, 'CANONICAL_AUTHORITY_CHANGED', 'a replaced stable lock must hold the anchor');

  const copied = await accountFixture(t);
  const created = await copied.invoke(); assert.equal(created.ok, true, JSON.stringify(created));
  const copiedLock = path.join(copied.home, '.local/state/codex-desktop/acp-authority-v1/authority.lock');
  const original = await readFile(copiedLock);
  await rename(copiedLock, path.join(copied.root, 'old-lock'));
  await writeFile(copiedLock, original, { mode: 0o600, flag: 'wx' });
  assert.equal((await copied.invoke()).error, 'CANONICAL_AUTHORITY_CHANGED',
    'copying the lock bytes to a different inode must not join the anchor');

  const other = await accountFixture(t);
  const target = path.join(other.home, 'redirect'); await mkdir(target, { mode: 0o700 });
  await symlink('redirect', path.join(other.home, '.local'));
  const linked = await other.invoke();
  assert.match(linked.error, /^(?:ENOTDIR|ELOOP|CANONICAL_AUTHORITY_CHANGED)$/u,
    'a symlinked state parent must be refused');
});

test('an interrupted initialization holds instead of recreating identity or lock', { timeout: 30000 }, async t => {
  const f = await accountFixture(t);
  const first = await f.invoke(); assert.equal(first.ok, true, JSON.stringify(first));
  const root = path.join(f.home, '.local/state/codex-desktop/acp-authority-v1');
  const marker = path.join(root, 'authority.identity.json');
  const lock = path.join(root, 'authority.lock');
  const lockBytes = await readFile(lock);
  await unlink(marker);
  for (const initialize of [false, true]) {
    assert.equal((await f.invoke({ initialize })).error, 'CANONICAL_AUTHORITY_IDENTITY_MISSING');
    await assert.rejects(lstat(marker), { code: 'ENOENT' });
    assert.deepEqual(await readFile(lock), lockBytes);
  }

  const other = await accountFixture(t);
  const created = await other.invoke(); assert.equal(created.ok, true, JSON.stringify(created));
  const otherRoot = path.join(other.home, '.local/state/codex-desktop/acp-authority-v1');
  const otherLock = path.join(otherRoot, 'authority.lock');
  await unlink(otherLock);
  for (const initialize of [false, true]) {
    assert.equal((await other.invoke({ initialize })).error, 'CANONICAL_AUTHORITY_IDENTITY_MISSING');
    await assert.rejects(lstat(otherLock), { code: 'ENOENT' });
  }
});

test('concurrent first initialization converges or explicitly holds for retry', { timeout: 30000 }, async t => {
  const f = await accountFixture(t);
  const results = await Promise.all([
    f.invoke({ taskRoot: '/tmp/a' }),
    f.invoke({ taskRoot: '/tmp/b' }),
    f.invoke({ taskRoot: '/tmp/c' }),
  ]);
  const successes = results.filter(result => result.ok);
  assert.ok(successes.length, JSON.stringify(results));
  for (const result of results.filter(result => !result.ok))
    assert.match(result.error, /^CANONICAL_AUTHORITY_(?:INITIALIZING|IDENTITY_MISSING|CHANGED)$/u);
  const joined = await f.invoke({ taskRoot: '/tmp/retry' });
  assert.equal(joined.ok, true, JSON.stringify(joined));
  for (const result of successes) assert.equal(result.authorityId, joined.authorityId);
});

test('linked or account-mismatched authority markers are refused', { timeout: 30000 }, async t => {
  const f = await accountFixture(t);
  const first = await f.invoke(); assert.equal(first.ok, true, JSON.stringify(first));
  const marker = path.join(f.home, '.local/state/codex-desktop/acp-authority-v1/authority.identity.json');
  const alias = path.join(f.root, 'marker-alias');
  await link(marker, alias);
  assert.equal((await f.invoke()).error, 'CANONICAL_AUTHORITY_CHANGED');
  await unlink(alias);
  const identity = JSON.parse(await readFile(marker, 'utf8'));
  identity.uid = 1;
  await writeFile(marker, JSON.stringify(identity));
  assert.equal((await f.invoke()).error, 'CANONICAL_AUTHORITY_CHANGED');
});
