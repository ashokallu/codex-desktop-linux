import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";

const storeFactory = () => Object.fromEntries([
  "create", "appendMessage", "setBinding", "setStatus", "setProgress", "read", "list",
].map((name) => [name, async () => ({})]));

const admitted = (label) => ({ eligible: true, status: "ready",
  expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
  runtimeIdentityVerified: true, confinementVerified: true,
  runtimeRevision: "a".repeat(64),
  modelOptions: [{ id: `${label}-model`, label: `${label} model`,
    effortOptions: [{ id: "default", label: "Provider default" }] }],
  modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } });

function register(service, kind, label, readinessCheck, discoverModelOptions = async () => ({ refreshed: false }), revision = "a".repeat(64)) {
  service.registerAgentAdapter({ kind, label,
    role: { roleId: "test-readonly", runtimeRevision: revision },
    readinessCheck,
    discoverModelOptions,
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
}

test("background inventory keeps a checked catalog while a fresh runtime check stalls", async () => {
  let checks = 0, hung = false;
  let paused = false;
  const service = createAcpChildTaskHost({ rootDir: "/unused-warm-inventory-state", storeFactory,
    inventoryAdapterDeadlineMs: 100,
    readRoutePausePolicy: () => ({ ok: true, policy: { schemaVersion: 1,
      pausedKinds: paused ? ["deepseek"] : [], allowedTuples: {} } }) });
  register(service, "deepseek", "DeepSeek Harness", () => {
    checks++;
    return hung ? new Promise(() => {}) : Promise.resolve(admitted("deepseek"));
  });
  const first = await service.eligibleAgents();
  assert.equal(first.json.agents[0].eligible, true);
  hung = true;
  const cached = await service.eligibleAgents({ preferCached: true });
  assert.equal(checks, 1, "automatic inventory must not start another runtime check");
  assert.equal(cached.json.agents[0].eligible, true);
  assert.deepEqual(cached.json.agents[0].modelOptions, first.json.agents[0].modelOptions);
  paused = true;
  const withheld = await service.eligibleAgents({ preferCached: true });
  assert.equal(withheld.json.agents[0].pausePolicy.state, "paused");
  assert.deepEqual(withheld.json.agents[0].modelOptions, []);
  paused = false;
  const manual = await service.eligibleAgents();
  assert.equal(checks, 2, "an explicit refresh must still check the runtime");
  assert.equal(manual.json.agents[0].status, "readiness-check-timed-out");
  assert.equal(manual.json.agents[0].eligible, false);
});

test("partial Pi inventory refreshes while a provider is still checking", async () => {
  let checks = 0;
  const service = createAcpChildTaskHost({ rootDir: "/unused-pi-progressive-state", storeFactory });
  register(service, "pi", "Pi", async () => {
    checks++;
    return { ...admitted("pi"), writeState: "available",
      routeStates: [{ providerId: "deepseek", state: checks === 1 ? "pending" : "ready",
        eligible: checks !== 1, timedOut: false, writeState: checks === 1 ? "checking" : "available" }] };
  });
  const first = await service.eligibleAgents();
  assert.equal(first.json.agents[0].routeStates[0].state, "pending");
  const second = await service.eligibleAgents({ preferCached: true });
  assert.equal(second.json.agents[0].routeStates[0].state, "ready");
  assert.equal(checks, 2, "a cached partial catalog must not hide the completed provider");
  await service.eligibleAgents({ preferCached: true });
  assert.equal(checks, 2, "a settled catalog can reuse the normal cache");
});

test("a scoped inventory rechecks only the requested agent", async () => {
  const calls = { agy: 0, deepseek: 0 };
  let revoked = false;
  const service = createAcpChildTaskHost({ rootDir: "/unused-scoped-inventory-state", storeFactory });
  register(service, "agy", "Antigravity CLI", async () => { calls.agy++; return admitted("agy"); });
  register(service, "deepseek", "DeepSeek Harness", async () => {
    calls.deepseek++;
    return revoked ? { ...admitted("deepseek"), eligible: false, status: "not-ready", reason: "revoked" }
      : admitted("deepseek");
  });

  const initial = await service.eligibleAgents();
  assert.equal(initial.json.agents.length, 2);
  const scoped = await service.eligibleAgents({ kind: "deepseek" });
  assert.deepEqual(scoped.json.agents.map(agent => agent.kind), ["deepseek"]);
  assert.equal(calls.agy, 1, "retrying DeepSeek must not recheck AGY");
  assert.equal(calls.deepseek, 2);
  revoked = true;
  const refused = await service.eligibleAgents({ kind: "deepseek" });
  assert.equal(refused.json.agents[0].eligible, false);
  assert.deepEqual(refused.json.eligibleAgents, []);
  assert.equal(calls.agy, 1, "a revocation remains scoped to the affected agent");
  assert.equal((await service.eligibleAgents({ kind: "missing-agent" })).ok, false);
  assert.equal((await service.eligibleAgents({ kind: "../invalid" })).ok, false);
  assert.equal((await service.shutdown()).confirmedEmpty, true);
});

test("one adapter whose admission check never answers no longer pins the inventory", async () => {
  const service = createAcpChildTaskHost({ rootDir: "/unused-inventory-deadline-state",
    storeFactory, inventoryAdapterDeadlineMs: 300 });
  register(service, "healthy-agent", "Healthy agent", async () => admitted("healthy"));
  register(service, "hung-agent", "Hung agent", () => new Promise(() => {}));

  const startedAt = Date.now();
  const inventory = await service.eligibleAgents();
  const elapsed = Date.now() - startedAt;
  assert.equal(inventory.ok, true);
  assert.ok(elapsed < 5_000, `inventory took ${elapsed}ms`);
  assert.deepEqual(inventory.json.eligibleAgents.map((agent) => agent.kind), ["healthy-agent"]);

  const hung = inventory.json.agents.find((agent) => agent.kind === "hung-agent");
  assert.equal(hung.eligible, false);
  assert.equal(hung.status, "readiness-check-timed-out");
  assert.match(hung.reason, /Hung agent readiness check did not finish within 1s; refresh to retry/);
  assert.deepEqual(hung.modelOptions, []);
  const healthy = inventory.json.agents.find((agent) => agent.kind === "healthy-agent");
  assert.equal(healthy.eligible, true);
  assert.equal(healthy.modelOptions.length, 1);
});

test("a credential reader that never answers degrades to no deadline instead of blocking", async () => {
  const service = createAcpChildTaskHost({ rootDir: "/unused-inventory-credential-state",
    storeFactory, inventoryAdapterDeadlineMs: 300,
    readCredentialExpiry: () => new Promise(() => {}) });
  register(service, "healthy-agent", "Healthy agent", async () => admitted("healthy"));

  const startedAt = Date.now();
  const inventory = await service.eligibleAgents();
  assert.ok(Date.now() - startedAt < 5_000);
  assert.equal(inventory.ok, true);
  assert.deepEqual(inventory.json.eligibleAgents.map((agent) => agent.kind), ["healthy-agent"]);
  for (const agent of inventory.json.agents) assert.equal(agent.credentialExpiry, null);
});

test("adapters that answer in time are unaffected by the deadline", async () => {
  const service = createAcpChildTaskHost({ rootDir: "/unused-inventory-fast-state",
    storeFactory, inventoryAdapterDeadlineMs: 2_000 });
  register(service, "quick-agent", "Quick agent", async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return admitted("quick");
  });
  const inventory = await service.eligibleAgents();
  assert.deepEqual(inventory.json.eligibleAgents.map((agent) => agent.kind), ["quick-agent"]);
  assert.equal(inventory.json.agents[0].eligible, true);
});

test("a second waiter does not buy the owner a second wait for the same check", async () => {
  const service = createAcpChildTaskHost({ rootDir: "/unused-shared-readiness-state",
    storeFactory, inventoryAdapterDeadlineMs: 1_000 });
  register(service, "hung-agent", "Hung agent", () => new Promise(() => {}));
  const startedAt = Date.now();
  const first = service.eligibleAgents();
  // The second waiter arrives while the first window is already running.
  await new Promise((resolve) => setTimeout(resolve, 600));
  const second = service.eligibleAgents();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  const elapsed = Date.now() - startedAt;
  // Both waiters share one check, so they share its one window. A second
  // full window would let a late waiter hold the owner for twice the
  // documented bound.
  assert.ok(elapsed < 1_500, `two waiters took ${elapsed}ms for one check`);
  assert.equal(firstResult.json.agents[0].status, "readiness-check-timed-out");
  assert.equal(secondResult.json.agents[0].status, "readiness-check-timed-out");
});

test("two Send preparations share one model discovery", async () => {
  let discoveries = 0;
  const service = createAcpChildTaskHost({ rootDir: "/unused-shared-discovery-state",
    storeFactory, inventoryAdapterDeadlineMs: 2_000 });
  service.registerAgentAdapter({ kind: "test-agent", label: "Test agent",
    admission: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readinessCheck: async () => ({ eligible: false, status: "model-discovery-required",
      reason: "the model catalog expired", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: "a".repeat(64), modelOptions: [], modelDiscovery: null }),
    discoverModelOptions: async () => {
      discoveries += 1;
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { refreshed: true };
    },
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const selection = { conversationId: null, agentKinds: ["test-agent"],
    agentConfigs: [{ kind: "test-agent", modelId: "test-model", effortId: "low",
      catalogRevision: "b".repeat(64), runtimeRevision: "a".repeat(64) }] };
  await Promise.all([service.prepareGrant(selection), service.prepareGrant(selection)]);
  // One discovery launches the harness CLI once. Two launches would make both
  // Send preparations wait for the slower of the two.
  assert.equal(discoveries, 1, "one model discovery serves both Send preparations");
});

test("a discovery that never settles is replaced so a later Send can retry it", async () => {
  let discoveries = 0;
  let discovered = false;
  const modelOptions = [{ id: "test-model", label: "Test model",
    effortOptions: [{ id: "low", label: "Low" }] }];
  const catalogRevision = createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex");
  const service = createAcpChildTaskHost({ rootDir: "/unused-hung-discovery-state",
    storeFactory, inventoryAdapterDeadlineMs: 300 });
  service.registerAgentAdapter({ kind: "test-agent", label: "Test agent",
    admission: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readinessCheck: async () => (discovered
      ? { eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
          expectedCliVersion: "1", installedCliVersion: "1",
          runtimeIdentityVerified: true, confinementVerified: true,
          runtimeRevision: "a".repeat(64), modelOptions,
          modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }
      : { eligible: false, status: "model-discovery-required", reason: "the model catalog expired",
          expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
          runtimeIdentityVerified: true, confinementVerified: true,
          runtimeRevision: "a".repeat(64), modelOptions: [], modelDiscovery: null }),
    discoverModelOptions: async () => {
      discoveries += 1;
      if (discoveries === 1) return new Promise(() => {});
      discovered = true;
      return { refreshed: true };
    },
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const selection = { conversationId: null, agentKinds: ["test-agent"],
    agentConfigs: [{ kind: "test-agent", modelId: "test-model", effortId: "low",
      catalogRevision, runtimeRevision: "a".repeat(64) }] };
  const refused = await service.prepareGrant(selection);
  assert.match(refused.error, /model discovery timed out before submit/);
  assert.equal(discoveries, 1);
  // The hung discovery must not be kept: the next Send replaces it, and the
  // replacement observes a fresh catalog.
  const retried = await service.prepareGrant(selection);
  assert.equal(discoveries, 2, "the next Send retries the discovery");
  assert.equal(retried.ok, true, retried.error);
  assert.equal(retried.json.prepared, true, retried.error);
});

test("one adapter keeps at most two unsettled model discoveries", async () => {  let discoveries = 0;
  const service = createAcpChildTaskHost({ rootDir: "/unused-hung-discovery-cap-state",
    storeFactory, inventoryAdapterDeadlineMs: 300 });
  service.registerAgentAdapter({ kind: "test-agent", label: "Test agent",
    admission: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readinessCheck: async () => ({ eligible: false, status: "model-discovery-required",
      reason: "the model catalog expired", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: "a".repeat(64), modelOptions: [], modelDiscovery: null }),
    discoverModelOptions: async () => { discoveries += 1; return new Promise(() => {}); },
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const selection = { conversationId: null, agentKinds: ["test-agent"],
    agentConfigs: [{ kind: "test-agent", modelId: "test-model", effortId: "low",
      catalogRevision: "b".repeat(64), runtimeRevision: "a".repeat(64) }] };
  assert.match((await service.prepareGrant(selection)).error, /model discovery timed out before submit/);
  assert.match((await service.prepareGrant(selection)).error, /model discovery timed out before submit/);
  assert.equal(discoveries, 2, "the second Send replaces the first hung discovery");
  // The cap holds: no third CLI launch for one adapter.
  const startedAt = Date.now();
  assert.match((await service.prepareGrant(selection)).error, /model discovery timed out before submit/);
  const elapsed = Date.now() - startedAt;
  assert.equal(discoveries, 2, "no further discovery is launched for one adapter");
  assert.ok(elapsed < 200, `the capped Send waited ${elapsed}ms for a discovery that cannot answer`);
});

test("the DeepSeek discovery is replaced through the same capped slot", async () => {
  let discoveries = 0;
  let discovered = false;
  const modelOptions = [{ id: "test-model", label: "Test model",
    effortOptions: [{ id: "low", label: "Low" }] }];
  const catalogRevision = createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex");
  const service = createAcpChildTaskHost({ rootDir: "/unused-hung-deepseek-flight-state",
    storeFactory, inventoryAdapterDeadlineMs: 300 });
  service.registerAgentAdapter({ kind: "deepseek", label: "DeepSeek Harness",
    admission: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readinessCheck: async () => (discovered
      ? { eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
          expectedCliVersion: "1", installedCliVersion: "1",
          runtimeIdentityVerified: true, confinementVerified: true,
          runtimeRevision: "a".repeat(64), modelOptions,
          modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }
      : { eligible: false, status: "model-discovery-required", reason: "the model catalog expired",
          expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
          runtimeIdentityVerified: true, confinementVerified: true,
          runtimeRevision: "a".repeat(64), modelOptions: [], modelDiscovery: null }),
    discoverModelOptions: async () => {
      discoveries += 1;
      if (discoveries === 1) return new Promise(() => {});
      discovered = true;
      return { refreshed: true };
    },
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const selection = { conversationId: null, agentKinds: ["deepseek"],
    agentConfigs: [{ kind: "deepseek", modelId: "test-model", effortId: "low",
      catalogRevision, runtimeRevision: "a".repeat(64) }] };
  assert.match((await service.prepareGrant(selection)).error, /model discovery timed out before submit/);
  assert.equal(discoveries, 1);
  // The hung discovery must not be joined by every later attempt: the next
  // Send launches a fresh one and may succeed where the first did not.
  const retried = await service.prepareGrant(selection);
  assert.equal(discoveries, 2, "the next Send launches a new DeepSeek discovery");
  assert.equal(retried.json.prepared, true, retried.error);
});

test("a hung manual refresh is bounded and the next refresh recovers", async () => {
  let discoveries = 0;
  let discovered = false;
  const modelOptions = [{ id: "test-model", label: "Test model",
    effortOptions: [{ id: "low", label: "Low" }] }];
  const service = createAcpChildTaskHost({ rootDir: "/unused-hung-manual-refresh-state",
    storeFactory, inventoryAdapterDeadlineMs: 300 });
  service.registerAgentAdapter({ kind: "deepseek", label: "DeepSeek Harness",
    admission: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readinessCheck: async () => (discovered
      ? { eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
          expectedCliVersion: "1", installedCliVersion: "1",
          runtimeIdentityVerified: true, confinementVerified: true,
          runtimeRevision: "a".repeat(64), modelOptions,
          modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }
      : { eligible: false, status: "model-discovery-required", reason: "the model catalog expired",
          expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
          runtimeIdentityVerified: true, confinementVerified: true,
          runtimeRevision: "a".repeat(64), modelOptions: [], modelDiscovery: null }),
    discoverModelOptions: async () => {
      discoveries += 1;
      if (discoveries === 1) return new Promise(() => {});
      discovered = true;
      return { refreshed: true };
    },
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const startedAt = Date.now();
  // The refresh must settle on its own. The guard only reports a refresh
  // that never settled, so a regression fails the test instead of hanging it.
  const guard = new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: true, error: "the refresh never settled" }), 2_000);
    if (typeof timer.unref === "function") timer.unref();
  });
  const refused = await Promise.race([service.refreshAgentModels({ kind: "deepseek" }), guard]);
  const elapsed = Date.now() - startedAt;
  // A harness that never answers must not hold the owner at a refresh.
  assert.equal(refused.ok, false, "a hung discovery must not report a refreshed catalog");
  assert.match(refused.error, /model discovery did not finish within/);
  assert.ok(elapsed < 1_000, `the hung refresh waited ${elapsed}ms`);
  assert.equal(discoveries, 1);
  // The bounded wait marks the work, so the next refresh replaces it and may
  // succeed where the first could not.
  const recovered = await service.refreshAgentModels({ kind: "deepseek" });
  assert.equal(discoveries, 2, "the next refresh launches a new discovery");
  assert.equal(recovered.ok, true, recovered.error);
});

test("repeated manual refreshes cannot start an unbounded series of hung discoveries", async () => {
  let discoveries = 0;
  const service = createAcpChildTaskHost({ rootDir: "/unused-refresh-hung-discovery-state",
    storeFactory, inventoryAdapterDeadlineMs: 300 });
  service.registerAgentAdapter({ kind: "deepseek", label: "DeepSeek Harness",
    admission: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readinessCheck: async () => ({ eligible: false, status: "model-discovery-required",
      reason: "the model catalog expired", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: "a".repeat(64), modelOptions: [], modelDiscovery: null }),
    discoverModelOptions: async () => { discoveries += 1; return new Promise(() => {}); },
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  // A manual refresh is an owner action, not a licence to launch the harness
  // again for every attempt.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    void service.refreshAgentModels({ kind: "deepseek" }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  // The slot caps the unsettled discoveries for one agent, so repeated
  // refreshes join the same stuck discovery instead of adding launches.
  assert.ok(discoveries <= 2, `five refreshes started ${discoveries} hung discoveries`);
});

test("a manual refresh and an owner's Send share one discovery", async () => {
  let discoveries = 0;
  let discovered = false;
  const modelOptions = [{ id: "test-model", label: "Test model",
    effortOptions: [{ id: "low", label: "Low" }] }];
  const catalogRevision = createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex");
  const service = createAcpChildTaskHost({ rootDir: "/unused-refresh-shared-discovery-state",
    storeFactory, inventoryAdapterDeadlineMs: 2_000 });
  service.registerAgentAdapter({ kind: "deepseek", label: "DeepSeek Harness",
    admission: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readinessCheck: async () => (discovered
      ? { eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
          expectedCliVersion: "1", installedCliVersion: "1",
          runtimeIdentityVerified: true, confinementVerified: true,
          runtimeRevision: "a".repeat(64), modelOptions,
          modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }
      : { eligible: false, status: "model-discovery-required", reason: "the model catalog expired",
          expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
          runtimeIdentityVerified: true, confinementVerified: true,
          runtimeRevision: "a".repeat(64), modelOptions: [], modelDiscovery: null }),
    discoverModelOptions: async () => {
      discoveries += 1;
      await new Promise((resolve) => setTimeout(resolve, 200));
      discovered = true;
      return { refreshed: true };
    },
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const selection = { conversationId: null, agentKinds: ["deepseek"],
    agentConfigs: [{ kind: "deepseek", modelId: "test-model", effortId: "low",
      catalogRevision, runtimeRevision: "a".repeat(64) }] };
  const refresh = service.refreshAgentModels({ kind: "deepseek" });
  const send = service.prepareGrant(selection);
  const [refreshed, prepared] = await Promise.all([refresh, send]);
  assert.equal(discoveries, 1, "the refresh and the Send share one discovery");
  assert.equal(refreshed.ok, true, refreshed.error);
  assert.equal(prepared.json.prepared, true, prepared.error);
});



test("an explicit model refresh recovers AGY after both bounded readiness slots hung", async () => {
  let checks = 0;
  const service = createAcpChildTaskHost({ rootDir: "/unused-recovered-inventory-state",
    storeFactory, inventoryAdapterDeadlineMs: 100 });
  register(service, "agy", "Antigravity CLI", () => ++checks <= 2 ? new Promise(() => {}) : admitted("agy"),
    async () => ({ refreshed: true }));
  assert.equal((await service.eligibleAgents()).json.agents[0].status, "readiness-check-timed-out");
  assert.equal((await service.eligibleAgents()).json.agents[0].status, "readiness-check-timed-out");
  // The registered discovery hook may establish a new checked catalog even
  // when the old inventory checks never answer.
  assert.equal((await service.refreshAgentModels({ kind: "agy" })).ok, true);
  assert.equal((await service.eligibleAgents()).json.agents[0].eligible, true);
  assert.equal(checks, 3, "recovery uses the newer verified result, not another hung slot");
});

test("AGY keeps last-known choices on a timeout without treating them as read admission", async () => {
  let hung = false;
  const service = createAcpChildTaskHost({ rootDir: "/unused-retained-agy-inventory-state",
    storeFactory, inventoryAdapterDeadlineMs: 100 });
  register(service, "agy", "Antigravity CLI", () => hung ? new Promise(() => {}) : admitted("agy"));
  const first = await service.eligibleAgents();
  hung = true;
  const second = await service.eligibleAgents();
  assert.equal(second.json.agents[0].eligible, false);
  assert.deepEqual(second.json.eligibleAgents, []);
  assert.deepEqual(second.json.agents[0].modelOptions, first.json.agents[0].modelOptions);
  assert.equal(second.json.agents[0].catalogRevision, first.json.agents[0].catalogRevision);
});

test("retained choices cannot substitute for a different AGY runtime revision", async () => {
  let changed = false;
  const service = createAcpChildTaskHost({ rootDir: "/unused-revision-agy-inventory-state", storeFactory });
  register(service, "agy", "Antigravity CLI", async () => changed
    ? { eligible: false, status: "runtime-revision-mismatch", runtimeRevision: "c".repeat(64) }
    : admitted("agy"));
  await service.eligibleAgents();
  changed = true;
  const second = await service.eligibleAgents();
  assert.equal(second.json.agents[0].eligible, false);
  assert.deepEqual(second.json.agents[0].modelOptions, []);
});

test("Muse retains same-runtime choices after a timeout without granting access", async () => {
  let hung = false;
  const service = createAcpChildTaskHost({ rootDir: "/unused-compatible-muse-inventory-state",
    storeFactory, inventoryAdapterDeadlineMs: 100 });
  register(service, 'muse', 'Muse', () => hung ? new Promise(() => {}) : {
    ...admitted('muse'), runtimeRevision: '6acd276b3d8c26719e7c782583af3f5143c197bf3df67b5c44142a3033194f63',
  }, undefined, '6acd276b3d8c26719e7c782583af3f5143c197bf3df67b5c44142a3033194f63');
  const first = await service.eligibleAgents();
  hung = true;
  const second = await service.eligibleAgents();
  assert.equal(second.json.agents[0].eligible, false);
  assert.deepEqual(second.json.eligibleAgents, []);
  assert.deepEqual(second.json.agents[0].modelOptions, first.json.agents[0].modelOptions);
  assert.equal(second.json.agents[0].runtimeRevision, first.json.agents[0].runtimeRevision);
});

test('an explicit OpenCode model refresh requests a fresh catalog from the adapter', async () => {
  const service = createAcpChildTaskHost({ rootDir: process.env.TMPDIR, storeFactory });
  const calls = [];
  register(service, 'opencode', 'OpenCode', async () => admitted('OpenCode'), async options => {
    calls.push(options.forceRefresh);
    return { refreshed: true };
  });
  await service.refreshAgentModels({ kind: 'opencode', automatic: true });
  await service.refreshAgentModels({ kind: 'opencode' });
  assert.deepEqual(calls, [false, true]);
  await service.shutdown();
});
