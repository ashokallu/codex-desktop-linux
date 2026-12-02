import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { lstat, mkdtemp, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mountPathsOverlap, openAgentOutputFolder, OUTPUT_MOUNT, withAgentOutputFolder } from './host-output-folder.mjs';
import { captureBaseline, ignoredDirectoryCoverage, inventoryCheckout } from './host-output-inventory.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-output-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const parent = path.join(root, 'outputs'), workspace = path.join(root, 'workspace');
  await mkdir(parent, { mode: 0o700 }); await mkdir(workspace, { mode: 0o700 });
  return { root, parent, workspace };
}

test('bind-mounted aliases of a sibling output are detected by backing path', () => {
  const mounts = [
    '1 0 8:1 / / rw - ext4 /dev/test rw',
    '2 1 8:1 /home/user/output/other /alias rw - ext4 /dev/test rw',
    '3 1 8:1 /home/user/output\\040space/other /spaced rw - ext4 /dev/test rw',
    '4 1 8:2 / /other-device rw - ext4 /dev/other rw',
    '5 1 0:4 mnt:[123] /unrelated-namespace rw - nsfs nsfs rw',
  ].join('\n');
  assert.equal(mountPathsOverlap('/alias', '/home/user/output', mounts), true);
  assert.equal(mountPathsOverlap('/spaced', '/home/user/output space', mounts), true);
  assert.equal(mountPathsOverlap('/workspace', '/home/user/output', mounts), false);
  assert.equal(mountPathsOverlap('/other-device', '/home/user/output', mounts), false);
  assert.throws(() => mountPathsOverlap('/unrelated-namespace', '/home/user/output', mounts), { code: 'ACP_OUTPUT_MOUNTS_INVALID' });
  assert.throws(() => mountPathsOverlap('/alias', '/home/user/output', 'invalid'), { code: 'ACP_OUTPUT_MOUNTS_INVALID' });
});

test('separate output directories persist and can be reopened only with the recorded identity', async t => {
  const f = await fixture(t);
  const first = openAgentOutputFolder({ parentPath: f.parent, label: 'reviewer-a', assertGrant() {} });
  const second = openAgentOutputFolder({ parentPath: f.parent, label: 'reviewer-b', assertGrant() {} });
  assert.notEqual(first.childPath, second.childPath);
  await writeFile(path.join(first.childPath, 'review.txt'), 'review');
  const record = first.record;
  first.close(); second.close();
  const restored = openAgentOutputFolder({ parentPath: f.parent, existing: record, assertGrant() {} });
  assert.equal(await readFile(path.join(restored.childPath, 'review.txt'), 'utf8'), 'review');
  restored.close();
  assert.throws(() => openAgentOutputFolder({ parentPath: f.parent,
    existing: { ...record, childIdentity: '0:0' }, assertGrant() {} }), /ACP_OUTPUT_IDENTITY_CHANGED/);
});

test('parent and child replacement or grant retirement stop a pinned output binding', async t => {
  const f = await fixture(t);
  let granted = true;
  const binding = openAgentOutputFolder({ parentPath: f.parent, label: 'agent',
    assertGrant() { if (!granted) throw Error('grant retired'); } });
  granted = false;
  assert.throws(() => binding.assertCurrent(), /grant retired/);
  granted = true;
  await rename(binding.childPath, binding.childPath + '-moved');
  await symlink(f.workspace, binding.childPath);
  assert.throws(() => binding.assertCurrent(), /ACP_OUTPUT_IDENTITY_CHANGED/);
  binding.close();
  await rename(f.parent, f.parent + '-moved');
  await symlink(f.workspace, f.parent);
  assert.throws(() => openAgentOutputFolder({ parentPath: f.parent, label: 'agent', assertGrant() {} }), /ACP_OUTPUT_PARENT_INVALID/);
});

test('mount validation rejects workspace, sibling and aliased host exposure', async t => {
  const f = await fixture(t);
  const binding = openAgentOutputFolder({ parentPath: f.parent, label: 'agent', assertGrant() {} });
  t.after(() => binding.close());
  assert.doesNotThrow(() => binding.assertMountsSafe(['--ro-bind', f.workspace, '/workspace', '--', '/bin/true']));
  for (const source of [f.root, f.parent, binding.childPath]) {
    assert.throws(() => binding.assertMountsSafe(['--ro-bind', source, '/workspace', '--', '/bin/true']),
      /ACP_OUTPUT_SIBLING_EXPOSED/);
  }
  const alias = path.join(f.root, 'alias'); await symlink(f.parent, alias);
  assert.throws(() => binding.assertMountsSafe(['--ro-bind', alias, '/other', '--', '/bin/true']), /ACP_OUTPUT_SIBLING_EXPOSED/);
  assert.throws(() => binding.assertMountsSafe(['--bind', f.workspace, OUTPUT_MOUNT, '--', '/bin/true']), /ACP_OUTPUT_MOUNTS_INVALID/);
});

test('mount validation refuses options that aim at the output mount or alias a destination', async t => {
  const f = await fixture(t);
  const binding = openAgentOutputFolder({ parentPath: f.parent, label: 'agent', assertGrant() {} });
  t.after(() => binding.close());
  // A mount destination reached through a sandbox symlink lands where the
  // link points, so the link is treated the way the shared transport treats it.
  assert.throws(() => binding.assertMountsSafe([
    '--symlink', '/elsewhere', '/alias', '--ro-bind', f.workspace, '/alias/link', '--', '/bin/true',
  ]), { code: 'ACP_OUTPUT_SIBLING_EXPOSED' });
  // An option that creates or changes something at the output mount can shadow
  // it, replace it, or place an alias inside it.
  for (const args of [
    ['--symlink', '/elsewhere', OUTPUT_MOUNT, '--', '/bin/true'],
    ['--symlink', '/elsewhere', `${OUTPUT_MOUNT}/link`, '--', '/bin/true'],
    ['--tmpfs', OUTPUT_MOUNT, '--', '/bin/true'],
    ['--chmod', '0755', OUTPUT_MOUNT, '--', '/bin/true'],
    ['--dir', OUTPUT_MOUNT, '--', '/bin/true'],
    ['--file', '3', OUTPUT_MOUNT, '--', '/bin/true'],
  ]) {
    assert.throws(() => binding.assertMountsSafe(args), { code: 'ACP_OUTPUT_MOUNTS_INVALID' }, JSON.stringify(args));
  }
  // The read-only seal of the sandbox root and an unrelated tmpfs stay valid.
  assert.doesNotThrow(() => binding.assertMountsSafe([
    '--ro-bind', f.workspace, '/workspace', '--tmpfs', '/tmp', '--remount-ro', '/', '--', '/bin/true',
  ]));
});

test('an option that creates or changes something through a sandbox symlink is refused', async (t) => {
  const f = await fixture(t);
  const binding = openAgentOutputFolder({ parentPath: f.parent, label: 'agent', assertGrant() {} });
  t.after(() => binding.close());
  // A destination reached through a sandbox symlink lands where the link
  // points, so the same containment a bind destination gets applies to every
  // option that creates or changes something there.
  for (const args of [
    ['--symlink', OUTPUT_MOUNT, '/alias', '--dir', '/alias', '--', '/bin/true'],
    ['--symlink', OUTPUT_MOUNT, '/alias', '--tmpfs', '/alias', '--', '/bin/true'],
    ['--symlink', OUTPUT_MOUNT, '/alias', '--chmod', '0755', '/alias', '--', '/bin/true'],
    ['--symlink', OUTPUT_MOUNT, '/alias', '--file', '3', '/alias', '--', '/bin/true'],
    ['--symlink', OUTPUT_MOUNT, '/alias', '--dir', '/alias/inner', '--', '/bin/true'],
  ]) {
    assert.throws(() => binding.assertMountsSafe(args), { code: 'ACP_OUTPUT_SIBLING_EXPOSED' }, JSON.stringify(args));
  }
  // An unrelated destination is not affected by the same alias.
  assert.doesNotThrow(() => binding.assertMountsSafe([
    '--symlink', OUTPUT_MOUNT, '/alias', '--dir', '/elsewhere', '--ro-bind', f.workspace, '/workspace', '--', '/bin/true']));
});

test('a real sandbox writes its output while its workspace stays read-only and siblings stay hidden', async t => {
  const f = await fixture(t);
  const a = openAgentOutputFolder({ parentPath: f.parent, label: 'reviewer-a', assertGrant() {} });
  const b = openAgentOutputFolder({ parentPath: f.parent, label: 'reviewer-b', assertGrant() {} });
  t.after(() => { a.close(); b.close(); });
  await writeFile(path.join(b.childPath, 'private.txt'), 'sibling');
  const args = ['--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
    '--ro-bind', f.workspace, '/workspace', '--tmpfs', '/tmp', '--', '/bin/sh', '-c',
    'test ! -e /workspace/private.txt && test ! -e /agent-output/../private.txt && '
      + 'if echo bad > /workspace/nope 2>/dev/null; then exit 1; fi; echo result > /agent-output/review.txt'];
  a.assertMountsSafe(args);
  const at = args.indexOf('--');
  args.splice(at, 0, '--dir', OUTPUT_MOUNT, '--bind-fd', '3', OUTPUT_MOUNT);
  const result = spawnSync('/usr/bin/bwrap', args, { stdio: ['ignore', 'pipe', 'pipe', a.fd], timeout: 10000 });
  assert.equal(result.status, 0, result.stderr?.toString());
  assert.equal(await readFile(path.join(a.childPath, 'review.txt'), 'utf8'), 'result\n');
  assert.equal(await readFile(path.join(b.childPath, 'private.txt'), 'utf8'), 'sibling');
});

test('an option value spelled as the separator cannot hide a later host bind', async t => {
  const f = await fixture(t);
  const binding = openAgentOutputFolder({ parentPath: f.parent, label: 'agent', assertGrant() {} });
  t.after(() => binding.close());
  assert.throws(() => binding.assertMountsSafe(['--setenv', '--', 'X', '--ro-bind', f.parent, '/siblings', '--', '/bin/true']),
    { code: 'ACP_OUTPUT_SIBLING_EXPOSED' });
});

test('relative bind sources are refused because bwrap resolves them from the spawn directory', async t => {
  const f = await fixture(t);
  const binding = openAgentOutputFolder({ parentPath: f.parent, label: 'agent', assertGrant() {} });
  t.after(() => binding.close());
  // This process resolves the path from its own cwd; bwrap resolves it from the child's cwd.
  const relativeWorkspace = path.relative(process.cwd(), f.workspace);
  assert.throws(() => binding.assertMountsSafe(['--ro-bind', relativeWorkspace, '/workspace', '--', '/bin/true']),
    { code: 'ACP_OUTPUT_MOUNTS_INVALID' });
});

test('host-path overlay options are refused rather than skipped', async t => {
  const f = await fixture(t);
  const binding = openAgentOutputFolder({ parentPath: f.parent, label: 'agent', assertGrant() {} });
  t.after(() => binding.close());
  assert.throws(() => binding.assertMountsSafe(['--overlay-src', f.parent, '--', '/bin/true']),
    { code: 'ACP_OUTPUT_MOUNTS_INVALID' });
});

test('a closed binding is refused by the helper and its descriptor is not exposed', async t => {
  const f = await fixture(t);
  const binding = openAgentOutputFolder({ parentPath: f.parent, label: 'agent', assertGrant() {} });
  binding.close();
  assert.throws(() => withAgentOutputFolder(binding, () => 'ran'), { code: 'ACP_OUTPUT_BINDING_CLOSED' });
  assert.throws(() => binding.fd, { code: 'ACP_OUTPUT_BINDING_CLOSED' });
});

test('a removed output folder reports an identity change, not a raw filesystem error', async t => {
  const f = await fixture(t);
  const binding = openAgentOutputFolder({ parentPath: f.parent, label: 'agent', assertGrant() {} });
  t.after(() => binding.close());
  await rm(binding.childPath, { recursive: true });
  assert.throws(() => binding.assertCurrent(), { code: 'ACP_OUTPUT_IDENTITY_CHANGED' });
});

test('a recorded folder that is missing or replaced fails closed without recreation or link-following', async t => {
  const f = await fixture(t);
  const missing = openAgentOutputFolder({ parentPath: f.parent, label: 'missing', assertGrant() {} });
  const missingRecord = missing.record;
  missing.close();
  await rm(missing.childPath, { recursive: true });
  assert.throws(() => openAgentOutputFolder({ parentPath: f.parent, existing: missingRecord, assertGrant() {} }),
    { code: 'ACP_OUTPUT_IDENTITY_CHANGED' });
  assert.equal(existsSync(missing.childPath), false, 'resume must not recreate the recorded folder');

  const linked = openAgentOutputFolder({ parentPath: f.parent, label: 'linked', assertGrant() {} });
  const linkedRecord = linked.record;
  linked.close();
  await rm(linked.childPath, { recursive: true });
  await symlink(f.workspace, linked.childPath);
  assert.throws(() => openAgentOutputFolder({ parentPath: f.parent, existing: linkedRecord, assertGrant() {} }),
    { code: 'ACP_OUTPUT_IDENTITY_CHANGED' });
  assert.equal((await lstat(linked.childPath)).isSymbolicLink(), true);
  assert.deepEqual(await readdir(f.workspace), []);
  assert.deepEqual(await readdir(f.parent), [linked.name]);
});

// A checkout with a large ignored tree used to refuse its baseline before any
// provider contact. The ignored directory is covered by a metadata digest, so
// the tree costs one entry instead of one entry per file.
test('a checkout with a large ignored tree captures a baseline and reports a write inside it', async t => {
  const scratch = path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache'), 'codex-desktop-dev');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, 'acp-inventory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } });
  git('init', '-q', '-b', 'main');
  await writeFile(path.join(root, '.gitignore'), 'node_modules/\n');
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src/app.js'), 'export const step = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const ignored = path.join(root, 'node_modules');
  await mkdir(ignored);
  for (let index = 0; index < 60000; index++) writeFileSync(path.join(ignored, `package-${index}`), '');
  const baseline = await captureBaseline(root);
  assert.equal(baseline.ignoredCoverage, 'complete');
  assert.ok(baseline.ignoredPaths.includes('node_modules'));
  assert.equal(baseline.states['node_modules'].kind, 'ignored-directory');
  assert.equal(baseline.states['node_modules'].sha256.length, 64);
  const unchanged = await inventoryCheckout(root, baseline, { scopePrefixes: ['src'] });
  assert.equal(unchanged.ok, true);
  assert.equal(unchanged.changes.length, 0);
  assert.equal(unchanged.complete, true);
  // A write inside the ignored directory changes the directory digest.
  await writeFile(path.join(ignored, 'package-0'), 'changed');
  const changed = await inventoryCheckout(root, baseline, { scopePrefixes: ['src'] });
  assert.equal(changed.complete, false);
  assert.ok(changed.changes.some(row => row.path === 'node_modules'));
  assert.ok(changed.outsideScope.includes('node_modules'));
  // A tree that exceeds the coverage budget is refused with its own error.
  await assert.rejects(ignoredDirectoryCoverage(root, 'node_modules', { entryBudget: 10 }),
    /ignored-file coverage exceeds the supported entry budget/);
});
