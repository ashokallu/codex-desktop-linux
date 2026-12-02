import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertSystemAdapterTree, systemCodexAdapterTreeDigest, systemCodexAdapterTreeIdentity } from './host-codex-system.mjs';
import { verifyCodexTrustedHostSelection, verifySystemTrustedHostSelection } from './host-runtime.mjs';

test('concurrent inspection preserves the existing ordered identity and detects same-size changes', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-system-order-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifest = JSON.stringify({ name: 'fixture' });
  await mkdir(path.join(root, 'sub'));
  await Promise.all([
    writeFile(path.join(root, 'package.json'), manifest),
    writeFile(path.join(root, 'a.txt'), 'alpha'),
    writeFile(path.join(root, 'sub', 'b.txt'), 'bravo'),
    symlink('a.txt', path.join(root, 'link')),
  ]);
  const fileDigest = value => createHash('sha256').update(value).digest('hex');
  const expected = createHash('sha256');
  for (const record of [
    ['package-resolution', []], ['directory', '.'], ['file', './a.txt', fileDigest('alpha')],
    ['link', './link', 'a.txt', await realpath(path.join(root, 'a.txt'))],
    ['file', './link/@target', fileDigest('alpha')], ['file', './package.json', fileDigest(manifest)],
    ['directory', './sub'], ['file', './sub/b.txt', fileDigest('bravo')],
  ]) expected.update(JSON.stringify(record) + '\n');
  const prior = await systemCodexAdapterTreeDigest(root);
  assert.equal(prior, expected.digest('hex'));
  assert.equal(await systemCodexAdapterTreeDigest(root), prior);
  await writeFile(path.join(root, 'a.txt'), 'later');
  const changed = await systemCodexAdapterTreeDigest(root);
  assert.notEqual(changed, prior);
  await assert.rejects(assertSystemAdapterTree({ adapterPackage: root, adapterTreeSha256: prior }, 'Test'), /dependency tree changed/);
  await rm(path.join(root, 'link'));
  await symlink('sub/b.txt', path.join(root, 'link'));
  assert.notEqual(await systemCodexAdapterTreeDigest(root), changed);
});

test('system Codex identity observes local, linked, and ancestor dependencies', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'codex-system-tree-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'node_modules', '@agentclientprotocol', 'codex-acp');
  const local = path.join(root, 'node_modules', 'local');
  const shared = path.join(temp, 'node_modules', 'shared');
  const linked = path.join(temp, 'linked');
  await Promise.all([local, shared, linked].map(directory => mkdir(directory, { recursive: true })));
  const manifest = (directory, data) => writeFile(path.join(directory, 'package.json'), JSON.stringify(data));
  await Promise.all([
    manifest(root, { name: '@agentclientprotocol/codex-acp', dependencies: { local: '*', shared: '*', linked: '*' } }),
    manifest(local, { name: 'local' }), manifest(shared, { name: 'shared' }), manifest(linked, { name: 'linked' }),
    writeFile(path.join(local, 'index.js'), 'one'), writeFile(path.join(shared, 'index.js'), 'one'),
    writeFile(path.join(linked, 'index.js'), 'one'),
    symlink(linked, path.join(root, 'node_modules', 'linked')),
  ]);
  let prior = await systemCodexAdapterTreeDigest(root);
  await assert.rejects(systemCodexAdapterTreeDigest(root, { mountedModules: path.join(temp, 'node_modules') }),
    /outside the mounted node_modules/);
  await assertSystemAdapterTree({ adapterPackage: root, adapterTreeSha256: prior }, 'Test');
  assert.equal(await systemCodexAdapterTreeDigest(root), prior);
  for (const directory of [local, shared, linked]) {
    await writeFile(path.join(directory, 'index.js'), 'different content');
    const next = await systemCodexAdapterTreeDigest(root);
    assert.notEqual(next, prior, `${directory} changes the observed installation`);
    await assert.rejects(assertSystemAdapterTree({ adapterPackage: root, adapterTreeSha256: prior }, 'Test'), /dependency tree changed/);
    prior = next;
  }
  await symlink('missing-optional-file', path.join(root, 'dangling-link'));
  await symlink('.', path.join(root, 'self-link'));
  const withLinks = await systemCodexAdapterTreeDigest(root);
  assert.notEqual(withLinks, prior);
  assert.equal(await systemCodexAdapterTreeDigest(root), withLinks);
});

test('a selected Claude trusted-host route is rechecked before launch', async () => {
  const selection = { snapshot: () => ({ agentKind: 'claude-code', runtimeDigest: 'a'.repeat(64) }) };
  const runtime = { trustedHostRuntimeDescriptor: async () => ({ ok: true, descriptor: { runtimeDigest: 'a'.repeat(64) } }) };
  assert.deepEqual(await verifySystemTrustedHostSelection(selection, runtime, 'claude-code'), { ok: true });
  runtime.trustedHostRuntimeDescriptor = async () => ({ ok: true, descriptor: { runtimeDigest: 'b'.repeat(64) } });
  assert.deepEqual(await verifySystemTrustedHostSelection(selection, runtime, 'claude-code'),
    { ok: false, reason: 'claude-runtime-changed-refresh-routes' });
});

test('a selected Grok trusted-host route is rechecked before launch', async () => {
  const selection = { snapshot: () => ({ agentKind: 'grok-build', runtimeDigest: 'a'.repeat(64) }) };
  const runtime = { trustedHostRuntimeDescriptor: async () => ({ ok: true, descriptor: { runtimeDigest: 'a'.repeat(64) } }) };
  assert.deepEqual(await verifySystemTrustedHostSelection(selection, runtime, 'grok-build'), { ok: true });
  runtime.trustedHostRuntimeDescriptor = async () => ({ ok: true, descriptor: { runtimeDigest: 'b'.repeat(64) } });
  assert.deepEqual(await verifySystemTrustedHostSelection(selection, runtime, 'grok-build'),
    { ok: false, reason: 'grok-runtime-changed-refresh-routes' });
});

test('a selected Codex trusted-host route is rechecked against the current installation', async () => {
  const selection = { snapshot: () => ({ agentKind: 'codex-acp', runtimeDigest: 'a'.repeat(64) }) };
  const runtime = { trustedHostRuntimeDescriptor: async () => ({ ok: true, descriptor: { runtimeDigest: 'a'.repeat(64) } }) };
  assert.deepEqual(await verifyCodexTrustedHostSelection(selection, runtime), { ok: true });
  runtime.trustedHostRuntimeDescriptor = async () => ({ ok: true, descriptor: { runtimeDigest: 'b'.repeat(64) } });
  assert.deepEqual(await verifyCodexTrustedHostSelection(selection, runtime),
    { ok: false, reason: 'codex-runtime-changed-refresh-routes' });
  runtime.trustedHostRuntimeDescriptor = async () => { throw Error('unavailable'); };
  assert.deepEqual(await verifyCodexTrustedHostSelection(selection, runtime),
    { ok: false, reason: 'codex-runtime-identity-unavailable' });
});

test('the kept dependency digest survives an unchanged installation and drops every change', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-system-kept-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'sub'));
  await Promise.all([
    writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture' })),
    writeFile(path.join(root, 'a.txt'), 'alpha'),
    writeFile(path.join(root, 'sub', 'b.txt'), 'bravo'),
  ]);
  const observed = await systemCodexAdapterTreeDigest(root);
  // An unchanged installation keeps the observed digest instead of hashing it again.
  assert.equal(await systemCodexAdapterTreeDigest(root), observed);
  assert.equal(await systemCodexAdapterTreeIdentity(root), await systemCodexAdapterTreeIdentity(root));
  // Same-size content: the identity of the file moves, so the digest moves with it.
  await writeFile(path.join(root, 'a.txt'), 'gamma');
  const rewritten = await systemCodexAdapterTreeDigest(root);
  assert.notEqual(rewritten, observed);
  assert.equal(await systemCodexAdapterTreeDigest(root), rewritten);
  // An added entry is part of the closure and changes the digest.
  await writeFile(path.join(root, 'c.txt'), 'charlie');
  const added = await systemCodexAdapterTreeDigest(root);
  assert.notEqual(added, rewritten);
  // A removed entry changes it again.
  await rm(path.join(root, 'c.txt'));
  assert.equal(await systemCodexAdapterTreeDigest(root), rewritten);
  // A renamed entry keeps its bytes but changes the observed closure.
  await rename(path.join(root, 'a.txt'), path.join(root, 'renamed.txt'));
  const renamed = await systemCodexAdapterTreeDigest(root);
  assert.notEqual(renamed, rewritten);
  await assert.rejects(assertSystemAdapterTree({ adapterPackage: root, adapterTreeSha256: observed }, 'Test'),
    /dependency tree changed/);
});

test('the dependency identity reads no file content', async t => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('file permissions do not restrict the superuser');
    return;
  }
  const root = await mkdtemp(path.join(os.tmpdir(), 'codex-system-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture' }));
  await writeFile(path.join(root, 'secret.txt'), 'hidden');
  await chmod(path.join(root, 'secret.txt'), 0o000);
  // The identity observes metadata only, so it still answers for a file whose
  // content cannot be read. The digest binds the bytes, so it cannot.
  assert.match(await systemCodexAdapterTreeIdentity(root), /^[0-9a-f]{64}$/);
  await assert.rejects(systemCodexAdapterTreeDigest(root), /EACCES|permission denied/i);
});
