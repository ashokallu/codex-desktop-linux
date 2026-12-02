
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createChildTaskStore } from './child-task-store.mjs';
import { parseRoutePausePolicy } from './host-route-pause-policy.mjs';

const modelOptions = [
  { id: 'model-a', label: 'Model A', effortOptions: [{ id: 'low', label: 'Low' }, { id: 'max', label: 'Max' }] },
  { id: 'model-b', label: 'Model B', effortOptions: [{ id: 'low', label: 'Low' }] },
];
const revision = createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex');
const runtimeRevision = 'a'.repeat(64);

function policyReader(state) {
  return () => {
    if (state.readError) throw new Error('policy read failed');
    if (state.raw !== undefined) {
      const parsed = parseRoutePausePolicy(state.raw);
      return parsed.ok
        ? { ok: true, policy: parsed.policy, present: true }
        : { ok: false, policy: null, present: true, reason: parsed.reason };
    }
    if (state.policy === undefined) return { ok: true, policy: { schemaVersion: 1, pausedKinds: [], allowedTuples: {} }, present: false };
    return { ok: true, policy: state.policy, present: true };
  };
}

async function makeHost(state) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-route-pause-'));
  const started = [];
  const sent = [];
  const discovered = [];
  let sequence = 0;
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore,
    readRoutePausePolicy: policyReader(state), readProjectAgentConfig: state.readProjectAgentConfig });
  for (const kind of ['test-agent', 'other-agent']) {
    host.registerAgentAdapter({ kind, label: kind,
      admission: { admittedBy: 'test', roleId: 'test-readonly', evidence: 'mock' },
      readOnlyRole: { admittedBy: 'test', roleId: 'test-readonly', evidence: 'mock' },
      readinessCheck: async () => {
        state.onAdmission?.();
        return { eligible: true, status: 'ready', expectedVersion: '1', installedVersion: '1',
          expectedCliVersion: '1', installedCliVersion: '1',
          runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision,
          modelOptions, modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } };
      },
      discoverModelOptions: async () => { discovered.push(kind); return { refreshed: false }; },
      resolveTarget: async () => ({ target: '/workspace' }),
      createSession: async ({ selection }) => {
        started.push({ kind, modelId: selection.modelId });
        state.onSession?.();
        return { sessionId: `session-${++sequence}`, connectionId: 'connection', jobId: `job-${sequence}`,
          provider: kind, model: selection.modelId };
      },
      sendMessage: async ({ assertPromptRouteNotPaused }) => {
        await state.onBeforePrompt?.();
        await assertPromptRouteNotPaused();
        state.onPrePromptContact?.();
        sent.push(kind);
        return { messages: [{ messageId: `reply-${++sequence}`, actor: 'agent', text: 'done' }],
          turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: `next-${sequence}` };
      },
      cancel: async () => ({ cancelled: true, reconciled: true, jobId: 'job-1', descendants: [] }),
      shutdown: async () => ({ confirmedEmpty: true }),
    });
  }
  return { host, rootDir, started, sent, discovered };
}

const source = call => ({ conversationId: 'thread', sourceThreadId: 'thread', sourceTurnId: 'turn',
  sourceHostId: 'local', sourceCallId: call });
const config = (kind, modelId, effortId) => ({ kind, modelId, effortId,
  catalogRevision: revision, runtimeRevision });

test('the inventory never offers a withheld model or effort as callable', async () => {
  const state = { policy: { schemaVersion: 1, pausedKinds: ['test-agent'],
    allowedTuples: { 'other-agent': [{ modelId: 'model-a', effortId: 'max' }] } } };
  const { host, rootDir } = await makeHost(state);
  try {
    const inventory = await host.eligibleAgents();
    assert.equal(inventory.ok, true, inventory.error);
    const rows = Object.fromEntries(inventory.json.agents.map(row => [row.kind, row]));
    // A wholly withheld kind offers no model at all, so the picker cannot
    // present it as callable.
    assert.deepEqual(rows['test-agent'].modelOptions, []);
    assert.equal(rows['test-agent'].pausePolicy.state, 'paused');
    // A partially withheld kind keeps only the exact allowed choices.
    assert.deepEqual(rows['other-agent'].modelOptions.map(model => model.id), ['model-a']);
    assert.deepEqual(rows['other-agent'].modelOptions[0].effortOptions.map(effort => effort.id), ['max']);
    assert.deepEqual(rows['other-agent'].pausedModelOptions, [
      { modelId: 'model-a', effortIds: ['low'] },
      { modelId: 'model-b', effortIds: ['low'] },
    ]);
    // A kind the policy never mentions is untouched.
    const untouched = await makeHost({ policy: { schemaVersion: 1, pausedKinds: ['muse'], allowedTuples: {} } });
    try {
      const other = await untouched.host.eligibleAgents();
      const row = other.json.agents.find(entry => entry.kind === 'test-agent');
      assert.deepEqual(row.modelOptions.map(model => model.id), ['model-a', 'model-b']);
      assert.equal(row.pausePolicy.state, 'none');
    } finally { await fs.rm(untouched.rootDir, { recursive: true, force: true }); }
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test('a withheld tuple is refused at grant preparation, dispatch and follow-up', async () => {
  const state = { policy: { schemaVersion: 1, pausedKinds: [], allowedTuples: {
    'test-agent': [{ modelId: 'model-a', effortId: 'max' }] } } };
  const { host, rootDir, started } = await makeHost(state);
  try {
    const selection = { conversationId: 'thread', agentKinds: ['test-agent'],
      agentConfigs: [config('test-agent', 'model-a', 'max')] };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const commit = await host.grantCommit({ ...selection, threadId: 'thread', turnId: 'turn',
      intentId: prepared.json.intentId });
    assert.equal(commit.ok, true, commit.error);

    // A tuple outside the allow list never reaches a grant.
    const refusedGrant = await host.prepareGrant({ conversationId: 'thread', agentKinds: ['test-agent'],
      agentConfigs: [config('test-agent', 'model-a', 'low')] });
    assert.equal(refusedGrant.ok, false);
    assert.match(refusedGrant.error, /owner paused this ACP route/);

    // The allowed tuple still dispatches.
    const dispatched = await host.codexSend({ ...source('start'), agentKind: 'test-agent',
      modelId: 'model-a', effortId: 'max', message: 'start' });
    assert.equal(dispatched.ok, true, dispatched.error);
    assert.equal(started.length, 1);

    // The turn grant reports the withheld tuple as paused, not as callable.
    const grant = await host.codexGrant(source('grant'));
    assert.equal(grant.ok, true, grant.error);
    assert.equal(grant.json.agents.find(agent => agent.effortId === 'max').paused, undefined);

    // Pausing the live route stops the follow-up too.
    state.policy = { schemaVersion: 1, pausedKinds: ['test-agent'], allowedTuples: {} };
    const pausedGrant = await host.codexGrant(source('grant-2'));
    assert.equal(pausedGrant.ok, true, pausedGrant.error);
    assert.equal(pausedGrant.json.agents[0].paused, true);
    assert.match(pausedGrant.json.agents[0].pauseReason, /paused every 'test-agent' ACP route/);
    const follow = await host.codexSend({ ...source('follow'), childId: dispatched.json.childId,
      modelId: 'model-a', effortId: 'max', message: 'continue' });
    assert.equal(follow.ok, false);
    assert.match(follow.error, /owner paused this ACP route/);
    assert.equal(started.length, 1, 'no provider session was started for the paused route');

    // A stale grant cannot dispatch a tuple the owner paused after the commit.
    const stale = await host.codexSend({ ...source('stale'), agentKind: 'test-agent',
      modelId: 'model-a', effortId: 'max', message: 'start' });
    assert.equal(stale.ok, false);
    assert.match(stale.error, /owner paused this ACP route/);
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test('a route paused during session creation sends no prompt', async () => {
  const state = { policy: { schemaVersion: 1, pausedKinds: [], allowedTuples: {} } };
  const { host, rootDir, started, sent } = await makeHost(state);
  try {
    const selection = { conversationId: 'thread', agentKinds: ['test-agent'],
      agentConfigs: [config('test-agent', 'model-a', 'max')] };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const commit = await host.grantCommit({ ...selection, threadId: 'thread', turnId: 'turn',
      intentId: prepared.json.intentId });
    assert.equal(commit.ok, true, commit.error);
    state.onSession = () => { state.policy = { schemaVersion: 1, pausedKinds: ['test-agent'], allowedTuples: {} }; };
    const result = await host.codexSend({ ...source('pause-during-start'), agentKind: 'test-agent',
      modelId: 'model-a', effortId: 'max', message: 'start' });
    assert.equal(result.ok, false);
    assert.equal(started.length, 1);
    assert.equal(sent.length, 0, 'no prompt is sent after the route is paused');
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test('a pause during adapter preflight prevents both new and follow-up prompts', async () => {
  for (const followUp of [false, true]) {
    const state = { policy: { schemaVersion: 1, pausedKinds: [], allowedTuples: {} } };
    const { host, rootDir, sent } = await makeHost(state);
    try {
      const selection = { conversationId: 'thread', agentKinds: ['test-agent'],
        agentConfigs: [config('test-agent', 'model-a', 'max')] };
      const prepared = await host.prepareGrant(selection);
      assert.equal(prepared.ok, true, prepared.error);
      const commit = await host.grantCommit({ ...selection, threadId: 'thread', turnId: 'turn',
        intentId: prepared.json.intentId });
      assert.equal(commit.ok, true, commit.error);
      let childId;
      if (followUp) {
        const first = await host.codexSend({ ...source('boundary-first'), agentKind: 'test-agent',
          modelId: 'model-a', effortId: 'max', message: 'first' });
        assert.equal(first.ok, true, first.error); childId = first.json.childId;
      }
      state.onBeforePrompt = () => { state.policy = { schemaVersion: 1, pausedKinds: ['test-agent'], allowedTuples: {} }; };
      const result = await host.codexSend({ ...source('boundary-paused'),
        ...(followUp ? { childId } : { agentKind: 'test-agent' }),
        modelId: 'model-a', effortId: 'max', message: 'blocked' });
      assert.equal(result.ok, false);
      assert.equal(sent.length, followUp ? 1 : 0);
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  }
});

test('a project pause during final follow-up preflight prevents provider delivery', async () => {
  let projectState = 'enabled';
  const state = { readProjectAgentConfig: async () => ({ 'test-agent': projectState }) };
  const { host, rootDir, sent } = await makeHost(state);
  try {
    const selection = { conversationId: 'thread', projectRoot: rootDir, agentKinds: ['test-agent'],
      agentConfigs: [config('test-agent', 'model-a', 'max')] };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const commit = await host.grantCommit({ ...selection, threadId: 'thread', turnId: 'turn',
      intentId: prepared.json.intentId });
    assert.equal(commit.ok, true, commit.error);
    const first = await host.codexSend({ ...source('project-first'), agentKind: 'test-agent',
      modelId: 'model-a', effortId: 'max', message: 'first' });
    assert.equal(first.ok, true, first.error);
    state.onBeforePrompt = () => { projectState = 'paused'; };
    const follow = await host.codexSend({ ...source('project-pause'), childId: first.json.childId, message: 'second' });
    assert.equal(follow.ok, false);
    assert.equal(sent.length, 1, 'only the first prompt reached the provider seam');
  } finally { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); }
});

test('a revoked turn grant during adapter preflight prevents new and follow-up prompts', async () => {
  for (const followUp of [false, true]) {
    const state = { policy: { schemaVersion: 1, pausedKinds: [], allowedTuples: {} } };
    const { host, rootDir, sent } = await makeHost(state);
    try {
      const selection = { conversationId: 'thread', agentKinds: ['test-agent'],
        agentConfigs: [config('test-agent', 'model-a', 'max')] };
      const prepared = await host.prepareGrant(selection);
      assert.equal(prepared.ok, true, prepared.error);
      const committed = await host.grantCommit({ ...selection, threadId: 'thread', turnId: 'turn',
        intentId: prepared.json.intentId });
      assert.equal(committed.ok, true, committed.error);
      let childId;
      if (followUp) {
        const first = await host.codexSend({ ...source('grant-first'), agentKind: 'test-agent',
          modelId: 'model-a', effortId: 'max', message: 'first' });
        assert.equal(first.ok, true, first.error);
        childId = first.json.childId;
      }
      state.onBeforePrompt = () => {
        assert.equal(host.revokeGrant({ conversationId: 'thread', threadId: 'thread', turnId: 'turn' }).ok, true);
      };
      const result = await host.codexSend({ ...source('grant-revoked-boundary'),
        ...(followUp ? { childId } : { agentKind: 'test-agent' }),
        modelId: 'model-a', effortId: 'max', message: 'blocked' });
      assert.equal(result.ok, false);
      assert.equal(sent.length, followUp ? 1 : 0, 'no prompt follows grant revocation');
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  }
});

test('a cancelled Codex call during adapter preflight prevents new and follow-up prompts', async () => {
  for (const followUp of [false, true]) {
    const state = { policy: { schemaVersion: 1, pausedKinds: [], allowedTuples: {} } };
    const { host, rootDir, sent } = await makeHost(state);
    try {
      const selection = { conversationId: 'thread', agentKinds: ['test-agent'],
        agentConfigs: [config('test-agent', 'model-a', 'max')] };
      const prepared = await host.prepareGrant(selection);
      assert.equal(prepared.ok, true, prepared.error);
      const committed = await host.grantCommit({ ...selection, threadId: 'thread', turnId: 'turn',
        intentId: prepared.json.intentId });
      assert.equal(committed.ok, true, committed.error);
      let childId;
      if (followUp) {
        const first = await host.codexSend({ ...source('cancel-first'), agentKind: 'test-agent',
          modelId: 'model-a', effortId: 'max', message: 'first' });
        assert.equal(first.ok, true, first.error);
        childId = first.json.childId;
      }
      let cancellation;
      state.onBeforePrompt = () => {
        cancellation = host.codexCancel({ ...source('cancel-boundary'), cancelSourceCall: true });
      };
      const result = await host.codexSend({ ...source('cancel-boundary'),
        ...(followUp ? { childId } : { agentKind: 'test-agent' }),
        modelId: 'model-a', effortId: 'max', message: 'blocked' });
      assert.equal(result.ok, false);
      assert.equal(sent.length, followUp ? 1 : 0, 'no prompt follows cancellation of its call');
      await cancellation;
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  }
});

test('a retired native read-only origin during preflight prevents pre-prompt contact and prompts', async () => {
  for (const followUp of [false, true]) {
    const state = { policy: { schemaVersion: 1, pausedKinds: [], allowedTuples: {} } };
    const { host, rootDir, sent } = await makeHost(state);
    try {
      const selection = { conversationId: 'thread', agentKinds: ['test-agent'],
        agentConfigs: [config('test-agent', 'model-a', 'max')] };
      const prepared = await host.prepareGrant(selection);
      assert.equal(prepared.ok, true, prepared.error);
      const committed = await host.grantCommit({ ...selection, threadId: 'thread', turnId: 'turn',
        intentId: prepared.json.intentId });
      assert.equal(committed.ok, true, committed.error);
      let live = true, prePromptContacts = 0;
      const origin = { assertCurrent() { if (!live) throw Error('native source retired'); } };
      state.onPrePromptContact = () => { prePromptContacts++; };
      let childId;
      if (followUp) {
        const first = await host.nativeSend({ ...source('origin-first'), agentKind: 'test-agent',
          modelId: 'model-a', effortId: 'max', message: 'first' }, origin);
        assert.equal(first.ok, true, first.error);
        childId = first.json.childId;
      }
      state.onBeforePrompt = () => { live = false; };
      const result = await host.nativeSend({ ...source('origin-retired'),
        ...(followUp ? { childId } : { agentKind: 'test-agent' }),
        modelId: 'model-a', effortId: 'max', message: 'blocked' }, origin);
      assert.equal(result.ok, false);
      assert.equal(prePromptContacts, followUp ? 1 : 0, 'no pre-prompt contact follows origin retirement');
      assert.equal(sent.length, followUp ? 1 : 0, 'no prompt follows origin retirement');
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  }
});

test('grant preparation refuses a route paused during readiness', async () => {
  const state = { policy: { schemaVersion: 1, pausedKinds: [], allowedTuples: {} } };
  const { host, rootDir } = await makeHost(state);
  try {
    state.onAdmission = () => { state.policy = { schemaVersion: 1, pausedKinds: ['test-agent'], allowedTuples: {} }; };
    const result = await host.prepareGrant({ conversationId: 'thread', agentKinds: ['test-agent'],
      agentConfigs: [config('test-agent', 'model-a', 'max')] });
    assert.equal(result.ok, false);
    assert.match(result.error, /owner paused this ACP route/);
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test('an owner direct-send token is not minted if the route is paused during readiness', async () => {
  const state = { policy: { schemaVersion: 1, pausedKinds: [], allowedTuples: {} } };
  const { host, rootDir, started } = await makeHost(state);
  try {
    state.onAdmission = () => { state.policy = { schemaVersion: 1, pausedKinds: ['test-agent'], allowedTuples: {} }; };
    const result = await host.commitOwnerDirectSend({ conversationId: 'thread', agentKind: 'test-agent',
      targetMode: 'read-only', agentConfig: config('test-agent', 'model-a', 'max'), message: 'start' });
    assert.equal(result.ok, false);
    assert.match(result.error, /owner paused this ACP route/);
    assert.equal(started.length, 0);
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test('model refresh does not probe a wholly paused kind or a restricted model', async () => {
  const state = { policy: { schemaVersion: 1, pausedKinds: ['test-agent'],
    allowedTuples: { 'other-agent': [{ modelId: 'model-a', effortId: 'max' }] } } };
  const { host, rootDir, discovered } = await makeHost(state);
  try {
    const whole = await host.refreshAgentModels({ kind: 'test-agent' });
    assert.equal(whole.ok, false);
    assert.equal(whole.code, 'route_paused');
    const restricted = await host.refreshAgentModels({ kind: 'other-agent', modelIds: ['model-b'] });
    assert.equal(restricted.ok, false);
    assert.equal(restricted.code, 'route_paused');
    assert.deepEqual(discovered, []);
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test('an unusable policy holds every route instead of admitting it', async () => {
  const state = { raw: '{ not json' };
  const { host, rootDir, started } = await makeHost(state);
  try {
    const inventory = await host.eligibleAgents();
    assert.equal(inventory.ok, true, inventory.error);
    const row = inventory.json.agents.find(entry => entry.kind === 'test-agent');
    assert.deepEqual(row.modelOptions, []);
    assert.equal(row.pausePolicy.state, 'invalid');
    const selection = { conversationId: 'thread', agentKinds: ['test-agent'],
      agentConfigs: [config('test-agent', 'model-a', 'max')] };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, false);
    assert.match(prepared.error, /route pause policy is not valid JSON/);
    assert.doesNotMatch(prepared.error, /owner paused/i);
    const direct = await host.commitOwnerDirectSend({ conversationId: 'thread', agentKind: 'test-agent',
      targetMode: 'read-only', agentConfig: config('test-agent', 'model-a', 'max'), message: 'start' });
    assert.equal(direct.ok, false);
    assert.equal(direct.code, 'pause_policy_unavailable');
    assert.equal(direct.delivery, 'not-dispatched');
    assert.doesNotMatch(direct.error, /owner paused/i);
    const refresh = await host.refreshAgentModels({ kind: 'test-agent' });
    assert.equal(refresh.ok, false);
    assert.equal(refresh.code, 'pause_policy_unavailable');
    assert.equal(refresh.delivery, 'not-dispatched');
    assert.equal(started.length, 0);
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test('a policy that becomes unusable is reported as unknown and still prevents the prompt', async () => {
  const state = { policy: { schemaVersion: 1, pausedKinds: [], allowedTuples: {} } };
  const { host, rootDir, sent } = await makeHost(state);
  try {
    const selection = { conversationId: 'thread', agentKinds: ['test-agent'],
      agentConfigs: [config('test-agent', 'model-a', 'max')] };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const commit = await host.grantCommit({ ...selection, threadId: 'thread', turnId: 'turn',
      intentId: prepared.json.intentId });
    assert.equal(commit.ok, true, commit.error);
    state.raw = '{ not json';
    const grant = await host.codexGrant(source('unavailable-grant'));
    assert.equal(grant.ok, true, grant.error);
    assert.equal(grant.json.agents[0].paused, null);
    assert.equal(grant.json.agents[0].pauseDecisionUnavailable, true);
    const direct = await host.codexSend({ ...source('unavailable-send'), agentKind: 'test-agent',
      modelId: 'model-a', effortId: 'max', message: 'blocked' });
    assert.equal(direct.ok, false);
    assert.equal(direct.code, 'pause_policy_unavailable');
    assert.doesNotMatch(direct.error, /owner paused/i);
    delete state.raw;
    state.onBeforePrompt = () => { state.raw = '{ not json'; };
    const late = await host.codexSend({ ...source('unavailable-boundary'), agentKind: 'test-agent',
      modelId: 'model-a', effortId: 'max', message: 'blocked' });
    assert.equal(late.ok, false);
    assert.match(late.error, /pause policy unavailable/i);
    assert.doesNotMatch(late.error, /owner paused/i);
    assert.equal(sent.length, 0);
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test('a throwing reader or malformed nested policy holds discovery without claiming an owner pause', async () => {
  for (const state of [
    { readError: true },
    { policy: { schemaVersion: 1, pausedKinds: [], allowedTuples: { 'test-agent': [null] } } },
  ]) {
    const { host, rootDir, discovered } = await makeHost(state);
    try {
      const result = await host.refreshAgentModels({ kind: 'test-agent' });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'pause_policy_unavailable');
      assert.equal(result.delivery, 'not-dispatched');
      assert.doesNotMatch(result.error, /owner paused/i);
      assert.deepEqual(discovered, []);
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  }
});
