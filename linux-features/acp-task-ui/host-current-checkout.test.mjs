import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, link, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createAcpChildTaskHost, assertHostCurrentCheckoutVerifier } from './host-child-task-service.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createTrustedHostRoutes } from './host-trusted-host-access.mjs';
import { loadProjectCouncilDefaults } from './host-council-defaults.mjs';
import { currentCheckoutOriginProof, currentCheckoutSourceCapability } from './host-runtime.mjs';
import { startOpenCodeExactHostWriter } from '../../scripts/acp/opencode-adapter.mjs';
const { coreIngress } = createRequire(import.meta.url)('./host-native-origin.js');

test('current-checkout capability binds the selected checkout', () => {
  assert.equal(currentCheckoutSourceCapability('cursor'), null);
  assert.ok(currentCheckoutSourceCapability('opencode'));
  const input = { agentKind: 'opencode', checkout: { checkoutRoot: '/fixture/checkout', head: 'a'.repeat(40) },
    selection: { modelId: 'fixture-model', effortId: 'high' } };
  const result = currentCheckoutOriginProof(input);
  assert.equal(result.checkoutPath, input.checkout.checkoutRoot);
  assert.equal(result.headCommit, input.checkout.head);
  assert.throws(() => currentCheckoutOriginProof({ ...input, checkout: { ...input.checkout, head: 'not-a-commit' } }), /ORIGIN_INVALID/);
});

test('one grant retains a separate write target for each model', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mixed-checkout-targets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source'); await mkdir(source);
  execFileSync('git', ['init', '-q', source]);
  const models = ['one', 'two'].map(id => ({ id, label: id, effortOptions: [{ id: 'high', label: 'High' }] }));
  const catalogRevision = createHash('sha256').update(JSON.stringify(models)).digest('hex');
  const runtimeRevision = 'a'.repeat(64), role = { roleId: 'fixture' };
  const host = createAcpChildTaskHost({ rootDir: join(root, 'state'), storeFactory: createChildTaskStore });
  t.after(() => host.shutdown());
  host.registerAgentAdapter({ kind: 'fixture', label: 'Fixture', readOnlyRole: role,
    worktreeRole: role, nativeCurrentBranchRole: role,
    readinessCheck: async () => ({ eligible: true, status: 'ready', expectedVersion: '1', installedVersion: '1',
      expectedCliVersion: '1', installedCliVersion: '1', runtimeIdentityVerified: true,
      confinementVerified: true, runtimeRevision, modelOptions: models,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: '/workspace' }),
    createSession: async () => { throw Error('provider was not expected'); },
    sendMessage: async () => { throw Error('provider was not expected'); },
    cancel: async () => ({ reconciled: true }), shutdown: async () => ({ confirmedEmpty: true }) });
  host.registerCheckoutWriterProver('fixture', async () => ({ verified: true }));
  const configs = [
    { kind: 'fixture', modelId: 'one', effortId: 'high', catalogRevision, runtimeRevision, targetMode: 'current-branch' },
    { kind: 'fixture', modelId: 'two', effortId: 'high', catalogRevision, runtimeRevision, targetMode: 'isolated-worktree' },
  ];
  const selection = { conversationId: 'mixed-task', projectRoot: source, agentKinds: ['fixture'], agentConfigs: configs };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await host.grantCommit({ ...selection, threadId: 'mixed-task', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const grant = await host.codexGrant({ conversationId: 'mixed-task', sourceThreadId: 'mixed-task', sourceTurnId: 'turn', sourceHostId: 'local' });
  assert.equal(grant.ok, true, grant.error);
  assert.deepEqual(grant.json.agents.map(({ modelId, targetMode }) => [modelId, targetMode]),
    [['one', 'current-branch'], ['two', 'isolated-worktree']]);
});

for (const { kind, model, reviewer, trusted } of [
  { kind: 'fixture', model: 'model' },
  { kind: 'fixture-trusted', model: 'model', trusted: true },
  { kind: 'opencode', model: 'deepseek/deepseek-v4-flash' },
  { kind: 'deepseek', model: 'model', reviewer: true },
]) test(`${kind}${reviewer ? ' reviewer' : ''} current-checkout writes retain the selected checkout binding`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'current-checkout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source'); await mkdir(source); await mkdir(join(source, 'owned'));
  const git = (...args) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  if (reviewer) {
    await mkdir(join(source, '.codex-council'));
    const names = ['investigator', 'planner', 'architect', 'workhorse', 'critic', 'code-reviewer'];
    const seats = [{ agent: kind, model, 'reasoning-effort': 'high' }];
    const roles = Object.fromEntries(names.map(name => [name, { quorum: 1, width: 1, seats }]));
    await writeFile(join(source, '.codex-council', 'config.jsonc'), JSON.stringify({ version: 2, roles }));
    await writeFile(join(source, '.codex-council', 'code-reviewer.md'), '---\nrole: code-reviewer\n---\nReviewer fixture.\n');
  }
  await writeFile(join(source, 'owned', 'original'), 'committed');
  git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  await writeFile(join(source, 'owned', 'original'), 'existing dirty work');
  if (trusted) {
    await writeFile(join(source, 'owned', 'cache-a'), 'warm build cache');
    await link(join(source, 'owned', 'cache-a'), join(source, 'owned', 'cache-b'));
  }
  const head = git('rev-parse', 'HEAD');
  const effort = kind === 'opencode' ? 'low' : 'high';
  const models = [{ id: model, label: 'Model', effortOptions: [{ id: effort, label: effort }] }];
  const tuple = { kind, modelId: model, effortId: effort,
    catalogRevision: createHash('sha256').update(JSON.stringify(models)).digest('hex'), runtimeRevision: 'a'.repeat(64) };
  const role = { roleId: 'fixture' };
  let starts = 0, prompts = 0, wrongProof = false, startupVerifier = null;
  let needsRefresh = false, refreshes = 0;
  const trustedHostRoutes = createTrustedHostRoutes();
  if (trusted) trustedHostRoutes.register(kind, { routeId: 'fixture-trusted-host', runtimeDigest: tuple.runtimeRevision,
    accessModes: ['trusted-full-host'], launchReady: true, runtimeDescriptor: { runtimeDigest: tuple.runtimeRevision } });
  const host = createAcpChildTaskHost({ rootDir: join(root, 'state'), storeFactory: createChildTaskStore,
    trustedHostRoutes, inventoryAdapterDeadlineMs: 100 });
  const adapter = { kind, label: 'Fixture', readOnlyRole: role,
    worktreeRole: role, nativeCurrentBranchRole: role,
    ...(trusted ? { trustedHost: true, trustedHostTargetModes: ['current-branch'] } : {}),
    readinessCheck: async () => ({ eligible: !needsRefresh, status: needsRefresh ? 'model-discovery-required' : 'ready', expectedVersion: '1', installedVersion: '1',
      expectedCliVersion: '1', installedCliVersion: '1', runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: tuple.runtimeRevision, modelOptions: models,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => { needsRefresh = false; refreshes++; return { refreshed: true }; },
    resolveTarget: async ({ checkoutWriterProof }) => ({ target: checkoutWriterProof.checkoutPath }),
    createSession: async options => {
      starts++; assert.equal(options.target, source); assert.equal(options.checkoutWriterProof.headCommit, head);
      startupVerifier = options.verifyCurrentCheckout;
      const authority = { verifyCurrentCheckout: startupVerifier, childId: options.childId, agentKind: kind,
        modelId: model, effortId: effort, target: source };
      assert.equal(assertHostCurrentCheckoutVerifier(authority), true);
      for (const wrong of [{ childId: 'other' }, { agentKind: 'other' }, { modelId: 'other' },
        { effortId: 'other' }, { target: root }, { verifyCurrentCheckout: async () => options.checkoutWriterProof }])
        assert.throws(() => assertHostCurrentCheckoutVerifier({ ...authority, ...wrong }), /HOST_AUTHORIZATION_UNPROVEN/);
      assert.equal((await startupVerifier()).headCommit, head);
      if (kind === 'opencode') {
        // A genuine host-issued verifier crosses the launcher boundary and is
        // rechecked before this deliberately absent private credential is read.
        await assert.rejects(startOpenCodeExactHostWriter({ ...options, modelId: model, effortId: effort,
          authFile: join(root, 'missing-auth.json'), dbPath: join(root, 'missing-auth.db') }),
        error => error.code === 'ENOENT');
      }
      return { sessionId: 'session', connectionId: 'connection', jobId: 'job', provider: kind, model };
    },
    sendMessage: async ({ target, verifyCurrentCheckout }) => {
      assert.notEqual(verifyCurrentCheckout, startupVerifier);
      assert.equal((await verifyCurrentCheckout()).headCommit, head);
      prompts++; await writeFile(join(target, 'owned', 'new'), String(prompts));
      return { messages: [{ actor: 'agent', messageId: 'reply' + prompts, text: 'done' }],
        turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: 'job' + prompts }; },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  };
  host.registerAgentAdapter(adapter);
  host.registerCheckoutWriterProver(kind, async () => ({ verified: true, writerId: 'fixture-writer',
    checkoutPath: wrongProof ? join(root, 'wrong') : source, headCommit: head }));
  const config = { ...tuple, targetMode: 'current-branch' };
  const taskId = '01a00000-0000-7000-8000-000000000002', turnId = 'current-turn';
  const selection = { conversationId: taskId, agentKinds: [kind], agentConfigs: [config], projectRoot: source };
  if (trusted) selection.trustedHosts = [{ agentKind: kind, modelId: model, effortId: effort,
    accessMode: 'trusted-full-host', routeId: 'fixture-trusted-host' }];
  if (reviewer) {
    const turnPolicy = (await loadProjectCouncilDefaults({ projectRoot: source })).turnPolicy;
    selection.councilPreferences = { version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
      parallelAgents: Object.fromEntries(Object.keys(turnPolicy.roles).map(name => [name, name === 'code-reviewer' ? 1 : 0])) };
  }
  const offered = await host.eligibleAgents();
  assert.equal(offered.json.agents[0].capabilities.nativeCurrentBranch, true);
  const prepared = await host.prepareGrant(selection); assert.equal(prepared.ok, true, prepared.error);
  const committed = await host.grantCommit({ ...selection, threadId: taskId, turnId, intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const sourceParams = { conversationId: taskId, sourceThreadId: taskId, sourceTurnId: turnId, sourceHostId: 'local' };
  const grant = await host.codexGrant(sourceParams); assert.equal(grant.ok, true, grant.error);
  const origin = { checkout: { checkoutRoot: source, head }, assertCheckout: async () => {
    if (git('rev-parse', 'HEAD') !== head) throw Error('checkout changed');
  } };
  const nativeCall = async input => {
    let alive = true;
    const connection = { hostId: 'local', connection: {}, disposed: false,
      isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => { if (!alive) throw Error('fixture origin retired'); },
      registerInternalNotificationHandler: () => () => {}, readThread: async () => ({ id: taskId, cwd: source }) };
    const assignment = reviewer && !input.childId ? { councilRole: 'code-reviewer', phaseId: 'review-fix',
      sourceRevision: head, label: '[code-reviewer] current checkout fix' } : {};
    const params = { ...sourceParams, agentKind: kind, message: 'work', targetMode: 'current-branch', ...assignment, ...input };
    const request = { id: params.sourceCallId, method: 'item/tool/call', params: { namespace: 'codex_app',
      tool: 'acp_send_child_task', threadId: taskId, turnId, callId: params.sourceCallId,
      arguments: { target_mode: params.targetMode, intent_id: params.intentId, child_id: params.childId } } };
    try { return await coreIngress(connection, request, coreOrigin => host.nativeSend(params,
      { ...coreOrigin, checkout: origin.checkout, assertCheckout: origin.assertCheckout })); }
    finally { alive = false; }
  };
  const denied = await nativeCall({ sourceCallId: 'invalid-scope', intentId: 'invalid_scope',
    writeScope: { prefixes: ['../escape'] } });
  assert.equal(denied.success, false); assert.equal(starts, 0);
  wrongProof = true;
  const wrong = await nativeCall({ sourceCallId: 'wrong-root', intentId: 'wrong_root', writeScope: { prefixes: ['owned'] } });
  assert.equal(wrong.success, false); assert.equal(starts, 0);
  wrongProof = false;
  if (kind === 'opencode') needsRefresh = true;
  const first = await nativeCall({ sourceCallId: 'first', intentId: 'first', writeScope: { prefixes: ['owned'] } });
  assert.equal(first.success, true, first.contentItems?.[0]?.text);
  if (kind === 'opencode') assert.ok(refreshes > 0, 'pre-dispatch catalog refresh runs before the checkout proof is minted');
  await assert.rejects(startupVerifier(), /authorization changed/);
  const childId = JSON.parse(first.contentItems[0].text).childId;
  assert.equal(await readFile(join(source, 'owned', 'original'), 'utf8'), 'existing dirty work');
  assert.equal(await readFile(join(source, 'owned', 'new'), 'utf8'), '1');
  const child = await host.read({ conversationId: taskId, childId });
  assert.equal(child.json.child.currentCheckout.headCommit, head);
  assert.equal(child.json.child.target, source);
  const listed = await host.codexList({ ...sourceParams, sourceCallId: 'list', sessionState: 'all' });
  assert.equal(listed.ok, true, listed.error);
  assert.ok(listed.json.children.some(item => item.childId === childId && item.targetMode === 'current-branch'));
  const next = await nativeCall({ sourceCallId: 'next', childId, intentId: 'next', writeScope: { prefixes: ['owned'] } });
  assert.equal(next.success, true, next.contentItems?.[0]?.text);
  assert.equal(prompts, 2);
  const shutdown = await host.shutdown();
  if (!trusted) assert.equal(shutdown.confirmedEmpty, true);
});
