import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, rename, cp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createIsolatedWorktree, isolatedGit, removeCreatedIsolatedWorktree } from './host-isolated-worktree.mjs';
import { verifyPiWriterTarget } from './host-pi-runtime.mjs';

test('Pi rejects a source checkout even when its caller labels it active', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-clone-proof-'));
  try {
    const source = path.join(root, 'source');
    await mkdir(source);
    await isolatedGit(source, ['init', '-q']);
    await writeFile(path.join(source, 'file'), 'original');
    await isolatedGit(source, ['add', '.']);
    await isolatedGit(source, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture']);
    const baseHead = (await isolatedGit(source, ['rev-parse', 'HEAD'])).stdout.trim();
    const rootDir = path.join(root, 'state');
    const copy = await createIsolatedWorktree({ rootDir, sourcePath: source,
      baseHead, childId: 'pi-proof', branch: 'acp/child/pi-proof' });
    const receipt = { ...copy, rootDir, path: copy.worktreePath, lifecycleState: 'active' };
    const lookup = async id => id === copy.childId ? {...copy, rootDir} : null;
    await verifyPiWriterTarget(receipt, copy.worktreePath, lookup);
    await assert.rejects(verifyPiWriterTarget(receipt, copy.worktreePath));
    await assert.rejects(verifyPiWriterTarget({ ...receipt, path: source }, source, lookup));
    await assert.rejects(verifyPiWriterTarget({ path: source, lifecycleState: 'active' }, source, lookup));
    const gitDir = path.join(copy.worktreePath, '.git');
    await rename(gitDir, `${gitDir}.original`);
    await cp(`${gitDir}.original`, gitDir, { recursive: true });
    await assert.rejects(verifyPiWriterTarget(receipt, copy.worktreePath, lookup), /Git storage was replaced/);
    await assert.rejects(removeCreatedIsolatedWorktree(copy, { rootDir }), /Git storage was replaced/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
