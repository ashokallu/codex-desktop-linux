import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createChildTaskStore } from './child-task-store.mjs';

test('multiple exact tuples dispatch independent sessions and preserve child bindings', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-multi-grant-'));
  const options = ['model-a', 'model-b', 'model-unselected'].map(id => ({ id, label: id,
    effortOptions: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] }));
  const revision = createHash('sha256').update(JSON.stringify(options)).digest('hex');
  const configs = ['model-a', 'model-b'].map(modelId => ({ kind: 'test-agent', modelId,
    effortId: 'low', catalogRevision: revision, runtimeRevision: 'a'.repeat(64) }));
  configs.push({ ...configs[0], effortId: 'high' });
  const starts = [], sends = [];
  let sequence = 0;
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  host.registerAgentAdapter({ kind: 'test-agent', label: 'Test',
    admission: { admittedBy: 'test', roleId: 'test-readonly', evidence: 'mock' },
    readOnlyRole: { admittedBy: 'test', roleId: 'test-readonly', evidence: 'mock' },
    readinessCheck: async () => ({ eligible: true, status: 'ready', expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: 'a'.repeat(64),
      modelOptions: options, modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: '/workspace' }),
    createSession: async ({ selection }) => {
      starts.push(selection); const n = ++sequence;
      return { sessionId: `session-${n}`, connectionId: `connection-${n}`, jobId: `job-${n}`, provider: 'test-agent', model: selection.modelId };
    },
    sendMessage: async request => {
      sends.push(request);
      return { messages: [{ messageId: `reply-${++sequence}`, actor: 'agent', text: 'done' }],
        turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: `next-${sequence}` };
    },
    cancel: async request => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const selection = { conversationId: 'thread', agentKinds: ['test-agent'], agentConfigs: configs };
  const source = call => ({ conversationId: 'thread', sourceThreadId: 'thread', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId: call });
  try {
    const duplicate = await host.prepareGrant({ ...selection, agentConfigs: [configs[0], configs[0]] });
    assert.equal(duplicate.ok, false);
    const beforeTamper = await host.prepareGrant(selection);
    assert.equal(beforeTamper.ok, true, beforeTamper.error);
    const tampered = await host.grantCommit({ ...selection, agentConfigs: [configs[0]],
      threadId: 'thread', turnId: 'tampered', intentId: beforeTamper.json.intentId });
    assert.equal(tampered.ok, false, 'commit cannot drop a prepared pair');
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const commit = await host.grantCommit({ ...selection, threadId: 'thread', turnId: 'turn', intentId: prepared.json.intentId });
    assert.equal(commit.ok, true, commit.error);
    const grant = await host.codexGrant(source('grant'));
    assert.deepEqual(grant.json.agents.map(x => x.modelId), ['model-a', 'model-b', 'model-a']);
    for (const [call, pair] of [['ambiguous', {}], ['unselected', { modelId: 'model-unselected', effortId: 'low' }],
      ['wrong-effort', { modelId: 'model-b', effortId: 'high' }], ['partial', { modelId: 'model-a' }]]) {
      const refused = await host.codexSend({ ...source(call), agentKind: 'test-agent', message: 'reject', ...pair });
      assert.equal(refused.ok, false, call);
    }
    assert.equal(starts.length, 0);
    const children = await Promise.all(configs.map((config, i) => host.codexSend({ ...source(`start-${i}`),
      agentKind: 'test-agent', modelId: config.modelId, effortId: config.effortId, message: 'start' })));
    for (const result of children) assert.equal(result.ok, true, result.error);
    assert.notEqual(children[0].json.childId, children[1].json.childId);
    const read = await Promise.all(children.map(result => host.read({ conversationId: 'thread', childId: result.json.childId })));
    assert.deepEqual(read.map(result => result.json.child.modelId), ['model-a', 'model-b', 'model-a']);
    assert.notEqual(read[0].json.child.binding.sessionId, read[1].json.child.binding.sessionId);
    const childId = children[0].json.childId;
    const switched = await host.codexSend({ ...source('switch'), childId, modelId: 'model-b', effortId: 'low', message: 'reject' });
    assert.equal(switched.ok, false);
    const follow = await host.codexSend({ ...source('follow'), childId, message: 'continue' });
    assert.equal(follow.ok, true, follow.error);
    assert.equal(starts.length, 3);
    assert.equal(sends.at(-1).sessionId, read[0].json.child.binding.sessionId);
    const cancelled = await host.cancel({ conversationId: 'thread', childId });
    assert.equal(cancelled.ok, true, cancelled.error);
    const replacement = await host.codexSend({ ...source('reopen'), reopenChildId: childId, label: 'replacement', message: 'continue' });
    assert.equal(replacement.ok, true, replacement.error);
    assert.equal(starts.at(-1).modelId, 'model-a');
    const shrink = { ...selection, agentConfigs: [configs[1]] };
    const next = await host.prepareGrant(shrink);
    assert.equal(next.ok, true, next.error);
    const changed = await host.grantCommit({ ...shrink, threadId: 'thread', turnId: 'turn', intentId: next.json.intentId });
    assert.equal(changed.ok, true, 'a freshly prepared task-bound steering selection replaces the council');
    const later = await host.prepareGrant(shrink);
    const laterCommit = await host.grantCommit({ ...shrink, threadId: 'thread', turnId: 'later', intentId: later.json.intentId });
    assert.equal(laterCommit.ok, true, laterCommit.error);
    const removedFollow = await host.codexSend({ ...source('removed-follow'), sourceTurnId: 'later',
      childId: replacement.json.childId, message: 'reject removed tuple' });
    assert.equal(removedFollow.ok, false);
    assert.match(removedFollow.error, /exact model and effort was not selected/);
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});
