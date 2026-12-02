import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createChildTaskStore as createLegacyChildTaskStore } from './child-task-store.mjs';
import { currentCheckoutOriginProof } from './host-runtime.mjs';
import { inspectCurrentCheckout } from './host-current-checkout-target.mjs';

const models = [{ id: 'test-model', label: 'Test', effortOptions: [{ id: 'high', label: 'High' }] }];
const catalogRevision = createHash('sha256').update(JSON.stringify(models)).digest('hex');
const runtimeRevision = 'a'.repeat(64);
const agentKind = 'opencode';
const agentConfig = { kind: agentKind, modelId: 'test-model', effortId: 'high', catalogRevision, runtimeRevision, targetMode: 'current-branch' };

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'owner-current-branch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, 'checkout');
  await mkdir(checkout, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', checkout]);
  await writeFile(join(checkout, 'file.txt'), 'initial\n');
  execFileSync('git', ['-C', checkout, 'add', '.']);
  execFileSync('git', ['-C', checkout, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'init']);
  const stateRoot = join(root, 'state');
  const host = createAcpChildTaskHost({ rootDir: stateRoot, storeFactory: createChildTaskStore });
  t.after(async () => { await host.shutdown(); });
  host.registerAgentAdapter({
    kind: agentKind,
    label: 'Test agent',
    readOnlyRole: { roleId: 'readonly' },
    worktreeRole: { roleId: 'worktree' },
    directBranchRole: { roleId: 'direct' },
    nativeCurrentBranchRole: { roleId: 'native' },
    readinessCheck: async () => ({
      eligible: true, status: 'ready',
      expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision, modelOptions: models,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async ({ checkoutWriterProof }) => {
      if (!checkoutWriterProof?.checkoutPath) throw new Error('missing checkoutWriterProof');
      return { target: checkoutWriterProof.checkoutPath };
    },
    createSession: async ({ childId }) => ({
      sessionId: `session-${childId}`, connectionId: `conn-${childId}`, jobId: `job-${childId}`, provider: agentKind, model: 'test-model',
    }),
    resumeSession: async ({ childId, sessionId }) => ({
      sessionId, connectionId: `conn-${childId}`, jobId: `job-${childId}`, provider: agentKind, model: 'test-model',
    }),
    sendMessage: async () => ({ messages: [{ messageId: 'reply-1', actor: 'agent', text: 'done' }], turnComplete: true, sessionClosed: false, nextJobId: 'job-2' }),
    cancel: async () => ({ cancelled: true, reconciled: true, jobId: 'job-1', descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  // Production-shaped prover: the real host-derived prover from host-runtime.
  host.registerCheckoutWriterProver(agentKind, currentCheckoutOriginProof);
  return { host, checkout, stateRoot, root };
}

async function ownerSend(host, checkout, { acknowledgedDirectBranch = true, resumeChildId = null, message = 'work', projectRoot = checkout } = {}) {
  const base = {
    conversationId: 'task-owner',
    agentKind,
    agentConfig,
    targetMode: 'current-branch',
    message,
    acknowledgedDirectBranch,
    projectRoot,
    sourceCheckout: checkout,
  };
  const request = resumeChildId
    ? { ...base, resumeChildId, message: '' }
    : base;
  const grant = await host.commitOwnerDirectSend(request);
  if (grant.ok !== true) return grant;
  return host.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
}

test('owner current-branch creation uses real prover with host-derived checkout and persists full identity', async (t) => {
  const { host, checkout, stateRoot } = await fixture(t);
  const result = await ownerSend(host, checkout, { acknowledgedDirectBranch: true, message: 'create' });
  assert.equal(result.ok, true, result.error ?? JSON.stringify(result));
  const childId = result.json.childId;
  const store = createChildTaskStore({ rootDir: stateRoot });
  const { child } = await store.read({ childId });
  assert.equal(child.targetMode, 'current-branch');
  assert.equal(child.target, checkout);
  assert.ok(child.currentCheckout, 'child must persist durable checkout identity for owner origin');
  // Complete durable identity: 11 keys with full inspection, not the short 3-key proof.
  const keys = ['writerId', 'checkoutPath', 'headCommit', 'rootIdentity', 'gitEntryIdentity', 'gitEntrySha256', 'gitDirectory', 'gitDirectoryIdentity', 'gitCommonDirectory', 'gitCommonIdentity', 'linkedWorktree'];
  for (const key of keys) {
    assert.ok(key in child.currentCheckout, `missing durable key ${key}`);
  }
  assert.equal(child.currentCheckout.checkoutPath, checkout);
  assert.equal(child.currentCheckout.headCommit, git(checkout, 'rev-parse', 'HEAD'));
  assert.equal(typeof child.currentCheckout.rootIdentity, 'string');
  assert.ok(child.currentCheckout.rootIdentity.length > 0);
});

test('invalid rebaseline leaves the closed session and its messages unchanged', async t => {
  const { checkout, root } = await fixture(t);
  const writerId = createHash('sha256').update('writer').digest('hex');
  const proof = await inspectCurrentCheckout({ writerId, checkoutPath: checkout, headCommit: git(checkout, 'rev-parse', 'HEAD') });
  for (const [name, factory] of [['legacy', createLegacyChildTaskStore], ['journal', createChildTaskStore]]) {
    const store = factory({ rootDir: join(root, `atomic-${name}`) });
    const { childId } = await store.create({ parentTaskId: 'atomic-parent', agentKind, targetMode: 'current-branch',
      target: checkout, projectRoot: checkout, currentCheckout: proof, actor: 'user', text: 'original' });
    const binding = { sessionId: 'session', connectionId: 'connection', provider: agentKind, model: 'test-model' };
    await store.setBinding({ childId, ...binding });
    await store.setStatus({ childId, status: 'failed' });
    const before = (await store.read({ childId })).child;
    await assert.rejects(store.claimResume({ childId, parentTaskId: 'atomic-parent', expectedBinding: binding,
      sessionHomeChildId: childId, actor: 'user', text: 'must not be recorded',
      newCurrentCheckout: { ...proof, headCommit: 'invalid' } }));
    const after = (await store.read({ childId })).child;
    assert.equal(after.status, 'failed', name);
    assert.deepEqual(after.currentCheckout, before.currentCheckout, name);
    assert.deepEqual(after.messages, before.messages, name);
    assert.deepEqual(after.historyHead, before.historyHead, name);
  }
});

test('owner current-branch creation refuses unchecked acknowledgement', async (t) => {
  const { host, checkout } = await fixture(t);
  const grant = await host.commitOwnerDirectSend({
    conversationId: 'task-owner',
    agentKind,
    agentConfig,
    targetMode: 'current-branch',
    message: 'work',
    acknowledgedDirectBranch: false,
    projectRoot: checkout,
    sourceCheckout: checkout,
  });
  assert.equal(grant.ok, false);
  assert.match(grant.error ?? '', /acknowledge/i);
});

test('owner resume honors actual acknowledgement and unchanged checkout', async (t) => {
  const { host, checkout, stateRoot } = await fixture(t);
  const created = await ownerSend(host, checkout, { acknowledgedDirectBranch: true, message: 'create' });
  assert.equal(created.ok, true, created.error);
  const childId = created.json.childId;
  const store = createChildTaskStore({ rootDir: stateRoot });
  // Close the child so resume is allowed (policy allows succeeded/failed/cancelled).
  await store.setStatus({ childId, status: 'failed' });

  // Unchecked ack must be refused before any checkout check.
  const unchecked = await ownerSend(host, checkout, { acknowledgedDirectBranch: false, resumeChildId: childId, message: '' });
  assert.equal(unchecked.ok, false);
  assert.match(unchecked.error ?? '', /acknowledge/i);

  // Unchanged checkout with ack succeeds.
  const resumed = await ownerSend(host, checkout, { acknowledgedDirectBranch: true, resumeChildId: childId, message: '' });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.json.childId, childId);
  assert.equal(resumed.json.resumed, true);
});

test('owner resume with legitimate HEAD evolution rebaselines same session', async (t) => {
  const { host, checkout, stateRoot } = await fixture(t);
  const created = await ownerSend(host, checkout, { acknowledgedDirectBranch: true, message: 'create' });
  assert.equal(created.ok, true, created.error);
  const childId = created.json.childId;
  const store = createChildTaskStore({ rootDir: stateRoot });
  await store.setStatus({ childId, status: 'failed' });
  const oldHead = git(checkout, 'rev-parse', 'HEAD');

  // Legitimate evolution: new commit moves HEAD on the same repo
  // (same root/git identities, only headCommit differs).
  await writeFile(join(checkout, 'file.txt'), 'changed\n');
  execFileSync('git', ['-C', checkout, 'add', '.']);
  execFileSync('git', ['-C', checkout, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'change']);
  const newHead = git(checkout, 'rev-parse', 'HEAD');
  assert.notEqual(newHead, oldHead);

  // Deliberately acknowledged same-session reauthorization: the host proves
  // no active writer and persists the new baseline, preserving the provider
  // session (same childId) without replaying an uncertain prompt.
  const resumed = await ownerSend(host, checkout, { acknowledgedDirectBranch: true, resumeChildId: childId, message: '' });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.json.childId, childId);
  assert.equal(resumed.json.resumed, true);
  const after = (await store.read({ childId })).child;
  assert.equal(after.currentCheckout.headCommit, newHead);
  assert.equal(after.currentCheckout.checkoutPath, checkout);
  // Subsequent turns are strictly enforced against the new baseline:
  // a follow-up on unchanged checkout succeeds.
  const follow = {
    conversationId: 'task-owner',
    agentKind,
    agentConfig,
    targetMode: 'current-branch',
    message: 'follow after evolution',
    acknowledgedDirectBranch: true,
    childId,
  };
  const grant = await host.commitOwnerDirectSend(follow);
  assert.equal(grant.ok, true, grant.error);
  const sent = await host.send({ ...follow, ownerDirectToken: grant.json.ownerDirectToken });
  assert.equal(sent.ok, true, sent.error);
});

test('native-created current-branch child resumes via owner with unchanged checkout and refuses ownership stale', async (t) => {
  const { host, checkout, stateRoot } = await fixture(t);
  // Simulate a native-created child: persist a record with the full durable
  // identity as the host would for a native send, then resume it via the
  // owner panel. This covers M4: the 3-key short proof must not be compared
  // against the 11-key durable identity; both origins now produce full proofs.
  const head = git(checkout, 'rev-parse', 'HEAD');
  const writerId = createHash('sha256').update(JSON.stringify([agentKind, 'test-model', 'high'])).digest('hex');
  const inspected = await inspectCurrentCheckout({ writerId, checkoutPath: checkout, headCommit: head });
  const store = createChildTaskStore({ rootDir: stateRoot });
  const created = await store.create({
    parentTaskId: 'task-owner',
    agentKind,
    targetMode: 'current-branch',
    target: checkout,
    projectRoot: checkout,
    currentCheckout: inspected,
    modelId: 'test-model',
    effortId: 'high',
    catalogRevision,
    runtimeRevision,
    actor: 'codex',
    text: 'native work',
  });
  const childId = created.childId;
  // Bind a session so the child is resumable (status failed is also resumable).
  await store.setBinding({ childId, sessionId: `session-${childId}`, connectionId: `conn-${childId}`, jobId: `job-${childId}`, provider: agentKind, model: 'test-model' });
  await store.setStatus({ childId, status: 'failed' });
  const resumed = await ownerSend(host, checkout, { acknowledgedDirectBranch: true, resumeChildId: childId, message: '' });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.json.childId, childId);
  assert.equal(resumed.json.resumed, true);
  // After the successful resume the child is live; close it again for the
  // non-legitimate replacement check. A new commit on the same repo is
  // legitimate and would rebaseline; replacing the checkout with a
  // different repo (different root/git identities) must still be refused
  // even with acknowledgment.
  await store.setStatus({ childId, status: 'failed' });
  // Replace the checkout path with a fresh repo: different rootIdentity.
  await rm(checkout, { recursive: true, force: true });
  await mkdir(checkout, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', checkout]);
  await writeFile(join(checkout, 'file.txt'), 'replaced\n');
  execFileSync('git', ['-C', checkout, 'add', '.']);
  execFileSync('git', ['-C', checkout, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'replaced']);
  const stale = await ownerSend(host, checkout, { acknowledgedDirectBranch: true, resumeChildId: childId, message: '' });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'resume_checkout_changed');
});

test('owner follow-up with unchanged checkout succeeds and changed HEAD is refused', async (t) => {
  const { host, checkout, stateRoot } = await fixture(t);
  const created = await ownerSend(host, checkout, { acknowledgedDirectBranch: true, message: 'create' });
  assert.equal(created.ok, true, created.error);
  const childId = created.json.childId;
  async function followUp(acknowledgedDirectBranch, message) {
    const request = {
      conversationId: 'task-owner',
      agentKind,
      agentConfig,
      targetMode: 'current-branch',
      message,
      acknowledgedDirectBranch,
      childId,
    };
    const grant = await host.commitOwnerDirectSend(request);
    if (grant.ok !== true) return grant;
    return host.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
  }
  const followed = await followUp(true, 'follow-up work');
  assert.equal(followed.ok, true, followed.error);
  assert.equal(followed.json.childId, childId);

  // Change HEAD and try a follow-up without resume: the durable identity must be rechecked.
  await writeFile(join(checkout, 'file.txt'), 'mutated\n');
  execFileSync('git', ['-C', checkout, 'add', '.']);
  execFileSync('git', ['-C', checkout, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'mutate']);
  const refused = await followUp(true, 'another work');
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? '', /checkout|direct-branch/i);
});

test('legacy owner current-branch without durable identity resumes via re-baselining and is fenced', async (t) => {
  const { host, checkout, stateRoot } = await fixture(t);
  // Simulate a pre-fix legacy record: owner-created current-branch with
  // target == checkout but no currentCheckout (previous implementation did
  // not persist the 11-key identity for owner; see 8855 gate). Do not invent
  // past HEAD; the resume must re-baseline from the current inspection.
  const head = git(checkout, 'rev-parse', 'HEAD');
  const store = createChildTaskStore({ rootDir: stateRoot });
  const created = await store.create({
    parentTaskId: 'task-owner',
    agentKind,
    targetMode: 'current-branch',
    target: checkout,
    projectRoot: checkout,
    modelId: 'test-model',
    effortId: 'high',
    catalogRevision,
    runtimeRevision,
    actor: 'user',
    text: 'legacy work',
  });
  // No currentCheckout: legacy remains as left by the old code.
  const legacyId = created.childId;
  assert.equal((await store.read({ childId: legacyId })).child.currentCheckout, undefined);
  await store.setBinding({ childId: legacyId, sessionId: `session-${legacyId}`, connectionId: `conn-${legacyId}`, jobId: `job-${legacyId}`, provider: agentKind, model: 'test-model' });
  await store.setStatus({ childId: legacyId, status: 'failed' });

  // Unchecked ack must be refused even for legacy.
  const unchecked = await ownerSend(host, checkout, { acknowledgedDirectBranch: false, resumeChildId: legacyId, message: '' });
  assert.equal(unchecked.ok, false);
  assert.match(unchecked.error ?? '', /acknowledge/i);

  // Checked ack resumes and re-baselines from the current HEAD.
  const resumed = await ownerSend(host, checkout, { acknowledgedDirectBranch: true, resumeChildId: legacyId, message: '' });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.json.childId, legacyId);
  assert.equal(resumed.json.resumed, true);
  // Same-session reauthorization persists the newly verified baseline so
  // the child does not remain path-only forever; subsequent turns are
  // strictly enforced without inventing a past HEAD.
  const afterResume = (await store.read({ childId: legacyId })).child;
  assert.ok(afterResume.currentCheckout, 'legacy resume must persist the new durable baseline');
  assert.equal(afterResume.currentCheckout.checkoutPath, checkout);
  assert.equal(afterResume.currentCheckout.headCommit, head);
  assert.equal(typeof afterResume.currentCheckout.rootIdentity, 'string');

  // Subsequent path replacement after rebaseline must be detected.
  await store.setStatus({ childId: legacyId, status: 'failed' });
  const savedProof = afterResume.currentCheckout;
  // Replace the checkout with a different repo (different rootIdentity).
  await rm(checkout, { recursive: true, force: true });
  await mkdir(checkout, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', checkout]);
  await writeFile(join(checkout, 'file.txt'), 'drift\n');
  execFileSync('git', ['-C', checkout, 'add', '.']);
  execFileSync('git', ['-C', checkout, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'drift']);
  const driftRefused = await ownerSend(host, checkout, { acknowledgedDirectBranch: true, resumeChildId: legacyId, message: '' });
  assert.equal(driftRefused.ok, false);
  assert.equal(driftRefused.code, 'resume_checkout_changed');
  // The child remains failed and path-only drift is correctly fenced.
  // Restore a clean checkout for the fencing check below by re-establishing
  // the original path with a fresh repo; the next resume will re-baseline
  // only if the repo identities match, otherwise it remains fenced.
  await rm(checkout, { recursive: true, force: true });
  await mkdir(checkout, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', checkout]);
  await writeFile(join(checkout, 'file.txt'), 'initial\n');
  execFileSync('git', ['-C', checkout, 'add', '.']);
  execFileSync('git', ['-C', checkout, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'restore']);
  // Note: the restored checkout has a new rootIdentity, so a resume that
  // requires the old root will be refused as changed. For the fencing test
  // we create a fresh live child via the host instead of reusing legacyId.
  const fresh = await ownerSend(host, checkout, { acknowledgedDirectBranch: true, message: 'fresh live' });
  assert.equal(fresh.ok, true, fresh.error);
  const freshId = fresh.json.childId;
  await store.setStatus({ childId: freshId, status: 'running' });

  // A separate legacy child on the current checkout must not rebaseline
  // while the first child remains a live writer.
  const legacyForFence = await store.create({
    parentTaskId: 'task-owner',
    agentKind,
    targetMode: 'current-branch',
    target: checkout,
    projectRoot: checkout,
    modelId: 'test-model',
    effortId: 'high',
    catalogRevision,
    runtimeRevision,
    actor: 'user',
    text: 'legacy work before the current writer',
  });
  await store.setBinding({ childId: legacyForFence.childId, sessionId: `session-${legacyForFence.childId}`, connectionId: `conn-${legacyForFence.childId}`, jobId: `job-${legacyForFence.childId}`, provider: agentKind, model: 'test-model' });
  await store.setStatus({ childId: legacyForFence.childId, status: 'failed' });
  const fenced = await ownerSend(host, checkout, { acknowledgedDirectBranch: true, resumeChildId: legacyForFence.childId, message: '' });
  assert.equal(fenced.ok, false);
  assert.match(fenced.error ?? '', /active writer/i);
});

test('legacy owner follow-up remains bound to its own child', async (t) => {
  const { host, checkout, stateRoot } = await fixture(t);
  const store = createChildTaskStore({ rootDir: stateRoot });
  const created = await store.create({
    parentTaskId: 'task-owner',
    agentKind,
    targetMode: 'current-branch',
    target: checkout,
    projectRoot: checkout,
    modelId: 'test-model',
    effortId: 'high',
    catalogRevision,
    runtimeRevision,
    actor: 'user',
    text: 'legacy',
  });
  const childId = created.childId;
  await store.setBinding({ childId, sessionId: `session-${childId}`, connectionId: `conn-${childId}`, jobId: `job-${childId}`, provider: agentKind, model: 'test-model' });
  // Create via host so the child becomes live; then follow-up on the live
  // child must succeed without a sibling writer fencing it (global fencing
  // is only for resume re-baselining).
  const createdViaHost = await ownerSend(host, checkout, { acknowledgedDirectBranch: true, message: 'legacy live' });
  assert.equal(createdViaHost.ok, true, createdViaHost.error);
  const liveId = createdViaHost.json.childId;
  const request = {
    conversationId: 'task-owner',
    agentKind,
    agentConfig,
    targetMode: 'current-branch',
    message: 'follow',
    acknowledgedDirectBranch: true,
    childId: liveId,
  };
  const grant = await host.commitOwnerDirectSend(request);
  assert.equal(grant.ok, true, grant.error);
  const result = await host.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
  assert.equal(result.ok, true, result.error ?? JSON.stringify(result));
});
