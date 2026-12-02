// Provider-free durable-target compatibility; no installed records are changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createChildTransferLedger } from './host-child-transfer-ledger.mjs';
import { createIsolatedWorktree, verifyRecordedIsolatedWorktree, removeRecordedIsolatedWorktree } from './host-isolated-worktree.mjs';

function hostFor(rootDir, child, { ledgerAvailable = true } = {}) {
  const unused = () => { throw Error('unused fixture method'); };
  return createAcpChildTaskHost({ rootDir, storeFactory: () => ({ read: async () => ({ child }),
    create: unused, appendMessage: unused, setBinding: unused, setStatus: unused, setProgress: unused, list: unused,
    ...(ledgerAvailable ? { readHistory: unused } : {}) }) });
}
async function bindPath(ledger, child, worktreePath) {
  await ledger.bindInitialCheckout({ parentTaskId: child.parentTaskId, childId: child.childId,
    worktreePath, sourcePath: child.worktree.sourcePath, sourceBranch: 'main',
    baseHead: 'a'.repeat(40), branch: 'acp/fixture' });
}
test('all writer kinds resolve project-local recorded copies; only historical non-Muse copies accept XDG', async t => {
  const root = await mkdtemp(join(tmpdir(), 'recorded-write-locations-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = join(root, 'source'), rootDir = join(root, 'state'), childId = 'ct_fixture';
  const ledger = createChildTransferLedger({ rootDir });
  for (const agentKind of ['agy', 'claude-code', 'codex', 'grok-build', 'muse', 'opencode', 'pi']) {
    const child = { childId, parentTaskId: 'task_fixture', agentKind, targetMode: 'isolated-worktree',
      worktree: { sourcePath, lifecycleState: 'active', path: join(sourcePath, 'tmp/worktrees', childId) } };
    const host = hostFor(rootDir, child);
    await bindPath(ledger, child, child.worktree.path);
    assert.equal((await host.loadRecordedWriteTarget(childId)).rootDir, join(sourcePath, 'tmp'));
    child.worktree.path = join(rootDir, 'worktrees', childId);
    await bindPath(ledger, child, child.worktree.path);
    if (agentKind === 'muse') await assert.rejects(host.loadRecordedWriteTarget(childId), /WRITE_TARGET_INVALID/);
    else assert.equal((await host.loadRecordedWriteTarget(childId)).rootDir, rootDir);
    for (const bad of [join(rootDir, 'worktrees/ct_other'), join(sourcePath, 'tmp/worktrees/ct_other'), '/unrelated/copy']) {
      child.worktree.path = bad;
      // Prove path validation still rejects an invalid location even when its
      // fixture has an ownership record.
      await bindPath(ledger, child, bad);
      await assert.rejects(host.loadRecordedWriteTarget(childId), /WRITE_TARGET_INVALID/);
    }
    child.worktree.path = join(sourcePath, 'tmp/worktrees', childId);
    await assert.rejects(host.loadRecordedWriteTarget('ct_other'), /WRITE_TARGET_INVALID/);
    child.worktree.lifecycleState = 'removed';
    await assert.rejects(host.loadRecordedWriteTarget(childId), /WRITE_TARGET_NOT_ACTIVE/);
  }
});
test('recorded targets require a ledger and a matching live ownership record', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'recorded-write-ownership-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const child = { childId: 'ct_fixture', parentTaskId: 'task_fixture', agentKind: 'agy',
    targetMode: 'isolated-worktree', worktree: { sourcePath: '/fixture/source', lifecycleState: 'active',
      path: '/fixture/source/tmp/worktrees/ct_fixture' } };
  await assert.rejects(hostFor(rootDir, child, { ledgerAvailable: false }).loadRecordedWriteTarget(child.childId),
    /ACP_WRITE_TARGET_LEDGER_UNAVAILABLE/);
  const host = hostFor(rootDir, child);
  await assert.rejects(host.loadRecordedWriteTarget(child.childId), /ownership record is missing/);
  await bindPath(createChildTransferLedger({ rootDir }), child, child.worktree.path);
  assert.equal((await host.loadRecordedWriteTarget(child.childId)).rootDir, '/fixture/source/tmp');
  child.worktree.ownerEpoch = 2;
  await assert.rejects(host.loadRecordedWriteTarget(child.childId), /owner epoch is stale/);
});
test('historical copy remains canonical and removable, with redirect rejection unchanged', async t => {
  const root = await mkdtemp(join(tmpdir(), 'recorded-write-root-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = join(root, 'source'); await mkdir(sourcePath);
  const git = (...args) => execFileSync('git', ['-C', sourcePath, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main'); await writeFile(join(sourcePath, 'file'), 'base');
  git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base');
  const rootDir = join(root, 'state'), childId = 'ct_old';
  const copy = await createIsolatedWorktree({ rootDir, childId, sourcePath, baseHead: git('rev-parse', 'HEAD'), branch: 'acp/child/old' });
  const child = { childId, parentTaskId: 'task_fixture', agentKind: 'agy', targetMode: 'isolated-worktree', worktree: {
    ...copy, sourcePath, path: copy.worktreePath, lifecycleState: 'active', cleanupEligible: true } };
  await bindPath(createChildTransferLedger({ rootDir }), child, child.worktree.path);
  const host = hostFor(rootDir, child);
  const target = await host.loadRecordedWriteTarget(childId);
  await verifyRecordedIsolatedWorktree(target);
  const redirected = join(root, 'redirect'); await symlink(rootDir, redirected);
  await assert.rejects(verifyRecordedIsolatedWorktree({ ...target, rootDir: redirected }), /must be a real directory/);
  await removeRecordedIsolatedWorktree(child, { rootDir: target.rootDir });
});
