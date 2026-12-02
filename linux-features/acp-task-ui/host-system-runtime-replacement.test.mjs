import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { systemTreeDigest } from './host-system-runtime.mjs';

test('system tree identity rejects a payload replaced during hashing', async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'system-tree-replacement-'));
  const promises = createRequire(import.meta.url)('node:fs/promises');
  const originalLstat = promises.lstat;
  try {
    const tree = path.join(scratch, 'tree');
    await mkdir(tree);
    const root = await realpath(tree);
    const payload = path.join(root, 'payload');
    const replacement = path.join(scratch, 'replacement');
    await writeFile(payload, 'original payload');
    await writeFile(replacement, 'replacement payload');

    let replaced = false;
    promises.lstat = async (file, ...args) => {
      const observed = await originalLstat(file, ...args);
      if (file === payload && !replaced) {
        replaced = true;
        await rename(replacement, payload);
      }
      return observed;
    };
    syncBuiltinESMExports();

    await assert.rejects(systemTreeDigest(root), { message: 'SYSTEM_TREE_CHANGED' });
    assert.equal(replaced, true);
  } finally {
    promises.lstat = originalLstat;
    syncBuiltinESMExports();
    await rm(scratch, { recursive: true, force: true });
  }
});

// A file can be rewritten in place while the walk is still hashing later
// files. Rewriting a file does not change the identity of the directory that
// holds it, so the directory re-check cannot see it: only the per-entry
// re-check can. This is the control the rename case above cannot give.
test('system tree identity rejects a payload rewritten in place during hashing', async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'system-tree-inplace-'));
  const promises = createRequire(import.meta.url)('node:fs/promises');
  const originalLstat = promises.lstat;
  try {
    const tree = path.join(scratch, 'tree');
    await mkdir(tree);
    const root = await realpath(tree);
    // Enough entries that the rewritten file is hashed in an earlier batch
    // than the file whose inspection triggers the rewrite.
    const names = Array.from({ length: 20 }, (_, index) => `f${String(index).padStart(2, '0')}.js`);
    for (const name of names) await writeFile(path.join(root, name), `payload ${name}`);
    const early = path.join(root, names[0]);
    const later = path.join(root, names[17]);

    let rewritten = false;
    promises.lstat = async (file, ...args) => {
      const observed = await originalLstat(file, ...args);
      if (file === later && !rewritten) {
        rewritten = true;
        await writeFile(early, 'rewritten payload');
      }
      return observed;
    };
    syncBuiltinESMExports();

    await assert.rejects(systemTreeDigest(root), { message: 'SYSTEM_TREE_CHANGED' });
    assert.equal(rewritten, true);
  } finally {
    promises.lstat = originalLstat;
    syncBuiltinESMExports();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("a changed link aborts its batch before later payload files are read", async () => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const { syncBuiltinESMExports } = await import("node:module");
  const { systemTreeDigest } = await import("./host-system-runtime.mjs");
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "acp-tree-check-"));
  const link = path.join(root, "00-link"), late = path.join(root, "zz-late");
  await fs.promises.writeFile(path.join(root, "target-a"), "a");
  await fs.promises.writeFile(path.join(root, "target-b"), "b");
  await fs.promises.symlink("target-a", link);
  for (let i = 0; i < 20; i++) await fs.promises.writeFile(path.join(root, `file-${String(i).padStart(2, "0")}`), "x");
  await fs.promises.writeFile(late, "z");
  const original = fs.promises.lstat;
  let changed = false, laterTouched = false;
  fs.promises.lstat = async (file, ...args) => {
    const info = await original(file, ...args);
    if (String(file) === late) laterTouched = true;
    if (String(file) === link && !changed) {
      changed = true;
      await fs.promises.unlink(link);
      await fs.promises.symlink("target-b", link);
    }
    return info;
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(systemTreeDigest(root), /SYSTEM_TREE_CHANGED/);
    assert.equal(changed, true);
    assert.equal(laterTouched, false);
  } finally {
    fs.promises.lstat = original;
    syncBuiltinESMExports();
    await fs.promises.rm(root, { recursive: true, force: true });
  }
});
