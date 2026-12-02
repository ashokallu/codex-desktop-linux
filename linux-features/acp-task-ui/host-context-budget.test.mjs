import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";

const size = (json) => Buffer.byteLength(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(json) }] }));
const hash = (text) => createHash("sha256").update(text).digest("hex");
async function fixture(t) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-context-budget-"));
  const modelOptions = [{ id: "model", label: "Model", effortOptions: [{ id: "high", label: "High" }] }];
  const config = { kind: "test", modelId: "model", effortId: "high",
    catalogRevision: hash(JSON.stringify(modelOptions)), runtimeRevision: "d".repeat(64) };
  let store;
  const host = createAcpChildTaskHost({ rootDir, storeFactory: (options) => {
    store = { ...createChildTaskStore(options) };
    return Object.fromEntries(Object.keys(store).map(key => [key, (...args) => store[key](...args)]));
  } });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  let count = 0;
  const state = { text: "", fail: false, sessionCalls: 0, promptCalls: 0, rejectSend: false };
  host.registerAgentAdapter({ kind: "test", label: "Test",
    admission: { admittedBy: "fixture", roleId: "readonly", evidence: "test" },
    readOnlyRole: { admittedBy: "fixture", roleId: "readonly", evidence: "test" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async ({ childId }) => {
      state.sessionCalls++;
      return { sessionId: `s-${childId}`, connectionId: `c-${childId}`,
        jobId: `job-${++count}`, provider: "test", model: "model" };
    },
    sendMessage: (request) => {
      state.promptCalls++;
      if (state.rejectSend) {
        const error = new Error("fixture adapter rejected the new prompt");
        if (state.rejectSend === "async") return Promise.reject(error);
        throw error;
      }
      const result = () => ({ messages: state.text ? [{ messageId: `reply-${++count}`, actor: "agent", text: state.text }] : [],
        turnComplete: !state.fail, sessionClosed: state.fail, cleanupComplete: state.fail, nextJobId: `job-${++count}`,
        ...(state.fail ? { terminalSummary: { outcome: "FAILED", completeness: "INCOMPLETE", reason: "REMOTE_ERROR" } } : {}) });
      if (!state.failGate) return result();
      return (async () => {
        await request.onLocalWrite({ method: "session/prompt", completed: true,
          requestId: state.promptCalls, observedAt: new Date().toISOString() });
        await state.failGate;
        return result();
      })();
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const selection = { conversationId: "parent", agentKinds: ["test"], agentConfigs: [config] };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal((await host.grantCommit({ ...selection, threadId: "parent", turnId: "turn", intentId: prepared.json.intentId })).ok, true);
  const source = (extra = {}) => ({ conversationId: "parent", sourceThreadId: "parent", sourceTurnId: "turn",
    sourceHostId: "local", sourceCallId: `call-${++count}`, ...extra });
  const send = (extra = {}) => host.codexSend(source({ agentKind: "test", message: "Investigate",
    label: "Context fixture", targetMode: "read-only", actor: "codex", ...extra }));
  const read = (childId, extra = {}) => host.codexRead(source({ childId, ...extra }));
  return { host, state, send, read, rootDir, source, store, agentKind: config.kind };
}
async function reconstruct(f, childId, ref) {
  let offset = 0, text = "";
  do {
    const page = await f.read(childId, { artifactSha256: ref.sha256, artifactBytes: ref.bytes, artifactOffset: offset });
    assert.equal(page.ok, true, page.error);
    assert.ok(size(page.json) <= 32 * 1024, size(page.json));
    assert.equal(page.json.artifact.offset, offset);
    assert.ok(page.json.child.response?.textIncluded === false || page.json.child.detailsRequired === true);
    text += page.json.artifact.text;
    const next = page.json.artifact.nextOffset;
    assert.ok(next === null || next > offset, "pagination must progress");
    offset = next;
  } while (offset !== null);
  assert.equal(Buffer.byteLength(text), ref.bytes);
  assert.equal(hash(text), ref.sha256);
  return text;
}

test("pending reads omit repeated prompt and recovery text while internal UI reads remain complete", async (t) => {
  const f = await fixture(t), prompt = "PRIVATE-PROMPT-".repeat(1800);
  const sent = await f.send({ message: prompt }); assert.equal(sent.ok, true, sent.error);
  const id = sent.json.childId;
  for (let i = 0; i < 8; i++) {
    const r = await f.read(id); assert.equal(r.ok, true, r.error);
    assert.ok(size(r.json) <= 6 * 1024, size(r.json));
    assert.doesNotMatch(JSON.stringify(r.json), /PRIVATE-PROMPT/);
    assert.equal(r.json.child.messages[0].textOmitted, true);
    assert.equal(r.json.child.response.complete, false);
    assert.equal(r.json.child.recovery.checkpoint.detailsOmitted, true);
  }
  const full = await f.host.read({ conversationId: "parent", childId: id });
  assert.equal(full.json.child.messages[0].text, prompt);
  assert.ok(full.json.child.recovery.checkpoint.latestRequest.includes("PRIVATE-PROMPT"));
});

test("short complete replies appear once in child data, without historical prompts or output preview", async (t) => {
  const f = await fixture(t); f.state.text = "A complete result.";
  const sent = await f.send(); const r = await f.read(sent.json.childId);
  assert.equal(r.ok, true, r.error);
  assert.ok(size(r.json) <= 12 * 1024);
  assert.equal(r.json.child.messages.filter(m => m.actor === "agent")[0].text, f.state.text);
  assert.equal(r.json.child.durableOutput.preview, undefined);
  assert.equal(r.json.child.objective, undefined);
  assert.equal(r.json.child.activity, undefined);
  assert.equal(r.json.child.response.complete, true);
  assert.match(r.json.report, /reply complete/); assert.equal(r.json.display.body, null);
});

test("representative council read reduces its envelope without removing the answer", async (t) => {
  const f = await fixture(t); f.state.text = "Evidence-backed finding. ".repeat(220);
  const sent = await f.send({ message: "Role brief and task constraints. ".repeat(170) });
  const full = await f.host.read({ conversationId: "parent", childId: sent.json.childId });
  const compact = await f.read(sent.json.childId);
  assert.equal(compact.ok, true, compact.error);
  assert.equal(compact.json.child.messages.find(m => m.actor === "agent").text, f.state.text);
  assert.ok(size(compact.json) < size(full.json) * 0.4);
  t.diagnostic(JSON.stringify({ fullBytes: size(full.json), compactBytes: size(compact.json), replyBytes: Buffer.byteLength(f.state.text) }));
});

test('complete reads return a verified ordinary reply in one bounded call', async (t) => {
  const f = await fixture(t);
  f.state.text = 'A complete response with Unicode 漢字. '.repeat(450);
  const sent = await f.send();
  const read = await f.read(sent.json.childId, { complete: true });
  assert.equal(read.ok, true, read.error);
  const result = read.json.completeResult;
  assert.equal(result.complete, true);
  assert.equal(result.inlineDelivered, true);
  assert.equal(result.requiresArtifactRead, false);
  assert.equal(result.delivery, 'verified-delivered');
  assert.equal(result.text, f.state.text);
  assert.equal(result.bytes, Buffer.byteLength(f.state.text));
  assert.equal(result.sha256, hash(f.state.text));
  assert.ok(size(read.json) <= 48 * 1024);
});

test('successful list, send and cancel receipts include success in the tool-facing payload', async (t) => {
  const f = await fixture(t); f.state.text = 'ready';
  const sent = await f.send();
  assert.equal(sent.ok, true);
  assert.equal(sent.json.ok, true);
  const listed = await f.host.codexList(f.source());
  assert.equal(listed.ok, true, listed.error);
  assert.equal(listed.json.ok, true);
  const cancelled = await f.host.codexCancel(f.source({ childId: sent.json.childId }));
  assert.equal(cancelled.ok, true, cancelled.error);
  assert.equal(cancelled.json.ok, true);
  assert.equal(cancelled.json.cancelled, true);
  assert.equal(cancelled.json.status, 'cancelled');
  const repeated = await f.host.codexCancel(f.source({ childId: sent.json.childId }));
  assert.equal(repeated.ok, false);
});

test('complete reads retain artifact delivery for larger or incomplete replies', async (t) => {
  const f = await fixture(t); f.state.text = 'A long answer. '.repeat(3500);
  const sent = await f.send();
  const read = await f.read(sent.json.childId, { complete: true });
  assert.equal(read.ok, true, read.error);
  const result = read.json.completeResult;
  assert.equal(result.complete, true);
  assert.equal(result.inlineDelivered, false);
  assert.equal(result.requiresArtifactRead, true);
  assert.equal(result.text, undefined);
  assert.equal(await reconstruct(f, sent.json.childId, result.artifact), f.state.text);

  const escaped = await fixture(t); escaped.state.text = '\u0001'.repeat(5000);
  const escapedSent = await escaped.send();
  const escapedRead = await escaped.read(escapedSent.json.childId, { complete: true });
  assert.equal(escapedRead.ok, true, escapedRead.error);
  assert.equal(escapedRead.json.completeResult.requiresArtifactRead, true,
    'the serialized envelope, not only raw bytes, controls inline delivery');
  assert.equal(await reconstruct(escaped, escapedSent.json.childId, escapedRead.json.completeResult.artifact), escaped.state.text);

  const failed = await fixture(t); failed.state.fail = true; failed.state.text = 'incomplete answer';
  const refusal = await failed.send();
  const partial = await failed.read(refusal.childId, { complete: true });
  assert.equal(partial.ok, true, partial.error);
  assert.equal(partial.json.completeResult.complete, false);
  assert.equal(partial.json.completeResult.verdict, false);
  assert.equal(partial.json.completeResult.inlineDelivered, false);
});

test('timing history pages contain prompt and reply metadata without conversation bodies', async (t) => {
  const f = await fixture(t); f.state.text = 'FIRST-REPLY-PRIVATE '.repeat(800);
  const sent = await f.send({ message: 'FIRST-PROMPT-PRIVATE' });
  const id = sent.json.childId;
  f.state.text = 'SECOND-REPLY-PRIVATE '.repeat(800);
  assert.equal((await f.send({ childId: id, agentKind: undefined, label: undefined,
    message: 'SECOND-PROMPT-PRIVATE' })).ok, true);
  let before, pages = 0; const entries = [];
  do {
    const page = await f.read(id, { historyView: 'timing', historyLimit: 8, ...(before ? { historyBeforeSeq: before } : {}) });
    assert.equal(page.ok, true, page.error);
    assert.equal(page.json.history.view, 'timing');
    assert.equal(page.json.history.metadataOnly, true);
    assert.equal(page.json.history.metadataIncomplete, false);
    assert.equal(page.json.history.entriesOmitted, undefined);
    assert.doesNotMatch(JSON.stringify(page.json), /(?:FIRST|SECOND)-(?:PROMPT|REPLY)-PRIVATE/);
    assert.ok(size(page.json) <= 32 * 1024);
    entries.push(...page.json.history.entries);
    const next = page.json.history.nextBeforeSeq;
    assert.ok(next === null || before === undefined || next < before);
    before = next; pages++;
    assert.ok(pages < 30, 'history cursor must make progress');
  } while (before !== null);
  const messages = entries.flatMap(entry => entry.messages ?? []);
  assert.equal(messages.filter(message => message.actor === 'codex').length, 2);
  assert.equal(messages.filter(message => message.actor === 'agent').length, 2);
  assert.ok(messages.every(message => typeof message.createdAt === 'string'));
  const stages = entries.flatMap(entry => entry.activity ?? []);
  for (const prompt of messages.filter(message => message.actor === 'codex')) {
    assert.ok(stages.some(stage => stage.messageId === prompt.messageId && stage.stage === 'recorded'));
    assert.ok(stages.some(stage => stage.messageId === prompt.messageId && stage.stage === 'complete'));
  }
  assert.equal(entries.filter(entry => entry.kind === 'turn-final' && entry.complete).length, 2);
  assert.equal((await f.read(id, { historyView: 'unknown' })).ok, false);
  assert.equal((await f.read(id, { historyView: 'timing', historyLimit: 500 })).ok, false);
});

test('a standalone last-request estimate reaches host reads without an agent context pair', async t => {
  const f = await fixture(t); f.state.text = 'reply';
  const sent = await f.send();
  assert.equal(sent.ok, true, sent.error);
  await f.store.setStatus({ childId: sent.json.childId, status: 'running', usageSpeed: {
    meanTokensPerSecond: 10, medianTokensPerSecond: 10, requestCount: 1,
    lastRequestTokens: 120, source: 'agent-artifact', observedAt: new Date().toISOString() } });
  const detail = await f.host.read({ conversationId: 'parent', childId: sent.json.childId });
  assert.equal(detail.ok, true, detail.error);
  assert.equal(detail.json.child.contextWindow.estimatedTokens, 120);
  assert.equal(detail.json.child.contextWindow.reportedTokens, null);
  assert.equal(detail.json.child.contextWindow.ratio, null);
  assert.equal(detail.json.child.contextWindow.source, 'host-estimate');
});

test('timing metadata pagination stays bounded without losing journal entries', async (t) => {
  const f = await fixture(t); f.state.text = 'ready';
  const sent = await f.send(); const id = sent.json.childId;
  const frames = Array.from({ length: 90 }, (_, index) => ({ seq: index + 1, body: {
    kind: 'record', messages: [{ actor: 'codex', messageId: `${'m'.repeat(140)}-${index}`,
      createdAt: '2026-11-10T00:00:00.000Z', text: 'PRIVATE' }], activity: [] } }));
  f.store.readHistory = async ({ beforeSeq = 91, limit = 128 }) => {
    const end = beforeSeq - 1, start = Math.max(0, end - limit);
    return { entries: frames.slice(start, end), nextBeforeSeq: start === 0 ? null : start + 1,
      head: { seq: 90, hash: 'a'.repeat(64) } };
  };
  let before, pages = 0; const seen = [];
  do {
    const page = await f.read(id, { historyView: 'timing', ...(before ? { historyBeforeSeq: before } : {}) });
    assert.equal(page.ok, true, page.error);
    assert.equal(page.json.history.metadataIncomplete, false);
    assert.equal(page.json.history.entriesOmitted, undefined);
    assert.doesNotMatch(JSON.stringify(page.json.history), /PRIVATE/);
    seen.push(...page.json.history.entries.map(entry => entry.seq));
    const next = page.json.history.nextBeforeSeq;
    assert.ok(next === null || before === undefined || next < before);
    before = next; pages++;
    assert.ok(pages < 10);
  } while (before !== null);
  assert.ok(pages > 1, 'large metadata is returned in bounded pages');
  assert.deepEqual([...seen].sort((a, b) => a - b), frames.map(frame => frame.seq));
});

test('timing history retains exclusion stages without exposing activity bodies', async t => {
  const f = await fixture(t);
  const sent = await f.send();
  const excluded = ['steered', 'write-denied', 'local-write-unconfirmed', 'failed-unconfirmed', 'failed-after-response'];
  f.store.readHistory = async () => ({ entries: [{ seq: 1, body: { kind: 'record',
    activity: excluded.map(stage => ({ messageId: 'prompt', stage, at: '2026-11-10T00:00:00.000Z', text: 'PRIVATE' })) } }],
    nextBeforeSeq: null, head: { seq: 1, hash: 'a'.repeat(64) } });
  const page = await f.read(sent.json.childId, { historyView: 'timing' });
  assert.equal(page.ok, true, page.error);
  assert.deepEqual(page.json.history.entries.flatMap(entry => entry.activity ?? []).map(item => item.stage), excluded);
  assert.doesNotMatch(JSON.stringify(page.json.history), /PRIVATE/);
});

test("failed sends retain exact safety state in small envelopes with retrievable diagnostics", async (t) => {
  for (const text of ["API Error: Connection dropped (ECONNRESET)",
    'Provider diagnostic: "quoted" \\ path\n'.repeat(400),
    'Provider failure 🔥 中文 "quoted"\n'.repeat(400)]) {
    const f = await fixture(t); f.state.fail = true; f.state.text = text;
    const result = await f.send();
    assert.equal(result.ok, false);
    assert.equal(result.code, "REMOTE_ERROR");
    assert.equal(result.failure.completeness, "INCOMPLETE");
    assert.equal(result.failure.sessionClosed, true);
    assert.equal(result.failure.cleanupComplete, true);
    assert.equal(result.source.threadId, "parent");
    assert.equal(result.delivery, "uncertain");
    assert.match(result.nextAction, /reconcile delivery and cleanup/);
    assert.ok(size(result) <= 2048, size(result));
    const raw = await f.host.read({ conversationId: "parent", childId: result.childId });
    assert.equal(raw.json.child.messages.findLast(m => m.actor === "agent").text, text);
    const read = await f.read(result.childId);
    assert.equal(read.json.child.response.complete, false);
    if (result.details) {
      const diagnostic = JSON.parse(await reconstruct(f, result.childId, result.details));
      assert.equal(diagnostic.childId, result.childId);
      assert.match(diagnostic.agentSaid.text, /Provider/);
      const denied = await f.host.codexRead(f.source({ childId: result.childId, sourceTurnId: "other",
        artifactSha256: result.details.sha256, artifactBytes: result.details.bytes }));
      assert.equal(denied.ok, false);
    }
    t.diagnostic(JSON.stringify({ replyBytes: Buffer.byteLength(text), failureEnvelopeBytes: size(result),
      diagnosticsAvailable: Boolean(result.details) }));
  }
});

test("pre-dispatch send refusal retains the verified target without inventing delivery uncertainty", async (t) => {
  const f = await fixture(t); f.state.text = "Previous complete answer";
  const sent = await f.send(); assert.equal(sent.ok, true, sent.error);
  const before = await f.host.read({ conversationId: "parent", childId: sent.json.childId });
  const result = await f.send({ childId: sent.json.childId, agentKind: "ungranted-agent" });
  assert.equal(result.ok, false);
  assert.equal(result.childId, sent.json.childId);
  assert.equal(result.delivery, "not-dispatched", 'known validation refusal did not dispatch');
  assert.doesNotMatch(result.nextAction, /reconcile delivery and cleanup before another send/);
  const after = await f.host.read({ conversationId: "parent", childId: sent.json.childId });
  assert.deepEqual(after.json.child.historyHead, before.json.child.historyHead);
  assert.ok(size(result) <= 2048, size(result));
});

test("allocated startup cancellation reports no dispatch and never inherits a previous request's state", async (t) => {
  for (const previousRequest of [false, true]) {
    const f = await fixture(t);
    if (previousRequest) assert.equal((await f.send()).ok, true);
    const before = { sessions: f.state.sessionCalls, prompts: f.state.promptCalls };
    let allocated;
    const setStatus = f.store.setStatus;
    f.store.setStatus = async (params) => {
      const result = await setStatus(params);
      if (params.status === "starting") {
        allocated = params.childId;
        assert.equal(f.host.revokeGrant({ conversationId: "parent", threadId: "parent", turnId: "turn" }).ok, true);
      }
      return result;
    };
    const refused = await f.send();
    assert.equal(refused.ok, false);
    assert.equal(refused.childId, allocated);
    assert.equal(refused.status, "cancelled");
    assert.equal(refused.delivery, "not-dispatched");
    assert.equal(f.state.sessionCalls, before.sessions);
    assert.equal(f.state.promptCalls, before.prompts);
    assert.doesNotMatch(refused.nextAction, /reconcile delivery and cleanup before another send/);
    assert.ok(size(refused) <= 2048, size(refused));
    const read = await f.host.read({ conversationId: "parent", childId: allocated });
    assert.equal(read.json.child.status, "cancelled");
    assert.equal(read.json.child.binding?.sessionId, undefined);
  }
});

test("same-child adapter rejection preserves delivery uncertainty for synchronous and asynchronous failures", async (t) => {
  for (const rejection of ["sync", "async"]) {
    const f = await fixture(t); f.state.text = "Previous complete answer";
    const sent = await f.send(); assert.equal(sent.ok, true, sent.error);
    f.state.rejectSend = rejection;
    const refused = await f.send({ childId: sent.json.childId, agentKind: undefined, label: undefined, message: "New work" });
    assert.equal(refused.ok, false);
    assert.equal(refused.childId, sent.json.childId);
    assert.equal(refused.status, "reconciliation-required");
    assert.equal(refused.delivery, "uncertain");
    assert.equal(f.state.sessionCalls, 1);
    assert.equal(f.state.promptCalls, 2, 'one rejection does not replay the prompt');
    assert.match(refused.nextAction, /reconcile delivery and cleanup/);
    assert.ok(size(refused) <= 2048, size(refused));
    const read = await f.read(sent.json.childId);
    assert.equal(read.json.child.response.complete, false);
    assert.equal(read.json.child.response.state, "previous");
  }
});

test("all ACP refusal entrypoints are bounded and never borrow historical terminal codes", async (t) => {
  const f = await fixture(t);
  const calls = [
    () => f.host.codexGrant(f.source({ sourceTurnId: "other" })),
    () => f.host.codexList(f.source({ offset: -1 })),
    () => f.host.codexRead(f.source({ childId: "unknown" })),
    () => f.host.codexRead(f.source({ childId: "unknown", mode: "observe" })),
    () => f.send({ message: "" }),
    () => f.host.codexCancel(f.source({ childId: "unknown" })),
    () => f.host.codexPrepareTransfer(f.source({})),
    () => f.host.codexDispatchTransfer(f.source({})),
    () => f.host.codexReadTransfer(f.source({})),
    () => f.host.codexSettleTransfer(f.source({})),
  ];
  let artifacts = 0; const put = f.store.putArtifact;
  f.store.putArtifact = async (...args) => { artifacts++; return put(...args); };
  for (const call of calls) {
    const result = await call();
    assert.equal(result.ok, false); assert.ok(size(result) <= 2048, size(result));
    assert.equal(result.projection, "compact-failure"); assert.equal(result.details, undefined);
  }
  assert.equal(artifacts, 0);
  f.state.fail = true; f.state.text = "Provider error";
  const sent = await f.send();
  const invalidPage = await f.read(sent.childId, { artifactSha256: "a".repeat(64), artifactBytes: 1 });
  assert.equal(invalidPage.ok, false);
  assert.notEqual(invalidPage.code, "REMOTE_ERROR");
  assert.equal(invalidPage.failure, undefined);
});

test("diagnostic storage failure preserves refusal and safety state without a fabricated reference", async (t) => {
  const f = await fixture(t); f.state.fail = true; f.state.text = "Provider detail. ".repeat(110);
  f.store.putArtifact = async () => { throw new Error("unavailable storage"); };
  const result = await f.send();
  assert.equal(result.ok, false); assert.equal(result.code, "REMOTE_ERROR");
  assert.equal(result.failure.cleanupComplete, true); assert.equal(result.details, undefined);
  assert.match(result.detailsUnavailable, /storage/); assert.ok(size(result) <= 2048, size(result));
});

test("oversized Unicode and escaped replies reconstruct exactly under serialized page budgets", async (t) => {
  const f = await fixture(t); f.state.text = '😀漢字\\"\n\u0001'.repeat(12000);
  const sent = await f.send(); assert.equal(sent.ok, true, sent.error); const id = sent.json.childId;
  const r = await f.read(id); assert.equal(r.ok, true, r.error);
  assert.ok(size(r.json) <= 12 * 1024, size(r.json));
  assert.equal(r.json.child.response.complete, true);
  assert.equal(r.json.child.response.textIncluded, false);
  const ref = r.json.child.response.artifact;
  assert.equal(await reconstruct(f, id, ref), f.state.text);
  assert.equal((await f.read(id, { artifactSha256: ref.sha256, artifactBytes: ref.bytes + 1 })).ok, false);
  assert.equal((await f.read(id, { artifactSha256: ref.sha256, artifactBytes: ref.bytes, artifactOffset: 1 })).ok, false);
  await fs.writeFile(path.join(f.rootDir, "artifacts", id, ref.sha256), "tampered");
  assert.equal((await f.read(id, { artifactSha256: ref.sha256, artifactBytes: ref.bytes })).ok, false);
});

test("history and recovery pages remain fully retrievable after more messages arrive", async (t) => {
  const f = await fixture(t); f.state.text = "old result ".repeat(1800);
  const sent = await f.send({ message: "old prompt ".repeat(2000) }); const id = sent.json.childId;
  const page = await f.read(id, { includeHistory: true }); assert.equal(page.ok, true, page.error);
  assert.ok(size(page.json) <= 32 * 1024);
  const checkpoint = page.json.child.recovery.checkpoint.artifact;
  const fullCheckpoint = JSON.parse(await reconstruct(f, id, checkpoint));
  assert.equal(fullCheckpoint.executionAuthorized, false);
  assert.equal(fullCheckpoint.automaticReplay, false);
  const firstHead = page.json.child.historyHead;
  f.state.text = "new result";
  assert.equal((await f.send({ childId: id, agentKind: undefined, label: undefined, message: "new prompt" })).ok, true);
  const history = page.json.history.entriesOmitted
    ? JSON.parse(await reconstruct(f, id, page.json.history.artifact)) : page.json.history;
  assert.equal(history.head.hash, firstHead.hash);
  assert.ok(history.entries.some(e => JSON.stringify(e).includes("old prompt")));
  assert.equal((await f.read(id, { includeHistory: true, historyBeforeSeq: 9999999 })).ok, false);
  assert.equal((await f.host.codexRead(f.source({ childId: id, sourceTurnId: "other" }))).ok, false);
});

test("failure remains explicit and a previous reply cannot complete a later silent turn", async (t) => {
  const f = await fixture(t); f.state.text = "old approval";
  const sent = await f.send(); const id = sent.json.childId;
  f.state.text = ""; f.state.fail = true;
  assert.equal((await f.send({ childId: id, agentKind: undefined, label: undefined, message: "new work" })).ok, false);
  const r = await f.read(id); assert.equal(r.ok, true, r.error);
  assert.ok(size(r.json) <= 6 * 1024);
  assert.equal(r.json.child.response.complete, false);
  assert.equal(r.json.child.response.state, "previous");
  assert.equal(r.json.child.messages.some(m => m.actor === "agent"), false);
  assert.ok(r.json.child.lastFailure);
});


test("oversized metadata requires exact evidence and storage failure is explicit", async (t) => {
  const f = await fixture(t); f.state.text = "complete answer";
  const sent = await f.send(); const id = sent.json.childId;
  const read = f.store.read.bind(f.store);
  const evidence = "large-evidence-".repeat(5000);
  f.store.read = async (params) => {
    const result = await read(params);
    return { ...result, child: { ...result.child, diagnosticEvidence: evidence } };
  };
  const compact = await f.read(id);
  assert.equal(compact.ok, true, compact.error);
  assert.ok(size(compact.json) <= 12 * 1024);
  assert.equal(compact.json.child.detailsRequired, true);
  const complete = JSON.parse(await reconstruct(f, id, compact.json.child.artifact));
  assert.equal(complete.diagnosticEvidence, evidence);
  assert.equal(complete.messages.find(m => m.actor === "agent").text, f.state.text);
  const completeRead = await f.read(id, { complete: true });
  assert.equal(completeRead.ok, true, completeRead.error);
  assert.equal(completeRead.json.child.detailsRequired, true);
  assert.equal(completeRead.json.completeResult.inlineDelivered, false);
  assert.equal(completeRead.json.completeResult.verdict, false);
  assert.equal(completeRead.json.completeResult.requiresArtifactRead, true);
  assert.equal(completeRead.json.completeResult.delivery, 'reference-only');
  assert.equal(completeRead.json.completeResult.text, undefined);
  assert.equal(await reconstruct(f, id, completeRead.json.completeResult.artifact), f.state.text);
  f.store.putArtifact = async () => { throw new Error("Verified artifact storage is unavailable"); };
  const unavailable = await f.read(id);
  assert.equal(unavailable.ok, false);
  assert.match(unavailable.error, /Verified artifact storage is unavailable/);
});

test("long accepted follow-ups remain retrievable within the compact read budget", { timeout: 30000 }, async (t) => {
  const f = await fixture(t); f.state.text = "fixture reply";
  const sent = await f.send(); assert.equal(sent.ok, true, sent.error);
  const id = sent.json.childId;
  for (let n = 0; n < 4; n++) {
    const followed = await f.send({ childId: id, agentKind: undefined, label: undefined,
      message: `follow-up ${n} `.repeat(500), completion: "accepted" });
    assert.equal(followed.ok, true, followed.error);
    let settled = false;
    for (let attempt = 0; attempt < 200; attempt++) {
      const current = await f.host.read({ conversationId: "parent", childId: id });
      if (current.json.followUps?.recent?.some(item => item.messageId === followed.json.messageId &&
          item.state === "delivered")) { settled = true; break; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(settled, true, "accepted follow-up did not settle");
  }
  f.state.text = ""; f.state.fail = true;
  let releaseFailure;
  f.state.failGate = new Promise(resolve => { releaseFailure = resolve; });
  let failed;
  try {
    failed = await f.send({ childId: id, agentKind: undefined, label: undefined,
      message: "final follow-up".repeat(400), completion: "accepted" });
    assert.equal(failed.ok, true, failed.error);
  } finally {
    releaseFailure();
  }
  let complete;
  for (let attempt = 0; attempt < 200; attempt++) {
    complete = await f.host.read({ conversationId: "parent", childId: id });
    if (complete.json.followUps?.recent?.some(item => item.messageId === failed.json.messageId && item.state === "failed")) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(complete.json.followUps.recent.some(item => item.messageId === failed.json.messageId && item.state === "failed"));
  const compact = await f.read(id, { complete: true });
  assert.equal(compact.ok, true, compact.error);
  assert.ok(size(compact.json) <= 6 * 1024, size(compact.json));
  assert.equal(compact.json.followUps.detailsRequired, true);
  assert.deepEqual(JSON.parse(await reconstruct(f, id, compact.json.followUps.artifact)), complete.json.followUps);
});

test("an older reply without an aggregate artifact retains its explicit full-response chain", async (t) => {
  const f = await fixture(t); f.state.text = "legacy reply ".repeat(8000);
  const sent = await f.send(); const id = sent.json.childId;
  const original = f.store.readArtifact.bind(f.store);
  const fullHash = hash(f.state.text);
  let hideAggregate = true;
  f.store.readArtifact = async (params) => {
    if (hideAggregate && params.sha256 === fullHash) throw Object.assign(new Error("No aggregate"), { code: "ENOENT" });
    return original(params);
  };
  const compact = await f.read(id);
  assert.equal(compact.ok, true, compact.error);
  assert.equal(compact.json.child.response.artifact, undefined);
  const message = compact.json.child.messages.find(m => m.actor === "agent");
  assert.equal(message.textComplete, false);
  const preview = await reconstruct(f, id, message.artifact);
  assert.ok(preview.includes(`sha256=${fullHash}`));
  hideAggregate = false;
  assert.equal(await reconstruct(f, id, { sha256: fullHash, bytes: Buffer.byteLength(f.state.text) }), f.state.text);
});

// The reference projection: the same rows the host publishes, measured by
// encoding the whole envelope for every row. The host measures the same
// envelope incrementally, so both must agree on the last row that fits.
// The reference covers the frame shape this file uses: one record frame with
// one prompt message and one recorded stage, so no row is truncated and the
// first row always fits.
const referenceTimingEntries = (frames, head, budget) => {
  const envelopeBytes = json => Buffer.byteLength(JSON.stringify(JSON.stringify(json))) + 256;
  const entries = [];
  for (const frame of [...frames].reverse()) {
    const body = frame.body ?? {};
    let row = null;
    if (body.kind === 'record') {
      const messages = (body.messages ?? []).map(m => ({ messageId: m.messageId, actor: m.actor, createdAt: m.createdAt }));
      const activity = (body.activity ?? []).map(a => ({ messageId: a.messageId, stage: a.stage, at: a.at }));
      if (messages.length || activity.length) row = { seq: frame.seq, kind: body.kind, messages, activity };
    }
    if (!row) continue;
    if (envelopeBytes({ entries: [...entries, row], head }) > budget) break;
    entries.push(row);
  }
  return entries.reverse();
};

const timingFrames = (count, messageId) => Array.from({ length: count }, (_, index) => ({ seq: index + 1, body: {
  kind: 'record', messages: [{ actor: 'codex', messageId: `${messageId}-${index}`,
    createdAt: '2026-11-10T00:00:00.000Z', text: 'PRIVATE' }],
  activity: [{ messageId: `${messageId}-${index}`, stage: 'recorded', at: '2026-11-10T00:00:00.000Z' }] } }));

test('the panel timing walk reads every journal frame once instead of re-reading a trimmed page', async (t) => {
  const f = await fixture(t); f.state.text = 'ready';
  const sent = await f.send(); const id = sent.json.childId;
  const frames = timingFrames(90, 'm');
  const read = [];
  f.store.readHistory = async ({ beforeSeq = frames.length + 1, limit = 128 } = {}) => {
    const end = beforeSeq - 1, start = Math.max(0, end - limit);
    const page = frames.slice(start, end);
    read.push(...page.map(frame => frame.seq));
    return { entries: page, nextBeforeSeq: start === 0 ? null : start + 1,
      head: { seq: frames.length, hash: 'a'.repeat(64) } };
  };
  let before, pages = 0; const seen = [];
  do {
    const page = await f.host.read({ conversationId: 'parent', childId: id, historyView: 'timing',
      ...(before ? { historyBeforeSeq: before } : {}) });
    assert.equal(page.ok, true, page.error);
    assert.equal(page.json.history.view, 'timing');
    assert.equal(page.json.history.metadataIncomplete, false);
    assert.doesNotMatch(JSON.stringify(page.json.history), /PRIVATE/);
    seen.push(...page.json.history.entries.map(entry => entry.seq));
    const next = page.json.history.nextBeforeSeq;
    assert.ok(next === null || before === undefined || next < before, 'the cursor advances');
    before = next; pages += 1;
    assert.ok(pages < 10, 'the walk stays bounded');
  } while (before !== null);
  // A page that the envelope budget trimmed is not read again by the next
  // one: every journal frame is read exactly once across the whole walk.
  assert.equal(new Set(read).size, read.length, 'no journal frame is read twice');
  assert.deepEqual([...read].sort((a, b) => a - b), frames.map(frame => frame.seq));
  assert.deepEqual([...seen].sort((a, b) => a - b), frames.map(frame => frame.seq));
});

test('the timing projection publishes exactly the rows its envelope budget allows', async (t) => {
  const f = await fixture(t); f.state.text = 'ready';
  const sent = await f.send(); const id = sent.json.childId;
  const frames = timingFrames(90, 'm'.repeat(140));
  const head = { seq: frames.length, hash: 'a'.repeat(64) };
  const pages = [];
  f.store.readHistory = async ({ beforeSeq = frames.length + 1, limit = 128 } = {}) => {
    const end = beforeSeq - 1, start = Math.max(0, end - limit);
    const page = frames.slice(start, end);
    pages.push(page);
    return { entries: page, nextBeforeSeq: start === 0 ? null : start + 1, head };
  };
  // The codex tool envelope keeps the small timing budget.
  const toolBudget = 8 * 1024;
  let before, pagesRead = 0; const seen = [];
  do {
    const page = await f.read(id, { historyView: 'timing', ...(before ? { historyBeforeSeq: before } : {}) });
    assert.equal(page.ok, true, page.error);
    assert.equal(page.json.history.entriesOmitted, undefined);
    const history = page.json.history;
    assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify(history))) + 256 <= toolBudget,
      'the timing page stays inside the envelope budget');
    assert.deepEqual(history.entries, referenceTimingEntries(pages[pagesRead], head, toolBudget),
      'the published rows are the rows the envelope budget allows');
    seen.push(...history.entries.map(entry => entry.seq));
    const next = history.nextBeforeSeq;
    assert.ok(next === null || before === undefined || next < before);
    before = next; pagesRead += 1;
    assert.ok(pagesRead < 10);
  } while (before !== null);
  assert.ok(pagesRead > 1, 'large metadata is returned in bounded pages');
  assert.deepEqual([...seen].sort((a, b) => a - b), frames.map(frame => frame.seq));

  // The panel's own read route keeps every row it can hold in its own page
  // budget, and publishes the same rows as the reference projection.
  pages.length = 0;
  const panelBudget = 32 * 1024;
  let panelPages = 0;
  before = undefined;
  do {
    const page = await f.host.read({ conversationId: 'parent', childId: id, historyView: 'timing',
      ...(before ? { historyBeforeSeq: before } : {}) });
    assert.equal(page.ok, true, page.error);
    const history = page.json.history;
    assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify(history))) + 256 <= panelBudget,
      'the panel timing page stays inside its own envelope budget');
    assert.deepEqual(history.entries, referenceTimingEntries(pages[panelPages], head, panelBudget),
      'the published rows are the rows the envelope budget allows');
    const next = history.nextBeforeSeq;
    assert.ok(next === null || before === undefined || next < before);
    before = next; panelPages += 1;
    assert.ok(panelPages < 10);
  } while (before !== null);
});

test("native raw and timing pages use the projection from the page lease", async (t) => {
  const f = await fixture(t);
  const { childId } = await f.store.create({ parentTaskId: f.source().conversationId,
    agentKind: f.agentKind, targetMode: "read-only", target: f.rootDir,
    actor: "codex", text: "Read this stored conversation" });
  const readSnapshot = f.store.readSnapshot;
  try {
    for (const view of ["raw", "timing"]) {
      let authorizedHead;
      const messageId = "after-authorization-" + view;
      f.store.readSnapshot = async (args) => {
        const snapshot = await readSnapshot(args);
        if (!authorizedHead && args.childId === childId) {
          authorizedHead = snapshot.child.historyHead;
          await f.store.appendMessage({ childId, messageId, actor: "agent", text: "Appended after authorization" });
        }
        return snapshot;
      };
      const result = await f.read(childId, view === "raw" ? { includeHistory: true } : { historyView: "timing" });
      assert.ok(result.ok);
      const leased = await f.store.read({ childId });
      assert.ok(authorizedHead && leased.child.historyHead.seq > authorizedHead.seq);
      assert.deepEqual(result.json.child.historyHead, leased.child.historyHead);
      const pageHead = result.json.history.head;
      assert.ok(pageHead.seq === leased.child.historyHead.seq && pageHead.hash === leased.child.historyHead.hash,
        "The page and child projection must have the same committed head");
      assert.ok(result.json.child.totalMessages === leased.child.totalMessages);
      assert.ok(result.json.messagePositions[messageId]?.seq > authorizedHead.seq);
      assert.deepEqual(result.json.messagePositions[messageId], leased.messagePositions[messageId]);
      if (view === "raw") assert.ok(result.json.historyTotal === leased.child.totalMessages);
    }
  } finally {
    f.store.readSnapshot = readSnapshot;
  }
});
