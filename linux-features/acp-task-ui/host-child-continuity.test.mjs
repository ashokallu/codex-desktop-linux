import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store.mjs";
import { createChildTaskStore as createJournalStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";

const modelOptions = [{ id: "test-model", label: "Test model",
  effortOptions: [{ id: "high", label: "High" }] }];
const agentConfig = {
  kind: "test-agent",
  modelId: "test-model",
  effortId: "high",
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
  runtimeRevision: "c".repeat(64),
};

async function ownerSend(host, params) {
  const granted = await host.commitOwnerDirectSend(params);
  assert.equal(granted.ok, true, granted.error);
  const sent = await host.send({ ...params, ownerDirectToken: granted.json.ownerDirectToken });
  assert.equal(sent.ok, true, sent.error);
  return sent.json;
}

test("broker speed survives an unavailable token artifact on successful and failed turns", async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-speed-only-"));
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  const speed = { meanTokensPerSecond: 75, medianTokensPerSecond: 70, requestCount: 2,
    source: "broker-observed", method: "qwen-broker-v1", observedAt: new Date().toISOString() };
  let childId, sequence = 1;
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test agent", readOnlyRole: { roleId: "readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async options => { childId = options.childId; return { sessionId: "session-1",
      connectionId: "connection-1", jobId: "job-1", provider: "test-agent", model: "test-model" }; },
    sendMessage: async ({ text }) => {
      if (text === "Fail") { const error = new Error("provider failed"); error.usageSpeed = speed; throw error; }
      const evidence = text === "Partial capture" ? { usageCaptured: { tokens: null, speed,
        cost: { amount: 0.02, source: "estimated", observedAt: new Date().toISOString() } } }
        : text === "Invalid speed" ? { usageCaptured: { tokens: { inputTokens: 10, source: "agent-artifact" },
          speed: { ...speed, source: "unobserved" } } } : { usageSpeed: speed };
      return { turnComplete: true, sessionClosed: false, nextJobId: `job-${++sequence}`, ...evidence,
        messages: [{ messageId: `reply-${sequence}`, actor: "agent", text: "complete" }] };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const request = { conversationId: "parent-task", agentKind: "test-agent", targetMode: "read-only",
    acknowledgedDirectBranch: false, agentConfig, message: "Inspect" };
  const first = await ownerSend(host, request);
  let child = (await host.read({ conversationId: request.conversationId, childId: first.childId })).json.child;
  assert.equal(child.usageSpeed.meanTokensPerSecond, 75);
  assert.equal(child.usageTokens, undefined);
  await ownerSend(host, { ...request, childId: first.childId, message: "Partial capture" });
  child = (await host.read({ conversationId: request.conversationId, childId: first.childId })).json.child;
  assert.equal(child.usageSpeed.meanTokensPerSecond, 75);
  assert.equal(child.usageUsd, 0.02);
  assert.equal(child.usageSource, "estimated");
  assert.equal(child.usageTokens, undefined);
  await ownerSend(host, { ...request, childId: first.childId, message: "Invalid speed" });
  child = (await host.read({ conversationId: request.conversationId, childId: first.childId })).json.child;
  assert.equal(child.usageTokens.inputTokens, 10);
  assert.equal(child.usageSpeed.meanTokensPerSecond, 75);
  const grant = await host.commitOwnerDirectSend({ ...request, message: "Fail" });
  assert.equal(grant.ok, true, grant.error);
  const failed = await host.send({ ...request, message: "Fail", ownerDirectToken: grant.json.ownerDirectToken });
  assert.equal(failed.ok, false);
  child = (await host.read({ conversationId: request.conversationId, childId })).json.child;
  assert.equal(child.usageSpeed.meanTokensPerSecond, 75);
  assert.equal(child.usageTokens, undefined);
});

test("Claude usage capture persists deduplicated totals and the corrected timing method", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-claude-usage-"));
  const usageHome = path.join(rootDir, "usage-home");
  const logs = path.join(usageHome, ".claude", "projects", "fixture");
  await fs.mkdir(logs, { recursive: true });
  await fs.writeFile(path.join(logs, "session-1.jsonl"), [
    { type: "api-request", id: "request-1", timestamp: "2026-10-29T10:00:00.000Z" },
    { type: "assistant", requestRef: "request-1", timestamp: "2026-10-29T10:00:02.000Z",
      message: { id: "message-1", usage: { input_tokens: 2, output_tokens: 200,
        cache_read_input_tokens: 100, cache_creation_input_tokens: 20 } } },
    { type: "assistant", requestRef: "request-1", timestamp: "2026-10-29T10:00:04.000Z",
      message: { id: "message-1", usage: { input_tokens: 2, output_tokens: 200,
        cache_read_input_tokens: 100, cache_creation_input_tokens: 20 } } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test agent", readOnlyRole: { roleId: "readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => ({ sessionId: "session-1", connectionId: "connection-1", jobId: "job-1",
      provider: "test-agent", model: "test-model" }),
    sendMessage: async ({ captureUsageArtifact }) => ({ turnComplete: true, sessionClosed: false, nextJobId: "job-2",
      messages: [{ messageId: "reply-1", actor: "agent", text: "complete" }],
      usageCaptured: await captureUsageArtifact({ agentKind: "claude", root: usageHome, sessionId: "session-1" }) }),
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const result = await ownerSend(host, { conversationId: "parent-task", agentKind: "test-agent",
    targetMode: "read-only", acknowledgedDirectBranch: false, agentConfig, message: "Inspect" });
  const child = (await host.read({ conversationId: "parent-task", childId: result.childId })).json.child;
  assert.equal(child.usageTokens.outputTokens, 200);
  assert.equal(child.usageTokens.method, "claude-request-ref-v1");
  assert.equal(child.usageSpeed.meanTokensPerSecond, 50);
  assert.equal(child.usageSpeed.requestCount, 1);
  assert.equal(child.usageSpeed.method, "claude-request-ref-v1");
});

test("Pi session cost is retained as an estimate across follow-ups", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-pi-estimated-cost-"));
  const usageHome = path.join(rootDir, "usage-home");
  const logs = path.join(usageHome, ".pi", "agent", "sessions", "fixture");
  await fs.mkdir(logs, { recursive: true });
  const file = path.join(logs, "2026-11-06_session-1.jsonl");
  let turn = 0;
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test agent", readOnlyRole: { roleId: "readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => ({ sessionId: "session-1", connectionId: "connection-1", jobId: "job-1",
      provider: "test-agent", model: "test-model" }),
    sendMessage: async ({ captureUsageArtifact }) => {
      turn += 1;
      const amount = turn === 1 ? 0.0014442 : 0.00227574;
      await fs.appendFile(file, JSON.stringify({ timestamp: new Date().toISOString(), message: { role: "assistant", durationMs: 2000,
        usage: { input: 7532, output: 524, cacheRead: 0, cacheWrite: 0,
          cost: { total: amount, totalFromProvider: false } } } }) + "\n");
      return { turnComplete: true, sessionClosed: false, nextJobId: `job-${turn + 1}`,
        messages: [{ messageId: `reply-${turn}`, actor: "agent", text: "complete" }],
        usageCaptured: await captureUsageArtifact({ agentKind: "pi", root: usageHome, sessionId: "session-1" }) };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const request = { conversationId: "parent-task", agentKind: "test-agent", targetMode: "read-only",
    acknowledgedDirectBranch: false, agentConfig, message: "Inspect" };
  const first = await ownerSend(host, request);
  let child = (await host.read({ conversationId: request.conversationId, childId: first.childId })).json.child;
  assert.equal(child.usageSource, "estimated");
  assert.equal(child.usageUsd, 0.0014442);
  const costs = (await host.list({ conversationId: request.conversationId })).json.costSummary;
  assert.equal(costs.reportedChildren, 0);
  assert.equal(costs.estimatedChildren, 1);
  assert.equal(costs.unreportedChildren, 0);
  assert.equal(child.usageSpeed.method, "pi-request-duration-v1");
  assert.equal(child.usageSpeed.meanTokensPerSecond, 262);
  await ownerSend(host, { ...request, childId: first.childId, message: "Continue" });
  child = (await host.read({ conversationId: request.conversationId, childId: first.childId })).json.child;
  assert.equal(child.usageSource, "estimated");
  assert.ok(Math.abs(child.usageUsd - 0.00371994) < 1e-10);
});

test("cancellation reconciles the next job while a completed turn is being persisted", { timeout: 10_000 }, async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-cancel-usage-race-"));
  const usageHome = path.join(rootDir, "usage-home");
  const logs = path.join(usageHome, "grok-home", "logs");
  await fs.mkdir(logs, { recursive: true });
  await fs.writeFile(path.join(logs, "turn.jsonl"), JSON.stringify({ usage: {
    prompt_tokens: 100, cached_prompt_tokens: 90, completion_tokens: 5, model_elapsed_ms: 1000 } }) + "\n");
  let childId, releasePersist, persistEntered, cancelEntered;
  const held = new Promise(resolve => { releasePersist = resolve; });
  const persisting = new Promise(resolve => { persistEntered = resolve; });
  const cancelling = new Promise(resolve => { cancelEntered = resolve; });
  const calls = [];
  let currentJob = "job-1";
  const host = createAcpChildTaskHost({ rootDir, storeFactory(options) {
    const store = createChildTaskStore(options);
    return { ...store,
      async create(request) { const result = await store.create(request); childId = result.childId; return result; },
      async appendMessage(request) {
        if (request.actor === "agent") { persistEntered(); await held; }
        return store.appendMessage(request);
      },
    };
  } });
  t.after(async () => { releasePersist(); await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test agent",
    admission: { admittedBy: "fixture", roleId: "readonly", evidence: "fixture" },
    readOnlyRole: { admittedBy: "fixture", roleId: "readonly", evidence: "fixture" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => ({ sessionId: "session-1", connectionId: "connection-1", jobId: currentJob,
      provider: "test-agent", model: "test-model" }),
    sendMessage: async ({ captureUsageArtifact }) => {
      const usageCaptured = await captureUsageArtifact({ agentKind: "grok", root: usageHome });
      currentJob = "job-2";
      return { turnComplete: true, sessionClosed: false, nextJobId: currentJob,
        messages: [{ messageId: "reply-1", actor: "agent", text: "complete" }], usageCaptured };
    },
    cancel: async ({ jobId }) => {
      calls.push(jobId);
      cancelEntered();
      return { cancelled: jobId === currentJob, reconciled: jobId === currentJob, jobId, descendants: [] };
    },
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const request = { conversationId: "parent-task", agentKind: "test-agent", targetMode: "read-only",
    acknowledgedDirectBranch: false, agentConfig, message: "Inspect" };
  const grant = await host.commitOwnerDirectSend(request);
  assert.equal(grant.ok, true, grant.error);
  const send = host.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
  await Promise.race([persisting, send.then(result => {
    throw new Error(`the send settled before persistence was held: ${result.error ?? "unexpected completion"}`);
  })]);
  const cancel = host.cancel({ conversationId: "parent-task", childId });
  await cancelling;
  releasePersist();
  const [sent, cancelled] = await Promise.all([send, cancel]);
  assert.equal(sent.ok, true, sent.error);
  assert.equal(cancelled.ok, true, cancelled.error);
  assert.deepEqual(calls, ["job-1", "job-2"]);
  const child = (await host.read({ conversationId: "parent-task", childId })).json.child;
  assert.equal(child.status, "cancelled");
  assert.equal(child.usageTokens.inputTokens, 10);
  assert.equal(child.usageTokens.cacheReadTokens, 90);
  assert.equal(child.usageSpeed.requestCount, 1);
});

test("a turn that throws after the provider spent tokens still stores the split", { timeout: 10_000 }, async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-failed-usage-"));
  const usageHome = path.join(rootDir, "usage-home");
  const logs = path.join(usageHome, "grok-home", "logs");
  await fs.mkdir(logs, { recursive: true });
  await fs.writeFile(path.join(logs, "turn.jsonl"), JSON.stringify({ usage: {
  prompt_tokens: 120, cached_prompt_tokens: 90, completion_tokens: 30, model_elapsed_ms: 1000 } }) + "\n");
  let childId;
  const host = createAcpChildTaskHost({ rootDir, storeFactory(options) {
    const store = createJournalStore(options);
    return { ...store, async create(request) { const result = await store.create(request); childId = result.childId; return result; } };
  } });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test agent",
    admission: { admittedBy: "fixture", roleId: "readonly", evidence: "fixture" },
    readOnlyRole: { admittedBy: "fixture", roleId: "readonly", evidence: "fixture" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => ({ sessionId: "session-1", connectionId: "connection-1", jobId: "job-1",
      provider: "test-agent", model: "test-model" }),
    sendMessage: async ({ captureUsageArtifact }) => {
      // The turn fails after the provider consumed tokens. The adapter
      // captured the split before it released the child's home and attached
      // it to the error.
      const usageCaptured = await captureUsageArtifact({ agentKind: "grok", root: usageHome });
      const error = new Error("the provider stream broke");
      error.usageArtifact = { agentKind: "grok", root: usageHome };
      error.usageCaptured = { ...usageCaptured, cost: { amount: 0.02, source: "estimated",
        observedAt: "2026-11-06T10:00:00.000Z" } };
      error.sessionClosed = true;
      error.cleanupComplete = true;
      throw error;
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const request = { conversationId: "parent-task", agentKind: "test-agent", targetMode: "read-only",
    acknowledgedDirectBranch: false, agentConfig, message: "Inspect" };
  const grant = await host.commitOwnerDirectSend(request);
  assert.equal(grant.ok, true, grant.error);
  const sent = await host.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
  assert.equal(sent.ok, false, "a failed turn is never a reported success");
  const child = (await host.read({ conversationId: "parent-task", childId })).json.child;
  assert.equal(child.status, "reconciliation-required");
  // The split the failed turn already cost is stored, not lost with the turn.
  assert.equal(child.usageTokens.inputTokens, 30);
  assert.equal(child.usageTokens.outputTokens, 30);
  assert.equal(child.usageTokens.cacheReadTokens, 90);
  assert.equal(child.usageUsd, 0.02);
  assert.equal(child.usageSource, "estimated");
  assert.equal(child.usageObservedAt, "2026-11-06T10:00:00.000Z");
  assert.equal(child.lastFailure.diagnostic.sessionClosed, true);
  assert.equal(child.lastFailure.diagnostic.cleanupComplete, true);
});

test("cancellation preserves an already failed turn when its exact session closed cleanly", { timeout: 10_000 }, async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-cancel-failed-turn-"));
  let childId, releaseCapture, captureEntered, cancelEntered, adapterSettled;
  const hold = new Promise(resolve => { releaseCapture = resolve; });
  const captured = new Promise(resolve => { captureEntered = resolve; });
  const cancelling = new Promise(resolve => { cancelEntered = resolve; });
  const settled = new Promise(resolve => { adapterSettled = resolve; });
  const host = createAcpChildTaskHost({ rootDir, storeFactory(options) {
    const store = createChildTaskStore(options);
    return { ...store, async create(request) { const result = await store.create(request); childId = result.childId; return result; } };
  } });
  t.after(async () => { releaseCapture(); await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test agent",
    admission: { admittedBy: "fixture", roleId: "readonly", evidence: "fixture" },
    readOnlyRole: { admittedBy: "fixture", roleId: "readonly", evidence: "fixture" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => ({ sessionId: "failed-session", connectionId: "failed-connection", jobId: "failed-job",
      provider: "test-agent", model: "test-model" }),
    sendMessage: async () => {
      captureEntered(); await hold; adapterSettled();
      return { turnComplete: false, sessionClosed: true, cleanupComplete: true, cancelled: false,
        terminalSummary: { outcome: "FAILED", completeness: "COMPLETE", reason: "REMOTE_ERROR" }, messages: [] };
    },
    cancel: async ({ jobId }) => {
      cancelEntered(); await settled;
      return { cancelled: false, reconciled: true, jobId, descendants: [] };
    },
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const request = { conversationId: "parent-task", agentKind: "test-agent", targetMode: "read-only",
    acknowledgedDirectBranch: false, agentConfig, message: "Inspect" };
  const grant = await host.commitOwnerDirectSend(request);
  assert.equal(grant.ok, true, grant.error);
  const send = host.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
  await captured;
  const cancel = host.cancel({ conversationId: "parent-task", childId });
  await cancelling;
  releaseCapture();
  const [sent, stopped] = await Promise.all([send, cancel]);
  assert.equal(sent.ok, false, "the original failed turn remains a failure");
  assert.equal(stopped.ok, true, stopped.error);
  assert.equal(stopped.json.status, "failed");
  assert.equal(stopped.json.cancelled, false);
  assert.equal(stopped.json.alreadyTerminal, true);
  assert.equal(stopped.json.cleanupConfirmed, true);
  assert.equal((await host.read({ conversationId: "parent-task", childId })).json.child.status, "failed");
});

test("read-only child continuity supports reply, follow-up, cancellation, and labelled reopening", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-child-continuity-"));
  const sends = [];
  const cancellations = [];
  let sessionNumber = 0;
  let replyNumber = 0;
  let followUpStarted, releaseFollowUp;
  const followUpEntered = new Promise(resolve => { followUpStarted = resolve; });
  const followUpHold = new Promise(resolve => { releaseFollowUp = resolve; });

  try {
    const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
    host.registerAgentAdapter({
      kind: "test-agent",
      label: "Test agent",
      admission: { admittedBy: "continuity test", roleId: "test-readonly", evidence: "fake adapter" },
      readOnlyRole: { admittedBy: "continuity test", roleId: "test-readonly", evidence: "fake adapter" },
      readinessCheck: async () => ({
        eligible: true,
        status: "ready",
        expectedVersion: "1",
        installedVersion: "1",
        expectedCliVersion: "1",
        installedCliVersion: "1",
        runtimeIdentityVerified: true,
        confinementVerified: true,
        runtimeRevision: agentConfig.runtimeRevision,
        modelOptions,
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
      }),
      discoverModelOptions: async () => ({ refreshed: false }),
      resolveTarget: async () => ({ target: "/workspace" }),
      createSession: async () => {
        sessionNumber += 1;
        return { sessionId: `session-${sessionNumber}`, connectionId: `connection-${sessionNumber}`,
          jobId: `job-${sessionNumber}-0`, provider: "test-agent", model: "test-model" };
      },
      sendMessage: async (request) => {
        replyNumber += 1;
        sends.push({ childId: request.childId, sessionId: request.sessionId,
          jobId: request.jobId, text: request.text });
        if (request.text === "Now verify the same session") { followUpStarted(); await followUpHold; }
        return {
          messages: [{ messageId: `reply-${replyNumber}`, actor: "agent",
            text: `reply ${replyNumber}: ${request.text}` }],
          turnComplete: true,
          sessionClosed: false,
          cleanupComplete: false,
          nextJobId: `job-${sessionNumber}-${replyNumber}`,
        };
      },
      cancel: async (request) => {
        cancellations.push(request);
        return { cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] };
      },
      shutdown: async () => ({ confirmedEmpty: true }),
    });

    const base = { conversationId: "parent-task", agentKind: "test-agent",
      targetMode: "read-only", acknowledgedDirectBranch: false, agentConfig };
    const initial = await ownerSend(host, { ...base, message: "Inspect the continuity boundary" });
    assert.equal(initial.status, "running");
    assert.equal(initial.continued, false);

    const firstRead = await host.read({ conversationId: base.conversationId,
      childId: initial.childId });
    assert.equal(firstRead.ok, true, firstRead.error);
    assert.equal(firstRead.json.child.binding.sessionId, "session-1");
    assert.equal(firstRead.json.child.messages.filter((message) => message.actor === "agent").length, 1);
    assert.ok(firstRead.json.child.messages.find((message) => message.actor === "agent")?.text.trim());

    const liveReopenAttempt = await host.commitOwnerDirectSend({ ...base, reopenChildId: initial.childId,
      label: "Premature replacement", message: "Try to reopen a live child" });
    assert.equal(liveReopenAttempt.ok, true, liveReopenAttempt.error);
    const liveReopenResult = await host.send({ ...base, reopenChildId: initial.childId,
      label: "Premature replacement", message: "Try to reopen a live child",
      ownerDirectToken: liveReopenAttempt.json.ownerDirectToken });
    assert.equal(liveReopenResult.ok, false);
    assert.match(liveReopenResult.error, /still open/);

    const followUpPromise = ownerSend(host, { ...base, childId: initial.childId,
      label: "Verify same session", message: "Now verify the same session" });
    await followUpEntered;
    const during = (await host.list({ conversationId: base.conversationId })).json.children
      .find(child => child.childId === initial.childId);
    assert.equal(during.label, "Inspect the continuity boundary", "the original session identity stays unchanged");
    assert.equal(during.currentPurpose, "Verify same session");
    assert.equal(during.activityState, "working");
    releaseFollowUp();
    const followUp = await followUpPromise;
    assert.equal(followUp.childId, initial.childId);
    assert.equal(followUp.continued, true);
    assert.equal(followUp.status, "running");
    assert.equal(sends[0].sessionId, "session-1");
    assert.equal(sends[1].sessionId, "session-1");

    const selection = { conversationId: base.conversationId,
      agentKinds: [base.agentKind], agentConfigs: [agentConfig] };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    assert.equal((await host.grantCommit({ ...selection, threadId: base.conversationId,
      turnId: "continuity-turn", intentId: prepared.json.intentId })).ok, true);
    // Refused on the immutable binding without affecting unrelated children.
    const contradictoryAgent = await host.codexSend({ conversationId: base.conversationId,
      sourceThreadId: base.conversationId, sourceTurnId: "continuity-turn",
      sourceHostId: "local", sourceCallId: "contradictory-agent-follow-up",
      childId: initial.childId, agentKind: "other-agent", message: "Do not deliver" });
    assert.equal(contradictoryAgent.ok, false);
    assert.match(contradictoryAgent.error, /does not match the exact child binding/);
    const childOnlyFollowUp = await host.codexSend({ conversationId: base.conversationId,
      sourceThreadId: base.conversationId, sourceTurnId: "continuity-turn",
      sourceHostId: "local", sourceCallId: "child-only-follow-up",
      childId: initial.childId, message: "Derive the agent from this exact child" });
    assert.equal(childOnlyFollowUp.ok, true, childOnlyFollowUp.error);
    assert.equal(childOnlyFollowUp.json.childId, initial.childId);
    assert.equal(childOnlyFollowUp.json.continued, true);

    const followedRead = await host.read({ conversationId: base.conversationId,
      childId: initial.childId });
    assert.equal(followedRead.ok, true, followedRead.error);
    assert.equal(followedRead.json.child.currentPurpose, "Derive the agent from this exact child", "a follow-up without a purpose uses its first line");
    assert.equal(followedRead.json.child.binding.sessionId, "session-1");
    assert.equal(followedRead.json.child.messages.filter((message) => message.actor === "agent").length, 3);
    assert.ok(followedRead.json.child.messages.filter((message) => message.actor === "agent")
      .every((message) => message.text.trim().length > 0));

    const cancelled = await host.cancel({ conversationId: base.conversationId,
      childId: initial.childId });
    assert.equal(cancelled.ok, true, cancelled.error);
    assert.deepEqual(cancelled.json, { childId: initial.childId, status: "cancelled", cancelled: true,
      agentKind: "test-agent", label: "Inspect the continuity boundary" });
    assert.equal(cancellations.length, 1);
    assert.equal(cancellations[0].childId, initial.childId);
    assert.equal(cancellations[0].sessionId, "session-1");
    assert.equal(sends[1].jobId, "job-1-1");
    assert.equal(sends[2].jobId, "job-1-2");
    assert.equal(cancellations[0].jobId, "job-1-3");

    const purposeLabel = "Continue provider-catalog investigation";
    const reopened = await ownerSend(host, { ...base, reopenChildId: initial.childId,
      label: purposeLabel, message: "Resume this purpose in a replacement session" });
    assert.notEqual(reopened.childId, initial.childId);
    assert.equal(reopened.continued, false);
    assert.equal(reopened.status, "running");

    const reopenedRead = await host.read({ conversationId: base.conversationId,
      childId: reopened.childId });
    assert.equal(reopenedRead.ok, true, reopenedRead.error);
    assert.equal(reopenedRead.json.child.label, purposeLabel);
    assert.equal(reopenedRead.json.child.reopenedFromChildId, initial.childId);
    assert.equal(reopenedRead.json.child.binding.sessionId, "session-2");
    assert.notEqual(reopenedRead.json.child.binding.sessionId, followedRead.json.child.binding.sessionId);
    assert.ok(reopenedRead.json.child.messages.find((message) => message.actor === "agent")?.text.trim());

    const listed = await host.list({ conversationId: base.conversationId });
    assert.equal(listed.ok, true, listed.error);
    const listedReplacement = listed.json.children.find((child) => child.childId === reopened.childId);
    assert.equal(listedReplacement?.label, purposeLabel);
    assert.equal(listedReplacement?.reopenedFromChildId, initial.childId);

    const replacementCancelled = await host.cancel({ conversationId: base.conversationId,
      childId: reopened.childId });
    assert.equal(replacementCancelled.ok, true, replacementCancelled.error);
    assert.equal(cancellations[1].childId, reopened.childId);
    assert.equal(cancellations[1].sessionId, "session-2");
  } finally {
    releaseFollowUp();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

// Nothing in this host keys a session by agent kind: the service keys live
// children by child ID, each adapter keys its own sessions the same way, and
// each confined launch is its own process group. So one agent can hold
// several sessions at once in one parent task, each with its own transcript,
// and independent same-agent fan-out remains allowed. Earlier live measurements
// for claude-code and opencode are recorded in
// docs/agents/acp-eager-session-stability.md.
test("one ACP agent holds several concurrent children in one parent task", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-child-parallel-"));
  const sessionsByChild = new Map();
  const sends = [];
  const cancellations = [];
  let sessionNumber = 0;
  let replyNumber = 0;

  try {
    const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
    host.registerAgentAdapter({
      kind: "test-agent",
      label: "Test agent",
      admission: { admittedBy: "parallel test", roleId: "test-readonly", evidence: "fake adapter" },
      readOnlyRole: { admittedBy: "parallel test", roleId: "test-readonly", evidence: "fake adapter" },
      readinessCheck: async () => ({
        eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
        expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true,
        confinementVerified: true, runtimeRevision: agentConfig.runtimeRevision, modelOptions,
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
      }),
      discoverModelOptions: async () => ({ refreshed: false }),
      resolveTarget: async () => ({ target: "/workspace" }),
      createSession: async ({ childId }) => {
        // A real adapter refuses a second session for one child and accepts
        // any number of children; the fake must behave the same way or the
        // test proves nothing about the shape it is guarding.
        assert.equal(sessionsByChild.has(childId), false, "one session per child");
        sessionNumber += 1;
        const session = { sessionId: `session-${sessionNumber}`,
          connectionId: `connection-${sessionNumber}`, jobId: `job-${sessionNumber}-0`,
          provider: "test-agent", model: "test-model" };
        sessionsByChild.set(childId, session);
        return session;
      },
      sendMessage: async (request) => {
        replyNumber += 1;
        sends.push({ childId: request.childId, sessionId: request.sessionId, text: request.text });
        return { messages: [{ messageId: `reply-${replyNumber}`, actor: "agent",
          text: `${request.sessionId} answered: ${request.text}` }],
          turnComplete: true, sessionClosed: false, cleanupComplete: false,
          nextJobId: `${request.sessionId}-next-${replyNumber}` };
      },
      cancel: async (request) => {
        cancellations.push(request);
        return { cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] };
      },
      shutdown: async () => ({ confirmedEmpty: true }),
    });

    const base = { conversationId: "parent-task", agentKind: "test-agent",
      targetMode: "read-only", acknowledgedDirectBranch: false, agentConfig };

    const reviewer = await ownerSend(host, { ...base, label: "Reviewer seat",
      message: "Review the change" });
    const critic = await ownerSend(host, { ...base, label: "Critic seat",
      message: "Argue the other side" });
    assert.notEqual(reviewer.childId, critic.childId);
    assert.equal(reviewer.status, "running");
    assert.equal(critic.status, "running");

    const listed = await host.list({ conversationId: base.conversationId });
    assert.equal(listed.ok, true, listed.error);
    const both = listed.json.children.filter((child) => child.agentKind === "test-agent");
    assert.equal(both.length, 2);
    assert.deepEqual(both.map((child) => child.label).sort(), ["Critic seat", "Reviewer seat"]);

    const reviewerSession = sessionsByChild.get(reviewer.childId).sessionId;
    const criticSession = sessionsByChild.get(critic.childId).sessionId;
    assert.notEqual(reviewerSession, criticSession);

    // A follow-up reaches exactly one of them, and the other transcript does
    // not grow: two seats of one agent are two conversations, not one.
    const followUp = await ownerSend(host, { ...base, childId: reviewer.childId,
      message: "Only the reviewer hears this" });
    assert.equal(followUp.continued, true);
    assert.equal(sends.filter((send) => send.sessionId === reviewerSession).length, 2);
    assert.equal(sends.filter((send) => send.sessionId === criticSession).length, 1);
    const criticRead = await host.read({ conversationId: base.conversationId, childId: critic.childId });
    assert.equal(criticRead.ok, true, criticRead.error);
    assert.equal(criticRead.json.child.messages.filter((message) => message.actor === "agent").length, 1);

    // Closing one seat leaves the other live and usable.
    const closed = await host.cancel({ conversationId: base.conversationId, childId: reviewer.childId });
    assert.equal(closed.ok, true, closed.error);
    assert.equal(cancellations.length, 1);
    assert.equal(cancellations[0].sessionId, reviewerSession);
    const afterClose = await ownerSend(host, { ...base, childId: critic.childId,
      message: "The critic is still open" });
    assert.equal(afterClose.continued, true);
    assert.equal(afterClose.status, "running");

    // Independent same-agent children need no intervening read.
    const selection = { conversationId: base.conversationId,
      agentKinds: [base.agentKind], agentConfigs: [agentConfig] };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    assert.equal((await host.grantCommit({ ...selection, threadId: base.conversationId,
      turnId: "parallel-turn", intentId: prepared.json.intentId })).ok, true);
    const codexBase = { conversationId: base.conversationId, sourceThreadId: base.conversationId,
      sourceTurnId: "parallel-turn", sourceHostId: "local", agentKind: base.agentKind };

    const firstSeat = await host.codexSend({ ...codexBase, sourceCallId: "seat-one",
      purposeLabel: "First seat", message: "Take the first seat" });
    assert.equal(firstSeat.ok, true, firstSeat.error);
    const secondSeat = await host.codexSend({ ...codexBase, sourceCallId: "seat-two",
      purposeLabel: "Second seat", message: "Take the second seat" });
    assert.equal(secondSeat.ok, true, secondSeat.error);
    assert.notEqual(secondSeat.json.childId, firstSeat.json.childId);
    assert.equal(secondSeat.json.status, "running");

    const turnChildren = (await host.list({ conversationId: base.conversationId })).json.children
      .filter((child) => child.status === "running" && child.agentKind === "test-agent");
    assert.equal(turnChildren.length, 3);
    assert.equal(new Set([...sessionsByChild.values()].map((session) => session.sessionId)).size,
      sessionsByChild.size);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test("provider-reported wire cost is preserved against a conflicting estimated artifact cost across turns", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-wire-reported-cost-"));
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  let turn = 0;
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test agent", readOnlyRole: { roleId: "readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => ({ sessionId: "session-1", connectionId: "connection-1", jobId: "job-1",
      provider: "test-agent", model: "test-model" }),
    sendMessage: async () => {
      turn += 1;
      const wireCost = turn === 1 ? 0.05 : 0.08;
      const wireAt = turn === 1 ? "2026-11-06T10:00:05.000Z" : "2026-11-06T10:01:05.000Z";
      const artifactCost = turn === 1 ? 0.001 : 0.002;
      const artifactAt = turn === 1 ? "2026-11-06T10:00:00.000Z" : "2026-11-06T10:01:00.000Z";
      return {
        turnComplete: true,
        sessionClosed: false,
        nextJobId: `job-${turn + 1}`,
        messages: [{ messageId: `reply-${turn}`, actor: "agent", text: "ok" }],
        usageUsd: wireCost,
        usageSource: "provider-reported",
        usageObservedAt: wireAt,
        usageObservation: {
          update: { sessionUpdate: "usage_update", used: 100 * turn, size: 1000 },
          at: wireAt,
        },
        usageCaptured: {
          tokens: { inputTokens: 50 * turn, outputTokens: 20 * turn, source: "agent-artifact", observedAt: artifactAt },
          cost: { amount: artifactCost, source: "estimated", observedAt: artifactAt },
        },
      };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const request = { conversationId: "parent-task", agentKind: "test-agent", targetMode: "read-only",
    acknowledgedDirectBranch: false, agentConfig, message: "Inspect" };
  const first = await ownerSend(host, request);
  let child = (await host.read({ conversationId: request.conversationId, childId: first.childId })).json.child;
  // Stronger reported wire cost is retained and not overwritten by the lower artifact estimate.
  assert.equal(child.usageSource, "provider-reported");
  assert.equal(child.usageUsd, 0.05);
  assert.equal(child.usageObservedAt, "2026-11-06T10:00:05.000Z");
  // Older artifact merged with newer wire timestamp preserves the newer wire timestamp.
  assert.equal(child.usageTokens.observedAt, "2026-11-06T10:00:05.000Z");
  assert.equal(child.usageTokens.agentReportedTokens, 100);
  assert.equal(child.usageTokens.inputTokens, 50);

  // Turn 2: A subsequent turn where cumulative wire cost increases but artifact estimate is lower
  // than prior wire cost must not trip cumulative-decrease or mark reconciliation.
  await ownerSend(host, { ...request, childId: first.childId, message: "Follow-up" });
  child = (await host.read({ conversationId: request.conversationId, childId: first.childId })).json.child;
  assert.equal(child.status, "running");
  assert.equal(child.usageSource, "provider-reported");
  assert.equal(child.usageUsd, 0.08);
  assert.equal(child.usageObservedAt, "2026-11-06T10:01:05.000Z");
  assert.equal(child.usageTokens.observedAt, "2026-11-06T10:01:05.000Z");
  assert.equal(child.usageTokens.agentReportedTokens, 200);
  assert.equal(child.usageTokens.inputTokens, 100);
});

test("artifact-only later turn preserves stored provider-reported cost and handles actual reported decrease honestly", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-artifact-only-turn-"));
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  let turn = 0;
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test agent", readOnlyRole: { roleId: "readonly" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => ({ sessionId: "session-1", connectionId: "connection-1", jobId: "job-1",
      provider: "test-agent", model: "test-model" }),
    sendMessage: async ({ text }) => {
      turn += 1;
      if (turn === 1) {
        // Turn 1: Wire provides provider-reported cost.
        return {
          turnComplete: true, sessionClosed: false, nextJobId: `job-${turn + 1}`,
          messages: [{ messageId: `reply-${turn}`, actor: "agent", text: "turn 1" }],
          usageUsd: 0.05,
          usageSource: "provider-reported",
          usageObservedAt: "2026-11-06T10:00:05.000Z",
          usageObservation: { update: { sessionUpdate: "usage_update", used: 100, size: 1000 }, at: "2026-11-06T10:00:05.000Z" },
        };
      }
      if (turn === 2) {
        // Turn 2: Artifact-only later turn with no wire cost and a lower estimate.
        return {
          turnComplete: true, sessionClosed: false, nextJobId: `job-${turn + 1}`,
          messages: [{ messageId: `reply-${turn}`, actor: "agent", text: "turn 2" }],
          usageCaptured: {
            tokens: { inputTokens: 100, outputTokens: 40, source: "agent-artifact", observedAt: "2026-11-06T10:01:00.000Z" },
            cost: { amount: 0.002, source: "estimated", observedAt: "2026-11-06T10:01:00.000Z" },
          },
        };
      }
      // Turn 3: Test honest handling of a lower newer actual reported cumulative value.
      const lowerReported = text === "Decrease reported";
      return {
        turnComplete: true, sessionClosed: false, nextJobId: `job-${turn + 1}`,
        messages: [{ messageId: `reply-${turn}`, actor: "agent", text: "turn 3" }],
        usageUsd: lowerReported ? 0.03 : 0.09,
        usageSource: "provider-reported",
        usageObservedAt: "2026-11-06T10:02:00.000Z",
      };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const request = { conversationId: "parent-task", agentKind: "test-agent", targetMode: "read-only",
    acknowledgedDirectBranch: false, agentConfig, message: "Turn 1" };
  const first = await ownerSend(host, request);
  let child = (await host.read({ conversationId: request.conversationId, childId: first.childId })).json.child;
  assert.equal(child.usageSource, "provider-reported");
  assert.equal(child.usageUsd, 0.05);

  // Turn 2 (Artifact-only later turn): No wire cost, only estimated artifact (0.002 < 0.05).
  // Stronger stored reported cost must NOT be overwritten, and store must NOT reject lower estimate.
  await ownerSend(host, { ...request, childId: first.childId, message: "Turn 2 artifact only" });
  child = (await host.read({ conversationId: request.conversationId, childId: first.childId })).json.child;
  assert.equal(child.status, "running");
  assert.equal(child.usageSource, "provider-reported");
  assert.equal(child.usageUsd, 0.05);
  assert.equal(child.usageTokens.inputTokens, 100);

  // Turn 3: An actual reported cumulative value that decreased (0.03 < 0.05) is handled honestly
  // as a cumulative conflict that marks the child task for reconciliation.
  const turn3 = await host.commitOwnerDirectSend({ ...request, childId: first.childId, message: "Decrease reported" });
  assert.equal(turn3.ok, true);
  const sent3 = await host.send({ ...request, childId: first.childId, message: "Decrease reported", ownerDirectToken: turn3.json.ownerDirectToken });
  assert.equal(sent3.ok, false);
  assert.match(sent3.error, /observed cumulative usage cannot decrease/);
  child = (await host.read({ conversationId: request.conversationId, childId: first.childId })).json.child;
  assert.equal(child.status, "reconciliation-required");
});
