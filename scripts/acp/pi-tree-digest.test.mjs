import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { piTreeDigest } from './pi-tree-digest.mjs';

test('closure digest preserves ordered file, directory and symlink bytes', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'digest-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'a'));
  await writeFile(path.join(root, 'a/one'), 'alpha');
  await writeFile(path.join(root, 'a/two'), 'bravo');
  await writeFile(path.join(root, 'b-binary'), Buffer.from([0, 1, 255]));
  await symlink('a/one', path.join(root, 'c-link'));
  await writeFile(path.join(root, 'd-tail'), 'last');
  const expected = createHash('sha256').update(Buffer.concat([
    Buffer.from('D\0a\0F\0a/one\0alpha\0F\0a/two\0bravo\0F\0b-binary\0'),
    Buffer.from([0, 1, 255]), Buffer.from('\0L\0c-link\0a/one\0F\0d-tail\0last\0'),
  ])).digest('hex');
  assert.equal(await piTreeDigest(root), expected);
  await writeFile(path.join(root, 'd-tail'), 'changed');
  assert.notEqual(await piTreeDigest(root), expected);
});

test('closure digest rejects a symlinked root and links outside the tree', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'digest-boundary-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'root');
  await mkdir(root);
  await writeFile(path.join(parent, 'outside'), 'outside');
  await symlink('root', path.join(parent, 'alias'));
  await assert.rejects(piTreeDigest(path.join(parent, 'alias')), /root is a symlink/);
  await symlink('../outside', path.join(root, 'escape'));
  await assert.rejects(piTreeDigest(root), /SYSTEM_TREE_SYMLINK_OUTSIDE_ROOT/);
});

// A link's text is what the digest pins, so a link that names a path outside the
// tree and comes back to an in-tree file must be refused, even though its final
// target is inside the tree: the pinned text would not change with the file read.
test('closure digest refuses a link that names a path outside the tree and returns inside', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'digest-relay-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'root');
  await mkdir(root);
  await mkdir(path.join(parent, 'outside'));
  await writeFile(path.join(root, 'keep'), 'in tree');
  await symlink('../root/keep', path.join(parent, 'outside', 'back'));
  await symlink(path.join(parent, 'outside', 'back'), path.join(root, 'link'));
  await assert.rejects(piTreeDigest(root), /SYSTEM_TREE_SYMLINK_OUTSIDE_ROOT/);
});

// A file rewritten after the walk recorded it, and before its bytes are read, must
// not produce a digest of a tree that was never the one recorded.
test('closure digest refuses a file rewritten while the walk is still reading', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'digest-rewrite-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'a'), 'alpha');
  await writeFile(path.join(root, 'b'), 'bravo');
  const promises = createRequire(import.meta.url)('node:fs/promises');
  const originalLstat = promises.lstat;
  t.after(() => { promises.lstat = originalLstat; syncBuiltinESMExports(); });
  let rewritten = false;
  promises.lstat = async (file, ...args) => {
    const observed = await originalLstat(file, ...args);
    if (file === path.join(root, 'a') && !rewritten) {
      rewritten = true;
      await writeFile(file, 'rewritten payload');
    }
    return observed;
  };
  syncBuiltinESMExports();
  await assert.rejects(piTreeDigest(root), /changed while it was read/);
});

test('closure digest accepts a link that targets the tree root', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'digest-self-link-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'root');
  await mkdir(root);
  await writeFile(path.join(root, 'keep'), 'in tree');
  await symlink('.', path.join(root, 'self'));
  assert.match(await piTreeDigest(root), /^[0-9a-f]{64}$/);
});

test('closure digest refuses a tree over its byte budget', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'digest-budget-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'payload'), 'twelve bytes');
  await assert.rejects(piTreeDigest(root, { maxBytes: 4 }), /SYSTEM_TREE_TOO_LARGE/);
  assert.match(await piTreeDigest(root, { maxBytes: 64 }), /^[0-9a-f]{64}$/);
});

test('closure digest refuses a tree over its entry budget', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'digest-entries-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'a'), 'a');
  await writeFile(path.join(root, 'b'), 'b');
  await writeFile(path.join(root, 'c'), 'c');
  await assert.rejects(piTreeDigest(root, { maxEntries: 2 }), /SYSTEM_TREE_TOO_LARGE/);
  assert.match(await piTreeDigest(root, { maxEntries: 3 }), /^[0-9a-f]{64}$/);
});

test('closure digest refuses a budget that cannot bound the walk', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'digest-budget-value-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'payload'), 'twelve bytes');
  await assert.rejects(piTreeDigest(root, { maxBytes: Number.NaN }), /SYSTEM_TREE_BUDGET_INVALID/);
  await assert.rejects(piTreeDigest(root, { maxEntries: Number.NaN }), /SYSTEM_TREE_BUDGET_INVALID/);
});
