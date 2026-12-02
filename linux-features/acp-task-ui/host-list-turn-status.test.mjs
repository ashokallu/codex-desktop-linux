// WP2-24: the activity-panel list route must report a retained failed turn
// from the same prompt-scoped evidence as the Codex list route, even when the
// child later reports a succeeded status. Before the fix, `list()` never
// emitted turnStatus/needsAttention, so the panel fell back to
// status === "running" and showed "Closed · completed".
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';

function fixture(t) {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'acp-list-turn-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: () => store });
  return { rootDir, store, host };
}

async function seedChild(store, { text = 'Investigate', parentTaskId = 'parent-1' } = {}) {
  const revision = createHash('sha256').update('wp2-list-turn-status').digest('hex');
  const created = await store.create({
    parentTaskId, agentKind: 'test-agent', targetMode: 'read-only',
    target: '/workspace', modelId: 'test-model', effortId: 'high',
    catalogRevision: revision, runtimeRevision: revision,
    actor: 'user', text,
  });
  const child = (await store.read({ childId: created.childId })).child;
  const promptId = child.messages.findLast((message) => message.actor !== 'agent').messageId;
  return { childId: created.childId, promptId };
}

test('a failed turn in a later-succeeded child is listed as failed and needs attention', async (t) => {
  const { store, host } = fixture(t);
  const { childId, promptId } = await seedChild(store);
  await store.recordActivity({ childId, messageId: promptId, stage: 'adapter-invoked' });
  await store.recordActivity({ childId, messageId: promptId, stage: 'response-observed' });
  await store.recordActivity({ childId, messageId: promptId, stage: 'failed-after-response' });
  await store.setStatus({ childId, status: 'succeeded' });

  const listed = await host.list({ conversationId: 'parent-1' });
  assert.equal(listed.ok, true, listed.error);
  const row = listed.json.children.find((child) => child.childId === childId);
  assert.ok(row, 'the list route includes the child');
  assert.equal(row.status, 'succeeded', 'the child itself remains succeeded');
  assert.equal(row.turnStatus, 'failed', 'the retained failed turn is reported');
  assert.equal(row.needsAttention, true, 'the retained failed turn needs attention');
  assert.equal(row.phase, 'failed', 'the prompt-scoped phase remains failed');
  assert.equal(row.phaseScope, 'prompt');
});

test('a clean completed child is not reported as a failed turn', async (t) => {
  const { store, host } = fixture(t);
  const { childId, promptId } = await seedChild(store);
  await store.recordActivity({ childId, messageId: promptId, stage: 'adapter-invoked' });
  await store.recordActivity({ childId, messageId: promptId, stage: 'complete' });
  await store.setStatus({ childId, status: 'succeeded' });

  const listed = await host.list({ conversationId: 'parent-1' });
  const row = listed.json.children.find((child) => child.childId === childId);
  assert.ok(row);
  assert.equal(row.status, 'succeeded');
  assert.equal(row.turnStatus, undefined, 'no failed-turn status for a clean completion');
  assert.equal(row.needsAttention, undefined);
});