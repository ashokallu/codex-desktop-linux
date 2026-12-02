import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { catalogSelectionRefused } from "./host-catalog-lease.mjs";

const model = id => ({ id, label: id, effortOptions: [{ id: "max", label: "Max" }] });
const selected = model("xiaomi-token-plan-sgp/mimo-v2.6-pro");
const sibling = model("xiaomi-token-plan-sgp/mimo-v2.6-flash");
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

for (const change of ["sibling-removed", "reordered", "selected-removed", "effort-removed", "admission-changed", "confinement-lost", "preflight-refused"]) {
  test(`OpenCode grant dispatch after ${change}`, async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "mimo-dispatch-"));
    let options = [selected, sibling], runtimeRevision = "a".repeat(64), confined = true;
    let starts = 0, sends = 0, context;
    const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
    const role = { admittedBy: "provider-free fixture", roleId: "fixture", evidence: "no provider calls" };
    host.registerAgentAdapter({ kind: "opencode", label: "OpenCode", admission: role, readOnlyRole: role,
      readinessCheck: async value => { context = value; return { eligible: true, status: "ready",
        installedVersion: "2.2.5", installedCliVersion: "2.2.5", runtimeIdentityVerified: true,
        confinementVerified: confined, runtimeRevision, modelOptions: options,
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }; },
      discoverModelOptions: async () => ({ refreshed: false }),
      resolveTarget: async () => ({ target: "/workspace" }),
      createSession: async ({ selection }) => {
        starts++;
        if (change === "preflight-refused") throw catalogSelectionRefused("selected route unavailable");
        return { sessionId: "s", connectionId: "c", jobId: "j", provider: "opencode", model: selection.modelId };
      },
      sendMessage: async () => { sends++; return { messages: [{ messageId: "reply", actor: "agent", text: "fixture reply" }],
        turnComplete: true, sessionClosed: true, cleanupComplete: true }; },
      cancel: async () => ({ cancelled: true, reconciled: true }),
      shutdown: async () => ({ confirmedEmpty: true }),
    });
    const config = { kind: "opencode", modelId: selected.id, effortId: "max",
      catalogRevision: digest(options), runtimeRevision };
    const selection = { conversationId: "thread", agentKinds: ["opencode"], agentConfigs: [config] };
    try {
      const prepared = await host.prepareGrant(selection);
      assert.equal(prepared.ok, true, prepared.error);
      assert.equal((await host.grantCommit({ ...selection, threadId: "thread", turnId: "turn",
        intentId: prepared.json.intentId })).ok, true);
      if (change === "sibling-removed") options = [selected];
      if (change === "reordered") options = [sibling, selected];
      if (change === "selected-removed") options = [sibling];
      if (change === "effort-removed") options = [{ ...selected, effortOptions: [{ id: "high", label: "High" }] }, sibling];
      if (change === "admission-changed") runtimeRevision = "b".repeat(64);
      if (change === "confinement-lost") confined = false;
      const result = await host.codexSend({ conversationId: "thread", sourceThreadId: "thread", sourceTurnId: "turn",
        sourceHostId: "local", sourceCallId: "dispatch", agentKind: "opencode", modelId: selected.id,
        effortId: "max", message: "provider-free fixture", targetMode: "read-only" });
      const allowed = ["sibling-removed", "reordered"].includes(change);
      assert.equal(result.ok, allowed, result.error);
      assert.deepEqual(context, { modelId: selected.id, fresh: true }, "dispatch verifies its selected route explicitly");
      assert.equal(sends, allowed ? 1 : 0);
      assert.equal(starts, allowed || change === "preflight-refused" ? 1 : 0);
      if (change === "preflight-refused") {
        assert.equal(result.delivery, "not-dispatched");
        const read = await host.read({ conversationId: "thread", childId: result.childId });
        assert.equal(read.json.child.status, "failed");
        assert.equal(read.json.child.lastFailure.diagnostic.cleanupComplete, true);
      }
    } finally { await host.shutdown(); await rm(rootDir, { recursive: true, force: true }); }
  });
}

test('a broad OpenCode refresh returns verified models while a sibling is still probing', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-opencode-partial-'));
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, inventoryAdapterDeadlineMs: 1_000 });
  const slow = Promise.withResolvers();
  const started = [];
  const choices = [];
  let slowSettled = false;
  let drainedAfterProbe = false;
  const noop = async () => ({});
  host.registerAgentAdapter({
    kind: 'opencode', label: 'OpenCode', role: { roleId: 'test' },
    inventoryModelIds: [selected.id, sibling.id],
    readinessCheck: async () => ({ eligible: choices.length > 0, status: 'ready',
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: 'a'.repeat(64),
      modelOptions: [...choices], modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async ({ modelIds: [modelId] }) => {
      started.push(modelId);
      if (modelId === sibling.id) {
        const result = await slow.promise;
        slowSettled = true;
        return result;
      }
      choices.push(selected);
      return { refreshed: true };
    },
    resolveTarget: noop, createSession: noop, sendMessage: noop, cancel: noop,
    shutdown: async () => {
      drainedAfterProbe = slowSettled;
      return { confirmedEmpty: true };
    },
  });
  try {
    const result = await host.refreshAgentModels({ kind: 'opencode', automatic: true });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.json.modelOptions.map(option => option.id), [selected.id]);
    assert.deepEqual(started, [selected.id, sibling.id]);
    assert.equal(slowSettled, false);
    const closing = host.shutdown();
    await new Promise(resolve => setImmediate(resolve));
    slow.resolve({ refreshed: false });
    assert.equal((await closing).confirmedEmpty, true);
    assert.equal(drainedAfterProbe, true);
  } finally {
    slow.resolve({ refreshed: false });
    await new Promise(resolve => setImmediate(resolve));
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('timed-out OpenCode refreshes do not start queued probes later', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-opencode-queue-'));
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, inventoryAdapterDeadlineMs: 100 });
  const started = [];
  const releases = [];
  const noop = async () => ({});
  host.registerAgentAdapter({
    kind: 'opencode', label: 'OpenCode', role: { roleId: 'test' },
    inventoryModelIds: ['fixture/a', 'fixture/b', 'fixture/c'],
    readinessCheck: noop,
    discoverModelOptions: ({ modelIds }) => new Promise(resolve => {
      started.push(modelIds[0]);
      releases.push(resolve);
    }),
    resolveTarget: noop, createSession: noop, sendMessage: noop,
    cancel: noop, shutdown: noop,
  });
  try {
    const requests = ['fixture/a', 'fixture/b', 'fixture/c'].map(modelId =>
      host.refreshAgentModels({ kind: 'opencode', modelIds: [modelId] }));
    await Promise.all(requests);
    assert.equal(started.length, 2);
    releases[0]({ refreshed: false });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(started.length, 2, 'an expired queued refresh must not start a provider probe');
  } finally {
    for (const release of releases) release({ refreshed: false });
    await new Promise(resolve => setImmediate(resolve));
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('grant preparation discovers only the selected OpenCode model', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-opencode-grant-'));
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, inventoryAdapterDeadlineMs: 1000 });
  const probed = [];
  const readinessModels = [];
  const noop = async () => ({});
  host.registerAgentAdapter({
    kind: 'opencode', label: 'OpenCode', role: { roleId: 'test' },
    inventoryModelIds: ['fixture/a', 'fixture/b', 'fixture/c'],
    readinessCheck: async (context) => { readinessModels.push(context?.modelIds); return { eligible: false, status: 'model-discovery-required', modelDiscoveryRequired: true }; },
    discoverModelOptions: async ({ modelIds }) => {
      probed.push(...modelIds);
      return { refreshed: false };
    },
    resolveTarget: noop, createSession: noop, sendMessage: noop,
    cancel: noop, shutdown: noop,
  });
  try {
    await host.prepareGrant({ projectRoot: process.cwd(), agentKinds: ['opencode'], agentConfigs: [{
      kind: 'opencode', modelId: 'fixture/a', effortId: 'max',
      catalogRevision: 'a'.repeat(64), runtimeRevision: 'b'.repeat(64),
    }] });
    assert.ok(probed.length > 0, 'grant preparation reached discovery');
    assert.deepEqual(readinessModels[0], ['fixture/a']);
    assert.deepEqual(probed, ['fixture/a']);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
