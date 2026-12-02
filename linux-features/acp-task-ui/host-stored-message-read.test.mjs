// Focused regressions for the stored-message read path.
//
// The foreground read is bounded and typed. When another operation holds the
// journal root lock, the read gives up with a busy result the panel can show
// as a stale snapshot. It must not wait without a bound, and it must not
// present the failure as a conversation-verification error.
//
// The foreground snapshot is one bounded acquisition. The recovery that a
// mutable route owns - the restart reconciliation, the worktree state write
// and the orphan settlement - stays off the foreground path, so a read never
// queues behind a competing writer for a second, unbounded lock.
//
// The timing page publishes the journal head it was read at, so the panel can
// scope a completed history to that head, and a continuation page asks for the
// frames the previous page actually consumed. The frame the envelope budget
// rejected belongs to the next page, so counting it would ask the next page
// for a frame it cannot use. Legacy activity migrated from a v1 record is
// projected, so the page does not claim complete metadata it skipped.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { withJournalLock, withJournalSharedLock, digest } from "./child-task-journal.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createIsolatedWorktree } from "./host-isolated-worktree.mjs";

// A queued follow-up from an earlier boot. The recovery scans it and caches
// the recovered entry, so a later read takes the cached-queue path.
async function writeQueuedFollowUp(f, messageId) {
  const directory = path.join(f.rootDir, "follow-up-queues", f.childId);
  await fs.mkdir(directory, { recursive: true });
  const body = { schema: 1, childId: f.childId, messageId, text: "Queued follow-up",
    queuedAt: new Date().toISOString(), state: "queued", delivery: "queued", bootId: "an-earlier-boot" };
  await fs.writeFile(path.join(directory, `${messageId}.json`),
    JSON.stringify({ ...body, integrity: digest(JSON.stringify(body)) }), "utf8");
}

// The recovery runs in the background, so the read waits for it to settle.
async function waitForRecoveredFollowUp(f, messageId) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const read = await f.host.read({ conversationId: "parent", childId: f.childId });
    const recent = read.json?.followUps?.recent ?? [];
    if (recent.some((item) => item.messageId === messageId)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("the follow-up recovery did not settle");
}

// The store freezes its API, so a test replaces a method with a wrapper
// object rather than by assigning to the frozen store.
async function fixture(t, { wrapStore = null } = {}) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-stored-message-read-"));
  let store = null;
  const host = createAcpChildTaskHost({ rootDir, storeFactory: (options) => {
    store = createChildTaskStore(options);
    return wrapStore ? wrapStore(store) : store;
  } });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  const created = await store.create({ parentTaskId: "parent", agentKind: "codex",
    targetMode: "read-only", target: rootDir, actor: "codex", text: "Investigate" });
  return { host, store, rootDir, childId: created.childId };
}

// Each frame carries a full row of metadata, so a page holds far fewer rows
// than the frames it read and the envelope budget trims it.
const timingFrames = (count) => Array.from({ length: count }, (_, index) => {
  const messageId = `m${index}-${"x".repeat(200)}`;
  return { seq: index + 1, body: { kind: 'record',
    messages: Array.from({ length: 16 }, (_, at) => ({ actor: 'codex', messageId,
      createdAt: '2026-11-10T00:00:00.000Z' })),
    activity: Array.from({ length: 16 }, () => ({ messageId, stage: 'recorded',
      at: '2026-11-10T00:00:00.000Z' })) } };
});

test('a foreground read that cannot take the journal lock returns a typed busy result', async (t) => {
  const f = await fixture(t);
  let release = null;
  let started = null;
  const holding = new Promise(resolve => { started = resolve; });
  const blocker = new Promise(resolve => { release = resolve; });
  // The holder runs in its own context, so the read has to take the lock for
  // itself. It is released only after the read has answered.
  const held = withJournalLock(f.rootDir, () => { started(); return blocker; }, { label: "test-holder" });
  await holding;
  const before = Date.now();
  const read = await f.host.read({ conversationId: "parent", childId: f.childId });
  const elapsed = Date.now() - before;
  release();
  await held;
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(read.ok, false, "a busy read publishes no snapshot");
  assert.equal(read.code, "STORE_BUSY", "the busy result carries its stable code");
  assert.match(read.error, /busy/i);
  assert.equal(read.json, undefined, "a busy read carries no child detail");
  assert.ok(elapsed < 20000, "the bounded read gave up instead of waiting for the writer");
});

test('a bounded snapshot gives up with a typed busy result instead of waiting', async (t) => {
  const f = await fixture(t);
  assert.equal(typeof f.store.readSnapshot, "function", "the store exposes a bounded snapshot");
  let release = null;
  let started = null;
  const holding = new Promise(resolve => { started = resolve; });
  const blocker = new Promise(resolve => { release = resolve; });
  const held = withJournalLock(f.rootDir, () => { started(); return blocker; }, { label: "test-holder" });
  await holding;
  const before = Date.now();
  await assert.rejects(() => f.store.readSnapshot({ childId: f.childId, waitMs: 200 }),
    error => error?.code === "STORE_BUSY", "a busy journal is a typed busy result");
  const elapsed = Date.now() - before;
  release();
  await held;
  assert.ok(elapsed < 5000, "the bounded snapshot gave up instead of waiting for the writer");
});

test('a warm snapshot serves the committed child state', async (t) => {
  const f = await fixture(t);
  const snapshot = await f.store.readSnapshot({ childId: f.childId });
  assert.equal(snapshot.child.childId, f.childId, "the snapshot serves the committed child");
  assert.equal(snapshot.child.parentTaskId, "parent", "the snapshot keeps the parent binding");
});

test('the foreground read answers without waiting for the follow-up queue lock', async (t) => {
  const f = await fixture(t);
  // A queue record from an earlier boot makes the recovery scan the queue,
  // and the ownership check takes the follow-up queue lock.
  const queueDir = path.join(f.rootDir, "follow-up-queues", f.childId);
  await fs.mkdir(queueDir, { recursive: true });
  await fs.writeFile(path.join(queueDir, "pending.json"), "{}", "utf8");
  let release = null;
  let started = null;
  const holding = new Promise(resolve => { started = resolve; });
  const blocker = new Promise(resolve => { release = resolve; });
  const held = withJournalLock(path.join(f.rootDir, "follow-up-queues"),
    () => { started(); return blocker; }, { label: "test-holder" });
  await holding;
  const before = Date.now();
  const pending = f.host.read({ conversationId: "parent", childId: f.childId });
  // The read answers from the settled queue evidence. The sentinel keeps a
  // read that queues behind the lock from hanging the suite.
  const read = await Promise.race([pending,
    new Promise(resolve => setTimeout(() => resolve({ ok: false, error: "the read waited for the queue lock" }), 3000))]);
  const elapsed = Date.now() - before;
  release();
  await held;
  await pending;
  assert.equal(read.ok, true, read.error);
  assert.ok(elapsed < 1500, "the read did not wait for the follow-up queue lock");
});

test('an artifact read that cannot take the journal lock returns a typed busy result', async (t) => {
  // The artifact read has its own bounded acquisition. The snapshot is
  // unaffected, so the busy result can only come from the artifact read.
  const f = await fixture(t, { wrapStore: (store) => ({ ...store,
    readArtifactBounded: async () => { const error = new Error("the journal is busy"); error.code = "STORE_BUSY"; throw error; } }) });
  const artifact = await f.store.putArtifact({ childId: f.childId, content: "hello" });
  const read = await f.host.read({ conversationId: "parent", childId: f.childId,
    artifactSha256: artifact.sha256, artifactBytes: artifact.bytes });
  assert.equal(read.ok, false, "a busy artifact read publishes nothing");
  assert.equal(read.code, "STORE_BUSY", "the busy result carries its stable code");
});

test('a paged read keeps the projection of the lease its page was read at', async (t) => {
  // A later snapshot would replace the projection rows with another head's
  // rows, and the renderer would count them toward the page's total.
  const f = await fixture(t, { wrapStore: (store) => ({ ...store,
    readSnapshot: async (args) => {
      const snapshot = await store.readSnapshot(args);
      return { ...snapshot, child: { ...snapshot.child, messages: [
        ...(snapshot.child?.messages ?? []),
        { messageId: "m-other-head", actor: "codex", text: "Another head" }] } };
    } }) });
  await writeQueuedFollowUp(f, "m-queued");
  await waitForRecoveredFollowUp(f, "m-queued");
  const read = await f.host.read({ conversationId: "parent", childId: f.childId, includeHistory: true });
  assert.equal(read.ok, true, read.error);
  const ids = (read.json.child.messages ?? []).map((message) => message.messageId);
  assert.ok(!ids.includes("m-other-head"),
    "the paged response keeps the projection of the page's own lease");
  assert.ok(read.json.followUps?.recent?.some((item) => item.messageId === "m-queued"),
    "the recovered queue entry is attached on its own");
});

test('a continuation whose cursor belongs to another head publishes no total', async (t) => {
  const f = await fixture(t);
  await f.store.appendMessage({ childId: f.childId, messageId: "m-2", actor: "codex", text: "Second" });
  const read = await f.host.read({ conversationId: "parent", childId: f.childId, includeHistory: true,
    historyExpectSeq: 99, historyExpectHash: "b".repeat(64) });
  assert.equal(read.ok, true, read.error);
  assert.ok(read.json.history && read.json.history.head, "the page publishes the head it was read at");
  assert.equal(read.json.historyTotal, null,
    "a page of another head cannot certify the cursor it was asked for");
});

test('the raw page publishes the total of the snapshot it was read at', async (t) => {
  const f = await fixture(t);
  await f.store.appendMessage({ childId: f.childId, messageId: "m-2", actor: "codex", text: "Second" });
  const read = await f.host.read({ conversationId: "parent", childId: f.childId, includeHistory: true });
  assert.equal(read.ok, true, read.error);
  assert.ok(read.json.history && read.json.history.head, "the page publishes the head it was read at");
  const atHead = await f.store.read({ childId: f.childId });
  assert.equal(read.json.historyTotal, atHead.child.totalMessages,
    "the published total belongs to the head the page was read at");
  assert.equal(read.json.history.head.seq, read.json.child.historyHead.seq,
    "the page and the projection describe the same head");
});

test('a page whose head the projection does not describe publishes no total', async (t) => {
  // An append lands between the child's committed state and the page. The
  // page is read at the newer head, so the projection no longer describes
  // it, and the total that would certify it is withheld.
  const f = await fixture(t, { wrapStore: (store) => ({ ...store,
    readHistory: async (args) => {
      await store.appendMessage({ childId: args.childId, messageId: "m-late", actor: "codex", text: "Late" });
      return store.readHistory(args);
    } }) });
  const before = await f.store.read({ childId: f.childId });
  const read = await f.host.read({ conversationId: "parent", childId: f.childId, includeHistory: true });
  assert.equal(read.ok, true, read.error);
  assert.ok(read.json.history && read.json.history.head, "the page publishes the head it was read at");
  const after = await f.store.read({ childId: f.childId });
  assert.ok(after.child.totalMessages > before.child.totalMessages, "the append landed before the page");
  assert.equal(read.json.historyTotal, null,
    "a projection that does not describe the page's head certifies nothing");
});

test('the read publishes the journal position of every retained message', async (t) => {
  const f = await fixture(t);
  await f.store.appendMessage({ childId: f.childId, messageId: "m-2", actor: "codex", text: "Second" });
  const read = await f.host.read({ conversationId: "parent", childId: f.childId });
  assert.equal(read.ok, true, read.error);
  const positions = read.json.messagePositions;
  assert.ok(positions && typeof positions === "object", "the read publishes the message positions");
  assert.ok(Number.isSafeInteger(positions["m-2"]?.seq) && positions["m-2"].seq > 0,
    "the position carries the frame sequence of the message");
});

test('the published positions cover the retained messages only', async (t) => {
  const f = await fixture(t);
  for (let index = 0; index < 24; index++) {
    await f.store.appendMessage({ childId: f.childId, messageId: `m-${index}`, actor: "codex", text: `Message ${index}` });
  }
  const read = await f.host.read({ conversationId: "parent", childId: f.childId });
  assert.equal(read.ok, true, read.error);
  const retained = (read.json.child.messages ?? []).map((message) => message.messageId);
  assert.ok(retained.length > 0 && retained.length < 25, "the projection dropped the older rows");
  const positions = Object.keys(read.json.messagePositions ?? {});
  assert.equal(positions.length, retained.length,
    "the published positions cover the retained messages only");
  for (const messageId of positions) {
    assert.ok(retained.includes(messageId), "a published position belongs to a retained message");
  }
});

test('the foreground snapshot does not perform the restart reconciliation', async (t) => {
  const f = await fixture(t);
  // A live status without a local process is what a restart leaves behind.
  // The reconciliation belongs to the status route, so the foreground read
  // reports the committed status instead of a reconciliation it did not
  // perform, and it does not rewrite the durable record either.
  await f.store.setStatus({ childId: f.childId, status: "running" });
  const read = await f.host.read({ conversationId: "parent", childId: f.childId });
  assert.equal(read.ok, true, read.error);
  assert.equal(read.json.child.status, "running",
    "the foreground read reports the committed status");
  const durable = await f.store.read({ childId: f.childId });
  assert.equal(durable.child.status, "running", "the foreground read did not rewrite the durable status");
});

test('explicit resume preflight checks a retained running connection without changing the journal', async (t) => {
  const { host, store, rootDir } = await fixture(t);
  let scopeChecks = 0;
  const restarted = createAcpChildTaskHost({
    rootDir,
    storeFactory: createChildTaskStore,
    trustedHostScopes: { async withDrainedProof() { scopeChecks++; return null; } },
  });
  t.after(() => restarted.shutdown());
  const parentTaskId = 'test-parent-retained-resume';
  const { childId } = await store.create({
    parentTaskId, agentKind: 'alpha', targetMode: 'read-only',
    accessMode: 'trusted-full-host', target: rootDir, actor: 'codex', text: 'saved prompt',
  });
  await store.setStatus({ childId, status: 'running' });
  const request = { conversationId: parentTaskId, childId };
  const missingBinding = await restarted.read({ ...request, resumePreflight: true });
  assert.equal(missingBinding.json?.child?.resumeUnavailableReason, 'missing-session-binding');

  await store.setBinding({ childId, sessionId: 'fixture-session', connectionId: 'fixture-connection',
    provider: 'alpha', model: 'fixture-model' });
  const before = (await store.read({ childId })).child;
  const ordinary = await restarted.read(request);
  assert.equal(ordinary.json?.child?.status, 'running');
  const exact = await restarted.read({ ...request, resumePreflight: true });
  assert.equal(exact.json?.child?.status, 'reconciliation-required');
  assert.equal(exact.json?.child?.resumeUnavailable, undefined);
  assert.equal((await store.read({ childId })).child.historyHead.hash, before.historyHead.hash);
  assert.equal(scopeChecks, 0);
  assert.equal((await host.read({ ...request, conversationId: 'other-parent', resumePreflight: true })).ok, false);
});

test('resume preflight permits only the cleanup-only hold to reach the proof gate', async (t) => {
  const { store, rootDir } = await fixture(t);
  let scopeChecks = 0;
  const restarted = createAcpChildTaskHost({
    rootDir,
    storeFactory: createChildTaskStore,
    trustedHostScopes: { async withDrainedProof() { scopeChecks++; return null; } },
  });
  t.after(() => restarted.shutdown());
  const parentTaskId = 'test-parent-cleanup-only-preflight';
  async function boundChild(sessionId) {
    const { childId } = await store.create({
      parentTaskId, agentKind: 'alpha', targetMode: 'read-only',
      accessMode: 'trusted-full-host', target: rootDir, actor: 'codex', text: 'saved prompt',
    });
    await store.setBinding({ childId, sessionId, connectionId: `conn-${sessionId}`,
      provider: 'alpha', model: 'fixture-model' });
    await store.setStatus({ childId, status: 'running' });
    return childId;
  }
  const cleanupId = await boundChild('cleanup-session');
  await store.fenceInProcessReconciliation({ childId: cleanupId, reason: 'TRUSTED_HOST_SCOPE_CLEANUP' });
  const broadId = await boundChild('broad-session');
  await store.fenceInProcessReconciliation({ childId: broadId });
  const outputId = await boundChild('output-session');
  await store.holdUnexpectedOutput({ childId: outputId });

  for (const [childId, blocked] of [[cleanupId, false], [broadId, true], [outputId, true]]) {
    const request = { conversationId: parentTaskId, childId };
    const before = (await store.read({ childId })).child;
    const exact = await restarted.read({ ...request, resumePreflight: true });
    assert.equal(exact.ok, true, exact.error);
    assert.equal(exact.json?.child?.status, 'reconciliation-required');
    assert.equal(exact.json?.child?.recoveryFence?.reason, before.recoveryFence?.reason);
    assert.equal(exact.json?.child?.outputReconciliation?.reason, before.outputReconciliation?.reason);
    assert.equal(exact.json?.child?.resumeUnavailable === true, blocked,
      blocked ? 'a broader hold stays blocked' : 'the cleanup-only hold reaches the proof gate');
    if (blocked) assert.equal(exact.json?.child?.resumeUnavailableReason, 'reconciliation-required');
    const after = (await store.read({ childId })).child;
    assert.equal(after.historyHead.hash, before.historyHead.hash, 'preflight never appends');
    assert.equal(after.status, before.status, 'preflight never rewrites the durable status');
  }
  assert.equal(scopeChecks, 0, 'checking eligibility never drains the scope');
});

test('resume preflight requires a positively verified isolated checkout', async (t) => {
  const { store, rootDir } = await fixture(t);
  const source = path.join(rootDir, 'checkout-source');
  await fs.mkdir(source, { recursive: true });
  execFileSync('git', ['init', '-q', source]);
  execFileSync('git', ['-C', source, 'config', 'user.name', 'Fixture']);
  execFileSync('git', ['-C', source, 'config', 'user.email', 'fixture@example.invalid']);
  await fs.writeFile(path.join(source, 'tracked.txt'), 'base\n');
  execFileSync('git', ['-C', source, 'add', 'tracked.txt']);
  execFileSync('git', ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base']);
  const baseHead = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  let scopeChecks = 0;
  const restarted = createAcpChildTaskHost({
    rootDir,
    storeFactory: createChildTaskStore,
    trustedHostScopes: { async withDrainedProof() { scopeChecks++; return null; } },
  });
  t.after(() => restarted.shutdown());
  const parentTaskId = 'test-parent-isolated-preflight';
  async function isolatedChild(sessionId) {
    const { childId } = await store.create({
      parentTaskId, agentKind: 'alpha', targetMode: 'isolated-worktree',
      accessMode: 'trusted-full-host', target: source, actor: 'codex', text: 'saved prompt',
    });
    const copy = await createIsolatedWorktree({ rootDir: path.join(source, 'tmp'), childId,
      sourcePath: source, baseHead, branch: `acp/child/${childId}` });
    await store.setWorktree({ childId, sourcePath: copy.sourcePath, sourceBranch: copy.sourceBranch,
      baseHead: copy.baseHead, branch: copy.branch, path: copy.worktreePath,
      lifecycleState: 'created', cleanupEligible: false, proofKind: 'native-core-project',
      creatorChildId: childId, ownerEpoch: 1, rootIdentity: copy.rootIdentity,
      gitIdentity: copy.gitIdentity, objectsIdentity: copy.objectsIdentity });
    await store.setWorktreeState({ childId, lifecycleState: 'active' });
    await store.setBinding({ childId, sessionId, connectionId: `conn-${sessionId}`,
      provider: 'alpha', model: 'fixture-model' });
    await store.setStatus({ childId, status: 'running' });
    return { childId, worktreePath: copy.worktreePath };
  }
  const verified = await isolatedChild('verified-session');
  const removed = await isolatedChild('removed-session');
  const replaced = await isolatedChild('replaced-session');
  await fs.rm(removed.worktreePath, { recursive: true, force: true });
  await fs.rm(replaced.worktreePath, { recursive: true, force: true });
  await fs.mkdir(replaced.worktreePath, { recursive: true });

  const verifiedPreflight = await restarted.read({ conversationId: parentTaskId, childId: verified.childId, resumePreflight: true });
  assert.equal(verifiedPreflight.ok, true, verifiedPreflight.error);
  assert.equal(verifiedPreflight.json?.child?.worktreeVerification, 'verified');
  assert.equal(verifiedPreflight.json?.child?.resumeUnavailable, undefined, 'a verified checkout reaches the proof gate');

  for (const entry of [removed, replaced]) {
    const before = (await store.read({ childId: entry.childId })).child;
    assert.equal(before.status, 'running');
    assert.equal(before.worktree.lifecycleState, 'active', 'the retired checkout keeps its durable state');
    const exact = await restarted.read({ conversationId: parentTaskId, childId: entry.childId, resumePreflight: true });
    assert.equal(exact.ok, true, exact.error);
    assert.equal(exact.json?.child?.status, 'reconciliation-required');
    assert.equal(exact.json?.child?.worktreeVerification, 'unavailable');
    assert.equal(exact.json?.child?.resumeUnavailable, true, 'an unverified checkout is blocked');
    assert.equal(exact.json?.child?.resumeUnavailableReason, 'checkout-unavailable');
    const after = (await store.read({ childId: entry.childId })).child;
    assert.equal(after.status, 'running', 'preflight never rewrites the durable status');
    assert.equal(after.worktree.lifecycleState, 'active');
    assert.equal(after.historyHead.hash, before.historyHead.hash, 'preflight never appends');
  }
  assert.equal(scopeChecks, 0, 'checking eligibility never drains the scope');
});

test('the timing page publishes the journal head, and an advanced head is published as advanced', async (t) => {
  const f = await fixture(t);
  const first = await f.host.read({ conversationId: "parent", childId: f.childId, historyView: "timing" });
  assert.equal(first.ok, true, first.error);
  const head = first.json.history.head;
  assert.ok(head && Number.isSafeInteger(head.seq) && head.seq >= 1,
    "the timing page publishes the journal head it was read at");
  const total = first.json.child.totalMessages;
  await f.store.appendMessage({ childId: f.childId, messageId: "m-2", actor: "codex", text: "Second" });
  const second = await f.host.read({ conversationId: "parent", childId: f.childId, historyView: "timing" });
  assert.equal(second.ok, true, second.error);
  assert.ok(second.json.history.head.seq > head.seq, "an advanced head is published as advanced");
  assert.ok(second.json.child.totalMessages > total, "the reported total follows the new messages");
});

test('a continuation page asks for the frames the previous page consumed', async (t) => {
  const frames = timingFrames(90);
  const limits = [];
  const f = await fixture(t, { wrapStore: store => ({ ...store, readHistory: async ({ beforeSeq = frames.length + 1, limit = 128 } = {}) => {
    limits.push(limit);
    const end = beforeSeq - 1, start = Math.max(0, end - limit);
    const page = frames.slice(start, end);
    return { entries: page, nextBeforeSeq: start === 0 ? null : start + 1,
      head: { seq: frames.length, hash: 'a'.repeat(64) } };
  } }) });
  const first = await f.host.read({ conversationId: "parent", childId: f.childId, historyView: "timing" });
  assert.equal(first.ok, true, first.error);
  const foreground = first.json.history;
  assert.ok(foreground.nextBeforeSeq !== null, "the first page leaves a continuation cursor");
  // A foreground read does not teach the walk how many frames fit, so the
  // first continuation asks for the default page size.
  const second = await f.host.read({ conversationId: "parent", childId: f.childId, historyView: "timing",
    historyBeforeSeq: foreground.nextBeforeSeq });
  assert.equal(second.ok, true, second.error);
  assert.equal(limits[1], 32, "the first continuation asks for the default page size");
  const continuation = second.json.history;
  const consumed = continuation.entries.length;
  assert.ok(consumed > 0 && consumed < 32, "the envelope budget trimmed the page");
  // The continuation measured the frames its page consumed. The frame the
  // budget rejected belongs to the next page and is not counted.
  const third = await f.host.read({ conversationId: "parent", childId: f.childId, historyView: "timing",
    historyBeforeSeq: continuation.nextBeforeSeq });
  assert.equal(third.ok, true, third.error);
  assert.equal(limits[2], consumed, "the next continuation asks for the frames the page consumed");
});

test('legacy migrated activity is projected instead of skipped', async (t) => {
  const legacy = [{ messageId: 'm-legacy', stage: 'recorded', at: '2026-11-10T00:00:00.000Z' }];
  const f = await fixture(t, { wrapStore: store => ({ ...store, readHistory: async () => ({
    entries: [{ seq: 1, body: { kind: 'migration-activity', activity: legacy } }],
    nextBeforeSeq: null, head: { seq: 1, hash: 'a'.repeat(64) } }) }) });
  const read = await f.host.read({ conversationId: "parent", childId: f.childId, historyView: "timing" });
  assert.equal(read.ok, true, read.error);
  const entries = read.json.history.entries;
  assert.equal(entries.length, 1, "the legacy frame is projected");
  assert.equal(entries[0].kind, 'migration-activity');
  assert.deepEqual(entries[0].activity, legacy, "the legacy activity is kept");
  assert.equal(read.json.history.metadataIncomplete, false,
    "a page that projected its legacy activity is not incomplete");
});

test('a legacy frame that cannot be represented in full marks the metadata incomplete', async (t) => {
  const legacy = Array.from({ length: 20 }, (_, index) => ({
    messageId: `m-legacy-${index}`, stage: 'recorded', at: '2026-11-10T00:00:00.000Z' }));
  const f = await fixture(t, { wrapStore: store => ({ ...store, readHistory: async () => ({
    entries: [{ seq: 1, body: { kind: 'migration-activity', activity: legacy } }],
    nextBeforeSeq: null, head: { seq: 1, hash: 'a'.repeat(64) } }) }) });
  const read = await f.host.read({ conversationId: "parent", childId: f.childId, historyView: "timing" });
  assert.equal(read.ok, true, read.error);
  assert.equal(read.json.history.entries[0].activity.length, 16, "the row keeps the bounded activity");
  assert.equal(read.json.history.metadataIncomplete, true,
    "a page that skipped legacy activity does not claim complete metadata");
});


test("a timing page retains its child projection and positions with cached queue recovery", async (t) => {
  let interleaveAppend = false;
  let laterSnapshots = 0;
  const queueMessage = "queue-recovery";
  const retainedMessage = "retained";
  const laterMessage = "later";
  const f = await fixture(t, { wrapStore: store => ({ ...store,
    async readHistory(args) {
      const page = await store.readHistory(args);
      if (interleaveAppend) {
        interleaveAppend = false;
        await store.appendMessage({ childId: args.childId, messageId: laterMessage, actor: "agent", text: "Later reply" });
      }
      return page;
    },
    async readSnapshot(args) {
      laterSnapshots++;
      return store.readSnapshot(args);
    },
  }) });
  await f.store.appendMessage({ childId: f.childId, messageId: retainedMessage, actor: "codex", text: "Retained prompt" });
  await writeQueuedFollowUp(f, queueMessage);
  await waitForRecoveredFollowUp(f, queueMessage);
  const before = await f.store.read({ childId: f.childId });

  laterSnapshots = 0;
  interleaveAppend = true;
  const response = await f.host.read({ conversationId: "parent", childId: f.childId, historyView: "timing" });
  assert.ok(response.ok);
  assert.equal(laterSnapshots, 0);
  assert.ok(response.json.history.head.seq === before.child.historyHead.seq);
  assert.ok(response.json.child.historyHead.seq === before.child.historyHead.seq);
  assert.ok(response.json.child.messages.some(message => message.messageId === retainedMessage));
  assert.ok(!response.json.child.messages.some(message => message.messageId === laterMessage));
  assert.ok(response.json.messagePositions[retainedMessage]?.seq === before.messagePositions[retainedMessage]?.seq);
  assert.ok(response.json.messagePositions[laterMessage] === undefined);
  assert.ok(response.json.followUps.recent.some(message => message.messageId === queueMessage));

  const after = await f.store.read({ childId: f.childId });
  assert.ok(after.child.historyHead.seq > before.child.historyHead.seq);
  assert.ok(after.child.messages.some(message => message.messageId === laterMessage));
});

test('messages paging and timing continuation read under shared fence without taking the exclusive writer lock', async (t) => {
  const f = await fixture(t);
  for (let i = 2; i <= 5; i++) {
    await f.store.appendMessage({ childId: f.childId, messageId: `m-${i}`, actor: i % 2 === 0 ? "agent" : "codex", text: `Turn ${i}` });
  }
  const warm = await f.host.read({ conversationId: "parent", childId: f.childId, historyView: "timing" });
  assert.equal(warm.ok, true, warm.error);
  const headSeq = warm.json.child.historyHead.seq;

  await withJournalSharedLock(f.rootDir, async () => {
    await assert.rejects(withJournalLock(f.rootDir, async () => {}), { code: "STORE_BUSY" });
    const pagedMessages = await f.host.read({
      conversationId: "parent",
      childId: f.childId,
      historyView: "messages",
      historyLimit: 2,
    });
    assert.equal(pagedMessages.ok, true, pagedMessages.error);
    assert.ok(Array.isArray(pagedMessages.json.history.messages));

    const timingCont = await f.host.read({
      conversationId: "parent",
      childId: f.childId,
      historyView: "timing",
      historyBeforeSeq: headSeq,
      historyLimit: 2,
    });
    assert.equal(timingCont.ok, true, timingCont.error);
    assert.ok(Array.isArray(timingCont.json.history.entries));
  });
});

test("a timing continuation checks the snapshot head and returns historyIncomplete when an append crosses the lease boundary", async (t) => {
  let interleaveAppend = false;
  const f = await fixture(t, {
    wrapStore: (store) => ({
      ...store,
      async readHistory(args) {
        if (interleaveAppend) {
          interleaveAppend = false;
          await store.appendMessage({
            childId: args.childId,
            messageId: "m-interleaved",
            actor: "agent",
            text: "Crossed lease boundary",
          });
        }
        return store.readHistory(args);
      },
    }),
  });
  await f.store.appendMessage({ childId: f.childId, messageId: "m-2", actor: "agent", text: "Reply 2" });
  await f.store.appendMessage({ childId: f.childId, messageId: "m-3", actor: "codex", text: "Prompt 3" });
  const before = await f.store.readSnapshot({ childId: f.childId });
  const initialSeq = before.child.historyHead.seq;

  // Baseline continuation at an unchanged head succeeds without historyIncomplete.
  const aligned = await f.host.read({
    conversationId: "parent",
    childId: f.childId,
    historyView: "timing",
    historyBeforeSeq: initialSeq,
    historyLimit: 2,
  });
  assert.equal(aligned.ok, true, aligned.error);
  assert.equal(aligned.json.historyIncomplete, undefined);
  assert.equal(aligned.json.history?.head?.seq, initialSeq);
  assert.equal(aligned.json.child.historyHead.seq, initialSeq);

  // An append between the snapshot read and the continuation read keeps the
  // earlier snapshot and message positions, withholds the newer timing page,
  // and returns historyIncomplete.
  interleaveAppend = true;
  const crossed = await f.host.read({
    conversationId: "parent",
    childId: f.childId,
    historyView: "timing",
    historyBeforeSeq: initialSeq,
    historyLimit: 2,
  });
  assert.equal(crossed.ok, true, crossed.error);
  assert.equal(crossed.json.historyIncomplete, true);
  assert.equal(crossed.json.history, undefined);
  assert.equal(crossed.json.child.historyHead.seq, initialSeq);
  assert.ok(crossed.json.child.messages.some((m) => m.messageId === "m-3"));
  assert.ok(!crossed.json.child.messages.some((m) => m.messageId === "m-interleaved"));
  assert.equal(crossed.json.messagePositions?.["m-3"]?.seq, before.messagePositions?.["m-3"]?.seq);
  assert.equal(crossed.json.messagePositions?.["m-interleaved"], undefined);
});
