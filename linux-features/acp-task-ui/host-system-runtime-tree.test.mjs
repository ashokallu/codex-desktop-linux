import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { revalidateTreeSnapshot, systemTreeDigest } from './host-system-runtime.mjs';
import { qwenCliTreeDigest, qwenRuntimeFailureReason } from './host-qwen-runtime.mjs';

test('Qwen runtime failures do not disclose private filesystem details', () => {
  const missing = Object.assign(new Error('private diagnostic'), { code: 'ENOENT' });
  assert.equal(qwenRuntimeFailureReason(missing), 'A required Qwen runtime file is missing');
  assert.equal(qwenRuntimeFailureReason(new Error('private diagnostic')), 'Qwen runtime verification failed');
  assert.equal(qwenRuntimeFailureReason(new Error('QWEN_CREDENTIAL_NOT_CONFIGURED')), 'QWEN_CREDENTIAL_NOT_CONFIGURED');
  assert.match(qwenRuntimeFailureReason(new Error('SYSTEM_TREE_SYMLINK_OUTSIDE_ROOT')), /layout is not supported/);
});

test('system tree identity follows changed, added and removed payload files', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'system-tree-test-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'package');
  await mkdir(path.join(root, 'lib'), { recursive: true });
  await writeFile(path.join(root, 'entry.js'), 'entry');
  const module = path.join(root, 'lib', 'module.js');
  await writeFile(module, 'first');
  const initial = await systemTreeDigest(root);
  const initialQwen = await qwenCliTreeDigest({ cliRoot: root, cliEntryRelative: 'entry.js' });
  assert.equal(await systemTreeDigest(root), initial);
  await writeFile(module, 'other');
  const changed = await systemTreeDigest(root);
  assert.notEqual(changed, initial);
  assert.notEqual(await qwenCliTreeDigest({ cliRoot: root, cliEntryRelative: 'entry.js' }), initialQwen);
  await writeFile(path.join(root, 'lib', 'extra.js'), 'extra');
  const added = await systemTreeDigest(root);
  assert.notEqual(added, changed);
  await rm(path.join(root, 'lib', 'extra.js'));
  assert.equal(await systemTreeDigest(root), changed);
});

test('system tree identity binds internal links and refuses escaping links', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'system-tree-link-test-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'package');
  await mkdir(root);
  await writeFile(path.join(root, 'module.js'), 'module');
  await symlink('module.js', path.join(root, 'link.js'));
  const linked = await systemTreeDigest(root);
  await rm(path.join(root, 'link.js'));
  assert.notEqual(await systemTreeDigest(root), linked);
  await writeFile(path.join(parent, 'outside.js'), 'outside');
  await symlink('../outside.js', path.join(root, 'link.js'));
  await assert.rejects(systemTreeDigest(root), /SYSTEM_TREE_SYMLINK_OUTSIDE_ROOT/);
});

// A link may point outside the payload and come back through a relay. The
// link text stays the same while the file it selects changes, so a digest
// that only hashes the link text cannot move with the bytes that run.
test('system tree identity refuses a payload link that leaves the payload through a relay', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'system-tree-relay-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'package');
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'first.js'), 'first');
  await writeFile(path.join(root, 'second.js'), 'second');
  const relay = path.join(parent, 'relay');
  await symlink(path.join(root, 'first.js'), relay);
  await symlink(relay, path.join(root, 'link.js'));
  await assert.rejects(systemTreeDigest(root),
    assertPathFree('SYSTEM_TREE_SYMLINK_OUTSIDE_ROOT', parent));
  // Repointing the relay selects a different payload file behind the same
  // link text. The refusal must not depend on which file the relay names.
  await rm(relay);
  await symlink(path.join(root, 'second.js'), relay);
  await assert.rejects(systemTreeDigest(root),
    assertPathFree('SYSTEM_TREE_SYMLINK_OUTSIDE_ROOT', parent));
});

// The host surfaces `error.message` as the runtime reason, so a walk failure must
// never carry the absolute path that the underlying filesystem error reported.
const assertPathFree = (expected, parent) => error => {
  assert.equal(error.message, expected);
  assert.ok(!error.message.includes(parent), 'reason must not contain the payload path');
  assert.ok(!error.message.includes(path.sep), 'reason must not contain a path separator');
  return true;
};

test('a dangling payload link fails with a typed reason that carries no path', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'system-tree-dangling-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'package');
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'module.js'), 'module');
  await symlink('absent.js', path.join(root, 'dangling.js'));
  await assert.rejects(systemTreeDigest(root), assertPathFree('SYSTEM_TREE_UNREADABLE', parent));
  // A nested dangling link is refused the same way, not silently skipped.
  await rm(path.join(root, 'dangling.js'));
  await mkdir(path.join(root, 'lib'));
  await symlink('../absent.js', path.join(root, 'lib', 'dangling.js'));
  await assert.rejects(systemTreeDigest(root), assertPathFree('SYSTEM_TREE_UNREADABLE', parent));
});

test('an escaping link and a non-canonical root report typed reasons without paths', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'system-tree-typed-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'package');
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'module.js'), 'module');
  await writeFile(path.join(parent, 'outside.js'), 'outside');
  await symlink('../outside.js', path.join(root, 'link.js'));
  await assert.rejects(systemTreeDigest(root),
    assertPathFree('SYSTEM_TREE_SYMLINK_OUTSIDE_ROOT', parent));
  await rm(path.join(root, 'link.js'));
  const alias = path.join(parent, 'alias');
  await symlink(root, alias);
  await assert.rejects(systemTreeDigest(alias), assertPathFree('SYSTEM_TREE_ROOT_CHANGED', parent));
});

test('a changed payload file that becomes unreadable is reported without a path', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'system-tree-changed-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'package');
  const nested = path.join(root, 'lib', 'nested');
  await mkdir(nested, { recursive: true });
  const module = path.join(nested, 'module.js');
  await writeFile(module, 'first');
  const initial = await systemTreeDigest(root);
  await writeFile(module, 'second');
  assert.notEqual(await systemTreeDigest(root), initial);
  // The same nested path now resolves to nothing: a typed reason, not ENOENT.
  await rm(module);
  await symlink('absent.js', module);
  await assert.rejects(systemTreeDigest(root), assertPathFree('SYSTEM_TREE_UNREADABLE', parent));
});

test('concurrent callers share one walk and a later call still re-reads nested changes', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'system-tree-concurrent-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'package');
  const deep = path.join(root, 'lib', 'nested', 'deep');
  await mkdir(deep, { recursive: true });
  await writeFile(path.join(root, 'entry.js'), 'entry');
  const target = path.join(deep, 'module.js');
  await writeFile(target, 'first');

  const first = systemTreeDigest(root);
  const second = systemTreeDigest(root);
  assert.equal(first, second, 'concurrent callers share one in-flight walk');
  const initial = await first;
  assert.equal(await second, initial);

  // Sharing is in-flight only: once settled, the next call must walk again.
  const third = systemTreeDigest(root);
  assert.notEqual(third, first, 'a settled walk must not be reused as a result cache');
  assert.equal(await third, initial);

  // A nested edit does not change the root directory's own identity, so a cache
  // keyed on the root would miss it. The fresh walk must still detect it.
  await writeFile(target, 'second');
  const after = await systemTreeDigest(root);
  assert.notEqual(after, initial, 'a nested file change is still detected');
  const qwenBefore = await qwenCliTreeDigest({ cliRoot: root, cliEntryRelative: 'entry.js' });
  await writeFile(target, 'third');
  assert.notEqual(await qwenCliTreeDigest({ cliRoot: root, cliEntryRelative: 'entry.js' }), qwenBefore,
    'the Qwen identity check still detects a nested payload change');

  // A different root is a different walk, and a failed walk is not retained.
  const other = path.join(parent, 'other');
  await mkdir(other, { recursive: true });
  await writeFile(path.join(other, 'a.js'), 'a');
  const otherWalk = systemTreeDigest(other);
  assert.notEqual(otherWalk, systemTreeDigest(root));
  await otherWalk;
  await symlink('absent.js', path.join(other, 'dangling.js'));
  await assert.rejects(systemTreeDigest(other), assertPathFree('SYSTEM_TREE_UNREADABLE', parent));
  await rm(path.join(other, 'dangling.js'));
  assert.equal(typeof await systemTreeDigest(other), 'string', 'a failed walk is not cached');
});

// A tree digest reads every byte it names, so the walk refuses a payload whose
// files total more than its budget. A budget equal to the total is accepted.
test('system tree identity refuses a payload whose files exceed the byte budget', async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'system-tree-budget-'));
  try {
    const root = await realpath(scratch);
    await writeFile(path.join(root, 'a.bin'), Buffer.alloc(64));
    await writeFile(path.join(root, 'b.bin'), Buffer.alloc(64));
    await assert.rejects(systemTreeDigest(root, { maxBytes: 100 }), { message: 'SYSTEM_TREE_TOO_LARGE' });
    assert.match(await systemTreeDigest(root, { maxBytes: 128 }), /^[0-9a-f]{64}$/);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test('system tree identity accepts a link that targets the payload root', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'system-tree-self-link-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'package');
  await mkdir(root);
  await writeFile(path.join(root, 'module.js'), 'module');
  await symlink('.', path.join(root, 'self'));
  assert.match(await systemTreeDigest(root), /^[0-9a-f]{64}$/);
});

test('concurrent system tree walks with different byte budgets do not share a result', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'system-tree-budget-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'package');
  await mkdir(root);
  await writeFile(path.join(root, 'module.js'), 'module payload');
  const [refused, accepted] = await Promise.allSettled([
    systemTreeDigest(root, { maxBytes: 4 }),
    systemTreeDigest(root),
  ]);
  assert.equal(refused.status, 'rejected');
  assert.match(refused.reason.message, /SYSTEM_TREE_TOO_LARGE/);
  assert.equal(accepted.status, 'fulfilled');
});

test('system tree identity refuses a byte budget that cannot bound the walk', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'system-tree-budget-value-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'package');
  await mkdir(root);
  await writeFile(path.join(root, 'module.js'), 'module payload');
  for (const maxBytes of [Number.NaN, null, -1, 1.5, '4']) {
    await assert.rejects(systemTreeDigest(root, { maxBytes }), /SYSTEM_TREE_BUDGET_INVALID/);
  }
  assert.equal(await systemTreeDigest(root, { maxBytes: undefined }), await systemTreeDigest(root));
});

// The digest return stays a digest string unless a caller opts into the
// read-time snapshot, and opting in does not change the digest itself.
test('the tree digest stays a digest string unless a caller opts into the read-time snapshot', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'system-tree-snapshot-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'package');
  await mkdir(path.join(root, 'lib'), { recursive: true });
  await writeFile(path.join(root, 'entry.js'), 'entry');
  await writeFile(path.join(root, 'lib', 'module.js'), 'module');

  const plain = await systemTreeDigest(root);
  assert.equal(typeof plain, 'string');
  assert.match(plain, /^[0-9a-f]{64}$/);

  const opted = await systemTreeDigest(root, { includeSnapshot: true });
  assert.equal(opted.digest, plain, 'the read-time snapshot does not change the digest');
  assert.equal(opted.snapshot.root, root);
  assert.deepEqual(opted.snapshot.entries.map(entry => entry.rel),
    ['', 'entry.js', 'lib', 'lib/module.js']);
  for (const entry of opted.snapshot.entries) {
    assert.match(entry.dev, /^\d+$/u);
    assert.match(entry.ino, /^\d+$/u);
    assert.match(entry.size, /^\d+$/u);
    assert.match(entry.mtimeNs, /^\d+$/u);
    assert.match(entry.ctimeNs, /^\d+$/u);
  }
});

test('an unchanged tree passes the read-time revalidation', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'system-tree-revalidate-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'package');
  await mkdir(path.join(root, 'lib'), { recursive: true });
  await writeFile(path.join(root, 'entry.js'), 'entry');
  await writeFile(path.join(root, 'lib', 'module.js'), 'module');

  const { snapshot } = await systemTreeDigest(root, { includeSnapshot: true });
  const verified = await revalidateTreeSnapshot(root, snapshot);
  assert.equal(verified.entries, 4);
  assert.equal(verified.root, root);
});

test('a changed payload entry fails the read-time revalidation', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'system-tree-changed-entry-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'package');
  await mkdir(root, { recursive: true });
  const module = path.join(root, 'module.js');
  await writeFile(module, 'first');

  const { snapshot } = await systemTreeDigest(root, { includeSnapshot: true });
  await writeFile(module, 'a different payload');
  await assert.rejects(revalidateTreeSnapshot(root, snapshot), { message: 'SYSTEM_TREE_SNAPSHOT_CHANGED' });
});

test('an added payload entry fails the read-time revalidation', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'system-tree-added-entry-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'package');
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'module.js'), 'module');

  const { snapshot } = await systemTreeDigest(root, { includeSnapshot: true });
  await writeFile(path.join(root, 'extra.js'), 'extra');
  await assert.rejects(revalidateTreeSnapshot(root, snapshot), { message: 'SYSTEM_TREE_SNAPSHOT_CHANGED' });
});

test('a removed payload entry fails the read-time revalidation', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'system-tree-removed-entry-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'package');
  await mkdir(root, { recursive: true });
  const extra = path.join(root, 'extra.js');
  await writeFile(path.join(root, 'module.js'), 'module');
  await writeFile(extra, 'extra');

  const { snapshot } = await systemTreeDigest(root, { includeSnapshot: true });
  await rm(extra);
  await assert.rejects(revalidateTreeSnapshot(root, snapshot), { message: 'SYSTEM_TREE_SNAPSHOT_CHANGED' });
});

// The walk re-checks every entry once it is complete, one entry at a time. A
// rewrite of an entry that was already re-checked therefore still leaves the
// walk with the digest of the bytes it read. The read-time snapshot is what
// notices that rewrite, because it describes the entry as it was when its
// bytes were read and not as it is when the sweep reaches it.
test('a rewrite during the final sweep is reported by the read-time revalidation', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'system-tree-sweep-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'package');
  await mkdir(root, { recursive: true });
  const names = Array.from({ length: 20 }, (_, index) => `f${String(index).padStart(2, '0')}.js`);
  for (const name of names) await writeFile(path.join(root, name), `payload ${name}`);
  const early = path.join(root, names[0]), late = path.join(root, names[names.length - 1]);

  const promises = createRequire(import.meta.url)('node:fs/promises');
  const originalLstat = promises.lstat;
  let plainInspections = 0, rewritten = false;
  try {
    promises.lstat = async (file, ...args) => {
      const observed = await originalLstat(file, ...args);
      // The last entry is inspected once for its own record, once for the
      // walk's own re-check and once by the final sweep. The sweep reaches
      // the last entry after it has re-checked the first one.
      if (String(file) === late && !args[0]?.bigint) {
        plainInspections += 1;
        if (plainInspections === 3 && !rewritten) {
          rewritten = true;
          // The same length, so only the timestamps can report the rewrite.
          await writeFile(early, 'x'.repeat(`payload ${names[0]}`.length));
        }
      }
      return observed;
    };
    syncBuiltinESMExports();

    const { digest, snapshot } = await systemTreeDigest(root, { includeSnapshot: true });
    assert.equal(rewritten, true, 'the rewrite happened inside the final sweep');
    assert.match(digest, /^[0-9a-f]{64}$/u, 'the sweep still reports a digest');
    await assert.rejects(revalidateTreeSnapshot(root, snapshot), { message: 'SYSTEM_TREE_SNAPSHOT_CHANGED' });
  } finally {
    promises.lstat = originalLstat;
    syncBuiltinESMExports();
  }
});

test('a snapshot that does not describe the tree is refused with a typed reason', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'system-tree-snapshot-invalid-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'package');
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'module.js'), 'module');

  const { snapshot } = await systemTreeDigest(root, { includeSnapshot: true });
  await assert.rejects(revalidateTreeSnapshot(root, null), { message: 'SYSTEM_TREE_SNAPSHOT_INVALID' });
  await assert.rejects(revalidateTreeSnapshot(root, { ...snapshot, root: path.join(parent, 'other') }),
    { message: 'SYSTEM_TREE_SNAPSHOT_INVALID' });
  await assert.rejects(revalidateTreeSnapshot(root, { ...snapshot, entries: [{ rel: 'module.js' }] }),
    { message: 'SYSTEM_TREE_SNAPSHOT_INVALID' });
});
