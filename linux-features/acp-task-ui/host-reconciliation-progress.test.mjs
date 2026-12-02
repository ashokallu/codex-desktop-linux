import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createChildTaskStore } from "./child-task-store.mjs";
import { createChildTaskStore as createJournalStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { RECONCILIATION_PROGRESS, isAppRestartReconciliation } from "./host-reconciliation-progress.mjs";

const modelOptions = [{ id: "test-model", label: "Test model",
  effortOptions: [{ id: "low", label: "Low" }] }];
const config = { kind: "test-agent", modelId: "test-model", effortId: "low",
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
  runtimeRevision: "a".repeat(64) };

function testAdapter(result) {
  return { kind: "test-agent", label: "Test agent",
    admission: { admittedBy: "provider-free fixture", roleId: "test-readonly", evidence: "mock" },
    readOnlyRole: { admittedBy: "provider-free fixture", roleId: "test-readonly", evidence: "mock" },
    readinessCheck: async () => ({ eligible: true, status: "ready",
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => ({ sessionId: "session-1", jobId: "job-1",
      connectionId: "connection-1", provider: "fixture", model: "test-model" }),
    sendMessage: async () => {
      if (result instanceof Error) throw result;
      return result;
    },
    cancel: async () => ({ cancelled: false, reconciled: false }),
    shutdown: async () => ({ confirmedEmpty: true }),
  };
}

async function runResult(result, { reload = false, storeFactory = createChildTaskStore, fullRead = false } = {}) {
  const rootDir = mkdtempSync(path.join(tmpdir(), "codex-acp-reconciliation-test-"));
  try {
    const service = createAcpChildTaskHost({ rootDir, storeFactory });
    service.registerAgentAdapter(testAdapter(result));
    const selection = { conversationId: "parent-task", agentKinds: ["test-agent"],
      agentConfigs: [config] };
    const prepared = await service.prepareGrant(selection);
    assert.equal(prepared.ok, true);
    assert.equal((await service.grantCommit({ ...selection, threadId: "parent-task",
      turnId: "parent-turn", intentId: prepared.json.intentId })).ok, true);
    const sent = await service.codexSend({ conversationId: "parent-task", sourceThreadId: "parent-task",
      sourceTurnId: "parent-turn", sourceHostId: "local", sourceCallId: "call-1",
      agentKind: "test-agent", message: "fixture prompt", targetMode: "read-only" });
    const childId = sent.json?.childId ?? sent.childId;
    assert.ok(childId, JSON.stringify(sent));
    if (result instanceof Error) {
      assert.equal(sent.ok, false);
      assert.equal(sent.status, "reconciliation-required");
      if (!reload && !fullRead) return (await storeFactory({ rootDir }).read({ childId })).child;
    }
    if (reload) {
      const restarted = createAcpChildTaskHost({ rootDir, storeFactory });
      const read = await restarted.read({ conversationId: "parent-task", childId });
      assert.equal(read.ok, true, JSON.stringify(read));
      return read.json.child;
    }
    const read = await service.codexRead({ conversationId: "parent-task", sourceThreadId: "parent-task",
      sourceTurnId: "parent-turn", sourceHostId: "local", sourceCallId: "read-1", childId });
    assert.equal(read.ok, true, JSON.stringify(read));
    return fullRead ? read.json : read.json.child;
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

test("adapter exceptions retain bounded failure codes after journal reload without inventing cleanup", async () => {
  for (const error of [Error('QUALIFICATION_EVIDENCE_LIMIT'),
    Object.assign(Error('private provider text and credentials'), { code: 'REQUEST_TIMEOUT',
      failure: { method: 'session/prompt', deadline: 'idle', updatesObserved: 0,
        transportCause: 'process-exit', transportExit: '1', providerMessage: 'private payload' } }),
    Error('private provider text and credentials'), Error('PRIVATE_PROVIDER_CREDENTIAL')]) {
    const child = await runResult(error, { storeFactory: createJournalStore, reload: true });
    assert.equal(child.status, 'reconciliation-required');
    assert.equal(child.lastFailure.jobId, 'job-1');
    assert.equal(child.lastFailure.promptMessageId, child.activity.at(-1).messageId);
    assert.equal(child.lastFailure.diagnostic.reason, error.code ??
      (error.message === 'QUALIFICATION_EVIDENCE_LIMIT' ? error.message : 'ADAPTER_REJECTED'));
    assert.equal(child.lastFailure.diagnostic.cleanupComplete, false);
    assert.equal(child.lastFailure.diagnostic.sessionClosed, false);
    assert.equal(child.messages.filter(message => message.actor === 'agent').length, 0);
    assert.equal(child.activity.at(-1).stage, 'failed-unconfirmed');
    assert.doesNotMatch(JSON.stringify(child.lastFailure), /private|credentials/);
    if (error.failure) assert.equal(child.lastFailure.diagnostic.detail,
      '; phase=session/prompt; deadline=idle; updates=0; replay=unsafe; cause=process-exit; exit=1');
  }
});

test("adapter exception diagnostics are visible on the compact child read", async () => {
  const read = await runResult(Error('SUBSCRIPTION_CHILD_EXECUTION_UNPROVEN'),
    { storeFactory: createJournalStore, fullRead: true });
  assert.equal(read.child.lastFailure.diagnostic.reason, 'SUBSCRIPTION_CHILD_EXECUTION_UNPROVEN');
  assert.equal(read.child.response.complete, false);
  assert.match(read.report, /SUBSCRIPTION_CHILD_EXECUTION_UNPROVEN/);
});

test("reconciliation progress persists bounded terminal and cleanup predicates", async () => {
  const child = await runResult({ turnComplete: false, sessionClosed: false, cleanupComplete: false,
    terminalSummary: { outcome: "FAILED", completeness: "INCOMPLETE", reason: "REQUEST_TIMEOUT" },
    messages: [{ actor: "agent", text: "partial response", messageId: "agent-1" }] });
  assert.equal(child.status, "reconciliation-required");
  assert.equal(child.progress.title,
    "Needs reconciliation; term=FAILED/INCOMPLETE/REQUEST_TIMEOUT; closed=no; cleanup=no");
  assert.ok(child.progress.title.length <= 120);
});

test("untrusted terminal text is not persisted in reconciliation progress", async () => {
  const child = await runResult({ turnComplete: false, sessionClosed: false, cleanupComplete: false,
    terminalSummary: { outcome: "FAILED", completeness: "INCOMPLETE",
      reason: "provider secret: should not persist" },
    messages: [{ actor: "agent", text: "partial response", messageId: "agent-1" }] });
  assert.equal(child.progress.title,
    "Needs reconciliation; term=FAILED/INCOMPLETE/UNKNOWN; closed=no; cleanup=no");
  assert.doesNotMatch(child.progress.title, /provider secret/);
});

test("detailed timeouts survive journal reload without overflowing the progress title", async () => {
  const child = await runResult({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    terminalSummary: { outcome: "FAILED", completeness: "INCOMPLETE", reason: "REQUEST_TIMEOUT",
      failure: { method: "session/prompt", deadline: "idle", updatesObserved: 0,
        providerMessage: "private provider text must not persist" } },
    messages: [{ actor: "agent", text: "incomplete fragment", messageId: "agent-1" }] },
  { reload: true, storeFactory: createJournalStore });
  assert.equal(child.status, "reconciliation-required");
  assert.match(child.progress.title, /REQUEST_TIMEOUT/);
  assert.ok(child.progress.title.length <= 120);
  assert.equal(child.lastFailure.jobId, "job-1");
  assert.equal(child.lastFailure.diagnostic.detail,
    "; phase=session/prompt; deadline=idle; updates=0; replay=unsafe");
  assert.equal(child.lastFailure.diagnostic.cleanupComplete, true);
  assert.doesNotMatch(JSON.stringify(child.lastFailure), /private provider/);
  assert.ok(child.messages.some((message) => message.text === "incomplete fragment"));
});

test("owner-visible read labels timeout fragments as incomplete and includes safe diagnostics", async () => {
  const read = await runResult({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    terminalSummary: { outcome: "FAILED", completeness: "INCOMPLETE", reason: "REQUEST_TIMEOUT",
      failure: { method: "session/prompt", deadline: "idle", updatesObserved: 0,
        providerMessage: "private provider text" } },
    messages: [{ actor: "agent", text: "incomplete fragment", messageId: "agent-1" }] },
  { storeFactory: createJournalStore, fullRead: true });
  assert.equal(read.child.response.complete, false);
  assert.match(read.display.title, /incomplete or failed turn/);
  assert.equal(read.display.body, null, "compact results do not duplicate reply text");
  assert.equal(read.child.lastFailure.diagnostic.reason, "REQUEST_TIMEOUT");
  assert.equal(read.child.lastFailure.diagnostic.sessionClosed, true);
  assert.equal(read.child.lastFailure.diagnostic.cleanupComplete, true);
  assert.match(read.child.lastFailure.diagnostic.detail, /deadline=idle/);
  assert.equal(read.child.messages.find(message => message.actor === "agent").text, "incomplete fragment");
  assert.doesNotMatch(JSON.stringify(read), /private provider/);
});

test("maximum diagnostic codes cannot prevent failure persistence", async () => {
  const child = await runResult({ turnComplete: false, sessionClosed: false, cleanupComplete: false,
    terminalSummary: { outcome: "A".repeat(64), completeness: "B".repeat(64), reason: "C".repeat(64) },
    messages: [] }, { reload: true, storeFactory: createJournalStore });
  assert.equal(child.status, "reconciliation-required");
  assert.ok(child.progress.title.length <= 120);
  assert.equal(child.lastFailure.diagnostic.reason, "C".repeat(64));
});

test("owner-visible read labels cancelled fragments as partial", async () => {
  const read = await runResult({ turnComplete: false, cancelled: true,
    reconciled: true, sessionClosed: true, cleanupComplete: true,
    terminalSummary: { outcome: "CANCELLED", completeness: "INCOMPLETE", reason: "CANCELLED_BY_PARENT" },
    messages: [{ actor: "agent", text: "cancelled fragment", messageId: "agent-1" }] },
  { storeFactory: createJournalStore, fullRead: true });
  assert.equal(read.child.status, "cancelled");
  assert.equal(read.child.response.complete, false);
  assert.match(read.display.title, /cancelled turn/);
  assert.equal(read.child.messages.find(message => message.actor === "agent").text, "cancelled fragment");
});

test("a complete failed turn distinguishes unconfirmed cleanup from confirmed failure", async () => {
  const terminalSummary = { outcome: "FAILED", completeness: "COMPLETE", reason: "MAX_TURN_REQUESTS" };
  const messages = [{ actor: "agent", text: "partial response", messageId: "agent-1" }];
  const unconfirmed = await runResult({ turnComplete: false, sessionClosed: true,
    cleanupComplete: false, terminalSummary, messages });
  assert.equal(unconfirmed.status, "reconciliation-required");
  assert.equal(unconfirmed.progress.title,
    "Needs reconciliation; term=FAILED/COMPLETE/MAX_TURN_REQUESTS; closed=yes; cleanup=no");
  const confirmed = await runResult({ turnComplete: false, sessionClosed: true,
    cleanupComplete: true, terminalSummary, messages });
  assert.equal(confirmed.status, "failed");
  assert.equal(confirmed.progress.title, "Agent turn failed: MAX_TURN_REQUESTS");
});

test("an adapter rejection explains non-continuation without treating prompt delivery as confirmed", async () => {
  const child = await runResult(new Error("injected provider token: never show in progress"));
  assert.equal(child.status, "reconciliation-required");
  assert.equal(child.progress.title,
    "Session unavailable: the ACP adapter failed; delivery or cleanup needs review");
  assert.doesNotMatch(child.progress.title, /provider token/);
});

test("both restart settlement titles carry no turn evidence", () => {
  assert.equal(isAppRestartReconciliation({ kind: "status",
    title: RECONCILIATION_PROGRESS.APP_RESTARTED, status: "failed" }), true);
  assert.equal(isAppRestartReconciliation({ kind: "status",
    title: "App restart interrupted the session; its last turn was confirmed complete", status: "failed" }), true,
    "the confirmed-complete settlement is host bookkeeping, not a turn event");
  assert.equal(isAppRestartReconciliation({ kind: "status",
    title: "Agent turn failed: TRANSPORT_LOST", status: "failed" }), false,
    "a genuine failure keeps its turn evidence");
});

test("a second live host does not treat the owning host as restarted", async () => {
  const child = await runResult({ turnComplete: true, sessionClosed: false,
    nextJobId: "next-job", messages: [] }, { reload: true });
  assert.equal(child.status, "running");
  // Cross-host freshness: another host's saved idle progress is not a live
  // observation, so it is projected as null rather than a restarted session.
  assert.equal(child.progress, null);
  assert.doesNotMatch(JSON.stringify(child), /app restarted/i);
});

test("a failed turn on a retained session keeps the child running with the failure recorded", async () => {
  for (const storeFactory of [createChildTaskStore, createJournalStore]) {
    const read = await runResult({ turnComplete: false, sessionClosed: false, sessionRetained: true,
      nextJobId: "job-2",
      terminalSummary: { outcome: "FAILED", completeness: "INCOMPLETE", reason: "REQUEST_TIMEOUT",
        failure: { method: "session/prompt", deadline: "idle", updatesObserved: 3 } },
      messages: [{ actor: "agent", text: "partial before the deadline", messageId: "agent-1" }] },
    { storeFactory, fullRead: true });
    assert.equal(read.child.status, "running");
    assert.equal(read.child.progress.title, "Agent turn failed: REQUEST_TIMEOUT; session open for follow-up");
    assert.equal(read.child.response.complete, false);
    assert.equal(read.child.messages.find(message => message.actor === "agent").text, "partial before the deadline");
    if (storeFactory === createJournalStore) {
      // Journal failure evidence remains structured in the compact read.
      assert.match(read.display.title, /failed turn, session open/);
      assert.equal(read.display.body, null);
      assert.equal(read.child.lastFailure.diagnostic.sessionRetained, true);
      assert.equal(read.child.lastFailure.diagnostic.detail,
        "; phase=session/prompt; deadline=idle; updates=3; replay=unsafe");
    }
  }
});

test("a permission-refused turn remains available for follow-up", async () => {
  const read = await runResult({ turnComplete: false, sessionClosed: false, sessionRetained: true,
    nextJobId: "job-2", terminalSummary: { outcome: "FAILED", completeness: "INCOMPLETE", reason: "PERMISSION_REFUSED" },
    messages: [] }, { storeFactory: createJournalStore, fullRead: true });
  assert.equal(read.child.status, "running");
  assert.equal(read.child.progress.title, "Agent turn failed: PERMISSION_REFUSED; session open for follow-up");
  assert.equal(read.child.lastFailure.diagnostic.reason, "PERMISSION_REFUSED");
  assert.equal(read.child.lastFailure.diagnostic.sessionRetained, true);
});

test("a retained-session failure without its next job identity still needs reconciliation", async () => {
  const child = await runResult({ turnComplete: false, sessionClosed: false, sessionRetained: true,
    terminalSummary: { outcome: "FAILED", completeness: "COMPLETE", reason: "REMOTE_ERROR" }, messages: [] });
  assert.equal(child.status, "reconciliation-required");
});

test('Muse-shaped failure signals survive service persistence and compact readback', async () => {
  const signals = { calls: [], stderr: { bytes: 9000, tailBytes: 8192, sha256: 'a'.repeat(64), classification: 'connection' },
    rpc: { code: -32000, kind: 'modelError', shape: { kind: 'object', bytes: 100,
      sha256: 'b'.repeat(64), classification: 'rate-limit' } } };
  for (const reload of [false, true]) {
    const read = await runResult({ turnComplete: false, sessionClosed: false, sessionRetained: true,
      nextJobId: 'job-2', terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR' },
      failureSignals: signals, messages: [] }, { storeFactory: createJournalStore, fullRead: true, reload });
    const child = reload ? read : read.child;
    assert.deepEqual(child.lastFailure.diagnostic.agentSignals,
      { ...signals, rpc: { ...signals.rpc, completion: null, sessionRetained: null } });
    assert.equal(child.lastActivity.stage, 'failed-unconfirmed');
    if (!reload) {
      assert.equal(child.status, 'running', 'diagnostics must not break failure persistence');
      assert.match(read.report, /reported-class=rate-limit; remote-kind=modelError/);
      assert.equal(child.response.complete, false);
    }
  }
});

test("a cancel-grace deadline persists its detail in the journal", async () => {
  const child = await runResult({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    terminalSummary: { outcome: "FAILED", completeness: "INCOMPLETE", reason: "REQUEST_TIMEOUT",
      failure: { method: "session/prompt", deadline: "cancel", updatesObserved: 2 } }, messages: [] },
  { reload: true, storeFactory: createJournalStore });
  assert.equal(child.lastFailure.diagnostic.detail, "; phase=session/prompt; deadline=cancel; updates=2; replay=unsafe");
});

test("a pre-write refusal retains the session and its bounded reason", async () => {
  const child = await runResult({ turnComplete: false, sessionClosed: false, sessionRetained: true,
    nextJobId: "job-1", messages: [], terminalSummary: {
      outcome: "BLOCKED", completeness: "COMPLETE", reason: "PROMPT_PRE_WRITE_REFUSED",
      failure: { code: "PROMPT_PRE_WRITE_REFUSED", method: "session/prompt", updatesObserved: 0, replaySafe: false,
        transportCause: "trusted-host-authority-changed" },
    } }, { reload: true, storeFactory: createJournalStore });
  assert.equal(child.status, "running");
  assert.equal(child.lastFailure.diagnostic.sessionRetained, true);
  assert.equal(child.lastFailure.diagnostic.reason, "PROMPT_PRE_WRITE_REFUSED");
  // The refused turn's "session open" progress is saved as idle, so a second
  // host must not project it as live progress; the bounded reason remains
  // durable in the failure diagnostic asserted above and below.
  assert.equal(child.progress, null);
  assert.equal(child.lastFailure.diagnostic.detail,
    "; phase=session/prompt; deadline=none; updates=0; replay=unsafe; cause=trusted-host-authority-changed");
});

test("the next message after a retained failure continues the same session with the recovered job", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "codex-acp-retained-test-"));
  try {
    const sends = [];
    const adapter = { ...testAdapter(null), sendMessage: async (request) => {
      sends.push(request.jobId);
      if (sends.length === 1) {
        return { turnComplete: false, sessionClosed: false, sessionRetained: true, nextJobId: "job-2",
          terminalSummary: { outcome: "BLOCKED", completeness: "COMPLETE", reason: "AGENT_REFUSAL" },
          messages: [{ actor: "agent", text: "I cannot do that.", messageId: "agent-1" }] };
      }
      return { turnComplete: true, sessionClosed: false, nextJobId: "job-3",
        messages: [{ actor: "agent", text: "recovered answer", messageId: "agent-2" }] };
    } };
    const service = createAcpChildTaskHost({ rootDir, storeFactory: createJournalStore });
    service.registerAgentAdapter(adapter);
    const selection = { conversationId: "parent-task", agentKinds: ["test-agent"], agentConfigs: [config] };
    const prepared = await service.prepareGrant(selection);
    assert.equal(prepared.ok, true);
    assert.equal((await service.grantCommit({ ...selection, threadId: "parent-task",
      turnId: "parent-turn", intentId: prepared.json.intentId })).ok, true);
    const source = { conversationId: "parent-task", sourceThreadId: "parent-task",
      sourceTurnId: "parent-turn", sourceHostId: "local", agentKind: "test-agent", targetMode: "read-only" };
    const first = await service.codexSend({ ...source, sourceCallId: "call-1", message: "first" });
    assert.equal(first.ok, false);
    assert.match(first.error, /session open.*session is retained; the failed reply is not complete/);
    assert.match(first.error, /uncertain operations require reconciliation/);
    const childId = first.json?.childId ?? first.childId;
    assert.ok(childId, JSON.stringify(first));
    assert.equal(first.json?.status ?? first.status, "running");
    const second = await service.codexSend({ ...source, sourceCallId: "call-2", childId, message: "second" });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.json?.status ?? second.status, "running");
    assert.deepEqual(sends, ["job-1", "job-2"]);
    const read = await service.codexRead({ ...source, sourceCallId: "read-1", childId });
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.equal(read.json.child.status, "running");
    assert.equal(read.json.child.response.complete, true);
    assert.equal(read.json.child.messages.find(message => message.actor === "agent").text, "recovered answer");
    assert.equal(read.json.child.progress.title, "Session open; waiting for follow-up");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
