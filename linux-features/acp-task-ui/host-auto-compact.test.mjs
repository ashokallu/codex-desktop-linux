import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore as createChildTaskStoreV2 } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";

// Provider-free automatic-compaction regression coverage. A fake route
// reports provider-style usage through the same durable context window the
// service reads at turn settlement. Supported routes now default on, so the
// 35% verified high-water must queue one literal /compact at the next turn
// boundary without any explicit opt-in, and a route whose reported pair is not
// a verified occupancy (Claude Code turn totals) is scheduled from the
// labelled host estimate at the 40% best-effort high-water. The same evidence
// never schedules a second /compact, stale/missing evidence never schedules at
// all, and an explicit off survives a host restart.

const modelOptions = [{ id: "test-model", label: "Test model",
  effortOptions: [{ id: "high", label: "High" }], contextLimit: 256000 }];
const catalogRevision = createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex");
const runtimeRevision = "c".repeat(64);

function fakeAdapter({ prompts, usageObservation = null, usageSpeed = null, kind = "mcode" }) {
  return {
    kind,
    label: "Auto-compact test agent",
    resumeNeedsSessionHome: false,
    resumeUnsupported: true,
    toolNetworkIsolation: false,
    readOnlyRole: { roleId: "readonly" },
    worktreeRole: { roleId: "worktree" },
    readinessCheck: async () => ({
      eligible: true,
      status: "ready",
      expectedVersion: "1",
      installedVersion: "1",
      expectedCliVersion: "1",
      installedCliVersion: "1",
      runtimeIdentityVerified: true,
      confinementVerified: true,
      runtimeRevision,
      catalogRevision,
      modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async ({ childId }) => ({
      sessionId: `session-${childId}`,
      connectionId: `conn-${childId}`,
      jobId: `job-${childId}`,
      provider: kind === "mcode" ? "mcode" : kind,
      model: "test-model",
    }),
    sendMessage: async ({ text }) => {
      prompts.push(text);
      const observation = typeof usageObservation === "function"
        ? usageObservation(prompts.length) : usageObservation;
      const speed = typeof usageSpeed === "function" ? usageSpeed(prompts.length) : usageSpeed;
      return { turnComplete: true, sessionClosed: false, cleanupComplete: true,
        nextJobId: "job-next",
        ...(observation === null ? {} : { usageObservation: observation }),
        ...(speed === null ? {} : { usageSpeed: speed }),
        messages: [{ messageId: `reply-${prompts.length}`, actor: "agent", text: "answer" }] };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  };
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return await predicate();
}

test("auto-compact queues one /compact by default at the 35 percent high-water", async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-auto-compact-"));
  const store = createChildTaskStoreV2({ rootDir });
  const prompts = [];
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStoreV2 });
  t.after(async () => {
    try { await host.shutdown(); } catch {}
    await fs.rm(rootDir, { recursive: true, force: true });
  });
  host.registerAgentAdapter(fakeAdapter({ prompts }));

  // No one opted in: the audited supported route is on by default.
  const defaultPrefs = await host.readAutoCompactPreferences();
  assert.equal(defaultPrefs.ok, true, defaultPrefs.error);
  assert.deepEqual(defaultPrefs.json.decisions, []);
  const initialInventory = await host.eligibleAgents({});
  assert.equal(initialInventory.ok, true, initialInventory.error);
  const initialProjection = autoCompactProjection(initialInventory, "mcode");
  assert.equal(initialProjection.defaultOn, true);
  assert.equal(initialProjection.models["test-model"].decision, "absent");
  assert.equal(initialProjection.models["test-model"].enabled, true);

  const agentConfig = { kind: "mcode", modelId: "test-model", effortId: "high",
    catalogRevision, runtimeRevision };
  const request = { conversationId: "parent", agentKind: "mcode", targetMode: "read-only",
    agentConfig, message: "Do the work" };
  const grant = await host.commitOwnerDirectSend(request);
  assert.equal(grant.ok, true, grant.error);
  const started = await host.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
  assert.equal(started.ok, true, started.error);
  const childId = started.json.childId;

  // The route reports `used`/`size`, the only pair whose meaning is
  // provider-verified occupancy (mcode reports context occupancy).
  const observedAt = new Date().toISOString();
  await store.setStatus({ childId, status: "running", usageTokens: {
    agentReportedTokens: 80_000,
    agentReportedWindowTokens: 200_000,
    source: "acp-usage-update",
    observedAt,
  } });
  const occupancy = await host.readContextOccupancy({ conversationId: "parent", childId });
  assert.equal(occupancy.ok, true, occupancy.error);
  assert.equal(occupancy.json.known, true, "occupancy is provider-verified");
  assert.equal(occupancy.json.percent, 40);
  assert.equal(occupancy.json.autoCompactEligible, true, occupancy.json.autoCompactReason);

  // A later turn settles while the measurement is known; the next turn
  // boundary must deliver the queued /compact ahead of ordinary work.
  const follow = await host.sendGrantedFollowUp({ conversationId: "parent", childId,
    message: "Second turn" });
  assert.equal(follow.ok, true, follow.error);

  const dispatched = await waitFor(() => prompts.includes("/compact"));
  assert.equal(dispatched, true, "the auto-compact /compact was dispatched");
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(prompts.filter(text => text === "/compact").length, 1,
    "auto-compact dispatched exactly one /compact");

  const view = await host.read({ conversationId: "parent", childId });
  assert.equal(view.ok, true, view.error);
  const rows = [...(view.json.followUps?.items ?? []), ...(view.json.followUps?.recent ?? [])];
  const compactRow = rows.find(row => (row.text ?? row.request?.message) === "/compact");
  assert.ok(compactRow, "the auto-compact row is visible in the queue history");
  assert.equal(compactRow.autoCompact, true);
  assert.equal(compactRow.compactSource, "auto-compact");
  assert.equal(compactRow.compactEvidencePercent, 40);
});

test("auto-compact schedules from the settled provider usage update in one turn", async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-auto-compact-"));
  const prompts = [];
  const observedAt = new Date().toISOString();
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStoreV2 });
  t.after(async () => {
    try { await host.shutdown(); } catch {}
    await fs.rm(rootDir, { recursive: true, force: true });
  });
  host.registerAgentAdapter(fakeAdapter({ prompts, usageObservation: {
    at: observedAt,
    update: { sessionUpdate: "usage_update", used: 80_000, size: 200_000 },
  } }));

  const agentConfig = { kind: "mcode", modelId: "test-model", effortId: "high",
    catalogRevision, runtimeRevision };
  const request = { conversationId: "parent", agentKind: "mcode", targetMode: "read-only",
    agentConfig, message: "Do the work" };
  const grant = await host.commitOwnerDirectSend(request);
  assert.equal(grant.ok, true, grant.error);
  const started = await host.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
  assert.equal(started.ok, true, started.error);
  const childId = started.json.childId;

  // The settled turn persisted its own provider usage update; the scheduler
  // sees that same measurement at the turn boundary.
  const occupancy = await host.readContextOccupancy({ conversationId: "parent", childId });
  assert.equal(occupancy.ok, true, occupancy.error);
  assert.equal(occupancy.json.known, true, "settled usage pair is provider-verified occupancy");
  assert.equal(occupancy.json.percent, 40);

  const dispatched = await waitFor(() => prompts.includes("/compact"));
  assert.equal(dispatched, true, "the settled turn queued and dispatched /compact");
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(prompts.filter(text => text === "/compact").length, 1,
    "exactly one /compact was dispatched");
});

async function startAutomaticAgent(t, { kind = "mcode", usageObservation = null, usageSpeed = null }) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-auto-compact-"));
  const prompts = [];
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStoreV2 });
  t.after(async () => {
    try { await host.shutdown(); } catch {}
    await fs.rm(rootDir, { recursive: true, force: true });
  });
  host.registerAgentAdapter(fakeAdapter({ prompts, usageObservation, usageSpeed, kind }));
  const agentConfig = { kind, modelId: "test-model", effortId: "high",
    catalogRevision, runtimeRevision };
  const request = { conversationId: "parent", agentKind: kind, targetMode: "read-only",
    agentConfig, message: "Do the work" };
  const grant = await host.commitOwnerDirectSend(request);
  assert.equal(grant.ok, true, grant.error);
  const started = await host.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
  assert.equal(started.ok, true, started.error);
  return { host, prompts, childId: started.json.childId };
}

function claudeEstimate({ observedAt, lastRequestTokens }) {
  return {
    usageObservation: { at: observedAt,
      update: { sessionUpdate: "usage_update", used: 12_000, size: 200_000 } },
    usageSpeed: { meanTokensPerSecond: 20, medianTokensPerSecond: 20, requestCount: 1,
      source: "agent-artifact", observedAt, lastRequestTokens, method: "claude-request-ref-v1" },
  };
}

test("auto-compact falls back to the 40 percent best-effort estimate without a verified occupancy", async t => {
  const observedAt = new Date().toISOString();
  const { host, prompts, childId } = await startAutomaticAgent(t,
    { kind: "claude-code", ...claudeEstimate({ observedAt, lastRequestTokens: 90_000 }) });

  const occupancy = await host.readContextOccupancy({ conversationId: "parent", childId });
  assert.equal(occupancy.ok, true, occupancy.error);
  assert.equal(occupancy.json.known, false, "a turn total is not a verified occupancy");
  assert.equal(occupancy.json.estimatedPercent, 45);
  assert.equal(occupancy.json.autoCompactEligible, true, occupancy.json.autoCompactReason);

  const dispatched = await waitFor(() => prompts.includes("/compact"));
  assert.equal(dispatched, true, "the labelled estimate dispatched /compact");
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(prompts.filter(text => text === "/compact").length, 1,
    "exactly one estimate-triggered /compact was dispatched");

  const view = await host.read({ conversationId: "parent", childId });
  assert.equal(view.ok, true, view.error);
  const rows = [...(view.json.followUps?.items ?? []), ...(view.json.followUps?.recent ?? [])];
  const compactRow = rows.find(row => (row.text ?? row.request?.message) === "/compact");
  assert.ok(compactRow, "the estimate-triggered row is visible in the queue history");
  assert.equal(compactRow.autoCompact, true);
  assert.equal(compactRow.compactSource, "auto-compact");
  assert.equal(compactRow.compactEvidencePercent, 45);
});

test("auto-compact estimate fallback stays below the 40 percent high-water", async t => {
  const observedAt = new Date().toISOString();
  const { host, prompts, childId } = await startAutomaticAgent(t,
    { kind: "claude-code", ...claudeEstimate({ observedAt, lastRequestTokens: 70_000 }) });

  const occupancy = await host.readContextOccupancy({ conversationId: "parent", childId });
  assert.equal(occupancy.ok, true, occupancy.error);
  assert.equal(occupancy.json.known, false);
  assert.equal(occupancy.json.estimatedPercent, 35);
  assert.equal(occupancy.json.autoCompactEligible, false);
  assert.equal(occupancy.json.autoCompactReason, "below-threshold");
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(prompts.includes("/compact"), false, "no /compact below the best-effort high-water");
});

test("auto-compact refuses a catalogue-denominated estimate without an agent-reported window", async t => {
  const observedAt = new Date().toISOString();
  const { host, prompts, childId } = await startAutomaticAgent(t, { kind: "claude-code",
    // The reported pair omits `size`, so the only denominator left is the
    // local model-catalogue limit.
    usageObservation: { at: observedAt, update: { sessionUpdate: "usage_update", used: 12_000 } },
    usageSpeed: { meanTokensPerSecond: 20, medianTokensPerSecond: 20, requestCount: 1,
      source: "agent-artifact", observedAt, lastRequestTokens: 110_000,
      method: "claude-request-ref-v1" } });

  const occupancy = await host.readContextOccupancy({ conversationId: "parent", childId });
  assert.equal(occupancy.ok, true, occupancy.error);
  assert.equal(occupancy.json.known, false);
  assert.equal(occupancy.json.estimated, true);
  assert.equal(occupancy.json.estimateWindowSource, "model-catalog");
  assert.equal(occupancy.json.estimatedPercent, 42.96875,
    "the display estimate still uses the catalogue limit");
  assert.equal(occupancy.json.autoCompactEligible, false,
    "a catalogue-denominated estimate never reaches the automatic high-water");
  assert.equal(occupancy.json.autoCompactReason, "estimate-denominator-unavailable");
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(prompts.includes("/compact"), false,
    "a model-catalog denominator never schedules an automatic /compact");
});

test("auto-compact does not send a duplicate /compact for unchanged evidence", async t => {
  const observedAt = new Date().toISOString();
  const { host, prompts, childId } = await startAutomaticAgent(t,
    { kind: "claude-code", ...claudeEstimate({ observedAt, lastRequestTokens: 90_000 }) });

  assert.equal(await waitFor(() => prompts.includes("/compact")), true);
  // Let the compact turn settle and record its attempt evidence.
  assert.equal(await waitFor(async () => {
    const view = await host.read({ conversationId: "parent", childId });
    const rows = [...(view.json.followUps?.items ?? []), ...(view.json.followUps?.recent ?? [])];
    return rows.some(row => (row.text ?? row.request?.message) === "/compact" && row.delivery === "delivered");
  }), true, "the compact turn settled as delivered");

  const third = await host.sendGrantedFollowUp({ conversationId: "parent", childId,
    message: "Third turn" });
  assert.equal(third.ok, true, third.error);
  assert.equal(await waitFor(() => prompts.includes("Third turn")), true);
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(prompts.filter(text => text === "/compact").length, 1,
    "the same measurement evidence never schedules a second /compact");
  const view = await host.read({ conversationId: "parent", childId });
  const rows = [...(view.json.followUps?.items ?? []), ...(view.json.followUps?.recent ?? [])];
  assert.equal(rows.filter(row => (row.text ?? row.request?.message) === "/compact").length, 1,
    "only one compact row exists in the queue history");
});

function autoCompactProjection(inventory, kind) {
  const rows = inventory?.json?.agents ?? [];
  const row = rows.find(agent => agent.kind === kind);
  assert.ok(row, "inventory row for " + kind);
  return row.capabilities?.autoCompact ?? null;
}

test("auto-compact inventory projects stable support and default-on instead of turn measurements", async t => {
  const observedAt = new Date().toISOString();
  const { host } = await startAutomaticAgent(t, { kind: "mcode", usageObservation: {
    at: observedAt,
    update: { sessionUpdate: "usage_update", used: 80_000, size: 200_000 },
  } });

  const inventory = await host.eligibleAgents({});
  assert.equal(inventory.ok, true, inventory.error);
  const projection = autoCompactProjection(inventory, "mcode");
  assert.ok(projection, "the inventory carries the auto-compact capability projection");
  assert.equal(projection.supported, true);
  assert.equal(projection.defaultOn, true);
  assert.equal(projection.availability, "supported");
  assert.equal(projection.basis, "verified-occupancy");
  const model = projection.models["test-model"];
  assert.equal(model.decision, "absent");
  assert.equal(model.enabled, true);
  assert.equal(model.source, "default-on");
  // A second poll with no new measurement is identical: no current-turn state
  // can flip the checkbox.
  const repeated = await host.eligibleAgents({});
  assert.equal(repeated.ok, true, repeated.error);
  assert.deepEqual(autoCompactProjection(repeated, "mcode"), projection);
});

test("auto-compact inventory keeps the estimate basis for audited estimate routes", async t => {
  const { host } = await startAutomaticAgent(t, { kind: "claude-code" });
  const inventory = await host.eligibleAgents({});
  assert.equal(inventory.ok, true, inventory.error);
  const projection = autoCompactProjection(inventory, "claude-code");
  assert.ok(projection, "the inventory carries the auto-compact capability projection");
  assert.equal(projection.supported, true);
  assert.equal(projection.defaultOn, true);
  assert.equal(projection.availability, "supported");
  assert.equal(projection.basis, "estimate",
    "an estimate-sampled route never presents a provider-verified basis");
});

test("auto-compact explicit off survives a host restart even with fresh evidence", async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-auto-compact-off-"));
  const observedAt = new Date().toISOString();
  const first = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStoreV2 });
  let second = null;
  t.after(async () => {
    try { await first.shutdown(); } catch {}
    try { await second?.shutdown(); } catch {}
    await fs.rm(rootDir, { recursive: true, force: true });
  });
  first.registerAgentAdapter(fakeAdapter({ prompts: [], usageObservation: {
    at: observedAt, update: { sessionUpdate: "usage_update", used: 80_000, size: 200_000 },
  } }));
  const optedOut = await first.setAutoCompactPreference({ kind: "mcode",
    modelId: "test-model", enabled: false });
  assert.equal(optedOut.ok, true, optedOut.error);
  assert.deepEqual(optedOut.json.decisions,
    [{ kind: "mcode", modelId: "test-model", enabled: false }]);

  const send = async host => {
    const agentConfig = { kind: "mcode", modelId: "test-model", effortId: "high",
      catalogRevision, runtimeRevision };
    const request = { conversationId: "parent", agentKind: "mcode", targetMode: "read-only",
      agentConfig, message: "Do the work" };
    const grant = await host.commitOwnerDirectSend(request);
    assert.equal(grant.ok, true, grant.error);
    const started = await host.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
    assert.equal(started.ok, true, started.error);
    return started.json.childId;
  };
  const firstChild = await send(first);
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal((await first.read({ conversationId: "parent", childId: firstChild })).ok, true);

  // Restart: a new host instance over the same durable state keeps the off
  // decision, shows it in the stable projection, and never queues /compact.
  await first.shutdown();
  const secondPrompts = [];
  second = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStoreV2 });
  second.registerAgentAdapter(fakeAdapter({ prompts: secondPrompts, usageObservation: {
    at: new Date().toISOString(),
    update: { sessionUpdate: "usage_update", used: 80_000, size: 200_000 },
  } }));
  const restored = await second.readAutoCompactPreferences();
  assert.equal(restored.ok, true, restored.error);
  assert.deepEqual(restored.json.decisions,
    [{ kind: "mcode", modelId: "test-model", enabled: false }]);
  const inventory = await second.eligibleAgents({});
  const projection = autoCompactProjection(inventory, "mcode");
  assert.equal(projection.models["test-model"].decision, "opt-out");
  assert.equal(projection.models["test-model"].enabled, false);
  assert.equal(projection.models["test-model"].source, "explicit-off");
  await send(second);
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(secondPrompts.includes("/compact"), false,
    "an explicit off cannot be overridden by a fresh measurement");
});

test("auto-compact default on never compacts without fresh verified or estimate evidence", async t => {
  const absent = await startAutomaticAgent(t, { kind: "mcode" });
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(absent.prompts.includes("/compact"), false,
    "no measurement never schedules /compact");
  const absentOccupancy = await absent.host.readContextOccupancy({ conversationId: "parent",
    childId: absent.childId });
  assert.equal(absentOccupancy.json.autoCompactEligible, false);
  assert.equal(absentOccupancy.json.autoCompactReason, "unknown");

  const staleObservedAt = new Date(Date.now() - 49 * 60 * 60 * 1000).toISOString();
  const stale = await startAutomaticAgent(t, { kind: "mcode", usageObservation: {
    at: staleObservedAt,
    update: { sessionUpdate: "usage_update", used: 80_000, size: 200_000 },
  } });
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(stale.prompts.includes("/compact"), false,
    "stale evidence never schedules /compact");
  const staleOccupancy = await stale.host.readContextOccupancy({ conversationId: "parent",
    childId: stale.childId });
  assert.equal(staleOccupancy.json.known, true);
  assert.equal(staleOccupancy.json.autoCompactEligible, false);
  assert.equal(staleOccupancy.json.autoCompactReason, "stale");
});

test("auto-compact unknown and unavailable routes stay disabled and refuse enabling", async t => {
  const unavailable = await startAutomaticAgent(t, { kind: "muse" });
  const unavailableInventory = await unavailable.host.eligibleAgents({});
  assert.equal(unavailableInventory.ok, true, unavailableInventory.error);
  const unavailableProjection = autoCompactProjection(unavailableInventory, "muse");
  assert.equal(unavailableProjection.supported, false);
  assert.equal(unavailableProjection.defaultOn, false);
  assert.equal(unavailableProjection.availability, "unavailable");
  assert.match(unavailableProjection.reason, /does not report a context measurement/);
  assert.equal(unavailableProjection.models["test-model"].enabled, false);

  const refused = await unavailable.host.setAutoCompactPreference({ kind: "muse",
    modelId: "test-model", enabled: true });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /does not report a context measurement/);
  // An explicit off is still durable on an unavailable route so a later support
  // change cannot enable it behind the owner's back.
  const off = await unavailable.host.setAutoCompactPreference({ kind: "muse",
    modelId: "test-model", enabled: false });
  assert.equal(off.ok, true, off.error);
  assert.deepEqual(off.json.decisions, [{ kind: "muse", modelId: "test-model", enabled: false }]);

  const unknown = await startAutomaticAgent(t, { kind: "grok-build" });
  const unknownInventory = await unknown.host.eligibleAgents({});
  const unknownProjection = autoCompactProjection(unknownInventory, "grok-build");
  assert.equal(unknownProjection.supported, false);
  assert.equal(unknownProjection.availability, "unknown");
  const unknownEnable = await unknown.host.setAutoCompactPreference({ kind: "grok-build",
    modelId: "test-model", enabled: true });
  assert.equal(unknownEnable.ok, false);
  assert.match(unknownEnable.error, /retained measurement evidence/);
});
