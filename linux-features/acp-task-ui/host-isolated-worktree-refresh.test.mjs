import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createIsolatedWorktree, refreshRecordedIsolatedWorktree } from './host-isolated-worktree.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-refresh-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  await mkdir(source);
  git(source, 'init', '-q');
  git(source, 'config', 'user.name', 'ACP fixture');
  git(source, 'config', 'user.email', 'fixture@example.invalid');
  await writeFile(path.join(source, 'owned.txt'), 'before\n');
  await writeFile(path.join(source, 'other.txt'), 'before\n');
  git(source, 'add', '.'); git(source, 'commit', '-qm', 'base');
  const baseHead = git(source, 'rev-parse', 'HEAD');
  const checkout = await createIsolatedWorktree({ rootDir: root, childId: 'child-refresh',
    sourcePath: source, baseHead, branch: 'acp/child/child-refresh' });
  const commit = async (files) => {
    for (const [name, contents] of Object.entries(files)) await writeFile(path.join(source, name), contents);
    git(source, 'add', '.'); git(source, 'commit', '-qm', 'integrated work');
    return git(source, 'rev-parse', 'HEAD');
  };
  const refresh = (targetHead, options = {}) => refreshRecordedIsolatedWorktree({ ...checkout, rootDir: root, targetHead, ...options });
  return { root, source, checkout, baseHead, commit, refresh };
}

test('refresh keeps an idle workspace path and already integrated edits while preserving other untracked files', async t => {
  const f = await fixture(t);
  git(f.checkout.worktreePath, 'config', 'user.name', 'ACP fixture');
  git(f.checkout.worktreePath, 'config', 'user.email', 'fixture@example.invalid');
  await writeFile(path.join(f.checkout.worktreePath, 'other.txt'), 'previous stash\n');
  git(f.checkout.worktreePath, 'stash', 'push', '-qm', 'pre-existing backup');
  await writeFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'integrated\n');
  await writeFile(path.join(f.checkout.worktreePath, 'local-only.txt'), 'keep me\n');
  const target = await f.commit({ 'owned.txt': 'integrated\n', 'other.txt': 'updated\n' });
  const result = await f.refresh(target);
  assert.equal(result.head, target);
  assert.equal(result.rootIdentity, f.checkout.rootIdentity);
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'utf8'), 'integrated\n');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'other.txt'), 'utf8'), 'updated\n');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'local-only.txt'), 'utf8'), 'keep me\n');
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), target);
  const stashes = git(f.checkout.worktreePath, 'stash', 'list');
  assert.match(stashes, /ACP workspace refresh/);
  assert.match(stashes, /pre-existing backup/);
});

test('refresh refuses unique edits without altering the workspace', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'not integrated\n');
  const target = await f.commit({ 'owned.txt': 'different\n' });
  await assert.rejects(f.refresh(target), error => error.code === 'REFRESH_UNMERGED_CHANGES');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'utf8'), 'not integrated\n');
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), f.baseHead);
});

test('refresh keeps a distinct staged version even when the working file landed', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'unique staged version\n');
  git(f.checkout.worktreePath, 'add', 'owned.txt');
  await writeFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'integrated\n');
  const target = await f.commit({ 'owned.txt': 'integrated\n' });
  await assert.rejects(f.refresh(target), error => error.code === 'REFRESH_UNMERGED_CHANGES');
  assert.equal(git(f.checkout.worktreePath, 'show', ':owned.txt'), 'unique staged version');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'utf8'), 'integrated\n');
});

test('refresh does not overwrite edits hidden by an assume-unchanged index flag', async t => {
  const f = await fixture(t);
  git(f.checkout.worktreePath, 'update-index', '--assume-unchanged', 'owned.txt');
  await writeFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'unique hidden work\n');
  const target = await f.commit({ 'owned.txt': 'project version\n' });
  await assert.rejects(f.refresh(target));
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'utf8'), 'unique hidden work\n');
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), f.baseHead);
});

test('a revoked grant after backup restores tracked and untracked work before refusing', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'integrated\n');
  await writeFile(path.join(f.checkout.worktreePath, 'new.txt'), 'integrated new\n');
  const target = await f.commit({ 'owned.txt': 'integrated\n', 'new.txt': 'integrated new\n' });
  let checks = 0;
  await assert.rejects(f.refresh(target, { assertCurrent: () => {
    if (++checks === 3) throw Error('grant revoked');
  } }), /grant revoked/);
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'utf8'), 'integrated\n');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'new.txt'), 'utf8'), 'integrated new\n');
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), f.baseHead);
  await f.refresh(target);
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), target);
});

test('a pending refresh marker fences later reuse', async t => {
  const f = await fixture(t);
  const target = await f.commit({ 'other.txt': 'updated\n' });
  await writeFile(path.join(f.checkout.gitDir, 'codex-acp-workspace-refresh.pending'), '{}');
  await assert.rejects(f.refresh(target), error => error.code === 'REFRESH_PENDING');
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), f.baseHead);
});

test('a refresh whose baseline cannot be recorded remains fenced', async t => {
  const f = await fixture(t);
  const target = await f.commit({ 'other.txt': 'updated\n' });
  await assert.rejects(f.refresh(target, { recordRefresh: async () => { throw Error('ledger unavailable'); } }),
    error => error.code === 'REFRESH_UNCERTAIN');
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), target);
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'other.txt'), 'utf8'), 'updated\n');
  await assert.rejects(f.refresh(target), error => error.code === 'REFRESH_PENDING');
});

test('an explicitly refreshed workspace records its baseline even when already at the target', async t => {
  const f = await fixture(t);
  let recorded = null;
  const result = await f.refresh(f.baseHead, { recordRefresh: async value => { recorded = value; } });
  assert.equal(result.changed, false);
  assert.deepEqual(recorded, { previousHead: f.baseHead, head: f.baseHead });
});

test('an untracked collision restores integrated dirty files and keeps the old revision', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'integrated\n');
  await writeFile(path.join(f.checkout.worktreePath, 'new.txt'), 'local untracked\n');
  const target = await f.commit({ 'owned.txt': 'integrated\n', 'new.txt': 'upstream file\n' });
  await assert.rejects(f.refresh(target), error => error.code === 'REFRESH_CONFLICT');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'utf8'), 'integrated\n');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'new.txt'), 'utf8'), 'local untracked\n');
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), f.baseHead);
});

test('refresh accepts an untracked new file already integrated unchanged in the project', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.checkout.worktreePath, 'new.txt'), 'integrated new file\n');
  const target = await f.commit({ 'new.txt': 'integrated new file\n' });
  await f.refresh(target);
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), target);
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'new.txt'), 'utf8'), 'integrated new file\n');
});

test('a conflicting new file restores other integrated untracked files from backup', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.checkout.worktreePath, 'same.txt'), 'integrated\n');
  await writeFile(path.join(f.checkout.worktreePath, 'different.txt'), 'unique local\n');
  const target = await f.commit({ 'same.txt': 'integrated\n', 'different.txt': 'project version\n' });
  await assert.rejects(f.refresh(target), error => error.code === 'REFRESH_CONFLICT');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'same.txt'), 'utf8'), 'integrated\n');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'different.txt'), 'utf8'), 'unique local\n');
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), f.baseHead);
});

test('refresh preserves an integrated untracked symlink and unrelated untracked files', async t => {
  const f = await fixture(t);
  await symlink('owned.txt', path.join(f.checkout.worktreePath, 'shortcut'));
  await writeFile(path.join(f.checkout.worktreePath, 'local-only.txt'), 'keep me\n');
  await symlink('owned.txt', path.join(f.source, 'shortcut'));
  git(f.source, 'add', 'shortcut'); git(f.source, 'commit', '-qm', 'integrate symlink');
  const target = git(f.source, 'rev-parse', 'HEAD');
  await f.refresh(target);
  assert.equal(await readlink(path.join(f.checkout.worktreePath, 'shortcut')), 'owned.txt');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'local-only.txt'), 'utf8'), 'keep me\n');
});

test('refresh is a no-op when the workspace is already at the selected revision', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'work still in progress\n');
  const result = await f.refresh(f.baseHead);
  assert.equal(result.changed, false);
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'utf8'), 'work still in progress\n');
});

test('refresh refuses a source revision that is no longer current', async t => {
  const f = await fixture(t);
  await f.commit({ 'other.txt': 'newer\n' });
  await assert.rejects(f.refresh(f.baseHead), error => error.code === 'SOURCE_IDENTITY');
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), f.baseHead);
});
