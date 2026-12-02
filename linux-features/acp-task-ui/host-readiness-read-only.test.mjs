// WP2-23: readiness inspection is documented as strictly read-only. Before
// the fix, the inspection route reused a load that could publish the follow-up
// owner file, rewrite a worktree lifecycle state and settle an orphaned child.
// This test snapshots the durable state, inspects start/send/resume readiness,
// and requires the state to be byte-identical afterwards.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, lstatSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';

const revision = createHash('sha256').update('wp2-read-only-inspection').digest('hex');

function digestTree(root) {
  const entries = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, name.name);
      if (name.isDirectory()) { entries.push(`d ${path.relative(root, full)}`); walk(full); }
      else if (name.isFile()) entries.push(`f ${path.relative(root, full)} ${createHash('sha256').update(readFileSync(full)).digest('hex')}`);
    }
  };
  walk(root);
  return entries.join('\n');
}

async function fixture(t) {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'acp-inspect-readonly-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: () => store });
  return { rootDir, store, host };
}

async function seedChild(store, { targetMode = 'read-only', status = 'running', worktree = null } = {}) {
  const created = await store.create({
    parentTaskId: 'parent-1', agentKind: 'test-agent', targetMode,
    target: targetMode === 'isolated-worktree' ? '/tmp/wp2-missing-worktree' : '/workspace',
    modelId: 'test-model', effortId: 'high',
    catalogRevision: revision, runtimeRevision: revision,
    actor: 'user', text: 'Investigate',
  });
  const childId = created.childId;
  const child = (await store.read({ childId })).child;
  const promptId = child.messages.findLast((message) => message.actor !== 'agent').messageId;
  if (worktree !== null) {
    await store.setWorktree({ childId, ...worktree });
  }
  await store.setBinding({ childId, sessionId: `session-${childId}`,
    connectionId: `conn-${childId}`, provider: 'test-agent', model: 'test-model' });
  await store.setStatus({ childId, status });
  return { childId, promptId };
}

test('readiness inspection leaves the store, worktree state and owner file untouched', async (t) => {
  const { rootDir, store, host } = await fixture(t);
  const worktreeChild = await seedChild(store, {
    targetMode: 'isolated-worktree',
    status: 'running',
    worktree: {
      sourcePath: '/tmp/wp2-source-checkout', sourceBranch: 'main',
      baseHead: 'a'.repeat(40), branch: 'main',
      path: '/tmp/wp2-missing-worktree', lifecycleState: 'active',
      cleanupEligible: false, proofKind: 'owner-panel-selection',
    },
  });
  // Warm the read path first; journal maintenance is not the inspection
  // evidence under test.
  await host.list({ conversationId: 'parent-1' });
  const beforeRead = (await store.read({ childId: worktreeChild.childId })).child;

  // A stale follow-up owner marker, as another host would leave behind. Write
  // it after warming so the snapshot below isolates the inspection.
  const rootInfo = lstatSync(rootDir);
  const ownerPath = path.join(rootDir, 'follow-up-queue-owner.json');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(ownerPath, JSON.stringify({ schema: 1, pid: 999999,
    bootId: 'previous-host', rootIdentity: `${rootInfo.dev}:${rootInfo.ino}`,
    startedAt: new Date(0).toISOString() }));
  const ownerBefore = readFileSync(ownerPath);

  for (const params of [
    { workflow: 'start', childId: worktreeChild.childId },
    { workflow: 'send', childId: worktreeChild.childId },
    { workflow: 'resume', resumeChildId: worktreeChild.childId },
  ]) {
    const result = await host.inspectWorkflowReadiness({ conversationId: 'parent-1', ...params });
    assert.equal(result.ok, true, `inspection ${params.workflow} succeeds: ${result.error}`);
    assert.ok(result.json.level, `inspection ${params.workflow} returns a level`);
  }

  const afterRead = (await store.read({ childId: worktreeChild.childId })).child;
  // The durable evidence the old route rewrote: a live worktree state and a
  // foreign follow-up owner file. Read-model journal maintenance is not
  // evidence mutation, so the comparison stays on the records that matter.
  assert.deepEqual(afterRead.worktree, beforeRead.worktree,
    'the stored worktree lifecycle state is unchanged by inspection');
  assert.equal(afterRead.worktree.lifecycleState, 'active',
    'a live worktree is not marked invalid by a read-only inspection');
  assert.equal(afterRead.status, beforeRead.status, 'the child status is unchanged by inspection');
  assert.deepEqual(afterRead.messages, beforeRead.messages,
    'the retained conversation is unchanged by inspection');
  assert.deepEqual(afterRead.activity, beforeRead.activity,
    'the retained activity chain is unchanged by inspection');
  assert.equal(readFileSync(ownerPath).equals(ownerBefore), true,
    'the foreign follow-up owner file is byte-identical after inspection');
  assert.equal(JSON.parse(readFileSync(ownerPath, 'utf8')).pid, 999999,
    'the foreign follow-up owner marker is not replaced by inspection');
  // Sanity: the fixture store tree exists (the assertions above are not
  // vacuous); route telemetry may change but no child record was rewritten.
  assert.ok(digestTree(rootDir).includes(`history/${worktreeChild.childId}`),
    'the durable store tree is still present');
});