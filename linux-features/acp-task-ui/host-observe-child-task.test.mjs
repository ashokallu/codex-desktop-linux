import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createChildTransferLedger } from "./host-child-transfer-ledger.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";

const modelOptions = [{ id: "test-model", label: "Test", effortOptions: [{ id: "high", label: "High" }] }];
const agentConfig = { kind: "test-agent", modelId: "test-model", effortId: "high",
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
  runtimeRevision: "c".repeat(64) };

async function fixture(t, { initialMessage = "initial prompt", initialLabel, replyText } = {}) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-observe-"));
  let chunkGate = null, activeChunkGate = null, artifactFault = null;
  let fixtureStore;
  let beforeSnapshot = null, beforeReply = null;
  const storeFactory = (options) => {
    const store = createChildTaskStore(options);
    fixtureStore = store;
    return { ...store, async readSnapshot(input) {
      await beforeSnapshot?.(input);
      return store.readSnapshot(input);
    }, async appendEvidence(event) {
      if (event.kind === "chunk" && chunkGate) {
        const gate = chunkGate; chunkGate = null; gate.enter(); await gate.held;
      }
      return store.appendEvidence(event);
    }, async putArtifact(reference) {
      if (artifactFault !== null) throw Object.assign(new Error("Artifact store refused the write"),
        { code: artifactFault });
      return store.putArtifact(reference);
    } };
  };
  const host = createAcpChildTaskHost({ rootDir, storeFactory });
  const holdNextChunk = () => {
    let enter, release;
    const entered = new Promise(resolve => { enter = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    chunkGate = activeChunkGate = { enter, release, entered, held };
    return chunkGate;
  };
  const streams = new Map();
  const progressEvents = new Map();
  let releaseFollowUp;
  let enteredFollowUp;
  const followUpEntered = new Promise((resolve) => { enteredFollowUp = resolve; });
  const heldReply = new Promise((resolve) => { releaseFollowUp = resolve; });
  let releaseOtherFollowUp, enteredOtherFollowUp;
  const otherFollowUpEntered = new Promise(resolve => { enteredOtherFollowUp = resolve; });
  const otherHeldReply = new Promise(resolve => { releaseOtherFollowUp = resolve; });
  t.after(async () => {
    activeChunkGate?.release();
    releaseFollowUp();
    releaseOtherFollowUp();
    await host.shutdown();
    await fs.rm(rootDir, { recursive: true, force: true });
  });
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test",
    admission: { admittedBy: "fixture", roleId: "test-readonly", evidence: "fixture only" },
    readOnlyRole: { admittedBy: "fixture", roleId: "test-readonly", evidence: "fixture only" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true,
      confinementVerified: true, runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async ({ childId, onOutputChunk, onProgress }) => {
      streams.set(childId, onOutputChunk);
      progressEvents.set(childId, onProgress);
      return { sessionId: `session-${childId}`, connectionId: `connection-${childId}`,
        jobId: "job-1", provider: "test-agent", model: "test-model" };
    },
    sendMessage: async (request) => {
      await beforeReply?.(request);
      if (request.text === "hold other follow-up") {
        enteredOtherFollowUp(request);
        await otherHeldReply;
        return { messages: [{ messageId: "other-reply", actor: "agent", text: "other result" }],
          turnComplete: true, sessionClosed: false, nextJobId: "job-other" };
      }
      if (request.text === "hold follow-up") {
        enteredFollowUp(request);
        await heldReply;
        return { messages: [{ messageId: "reply-2", actor: "agent", text: "new visible output" }],
          turnComplete: true, sessionClosed: false, nextJobId: "job-3" };
      }
      await streams.get(request.childId)(replyText ?? "OLD_SECRET", request.jobId);
      return { messages: [{ messageId: "reply-1", actor: "agent", text: replyText ?? "OLD_SECRET" }],
        turnComplete: true, sessionClosed: false, nextJobId: "job-2" };
    },
    cancel: async (request) => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const base = { conversationId: "parent", agentKind: "test-agent", targetMode: "read-only",
    agentConfig, acknowledgedDirectBranch: false };
  async function send(params) {
    const request = { ...base, ...params };
    const committed = await host.commitOwnerDirectSend(request);
    assert.equal(committed.ok, true, committed.error);
    return host.send({ ...request, ownerDirectToken: committed.json.ownerDirectToken });
  }
  const initial = await send({ message: initialMessage, ...(initialLabel ? { label: initialLabel } : {}) });
  assert.equal(initial.ok, true, initial.error);
  const selection = { conversationId: "parent", agentKinds: ["test-agent"], agentConfigs: [agentConfig] };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await host.grantCommit({ ...selection, threadId: "parent", turnId: "turn-1",
    intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const childId = initial.json.childId;
  const source = { conversationId: "parent", sourceThreadId: "parent", sourceTurnId: "turn-1",
    sourceHostId: "local", sourceCallId: "observe-call", childId, mode: "observe" };
  return { host, store: fixtureStore, rootDir, childId, source, send, initial,
    setBeforeSnapshot(hook) { beforeSnapshot = hook; },
    setBeforeReply(hook) { beforeReply = hook; }, followUpEntered, releaseFollowUp, otherFollowUpEntered,
    releaseOtherFollowUp, holdNextChunk, faultArtifacts: (code) => { artifactFault = code; },
    output: streams.get(childId), progress: progressEvents.get(childId) };
}

test("complete reads bind an accepted follow-up to its exact intent", async t => {
  const f = await fixture(t);
  const params = { ...f.source, mode: "read", complete: true };

  // Model an acknowledged follow-up before its prompt reaches the child journal.
  // Use the real ledger and store so the child projection still has the prior reply.
  const ledger = createChildTransferLedger({ rootDir: f.rootDir });
  const intentId = randomUUID();
  const parentTaskId = f.source.conversationId;
  const text = "Run the next step.";
  const digest = createHash("sha256").update(text).digest("hex");
  const intent = await ledger.reserveSendIntent({ parentTaskId, intentId, childId: f.childId,
    requestDigest: digest, fieldDigests: { message: digest } });
  const { promptMessageId: messageId } = intent;
  const receipt = { ok: true, json: { accepted: true, childId: f.childId, intentId, messageId } };
  await ledger.updateSendIntent(parentTaskId, intentId, { receipt });

  const previous = await f.host.codexRead(params);
  assert.equal(previous.ok, true);
  assert.equal(previous.json.completeResult.complete, true);
  const previousPromptId = previous.json.completeResult.identity.promptId;
  assert.ok(messageId !== previousPromptId, "the follow-up has a distinct prompt identity");
  assert.ok(previous.json.child.durableOutput?.promptMessageId === previousPromptId,
    "the prior turn's durable output is present in an unselected read");

  const absentSelectors = await f.host.codexRead({ ...params, intentId: null, promptMessageId: null });
  assert.equal(absentSelectors.ok, true);
  assert.ok(absentSelectors.json.completeResult.identity.promptId === previousPromptId,
    "null selectors behave like omitted selectors");
  assert.deepEqual(absentSelectors.json.child.response, previous.json.child.response);
  assert.deepEqual(absentSelectors.json.child.durableOutput, previous.json.child.durableOutput);

  const receiptRead = await f.host.codexRead({ ...params, childId: undefined, intentId, complete: undefined });
  assert.ok(receiptRead.ok && receiptRead.json.intent.receipt.json.messageId === messageId,
    "an intent-only read returns the saved receipt");

  const explicit = await f.host.codexRead({ ...params, intentId: null, promptMessageId: messageId });
  assert.ok(explicit.ok && explicit.json.completeResult.identity.promptId === messageId,
    "the explicit prompt read selects the follow-up without an intent selector");
  assert.equal(explicit.json.completeResult.complete, false);
  assert.equal(Object.hasOwn(explicit.json.child, "durableOutput"), false);

  const pending = await f.host.codexRead({ ...params, intentId, promptMessageId: null });
  assert.ok(pending.ok && pending.json.completeResult.identity.promptId === messageId,
    "the intent read must select the receipt's prompt");
  assert.equal(pending.json.completeResult.complete, false);
  assert.equal(pending.json.completeResult.reason, "missing-prompt-history");
  assert.ok(pending.json.child.response.promptMessageId === messageId, "the compact read names the same prompt");
  assert.equal(pending.json.child.response.complete, false);
  assert.equal(Object.hasOwn(pending.json.child, "durableOutput"), false,
    "the exact read omits the snapshot's prior output metadata");
  assert.equal(pending.json.child.messages.some(message => message.actor === "agent"), false);
  assert.ok(pending.json.report.includes("reply is incomplete"), "the summary describes the selected prompt");

  const conflict = await f.host.codexRead({ ...params, intentId, promptMessageId: previousPromptId });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "intent-prompt-mismatch");
  const missing = await f.host.codexRead({ ...params, intentId: randomUUID() });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "intent-not-found");
  const other = await f.send({ message: "Start a different child." });
  assert.equal(other.ok, true);
  const wrongChild = await f.host.codexRead({ ...params, childId: other.json.childId, intentId });
  assert.equal(wrongChild.ok, false);
  assert.equal(wrongChild.code, "intent-child-mismatch");

  const jobId = randomUUID();
  const answer = "The next step is complete.";
  const sha256 = createHash("sha256").update(answer).digest("hex");
  await f.store.appendMessage({ childId: f.childId, messageId, actor: "codex", text });
  await f.store.appendEvidence({ childId: f.childId, kind: "chunk", promptMessageId: messageId,
    jobId, fragments: [{ ordinal: 0, text: answer, sha256 }] });
  await f.store.appendEvidence({ childId: f.childId, kind: "turn-final", promptMessageId: messageId,
    jobId, complete: true, sha256, bytes: Buffer.byteLength(answer), fragments: 1, finalMessageId: randomUUID() });
  const completed = await f.host.codexRead({ ...params, intentId, promptMessageId: messageId });
  assert.ok(completed.ok && completed.json.completeResult.identity.promptId === messageId,
    "matching selectors still read the same prompt after completion");
  assert.equal(completed.json.completeResult.complete, true);
  assert.ok(completed.json.completeResult.text === answer, "the completed result contains the follow-up reply");
});

test("group observation wakes for the first completed child and releases other waiters", async t => {
  const f = await fixture(t);
  const second = await f.send({ message: "second session" });
  assert.equal(second.ok, true, second.error);
  const firstPending = f.send({ childId: f.childId, message: "hold follow-up" });
  const secondPending = f.send({ childId: second.json.childId, message: "hold other follow-up" });
  await Promise.all([f.followUpEntered, f.otherFollowUpEntered]);

  const groupParams = { ...f.source, childId: undefined, childIds: [f.childId, second.json.childId],
    sourceCallId: "group-wait", untilReady: true, waitSeconds: 5 };
  const waiting = f.host.codexRead(groupParams);
  let finishedEarly = false;
  waiting.then(() => { finishedEarly = true; });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(finishedEarly, false, "working children must not wake the group");
  f.releaseOtherFollowUp();
  assert.equal((await secondPending).ok, true);
  const result = await waiting;
  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.wakeReason, "ready");
  assert.equal(result.json.display.title, "1 session ready to inspect");
  assert.deepEqual(result.json.observations.map(row => [row.childId, row.ready]), [[second.json.childId, true]]);
  assert.equal(result.json.observations[0].nextAction, "read-final-evidence");
  assert.equal(JSON.stringify(result.json).includes("other result"), false, "the notification is not a full reply");

  // The remaining child can immediately be observed again; no abandoned
  // per-child wait holds its slot after the group returns.
  const remaining = f.host.codexRead({ ...groupParams, sourceCallId: "remaining-wait", childIds: [f.childId] });
  f.releaseFollowUp();
  assert.equal((await firstPending).ok, true);
  const last = await remaining;
  assert.equal(last.ok, true, last.error);
  assert.deepEqual(last.json.observations.map(row => [row.childId, row.ready]), [[f.childId, true]]);
});

test('a marked slow model uses a longer event-driven wait without delaying completion', async t => {
  const f = await fixture(t);
  const pending = f.send({ childId: f.childId, message: 'hold follow-up' });
  await f.followUpEntered;
  const before = await f.host.codexRead(f.source);
  assert.equal(before.json.observation.recommendedWaitSeconds, 600);
  assert.equal(f.host.setModelWaitPreference({ kind: 'test-agent', modelId: 'test-model', slow: true }).ok, true);
  const marked = await f.host.codexRead(f.source);
  assert.equal(marked.json.observation.recommendedWaitSeconds, 1800);
  const waiting = f.host.codexRead({ ...f.source, childId: undefined, childIds: [f.childId],
    sourceCallId: 'slow-group', untilReady: true });
  await new Promise(resolve => setTimeout(resolve, 30));
  f.releaseFollowUp();
  assert.equal((await pending).ok, true);
  const ready = await waiting;
  assert.equal(ready.ok, true, ready.error);
  assert.equal(ready.json.waitWindowSeconds, 1800);
  assert.equal(ready.json.observations[0].ready, true);
  assert.ok(ready.json.waitedMs < 2000, 'completion wakes the long wait immediately');
  assert.equal(f.host.setModelWaitPreference({ kind: 'test-agent', modelId: 'test-model', slow: false }).ok, true);
});

test('a single slow-model wait chooses its window when the caller omits it', async t => {
  const f = await fixture(t);
  const pending = f.send({ childId: f.childId, message: 'hold follow-up' });
  await f.followUpEntered;
  assert.equal(f.host.setModelWaitPreference({ kind: 'test-agent', modelId: 'test-model', slow: true }).ok, true);
  const snapshot = await f.host.codexRead(f.source);
  const immediate = await f.host.codexRead({ ...f.source, cursor: snapshot.json.observation.cursor });
  assert.equal(immediate.json.observation.wakeReason, 'unchanged', 'cursor alone is an immediate snapshot');
  const waiting = f.host.codexRead({ ...f.source, untilReady: true });
  await new Promise(resolve => setTimeout(resolve, 30));
  f.releaseFollowUp();
  assert.equal((await pending).ok, true);
  const result = await waiting;
  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.observation.waitWindowSeconds, 1800);
  assert.equal(result.json.observation.ready, true);
});

test("group observation validates its members and never claims an unfinished child is ready", async t => {
  const f = await fixture(t);
  const pending = f.send({ childId: f.childId, message: "hold follow-up" });
  await f.followUpEntered;
  const base = { ...f.source, childId: undefined, mode: "observe", untilReady: true, waitSeconds: 5 };
  for (const childIds of [[], [f.childId, f.childId], Array(9).fill("bad"), ["invalid child"]]) {
    const result = await f.host.codexRead({ ...base, childIds });
    assert.equal(result.ok, false);
  }
  for (const extra of [{ intentId: "other-intent" }, { includeHistory: true }, { cursor: "bad" },
    { childId: f.childId }, { untilReady: false }]) {
    assert.equal((await f.host.codexRead({ ...base, childIds: [f.childId], ...extra })).ok, false);
  }
  const store = createChildTaskStore({ rootDir: f.rootDir });
  const foreign = await store.create({ parentTaskId: "other-parent", agentKind: "test-agent", targetMode: "read-only",
    target: "/workspace", actor: "user", text: "foreign task" });
  assert.equal((await f.host.codexRead({ ...base, childIds: [f.childId, foreign.childId] })).ok, false,
    "a group cannot inspect children belonging to a different task");
  const timeout = await f.host.codexRead({ ...base, childIds: [f.childId], sourceCallId: "group-timeout" });
  assert.equal(timeout.ok, true, timeout.error);
  assert.equal(timeout.json.wakeReason, "timeout");
  assert.deepEqual(timeout.json.observations, []);
  const afterTimeout = f.host.codexRead({ ...base, childIds: [f.childId], sourceCallId: "group-after-timeout" });
  f.releaseFollowUp();
  assert.equal((await pending).ok, true);
  const ready = await afterTimeout;
  assert.equal(ready.ok, true, ready.error);
  assert.equal(ready.json.observations[0].ready, true);
});

test("observations do not advance their cursor before output is durable", async t => {
  const f = await fixture(t);
  const followUp = f.send({ childId: f.childId, message: "hold follow-up" });
  await f.followUpEntered;
  const baseline = await f.host.codexRead(f.source);
  assert.equal(baseline.ok, true, baseline.error);
  const gate = f.holdNextChunk();
  const output = f.output("new visible output", "job-2");
  await gate.entered;
  const before = await f.host.codexRead({ ...f.source, cursor: baseline.json.observation.cursor });
  assert.equal(before.ok, true, before.error);
  assert.equal(before.json.observation.output.bytes, 0);
  assert.equal(before.json.observation.output.delta.text, "");
  assert.equal(before.json.observation.changed, false);
  assert.equal(before.json.observation.wakeReason, "unchanged");
  const wait = f.host.codexRead({ ...f.source, cursor: before.json.observation.cursor, waitSeconds: 5 });
  gate.release();
  await output;
  const after = await wait;
  assert.equal(after.ok, true, after.error);
  assert.equal(after.json.observation.output.bytes, Buffer.byteLength("new visible output"));
  assert.equal(after.json.observation.output.delta.text, "new visible output");
  assert.equal(after.json.observation.changed, true);
  assert.equal(after.json.observation.wakeReason, "change");
  f.releaseFollowUp();
  await followUp;
});

test("cancelled startup is not a pending prompt and idle cancellation preserves a completed turn", async t => {
  const f = await fixture(t);
  const store = createChildTaskStore({ rootDir: f.rootDir });
  const pending = await store.create({ parentTaskId: 'parent', agentKind: 'test-agent', targetMode: 'read-only',
    target: '/workspace', actor: 'user', text: 'startup was cancelled' });
  await store.setStatus({ childId: pending.childId, status: 'cancelled' });
  const startup = await f.host.codexRead({ ...f.source, childId: pending.childId });
  assert.equal(startup.ok, true, startup.error);
  assert.equal(startup.json.observation.promptState, 'cancelled');
  assert.equal(startup.json.observation.ready, true);
  const cancelled = await f.host.cancel({ conversationId: 'parent', childId: f.childId });
  assert.equal(cancelled.ok, true, cancelled.error);
  const idle = await f.host.codexRead(f.source);
  assert.equal(idle.ok, true, idle.error);
  assert.equal(idle.json.observation.promptState, 'complete');
});

test("an actively cancelled prompt is observed as cancelled", async t => {
  const f = await fixture(t);
  const store = createChildTaskStore({ rootDir: f.rootDir });
  const child = await store.create({ parentTaskId: 'parent', agentKind: 'test-agent', targetMode: 'read-only',
    target: '/workspace', actor: 'user', text: 'cancelled while working' });
  await store.appendEvidence({ childId: child.childId, kind: 'turn-failure', promptMessageId: child.messageId,
    jobId: null, diagnostic: { outcome: 'CANCELLED', completeness: 'COMPLETE', reason: 'CANCELLED_BY_PARENT',
      sessionClosed: true, cleanupComplete: true, detail: '' } });
  await store.setStatus({ childId: child.childId, status: 'cancelled' });
  const result = await f.host.codexRead({ ...f.source, childId: child.childId });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.observation.promptState, 'cancelled');
});

test("activity list separates a retained idle session from in-flight work and exposes only message timestamps", async t => {
  const f = await fixture(t);
  const listed = async () => (await f.host.list({ conversationId: 'parent' })).json.children[0];
  const idle = await listed();
  assert.equal(idle.activityState, 'idle');
  assert.ok(Number.isFinite(Date.parse(idle.activityObservedAt)));
  assert.equal(idle.messageTiming.lastMessageActor, 'agent');
  assert.ok(Number.isFinite(Date.parse(idle.createdAt)));
  assert.ok(Number.isFinite(Date.parse(idle.messageTiming.lastPromptAt)));
  assert.ok(Number.isFinite(Date.parse(idle.messageTiming.lastReplyAt)));
  assert.doesNotMatch(JSON.stringify(idle), /OLD_SECRET/);
  const followUp = f.send({ childId: f.childId, message: 'hold follow-up' });
  await f.followUpEntered;
  await f.progress({ kind: 'tool-call', title: 'Sub-step finished', status: 'completed', observedAt: new Date().toISOString() });
  const working = await listed();
  assert.equal(working.activityState, 'working', 'a completed tool does not complete its prompt');
  assert.ok(Date.parse(working.activityObservedAt) >= Date.parse(idle.activityObservedAt));
  assert.equal(working.messageTiming.lastMessageActor, 'user');
  f.releaseFollowUp();
  assert.equal((await followUp).ok, true);
  assert.equal((await listed()).activityState, 'idle');
  await f.host.cancel({ conversationId: 'parent', childId: f.childId });
  assert.equal((await listed()).activityState, 'closed');
});

test('a session left running by an earlier host is not reported as currently progressing', async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-observe-orphan-'));
  const store = createChildTaskStore({ rootDir });
  const created = await store.create({ parentTaskId: 'parent', agentKind: 'test-agent',
    targetMode: 'read-only', target: '/workspace', actor: 'codex', text: 'prior work' });
  await store.setStatus({ childId: created.childId, status: 'running' });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  const listed = (await host.list({ conversationId: 'parent' })).json.children[0];
  assert.equal(listed.activityState, 'unavailable');
  assert.equal(listed.phase, 'unknown');
  assert.equal(listed.phaseEvidence, 'reconciliation-required');
});

test("observation titles use the initial purpose and suppress raw council briefs", async (t) => {
  const brief = "---\nrole: investigator\n---\n# Investigator\nRole guidance";
  const named = await fixture(t, { initialMessage: brief, initialLabel: "[investigator] Audit proxy" });
  const initial = await named.host.codexRead(named.source);
  assert.equal(initial.json.observation.actionTitle, "Audit proxy");
  const unnamed = await fixture(t, { initialMessage: brief });
  const noTitle = await unnamed.host.codexRead(unnamed.source);
  assert.equal(noTitle.json.observation.actionTitle, null);
  const emoji = await fixture(t, { initialMessage: brief,
    initialLabel: "[investigator] " + "a".repeat(118) + "😀 more" });
  const bounded = await emoji.host.codexRead(emoji.source);
  assert.equal(bounded.json.observation.actionTitle, "a".repeat(118) + "…");
  const ordinary = await unnamed.send({ childId: unnamed.childId,
    message: "---\n## Review actual task\n---\nDetails" });
  assert.equal(ordinary.ok, true, ordinary.error);
  const followUp = await unnamed.host.codexRead(unnamed.source);
  assert.equal(followUp.json.observation.actionTitle, "Review actual task");
  const tagged = await unnamed.send({ childId: unnamed.childId,
    message: '[role:investigator]\nCheck the current changes' });
  assert.equal(tagged.ok, true, tagged.error);
  const taggedObservation = await unnamed.host.codexRead(unnamed.source);
  assert.equal(taggedObservation.json.observation.actionTitle, 'Check the current changes');

  const taggedBrief = await unnamed.send({ childId: unnamed.childId,
    message: '[role:investigator]\n' + brief });
  assert.equal(taggedBrief.ok, true, taggedBrief.error);
  const briefObservation = await unnamed.host.codexRead(unnamed.source);
  assert.equal(briefObservation.json.observation.actionTitle, null, 'tagged council briefs stay hidden');


});

test("ACP observation is compact, grant-bound, and isolates the current prompt", async (t) => {
  const f = await fixture(t);
  const first = await f.host.codexRead(f.source);
  assert.equal(first.ok, true, first.error);
  assert.equal(first.json.observation.promptState, "complete");
  assert.equal(first.json.observation.phase, "complete");
  assert.equal(first.json.observation.phaseScope, "prompt");
  assert.ok(Number.isFinite(first.json.observation.elapsedMs));
  assert.equal(first.json.observation.output.delta, null,
    "a finished prompt has no live output for a delta to carry");
  assert.equal(first.json.observation.output.originVerified, false);
  assert.equal(first.json.observation.actionTitle, "initial prompt");
  assert.doesNotMatch(JSON.stringify(first), /OLD_SECRET/);
  const alreadyComplete = await f.host.codexRead({ ...f.source, sourceCallId: "complete-wait",
    cursor: first.json.observation.cursor, waitSeconds: 5 });
  assert.equal(alreadyComplete.ok, true, alreadyComplete.error);
  assert.equal(alreadyComplete.json.observation.wakeReason, "terminal");
  assert.equal(alreadyComplete.json.observation.changed, false);
  assert.equal((await f.host.codexRead({ ...f.source, sourceTurnId: "ungranted" })).ok, false);
  assert.equal((await f.host.codexRead({ ...f.source, includeHistory: true })).ok, false);
  assert.equal((await f.host.codexRead({ ...f.source, tailChars: 2001 })).ok, false);

  const followUp = f.send({ childId: f.childId, message: "hold follow-up" });
  const request = await f.followUpEntered;
  const current = await f.host.codexRead({ ...f.source, sourceCallId: "current" });
  assert.equal(current.ok, true, current.error);
  assert.equal(current.json.observation.promptState, "active");
  assert.notEqual(current.json.observation.providerAcceptance, "observed");
  assert.equal(current.json.observation.taskListEvidence.state, "unconfirmed");
  assert.ok(Number.isFinite(Date.parse(current.json.observation.taskListEvidence.observedAt)));
  await f.store.recordActivity({ childId: f.childId,
    messageId: current.json.observation.promptMessageId, stage: "response-observed" });
  const accepted = await f.host.codexRead({ ...f.source, sourceCallId: "accepted" });
  assert.equal(accepted.json.observation.taskListEvidence.state, "confirmed-active");
  assert.ok(Number.isFinite(current.json.observation.elapsedMs));
  assert.equal(current.json.observation.output.bytes, 0);
  assert.equal(current.json.observation.output.delta.text, "",
    "a live prompt that has produced nothing yet carries an empty delta");
  assert.equal(current.json.observation.actionTitle, "hold follow-up");
  assert.notEqual(current.json.observation.cursor, first.json.observation.cursor);
  assert.doesNotMatch(JSON.stringify(current), /OLD_SECRET/);
  const promptChanged = await f.host.codexRead({ ...f.source, sourceCallId: "prompt-changed",
    cursor: first.json.observation.cursor, waitSeconds: 5 });
  assert.equal(promptChanged.json.observation.wakeReason, "prompt-changed");
  const oldCursorFields = JSON.parse(Buffer.from(current.json.observation.cursor.slice(8), "base64url"));
  oldCursorFields[0] = oldCursorFields[0] === "0".repeat(16) ? "f".repeat(16) : "0".repeat(16);
  const oldBootCursor = "acpobs1." + Buffer.from(JSON.stringify(oldCursorFields)).toString("base64url");
  const reset = await f.host.codexRead({ ...f.source, sourceCallId: "boot-reset",
    cursor: oldBootCursor, waitSeconds: 5 });
  assert.equal(reset.json.observation.wakeReason, "cursor-reset");

  const otherChildCursor = await f.host.codexRead({ ...f.source, sourceCallId: "wrong-cursor",
    cursor: current.json.observation.cursor.replace(/^acpobs1\./, "acpobs2.") });
  assert.equal(otherChildCursor.ok, false);
  assert.equal((await f.host.codexRead({ ...f.source, sourceCallId: "invalid-wait",
    waitSeconds: 5 })).ok, false);
  f.releaseFollowUp();
  assert.equal((await followUp).ok, true);
  assert.equal(request.jobId, "job-2");
});

test("ACP observation waits for durable host-sink activity and carries only the live prompt's bounded output", async (t) => {
  const f = await fixture(t);
  const followUp = f.send({ childId: f.childId, message: "hold follow-up" });
  const request = await f.followUpEntered;
  const before = await f.host.codexRead({ ...f.source, sourceCallId: "before" });
  assert.equal(before.ok, true, before.error);
  const waiting = f.host.codexRead({ ...f.source, sourceCallId: "wait", cursor: before.json.observation.cursor,
    waitSeconds: 5 });
  await f.output("new visible output", request.jobId);
  const changed = await waiting;
  assert.equal(changed.ok, true, changed.error);
  assert.equal(changed.json.observation.wakeReason, "change");
  assert.equal(changed.json.observation.changed, true);
  assert.equal(changed.json.observation.output.bytes, Buffer.byteLength("new visible output"));
  assert.equal(changed.json.observation.output.originVerified, false);
  // The observation carries the live prompt's output as a bounded delta. The
  // finished prompt's output is not in that window and never reaches Main.
  assert.equal(changed.json.observation.output.delta.text, "new visible output");
  assert.equal(changed.json.observation.output.delta.bytes, Buffer.byteLength("new visible output"));
  assert.equal(changed.json.observation.output.delta.ordinal, 1);
  assert.equal(changed.json.observation.output.delta.truncated, false);
  assert.doesNotMatch(JSON.stringify(changed), /OLD_SECRET/);
  assert.equal((await f.host.codexRead({ ...f.source, sourceCallId: "foreign-cursor",
    cursor: before.json.observation.cursor, conversationId: "other-task" })).ok, false);
  f.releaseFollowUp();
  assert.equal((await followUp).ok, true);
});

test("repeated and late session progress wakes observers without claiming prompt origin", async (t) => {
  const f = await fixture(t);
  const followUp = f.send({ childId: f.childId, message: "hold follow-up" });
  await f.followUpEntered;
  const progress = { kind: "tool-call", title: "Agent tool call", status: "in_progress",
    observedAt: new Date(Date.now() + 1000).toISOString() };
  const initial = await f.host.codexRead({ ...f.source, sourceCallId: "progress-initial" });
  const firstWait = f.host.codexRead({ ...f.source, sourceCallId: "progress-first",
    cursor: initial.json.observation.cursor, waitSeconds: 5 });
  f.progress(progress);
  const first = await firstWait;
  assert.equal(first.ok, true, first.error);
  assert.equal(first.json.observation.wakeReason, "change",
    JSON.stringify({ observation: first.json.observation,
      persisted: (await f.host.read({ conversationId: "parent", childId: f.childId })).json.child.progress }));
  assert.equal(first.json.observation.progress.kind, "tool-call");
  assert.equal(first.json.observation.progress.scope, "session-unattributed");
  assert.equal(first.json.observation.progress.originVerified, false);
  const secondWait = f.host.codexRead({ ...f.source, sourceCallId: "progress-second",
    cursor: first.json.observation.cursor, waitSeconds: 5 });
  f.progress(progress);
  const second = await secondWait;
  assert.equal(second.ok, true, second.error);
  assert.equal(second.json.observation.wakeReason, "change");
  assert.notEqual(second.json.observation.cursor, first.json.observation.cursor);

  f.progress(progress); // Could be delayed from the completed prompt; the wire cannot tell.
  await new Promise((resolve) => setTimeout(resolve, 600));
  const afterLateEvent = await f.host.codexRead({ ...f.source, sourceCallId: "progress-late",
    cursor: second.json.observation.cursor });
  assert.equal(afterLateEvent.json.observation.wakeReason, "change");
  assert.equal(afterLateEvent.json.observation.progress.scope, "session-unattributed");
  assert.equal(afterLateEvent.json.observation.progress.originVerified, false);
  f.progress({ kind: "extension-rejected", title: "Rejected extension", status: "rejected",
    observedAt: new Date(Date.parse(progress.observedAt) + 10).toISOString() });
  await new Promise((resolve) => setTimeout(resolve, 600));
  const extension = await f.host.codexRead({ ...f.source, sourceCallId: "extension",
    cursor: afterLateEvent.json.observation.cursor });
  assert.equal(extension.json.observation.wakeReason, "change",
    JSON.stringify((await f.host.read({ conversationId: "parent", childId: f.childId })).json.child.progress));
  assert.equal(extension.json.observation.progress.kind, "extension-rejected");
  assert.equal(extension.json.observation.progress.scope, "session-unattributed");
  f.releaseFollowUp();
  assert.equal((await followUp).ok, true);
});

test("a silent current prompt yields a bounded timeout without implying failure", async (t) => {
  const f = await fixture(t);
  const followUp = f.send({ childId: f.childId, message: "hold follow-up" });
  await f.followUpEntered;
  const before = await f.host.codexRead({ ...f.source, sourceCallId: "timeout-before" });
  const timed = await f.host.codexRead({ ...f.source, sourceCallId: "timeout-wait",
    cursor: before.json.observation.cursor, waitSeconds: 5 });
  assert.equal(timed.ok, true, timed.error);
  assert.equal(timed.json.observation.wakeReason, "timeout");
  assert.equal(timed.json.observation.changed, false);
  assert.equal(timed.json.observation.promptState, "active");
  assert.ok(timed.json.observation.waitedMs >= 4900);
  f.releaseFollowUp();
  assert.equal((await followUp).ok, true);
});


test("a failed prompt wakes observation even when the session is retained", async (t) => {
  const f = await fixture(t);
  const messageId = "prompt-failure-probe";
  await f.store.appendMessage({ childId: f.childId, messageId, actor: "codex", text: "Audit status" });
  await f.store.recordActivity({ childId: f.childId, messageId, stage: "failed-unconfirmed" });
  const result = await f.host.codexRead({ ...f.source, childId: f.childId, mode: "observe", untilReady: true, waitSeconds: 5 });
  assert.equal(result.ok, true);
  assert.equal(result.json.observation.phase, "failed");
  assert.equal(result.json.observation.promptState, "failed");
  assert.equal(result.json.observation.needsAttention, true);
  assert.equal(result.json.observation.turnStatus, "failed");
  assert.equal(result.json.observation.ready, true);
  const group = await f.host.codexRead({ ...f.source, childId: undefined, childIds: [f.childId], mode: "observe", untilReady: true, waitSeconds: 5 });
  assert.equal(group.ok, true, String(group.error ?? "group observation rejected").replace(/ct_[a-z0-9_-]+/gi, "[redacted]"));
  assert.equal(group.json.observations[0].promptState, "failed");
  assert.equal(group.json.observations[0].taskListEvidence.state, "review-outcome");
  assert.equal(group.json.observations[0].needsAttention, true);
  assert.equal(group.json.observations[0].turnStatus, "failed");
  assert.equal(group.json.observations[0].ready, true);
  const listed = await f.host.codexList({ ...f.source, sessionState: "open" });
  assert.equal(listed.ok, true);
  const child = listed.json.children.find((item) => item.childId === f.childId);
  assert.equal(child.status, "running");
  assert.equal(child.turnStatus, "failed");
  assert.equal(child.needsAttention, true);
  assert.equal(listed.json.failedTurnCount, 1);
  await f.store.appendMessage({ childId: f.childId, messageId: "newer-status-probe", actor: "codex", text: "New request" });
  const next = await f.host.codexRead({ ...f.source, childId: f.childId, mode: "observe" });
  assert.equal(next.ok, true);
  assert.equal(next.json.observation.ready, false);
  assert.notEqual(next.json.observation.promptState, "failed");
});

test("one bounded message read finds older replies across journal pages and honors the requested budget", async (t) => {
  const f = await fixture(t);
  const promptId = "message-read-prompt";
  await f.store.appendMessage({ childId: f.childId, messageId: promptId, actor: "codex", text: "Review" });
  await f.store.appendMessage({ childId: f.childId, messageId: "message-read-reply", actor: "agent", text: "r".repeat(30000) });
  for (let i = 0; i < 140; i++)
    await f.store.appendMessage({ childId: f.childId, messageId: `message-read-filler-${i}`, actor: "codex", text: "Follow up" });
  await f.store.appendMessage({ childId: f.childId, messageId: "message-read-followup", actor: "codex", text: "Follow up" });
  const params = { ...f.source, childId: f.childId, mode: "read", historyView: "messages", historyLimit: 1, messageActor: "agent" };
  const full = await f.host.codexRead({ ...params, maxReplyBytes: 48000 });
  assert.equal(full.ok, true);
  assert.equal(full.json.history.view, "messages");
  assert.ok(full.json.history.scannedFrames > 128);
  assert.equal(full.json.history.messages.length, 1);
  assert.equal(full.json.history.messages[0].text.length, 30000);
  assert.equal(full.json.history.truncated, false);
  const bounded = await f.host.codexRead({ ...params, maxReplyBytes: 4096 });
  assert.equal(bounded.ok, true);
  assert.equal(bounded.json.history.messages.length, 1);
  assert.equal(bounded.json.history.messages[0].truncated, true);
  assert.ok(bounded.json.history.messages[0].text.length < 30000);
});

test("a waiting group wakes when a retained session's prompt fails", async (t) => {
  const f = await fixture(t);
  const messageId = "wake-failure-probe";
  await f.store.appendMessage({ childId: f.childId, messageId, actor: "codex", text: "Review" });
  const waiting = f.host.codexRead({ ...f.source, childId: undefined, childIds: [f.childId], mode: "observe", untilReady: true, waitSeconds: 5 });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await f.store.recordActivity({ childId: f.childId, messageId, stage: "failed-unconfirmed" });
  f.progress({ kind: "status", title: "Changed", status: "observed", observedAt: new Date().toISOString() });
  const result = await waiting;
  assert.equal(result.ok, true);
  assert.equal(result.json.wakeReason, "ready");
  assert.equal(result.json.observations[0].promptState, "failed");
});

test("a requested reply budget can deliver a larger complete result in one read", async (t) => {
  const f = await fixture(t, { replyText: "r".repeat(30000) });
  const params = { ...f.source, childId: f.childId, mode: "read", complete: true };
  const regular = await f.host.codexRead(params);
  assert.equal(regular.ok, true);
  assert.equal(regular.json.completeResult.requiresArtifactRead, true);
  const expanded = await f.host.codexRead({ ...params, maxReplyBytes: 48000 });
  assert.equal(expanded.ok, true);
  assert.equal(expanded.json.completeResult.inlineDelivered, true);
  assert.equal(expanded.json.completeResult.text.length, 30000);
});

test("an artifact read can request its full bounded payload in one call", async (t) => {
  const f = await fixture(t);
  const artifact = await f.store.putArtifact({ childId: f.childId, content: "a".repeat(30000) });
  const result = await f.host.codexRead({ ...f.source, childId: f.childId, mode: "read",
    artifactSha256: artifact.sha256, artifactBytes: artifact.bytes, maxReplyBytes: 48000 });
  assert.equal(result.ok, true);
  assert.equal(result.json.artifact.text.length, 30000);
  assert.equal(result.json.artifact.nextOffset, null);
  const unicode = await f.store.putArtifact({ childId: f.childId, content: "🙂".repeat(3000) });
  const page = await f.host.codexRead({ ...f.source, childId: f.childId, mode: "read",
    artifactSha256: unicode.sha256, artifactBytes: unicode.bytes, maxReplyBytes: 4096 });
  assert.equal(page.ok, true);
  assert.ok(page.json.artifact.nextOffset > 0);
  assert.equal(page.json.artifact.text.length % 2, 0);
  assert.equal(page.json.artifact.nextOffset, page.json.artifact.text.length);
});

test("ready observations carry prompt-bound final size, identity, completion and verdict", async (t) => {
  const reply = "durable final reply";
  const f = await fixture(t, { replyText: reply });
  const observed = await f.host.codexRead({ ...f.source, sourceCallId: "metadata-initial" });
  assert.equal(observed.ok, true, observed.error);
  const observation = observed.json.observation;
  const expectedSha256 = createHash("sha256").update(reply).digest("hex");
  assert.equal(observation.promptState, "complete");
  assert.deepEqual(observation.promptIdentity,
    { promptMessageId: observation.promptMessageId, jobId: "job-1" });
  assert.deepEqual(observation.finalSize,
    { bytes: Buffer.byteLength(reply), sha256: expectedSha256 });
  assert.equal(observation.completion.complete, true);
  assert.equal(observation.completion.state, "complete");
  assert.equal(observation.completion.finalObserved, true);
  assert.equal(observation.completion.partial, false);
  assert.equal(observation.completion.invalidated, false);
  assert.match(observation.completion.finalMessageId, /^m_/);
  assert.equal(typeof observation.completion.completedAt, "string");
  assert.ok(Number.isFinite(Date.parse(observation.completion.completedAt)));
  assert.equal(observation.verdict.applicable, true);
  assert.equal(observation.verdict.bound, true);
  assert.equal(observation.verdict.promptMessageId, observation.promptMessageId);
  assert.equal(observation.verdict.jobId, "job-1");
  assert.equal(observation.verdict.stable, false);
  assert.equal(observation.verdict.stale, false);
  assert.equal(observation.verdict.responseBound, false);
  assert.equal(observation.verdict.status, "unverifiable");
  assert.equal(observation.verdict.reason, "transport-response-missing");

  // The exact complete read reports the same prompt identity and final bytes.
  const complete = await f.host.codexRead({ ...f.source, sourceCallId: "metadata-read",
    mode: "read", complete: true });
  assert.equal(complete.ok, true, complete.error);
  assert.equal(complete.json.completeResult.identity.promptId, observation.promptIdentity.promptMessageId);
  assert.equal(complete.json.completeResult.identity.jobId, observation.promptIdentity.jobId);
  assert.equal(complete.json.completeResult.complete, true);
  assert.equal(complete.json.completeResult.sha256, observation.finalSize.sha256);
  assert.equal(complete.json.completeResult.bytes, observation.finalSize.bytes);
  // An inline reply stays inline: no host path is disclosed when none is needed.
  assert.equal(complete.json.completeResult.inlineDelivered, true);
  assert.equal(complete.json.completeResult.requiresArtifactRead, false);
  assert.equal(Object.hasOwn(complete.json.completeResult, "export"), false);
  assert.equal(Object.hasOwn(complete.json.completeResult.artifact, "path"), false);

  // A wait that observes the same terminal prompt reports the same metadata.
  const waited = await f.host.codexRead({ ...f.source, sourceCallId: "metadata-wait",
    cursor: observation.cursor, waitSeconds: 5 });
  assert.equal(waited.ok, true, waited.error);
  assert.equal(waited.json.observation.finalSize.sha256, expectedSha256);
  assert.equal(waited.json.observation.verdict.bound, true);
});

test("group ready rows carry each child's prompt identity, final size and verdict", async (t) => {
  const reply = "group final reply";
  const f = await fixture(t, { replyText: reply });
  const second = await f.send({ message: "second session" });
  assert.equal(second.ok, true, second.error);
  const group = await f.host.codexRead({ ...f.source, childId: undefined,
    childIds: [f.childId, second.json.childId], mode: "observe", untilReady: true, waitSeconds: 5 });
  assert.equal(group.ok, true, group.error);
  assert.equal(group.json.wakeReason, "ready");
  assert.equal(group.json.observations.length, 2);
  const expectedSha256 = createHash("sha256").update(reply).digest("hex");
  for (const row of group.json.observations) {
    assert.equal(row.ready, true);
    assert.equal(row.completion.complete, true);
    assert.equal(row.completion.state, "complete");
    assert.equal(row.finalSize.bytes, Buffer.byteLength(reply));
    assert.equal(row.finalSize.sha256, expectedSha256);
    assert.ok(row.promptIdentity.promptMessageId);
    assert.equal(row.promptIdentity.jobId, "job-1");
    assert.equal(row.verdict.applicable, true);
    assert.equal(row.verdict.bound, true);
    assert.equal(row.verdict.promptMessageId, row.promptIdentity.promptMessageId);
    assert.equal(row.verdict.status, "unverifiable");
  }
  assert.notEqual(group.json.observations[0].childId, group.json.observations[1].childId);
  assert.notEqual(group.json.observations[0].promptIdentity.promptMessageId,
    group.json.observations[1].promptIdentity.promptMessageId);
});

test("a complete read above the inline budget exports the exact reply once", async (t) => {
  const reply = "r".repeat(30000);
  const f = await fixture(t, { replyText: reply });
  const params = { ...f.source, sourceCallId: "export-read", mode: "read", complete: true };
  const read = await f.host.codexRead(params);
  assert.equal(read.ok, true, read.error);
  const result = read.json.completeResult;
  const expectedSha256 = createHash("sha256").update(reply).digest("hex");
  assert.equal(result.complete, true);
  assert.equal(result.requiresArtifactRead, true);
  assert.equal(result.delivery, "reference-only");
  assert.equal(result.sha256, expectedSha256);
  assert.equal(result.bytes, Buffer.byteLength(reply));
  assert.equal(result.export.schema, 1);
  assert.equal(result.export.available, true);
  assert.equal(result.export.identity.promptId, result.identity.promptId);
  assert.equal(result.export.identity.jobId, result.identity.jobId);
  assert.equal(result.export.identity.complete, true);
  assert.equal(result.export.identity.partial, false);
  assert.deepEqual(result.export.size,
    { bytes: Buffer.byteLength(reply), sha256: expectedSha256, byteUnit: "utf8-bytes" });
  const expectedPath = path.join(f.rootDir, "artifacts", f.childId, expectedSha256);
  assert.equal(result.export.artifact.sha256, expectedSha256);
  assert.equal(result.export.artifact.bytes, Buffer.byteLength(reply));
  assert.equal(result.export.artifact.byteUnit, "utf8-bytes");
  assert.equal(result.export.artifact.path, expectedPath);
  assert.equal(result.export.artifactUnavailable, null);
  assert.equal(result.artifact.path, expectedPath,
    "the existing artifact reference names the same host-chosen file");
  const bytes = await fs.readFile(expectedPath);
  assert.equal(bytes.length, Buffer.byteLength(reply));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), expectedSha256);
  assert.equal(bytes.toString("utf8"), reply);

  // Existing offset pagination remains available from the same identity.
  const page = await f.host.codexRead({ ...f.source, sourceCallId: "export-page", mode: "read",
    artifactSha256: result.artifact.sha256, artifactBytes: result.artifact.bytes, maxReplyBytes: 48000 });
  assert.equal(page.ok, true, page.error);
  assert.equal(page.json.artifact.nextOffset, null);
  assert.equal(page.json.artifact.text, reply);

  // A caller-supplied destination is ignored; the export path stays store-derived.
  const directed = await f.host.codexRead({ ...params, sourceCallId: "export-directed",
    path: "/tmp/caller-report.md", output_path: "/tmp/caller-report-2.md",
    outputPath: "/tmp/caller-report-3.md" });
  assert.equal(directed.ok, true, directed.error);
  assert.equal(directed.json.completeResult.export.artifact.path, expectedPath);
});

test("a refused artifact write degrades the export without losing the final digest", async (t) => {
  // A small reply forced above the caller's inline budget is not written during
  // the turn, so the complete read's own artifact publication is the first
  // write and can be refused by a full store.
  const reply = "q".repeat(3000);
  const f = await fixture(t, { replyText: reply });
  f.faultArtifacts("ARTIFACT_QUOTA");
  const read = await f.host.codexRead({ ...f.source, sourceCallId: "quota-read", mode: "read",
    complete: true, maxReplyBytes: 2048 });
  assert.equal(read.ok, true, read.error);
  const result = read.json.completeResult;
  const expectedSha256 = createHash("sha256").update(reply).digest("hex");
  assert.equal(result.complete, true);
  assert.equal(result.bytes, Buffer.byteLength(reply));
  assert.equal(result.sha256, expectedSha256);
  assert.equal(result.artifact, null);
  assert.equal(result.artifactUnavailable, "artifact-quota-exhausted");
  assert.equal(result.export.available, false);
  assert.equal(result.export.artifact, null);
  assert.equal(result.export.artifactUnavailable, "artifact-quota-exhausted");
  assert.deepEqual(result.export.size,
    { bytes: Buffer.byteLength(reply), sha256: expectedSha256, byteUnit: "utf8-bytes" });
});

test("group observation returns ready peers beside an authorized busy member", async t => {
  const f = await fixture(t);
  const second = await f.send({ message: "independent prompt" });
  assert.equal(second.ok, true);
  const busyChildId = second.json.childId;
  const failBusy = () => { throw Object.assign(new Error("injected snapshot contention"), { code: "STORE_BUSY" }); };
  const group = { ...f.source, childId: undefined, childIds: [f.childId, busyChildId],
    mode: "observe", untilReady: true, waitSeconds: 5 };

  // Failure before membership is established must disclose no group evidence.
  f.setBeforeSnapshot(({ childId }) => { if (childId === busyChildId) failBusy(); });
  const unresolved = await f.host.codexRead(group);
  assert.equal(unresolved.ok, false);
  assert.equal(unresolved.code, "STORE_BUSY");
  assert.equal(unresolved.json, undefined);
  assert.equal(unresolved.memberErrors, undefined);

  let busyReads = 0;
  f.setBeforeSnapshot(({ childId }) => { if (childId === busyChildId && ++busyReads === 2) failBusy(); });
  const partial = await f.host.codexRead(group);
  assert.equal(partial.ok, true);
  assert.equal(partial.json.wakeReason, "ready");
  assert.equal(partial.json.observations.length, 1);
  assert.equal(partial.json.observations[0].childId, f.childId);
  assert.equal(partial.json.observations[0].ready, true);
  assert.deepEqual(partial.json.memberErrors, [{ childId: busyChildId, code: "STORE_BUSY", retryable: true }]);

  f.setBeforeSnapshot(null);
  const next = await f.host.codexRead({ ...group, childIds: [busyChildId] });
  assert.equal(next.ok, true);
  assert.equal(next.json.observations[0].ready, true);

  const denied = await f.host.codexRead({ ...group, childIds: [f.childId, randomUUID()] });
  assert.equal(denied.ok, false);
  assert.equal(denied.json, undefined);
  assert.equal(denied.memberErrors, undefined);
});

test("group observation keeps terminal evidence racing with a busy member and deadline", async t => {
  const f = await fixture(t);
  const second = await f.send({ message: "independent prompt" });
  assert.equal(second.ok, true);
  const busyChildId = second.json.childId;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.setBeforeReply(async () => { entered.resolve(); await release.promise; });
  const pending = f.host.codexSend({ ...f.source, sourceCallId: randomUUID(), childId: f.childId,
    message: "finish at the deadline", completion: "settled" });
  const reached = await Promise.race([entered.promise.then(() => true), pending.then(() => false)]);
  assert.equal(reached, true);
  let busyReads = 0, clockOffset = 0;
  const wallClock = Date.now.bind(Date);
  const clock = t.mock.method(Date, "now", () => wallClock() + clockOffset);
  f.setBeforeSnapshot(async ({ childId }) => {
    if (childId !== busyChildId || ++busyReads !== 2) return;
    release.resolve();
    await pending;
    clockOffset = 5001;
    throw Object.assign(new Error("injected snapshot contention"), { code: "STORE_BUSY" });
  });
  try {
    const result = await f.host.codexRead({ ...f.source, childId: undefined,
      childIds: [f.childId, busyChildId], mode: "observe", untilReady: true, waitSeconds: 5 });
    assert.equal(result.ok, true);
    assert.equal(result.json.wakeReason, "ready");
    assert.equal(result.json.observations[0].childId, f.childId);
    assert.equal(result.json.memberErrors[0].childId, busyChildId);
  } finally {
    release.resolve();
    await pending;
    clock.mock.restore();
    f.setBeforeReply(null);
    f.setBeforeSnapshot(null);
  }
});

test("a later prompt wake requires reconciliation of the originally observed prompt", async t => {
  const f = await fixture(t);
  const first = await f.host.codexRead({ ...f.source, mode: "observe" });
  assert.equal(first.ok, true);
  const original = first.json.observation;
  assert.equal(original.promptState, "complete");
  assert.equal(original.sessionStatus, "running");
  assert.equal(original.promptIdentity.promptMessageId, f.initial.json.messageId);

  const second = await f.send({ childId: f.childId, message: "independent later prompt", completion: "settled" });
  assert.equal(second.ok, true);
  assert.notEqual(second.json.messageId, original.promptIdentity.promptMessageId);
  const changed = await f.host.codexRead({ ...f.source, mode: "observe", cursor: original.cursor,
    untilReady: true, waitSeconds: 5 });
  assert.equal(changed.ok, true);
  assert.equal(changed.json.observation.wakeReason, "prompt-changed");
  assert.equal(changed.json.observation.ready, false);
  assert.equal(changed.json.observation.nextAction, "reconcile-expected-prompt");
  assert.equal(changed.json.observation.promptIdentity.promptMessageId, second.json.messageId);
  const exact = await f.host.codexRead({ ...f.source, mode: "read", complete: true,
    promptMessageId: original.promptIdentity.promptMessageId });
  assert.equal(exact.ok, true);
  assert.equal(exact.json.completeResult.complete, true);
  assert.equal(exact.json.completeResult.identity.promptId, original.promptIdentity.promptMessageId);
});

test("send failures distinguish exact pre-contact refusal from missing evidence", async t => {
  const f = await fixture(t);
  const intentId = randomUUID();
  const request = { ...f.source, sourceCallId: randomUUID(), childId: undefined, intentId,
    message: "fixture message" };
  const exact = await f.host.codexSend({ ...request, targetMode: " " });
  assert.equal(exact.ok, false);
  assert.equal(exact.code, "native_argument_invalid");
  assert.equal(exact.delivery, "not-dispatched");
  assert.equal(exact.attemptIdentity.intentId, intentId);
  assert.equal(exact.attemptIdentity.callId, request.sourceCallId);

  const generic = await f.host.codexSend({ ...request, sourceCallId: randomUUID(), selectionGroupId: " " });
  assert.equal(generic.ok, false);
  assert.equal(generic.delivery, "uncertain");
  assert.match(generic.nextAction, /Reconcile the original intent/);
  const missing = await f.host.codexRead({ ...f.source, childId: undefined, intentId });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "intent-not-found");
  assert.equal(missing.delivery, undefined);
});

test("explicit settled host sends wait for fresh and idle prompt replies", async t => {
  const f = await fixture(t);
  for (const childId of [undefined, f.childId]) {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let invocations = 0;
    f.setBeforeReply(async request => {
      invocations += 1;
      entered.resolve(request.childId);
      await release.promise;
    });
    const send = f.host.codexSend({ ...f.source, sourceCallId: randomUUID(), childId,
      message: "held provider-free reply", completion: "settled" });
    try {
      const observedChildId = await Promise.race([entered.promise, send.then(() => null)]);
      assert.ok(observedChildId, "the adapter must be reached before the send returns");
      const pending = await f.host.codexRead({ ...f.source, sourceCallId: randomUUID(),
        childId: observedChildId, mode: "observe" });
      assert.equal(pending.ok, true);
      assert.equal(pending.json.observation.promptState, "active");
      assert.equal(pending.json.observation.ready, false);
      const premature = await Promise.race([send.then(() => true), new Promise(resolve => setImmediate(() => resolve(false)))]);
      assert.equal(premature, false);
      release.resolve();
      const settled = await send;
      assert.equal(settled.ok, true);
      assert.equal(settled.json.sessionStatus, "running");
      assert.equal(settled.json.promptState, "complete");
      assert.equal(settled.json.promptIdentity.promptMessageId, pending.json.observation.promptIdentity.promptMessageId);
      assert.equal(settled.json.nextAction, "read-exact-prompt");
      assert.equal(invocations, 1);
    } finally {
      release.resolve();
      await send;
      f.setBeforeReply(null);
    }
  }
});
