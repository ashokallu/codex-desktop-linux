import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createOpenCodeMultiReadOnlyAdapter } from "./host-opencode-adapter.mjs";
import { createOpenCodeRegisteredAdapter } from "./host-runtime.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { isCatalogSelectionRefused } from "./host-catalog-lease.mjs";

const ids = ["opencode-go/deepseek-v4.1-flash", "opencode-go/kimi-k3"];
const revision = "a".repeat(64);
const models = ids.map((id, i) => ({ id, label: id,
  effortOptions: [{ id: i ? "max" : "high", label: i ? "Max" : "High" }] }));
const discovery = () => ({ source: "acp-session-config", observedAt: new Date().toISOString() });
const role = { admittedBy: "fixture", roleId: "fixture", evidence: "no provider requests" };
const storeFactory = () => Object.fromEntries(["create", "appendMessage", "setBinding",
  "setStatus", "setProgress", "read", "list"].map((name) => [name, async () => ({})]));
const ready = (options = models) => ({ eligible: true, status: "ready",
  installedVersion: "2.2.5", installedCliVersion: "2.2.5",
  runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision,
  modelOptions: options, modelDiscovery: discovery() });
const descriptor = (readinessCheck, discoverModelOptions) => ({
  kind: "opencode", label: "OpenCode",
  inventoryModelIds: ids, inventoryRuntimeRevision: revision,
  readOnlyRole: role, worktreeRole: role, readinessCheck, discoverModelOptions,
  resolveTarget: async () => ({ target: "/workspace" }),
  createSession: async () => { throw Error("unexpected provider start"); },
  sendMessage: async () => { throw Error("unexpected provider request"); },
  cancel: async () => ({ cancelled: false }),
  shutdown: async () => ({ confirmedEmpty: true }),
});

for (const modelId of ["xiaomi-token-plan-sgp/mimo-v2.6-pro", "xiaomi-token-plan-sgp/mimo-v2.6-flash"]) {
  test(`selected ${modelId} waits for its proof instead of disappearing at the inventory deadline`, async () => {
    let slow = false, release, settled;
    const model = { id: modelId, label: modelId, effortOptions: [{ id: "max", label: "Max" }] };
    const proof = { eligible: true, adapterVersion: "2.2.5", cliVersion: "2.2.5",
      runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true,
      runtimeRevision: revision };
    const adapter = await createOpenCodeMultiReadOnlyAdapter({ featureDir: path.resolve("scripts"),
      routeReadinessDeadlineMs: 10, routes: [{ modelId, authority: "token-plan-sgp.xiaomimimo.com:443", runtimeRevision: revision, runtime: {
        prerequisite: { modelId, connectAuthority: "token-plan-sgp.xiaomimimo.com:443" },
        verifyRuntime: async () => slow ? new Promise(resolve => { release = resolve; }) : proof,
        probeModelOptions: async () => ({ modelOptions: [model], modelDiscovery: discovery(), runtimeRevision: revision }),
        resolveReadOnlyTarget: async () => "/workspace",
        createConfinedInstance: async () => { throw Error("unexpected start"); },
        drainRetainedInstances: async () => ({ confirmedEmpty: true, cleanedChildIds: [] }),
      } }] });
    await adapter.discoverModelOptions();
    slow = true;
    const pending = adapter.readinessCheck({ modelId }).then(value => { settled = value; return value; });
    try {
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(settled, undefined, "dispatch must await the selected route, not a display deadline");
    } finally { release(proof); }
    assert.equal((await pending).modelOptions[0].id, modelId);
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  });
}

test("registered OpenCode forwards exact readiness context and brands pre-instance refusals", async () => {
  let observed, starts = 0;
  const modelId = "xiaomi-token-plan-sgp/mimo-v2.6-pro";
  const base = { ...descriptor(async (context) => { observed = context; return ready([]); },
    async () => ({ refreshed: false })), createSession: async () => { starts++; } };
  const adapter = createOpenCodeRegisteredAdapter(base, { worktreeAdmission: { state: "none" },
    readAdmission: async () => ({ state: "none" }), informationalCatalog: { snapshot: () => ({ models: [] }) } });
  await adapter.readinessCheck({ modelId });
  assert.deepEqual(observed, { modelId });
  await assert.rejects(adapter.createSession({ childId: "reader", targetMode: "read-only",
    selection: { modelId, effortId: "max" } }), error => {
    assert.equal(isCatalogSelectionRefused(error), true);
    assert.match(error.message, /selected.*route.*unavailable/i);
    return true;
  });
  assert.equal(starts, 0);
});

test("projectless OpenCode not-ready reason does not invent a project", async () => {
  const base = descriptor(async () => ready([]), async () => ({ refreshed: false }));
  const adapter = createOpenCodeRegisteredAdapter(base, { resolveAdapter: async () => null });
  const projectless = await adapter.readinessCheck({ projectRoot: null });
  assert.equal(projectless.eligible, false);
  assert.match(projectless.reason, /without a project/);
  assert.doesNotMatch(projectless.reason, /for this project/);
  const withProject = await adapter.readinessCheck({ projectRoot: "/work/project" });
  assert.match(withProject.reason, /for this project/);
});

test("selected OpenCode readiness is bounded and never authorizes from a stale positive projection", async () => {
  let slow = false, release;
  const modelId = ids[0];
  const proof = { eligible: true, adapterVersion: "2.2.5", cliVersion: "2.2.5",
    runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true,
    runtimeRevision: revision };
  const adapter = await createOpenCodeMultiReadOnlyAdapter({ featureDir: path.resolve("scripts"),
    routeReadinessDeadlineMs: 5, selectedRouteReadinessDeadlineMs: 20,
    routes: [{ modelId, authority: "opencode.ai:443", runtimeRevision: revision,
    runtime: { prerequisite: { modelId, connectAuthority: "opencode.ai:443" },
      verifyRuntime: async () => slow ? new Promise(resolve => { release = resolve; }) : proof,
      probeModelOptions: async () => ({ modelOptions: [models[0]], modelDiscovery: discovery(), runtimeRevision: revision }),
      resolveReadOnlyTarget: async () => "/workspace",
      createConfinedInstance: async () => { throw Error("unexpected start"); },
      drainRetainedInstances: async () => ({ confirmedEmpty: true, cleanedChildIds: [] }),
    } }] });
  await adapter.discoverModelOptions();
  assert.equal((await adapter.readinessCheck()).eligible, true);
  slow = true;
  try {
    const readiness = await adapter.readinessCheck({ modelId });
    assert.equal(readiness.eligible, false);
    assert.match(readiness.routeGaps[0].reason, /selected route.*pending/);
    assert.deepEqual(readiness.modelOptions, []);
  } finally { release(proof); }
  assert.equal((await adapter.shutdown()).confirmedEmpty, false);
});

test("production OpenCode registration and extended adapter preserve the selected route proof", async () => {
  let slow = false, release;
  const stage = await mkdtemp(path.join(os.tmpdir(), "mimo-wrapper-"));
  let registered, timer, proof;
  try {
    await cp(path.resolve("linux-features/acp-task-ui"), stage, { recursive: true });
    await cp(path.resolve("scripts/acp"), path.join(stage, "acp"), { recursive: true });
    const { createOpenCodeExtendedMultiReadOnlyAdapter } = await import(pathToFileURL(path.join(stage,
      "host-opencode-extended-adapter.mjs")).href);
    const modelId = "xiaomi-token-plan-sgp/mimo-v2.6-pro";
    const model = { id: modelId, label: modelId, effortOptions: [{ id: "max", label: "Max" }] };
    const authority = "token-plan-sgp.xiaomimimo.com:443";
    proof = { eligible: true, adapterVersion: "2.2.5", cliVersion: "2.2.5",
      runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true,
      runtimeRevision: revision };
    const extended = await createOpenCodeExtendedMultiReadOnlyAdapter({ featureDir: stage,
      existingRoutes: [{ modelId, authority, runtimeRevision: revision,
      runtime: { prerequisite: { modelId, connectAuthority: authority },
        verifyRuntime: async () => slow ? new Promise(resolve => { release = resolve; }) : proof,
        probeModelOptions: async () => ({ modelOptions: [model], modelDiscovery: discovery(), runtimeRevision: revision }),
        resolveReadOnlyTarget: async () => "/workspace",
        createConfinedInstance: async () => { throw Error("unexpected start"); },
        drainRetainedInstances: async () => ({ confirmedEmpty: true, cleanedChildIds: [] }),
      } }] });
    registered = createOpenCodeRegisteredAdapter(extended, { worktreeAdmission: { state: "none" },
      readAdmission: async () => ({ state: "none" }), informationalCatalog: { snapshot: () => ({ models: [] }) } });
    await registered.discoverModelOptions();
    slow = true;
    timer = setTimeout(() => release(proof), 5_100);
    const pending = registered.readinessCheck({ modelId });
    const display = registered.readinessCheck();
    const selectedReady = await pending;
    await display;
    assert.equal(selectedReady.eligible, true, selectedReady.reason);
    assert.equal(selectedReady.modelOptions[0].id, modelId);
  } finally {
    clearTimeout(timer);
    release?.(proof);
    try { if (registered) assert.equal((await registered.shutdown()).confirmedEmpty, true); }
    finally { await rm(stage, { recursive: true, force: true }); }
  }
});

test("a hung sibling proof cannot blank a healthy Go route, or multiply pending proofs", async () => {
  let calls = 0;
  const routes = ids.map((modelId, i) => {
    const proof = { eligible: true, adapterVersion: "2.2.5", cliVersion: "2.2.5",
      runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true,
      runtimeRevision: revision };
    return { modelId, authority: "opencode.ai:443", runtimeRevision: revision,
    runtime: { prerequisite: { modelId, connectAuthority: "opencode.ai:443" },
      verifyRuntime: () => { if (!i) { calls++; return new Promise(() => {}); } return proof; },
      probeModelOptions: async () => ({ modelOptions: [models[i]], modelDiscovery: discovery(), runtimeRevision: revision }),
      resolveReadOnlyTarget: async () => "/workspace",
      createConfinedInstance: async () => { throw Error("unexpected start"); },
      drainRetainedInstances: async () => ({ confirmedEmpty: true, cleanedChildIds: [] }),
    } };
  });
  const adapter = await createOpenCodeMultiReadOnlyAdapter({
    featureDir: path.resolve("scripts"), routes, routeReadinessDeadlineMs: 30 });
  await adapter.discoverModelOptions({ modelIds: [ids[1]] });
  for (let i = 0; i < 3; i++) {
    const result = await adapter.readinessCheck();
    assert.equal(result.eligible, true);
    assert.deepEqual(result.modelOptions.map((m) => m.id), [ids[1]]);
    assert.match(result.routeGaps[0].reason, /pending/);
  }
  assert.equal(calls, 1);
  assert.equal((await adapter.shutdown()).confirmedEmpty, false);
});

for (const outcome of ['failed', 'expired']) test('unfinished OpenCode refresh retains only a bounded positive catalog: ' + outcome, async t => {
  let slow = false, failed = false, release, starts = 0;
  const proof = { eligible: true, adapterVersion: '2.2.5', cliVersion: '2.2.5',
    runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true,
    runtimeRevision: revision };
  const routes = ids.map((modelId, i) => ({ modelId, authority: 'opencode.ai:443', runtimeRevision: revision, runtime: {
      prerequisite: { modelId, connectAuthority: 'opencode.ai:443' },
      verifyRuntime: async () => {
        if (!i && slow) return new Promise(resolve => { release = resolve; });
        return !i && failed ? { ...proof, eligible: false, confinementVerified: false } : proof;
      },
      probeModelOptions: async () => ({ modelOptions: [models[i]], modelDiscovery: discovery(), runtimeRevision: revision }),
      resolveReadOnlyTarget: async () => '/workspace',
      createConfinedInstance: async () => { starts++; throw Error('unexpected start'); },
      drainRetainedInstances: async () => ({ confirmedEmpty: true, cleanedChildIds: [] }),
    } }));
  const adapter = await createOpenCodeMultiReadOnlyAdapter({ featureDir: path.resolve('scripts'), routes, routeReadinessDeadlineMs: 10 });
  await adapter.discoverModelOptions();
  const initial = await adapter.readinessCheck();
  assert.equal(initial.modelOptions.length, 2);
  slow = true;
  for (let i = 0; i < 2; i++) assert.equal((await adapter.readinessCheck()).catalogRevision, initial.catalogRevision);
  if (outcome === 'expired') {
    const now = Date.now(); t.mock.method(Date, 'now', () => now + 31_000);
    assert.deepEqual((await adapter.readinessCheck()).modelOptions.map(m => m.id), [ids[1]]);
  }
  slow = false; failed = true;
  release({ ...proof, eligible: false, confinementVerified: false });
  await new Promise(resolve => setImmediate(resolve));
  const current = await adapter.readinessCheck();
  assert.deepEqual(current.modelOptions.map(m => m.id), [ids[1]]);
  await assert.rejects(adapter.createSession({ childId: 'must-not-start', selection: {
    modelId: ids[0], effortId: 'high', runtimeRevision: initial.runtimeRevision, catalogRevision: initial.catalogRevision,
  } }), /changed before session creation/);
  assert.equal(starts, 0);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("inventory discovers exact Go efforts on cold start even when another route is eligible", async () => {
  for (const partial of [false, true]) {
    const loaded = new Set();
    let calls = 0;
    const host = createAcpChildTaskHost({ rootDir: "/unused-go-bootstrap", storeFactory });
    host.registerAgentAdapter(descriptor(async () => loaded.size === ids.length ? ready() : partial
      ? ready([{ id: "deepseek/deepseek-v4-flash", label: "Sibling",
          effortOptions: [{ id: "default", label: "Default" }] }])
      : { ...ready([]), eligible: false, status: "model-discovery-required" },
    async ({ modelIds }) => {
      calls++; assert.equal(modelIds.length, 1);
      assert.ok(ids.includes(modelIds[0])); loaded.add(modelIds[0]); return { refreshed: true };
    }));
    const rows = await Promise.all([host.eligibleAgents(), host.eligibleAgents()]);
    for (const inventory of rows) {
      assert.deepEqual(inventory.json.agents[0].modelOptions.map((m) => [m.id, m.effortOptions[0].id]),
        [[ids[0], "high"], [ids[1], "max"]]);
      assert.equal(inventory.json.agents[0].eligible, true);
    }
    await host.eligibleAgents();
    assert.equal(calls, ids.length);
  }
});

test("OpenCode discovers every registered route with two shared probes and isolated failures", async () => {
  const registered = [ids[0], "deepseek/deepseek-v4-flash", "xai/grok-4.7",
    "xiaomi-token-plan-sgp/mimo-v2.6-pro", ids[1]];
  const loaded = new Set(), calls = [], releases = [];
  let active = 0, peak = 0, unblock = false;
  const host = createAcpChildTaskHost({ rootDir: "/unused-all-opencode-routes", storeFactory });
  host.registerAgentAdapter({ ...descriptor(async () => {
    const options = registered.filter(id => loaded.has(id)).map(id => ({ id, label: id,
      effortOptions: [{ id: "high", label: "High" }] }));
    return { ...ready(options), eligible: options.length > 0,
      status: options.length ? "ready" : "model-discovery-required" };
  }, async ({ modelIds }) => {
    assert.equal(modelIds.length, 1);
    const id = modelIds[0]; calls.push(id); peak = Math.max(peak, ++active);
    try {
      if (!unblock) await new Promise(resolve => releases.push(resolve));
      if (id === registered[2]) throw Error("synthetic unavailable route");
      loaded.add(id); return { refreshed: true };
    } finally { active--; }
  }), inventoryModelIds: registered, inventoryRuntimeRevision: revision });
  const inventory = host.eligibleAgents();
  const refresh = host.refreshAgentModels({ kind: "opencode" });
  try {
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(active, 2, "two independent probes start before either settles");
  } finally {
    unblock = true;
    for (const release of releases) release();
  }
  const results = await Promise.all([inventory, refresh]);
  assert.equal(peak, 2, "the host never floods the CLI with all routes at once");
  assert.deepEqual([...calls].sort(), [...registered].sort(), "overlapping refreshes join each exact route");
  assert.deepEqual([...loaded].sort(), registered.filter(id => id !== registered[2]).sort());
  assert.equal(results[1].ok, true);
  assert.deepEqual(results[1].json.modelOptions.map(model => model.id).sort(), [...loaded].sort());
});

test("OpenCode can refresh an advertised model outside the bootstrap inventory", async () => {
  const modelId = "deepseek/newly-advertised-model";
  const model = { id: modelId, label: "Advertised", effortOptions: [{ id: "high", label: "High" }] };
  const calls = [];
  const host = createAcpChildTaskHost({ rootDir: "/unused-dynamic-opencode", storeFactory });
  host.registerAgentAdapter(descriptor(async () => ready([model]), async ({ modelIds }) => {
    calls.push(...modelIds);
    return { refreshed: true };
  }));
  const result = await host.refreshAgentModels({ kind: "opencode", modelIds: [modelId] });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [modelId]);
  assert.equal(result.json.modelOptions[0].id, modelId);
});

test("failed bootstrap is backed off and cannot probe an unverified runtime", async () => {
  for (const verified of [true, false]) {
    let calls = 0;
    const host = createAcpChildTaskHost({ rootDir: "/unused-go-backoff", storeFactory });
    host.registerAgentAdapter(descriptor(async () => ({ ...ready([]), eligible: false,
      status: "model-discovery-required", runtimeIdentityVerified: verified }),
    async () => { calls++; return { refreshed: false }; }));
    await host.eligibleAgents(); await host.eligibleAgents();
    assert.equal(calls, verified ? ids.length : 0);
  }
});



test("CLI listing does not fabricate Provider default for confined Go models", async () => {
  let observed;
  const base = descriptor(async () => ({ ...ready([]), eligible: false, status: "model-discovery-required" }),
    async (options) => { observed = options; return { refreshed: true }; });
  const adapter = createOpenCodeRegisteredAdapter(base, { worktreeAdmission: { state: "none" },
    readAdmission: async () => ({ state: "none" }),
    informationalCatalog: { snapshot: () => ({ models: ids.map((id) => ({ id, label: id })) }) } });
  assert.deepEqual((await adapter.readinessCheck()).modelOptions, []);
  await adapter.discoverModelOptions({ modelIds: ids });
  assert.deepEqual(observed, { modelIds: ids });
});


test("overlapping OpenCode refreshes share one in-flight provider probe", async () => {
  const modelId = "opencode-go/example";
  const runtimeRevision = "a".repeat(64);
  const authority = "opencode.ai:443";
  const proof = { eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
    providerEgressVerified: true, runtimeRevision };
  let probes = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const runtime = {
    prerequisite: { modelId, connectAuthority: authority },
    verifyRuntime: async () => proof,
    resolveReadOnlyTarget: async () => ({}),
    createConfinedInstance: async () => ({}),
    drainRetainedInstances: async () => ({ confirmedEmpty: true }),
    probeModelOptions: async () => {
      probes += 1;
      await gate;
      return { runtimeRevision, modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
        modelOptions: [{ id: modelId, label: "Example", effortOptions: [{ id: "max", label: "Max" }] }] };
    },
  };
  const adapter = await createOpenCodeMultiReadOnlyAdapter({ featureDir: path.resolve("scripts"),
    routes: [{ modelId, authority, runtimeRevision, runtime }] });
  const first = adapter.discoverModelOptions({ modelIds: [modelId] });
  const second = adapter.discoverModelOptions({ modelIds: [modelId] });
  await new Promise(resolve => setImmediate(resolve));
  const overlappingProbes = probes;
  release();
  const results = await Promise.all([first, second]);
  assert.equal(overlappingProbes, 1);
  assert.ok(results.every(result => result.refreshed === true));
});


test("OpenCode refreshes allow a second independent provider probe", async () => {
  const runtimeRevision = "b".repeat(64);
  let active = 0;
  let maxActive = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const makeRoute = (modelId, authority) => {
    const proof = { eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
      providerEgressVerified: true, runtimeRevision };
    const runtime = {
      prerequisite: { modelId, connectAuthority: authority },
      verifyRuntime: async () => proof,
      resolveReadOnlyTarget: async () => ({}),
      createConfinedInstance: async () => ({}),
      drainRetainedInstances: async () => ({ confirmedEmpty: true }),
      probeModelOptions: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await gate;
        active -= 1;
        return { runtimeRevision, modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
          modelOptions: [{ id: modelId, label: "Example", effortOptions: [{ id: "max", label: "Max" }] }] };
      },
    };
    return { modelId, authority, runtimeRevision, runtime };
  };
  const firstRoute = makeRoute("opencode-go/example", "opencode.ai:443");
  const secondRoute = makeRoute("deepseek/example", "api.deepseek.com:443");
  const adapter = await createOpenCodeMultiReadOnlyAdapter({ featureDir: path.resolve("scripts"),
    routes: [firstRoute, secondRoute] });
  const first = adapter.discoverModelOptions({ modelIds: [firstRoute.modelId] });
  const second = adapter.discoverModelOptions({ modelIds: [secondRoute.modelId] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(active, 2);
  release();
  const results = await Promise.all([first, second]);
  assert.equal(maxActive, 2);
  assert.ok(results.every(result => result.refreshed === true));
});

test("expired OpenCode route work never starts a delayed probe", async () => {
  const runtimeRevision = "b".repeat(64);
  let active = 0;
  let maxActive = 0;
  let probeStarts = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const makeRoute = (modelId, authority) => {
    const proof = { eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
      providerEgressVerified: true, runtimeRevision };
    const runtime = {
      prerequisite: { modelId, connectAuthority: authority },
      verifyRuntime: async () => proof,
      resolveReadOnlyTarget: async () => ({}),
      createConfinedInstance: async () => ({}),
      drainRetainedInstances: async () => ({ confirmedEmpty: true }),
      probeModelOptions: async () => {
        probeStarts += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        await gate;
        active -= 1;
        return { runtimeRevision, modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
          modelOptions: [{ id: modelId, label: "Example", effortOptions: [{ id: "max", label: "Max" }] }] };
      },
    };
    return { modelId, authority, runtimeRevision, runtime };
  };
  const firstRoute = makeRoute("opencode-go/example", "opencode.ai:443");
  const secondRoute = makeRoute("deepseek/example", "api.deepseek.com:443");
  const thirdRoute = makeRoute("longcat/test", "api.longcat.chat:443");
  const adapter = await createOpenCodeMultiReadOnlyAdapter({ featureDir: path.resolve("scripts"),
    routes: [firstRoute, secondRoute, thirdRoute] });
  const first = adapter.discoverModelOptions({ modelIds: [firstRoute.modelId] });
  const second = adapter.discoverModelOptions({ modelIds: [secondRoute.modelId] });
  const third = adapter.discoverModelOptions({ modelIds: [thirdRoute.modelId], deadlineAt: Date.now() + 25 });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setTimeout(resolve, 40));
  release();
  const results = await Promise.all([first, second, third]);
  assert.equal(maxActive, 2);
  assert.equal(results[0].refreshed, true);
  assert.equal(results[1].refreshed, true);
  assert.equal(results[2].code, "opencode-discovery-expired");
  assert.equal(probeStarts, 2);
});

test("a queued OpenCode route uses the next available probe slot", async () => {
  const runtimeRevision = "b".repeat(64);
  let active = 0;
  let maxActive = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let releaseOther;
  const otherGate = new Promise(resolve => { releaseOther = resolve; });
  const makeRoute = (modelId, authority) => {
    const proof = { eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
      providerEgressVerified: true, runtimeRevision };
    const runtime = {
      prerequisite: { modelId, connectAuthority: authority },
      verifyRuntime: async () => proof,
      resolveReadOnlyTarget: async () => ({}),
      createConfinedInstance: async () => ({}),
      drainRetainedInstances: async () => ({ confirmedEmpty: true }),
      probeModelOptions: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (modelId === firstRoute.modelId) await gate;
        else if (modelId === secondRoute.modelId) await otherGate;
        active -= 1;
        return { runtimeRevision, modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
          modelOptions: [{ id: modelId, label: "Example", effortOptions: [{ id: "max", label: "Max" }] }] };
      },
    };
    return { modelId, authority, runtimeRevision, runtime };
  };
  const firstRoute = makeRoute("opencode-go/example", "opencode.ai:443");
  const secondRoute = makeRoute("deepseek/example", "api.deepseek.com:443");
  const thirdRoute = makeRoute("longcat/test", "api.longcat.chat:443");
  const adapter = await createOpenCodeMultiReadOnlyAdapter({ featureDir: path.resolve("scripts"),
    routes: [firstRoute, secondRoute, thirdRoute] });
  const first = adapter.discoverModelOptions({ modelIds: [firstRoute.modelId] });
  const second = adapter.discoverModelOptions({ modelIds: [secondRoute.modelId] });
  const third = adapter.discoverModelOptions({ modelIds: [thirdRoute.modelId] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(active, 2);
  releaseOther();
  const thirdWasPrompt = await Promise.race([third.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 100))]);
  release();
  const results = await Promise.all([first, second, third]);
  assert.equal(thirdWasPrompt, true);
  assert.equal(maxActive, 2);
  assert.ok(results.every(result => result.refreshed === true));
});

test("cold OpenCode readiness bounds concurrent provider processes", async () => {
  const runtimeRevision = "b".repeat(64);
  let active = 0;
  let maxActive = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const makeRoute = (modelId, authority) => {
    const proof = { eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
      providerEgressVerified: true, runtimeRevision };
    const runtime = {
      prerequisite: { modelId, connectAuthority: authority },
      verifyRuntime: async () => { active += 1; maxActive = Math.max(maxActive, active); await gate; active -= 1; return proof; },
      resolveReadOnlyTarget: async () => ({}),
      createConfinedInstance: async () => ({}),
      drainRetainedInstances: async () => ({ confirmedEmpty: true }),
      probeModelOptions: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await gate;
        active -= 1;
        return { runtimeRevision, modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
          modelOptions: [{ id: modelId, label: "Example", effortOptions: [{ id: "max", label: "Max" }] }] };
      },
    };
    return { modelId, authority, runtimeRevision, runtime };
  };
  const firstRoute = makeRoute("opencode-go/example", "opencode.ai:443");
  const secondRoute = makeRoute("deepseek/example", "api.deepseek.com:443");
  const thirdRoute = makeRoute("longcat/test", "api.longcat.chat:443");
  const fourthRoute = makeRoute("zai-coding-plan/test", "api.z.ai:443");
  const adapter = await createOpenCodeMultiReadOnlyAdapter({ featureDir: path.resolve("scripts"),
    routes: [firstRoute, secondRoute, thirdRoute, fourthRoute] });
  const readiness = adapter.readinessCheck({ modelId: firstRoute.modelId });
  await new Promise(resolve => setImmediate(resolve));
  const startedTogether = active;
  release();
  await readiness;
  assert.ok(startedTogether <= 3);
  assert.ok(maxActive <= 3);
});

test("selected OpenCode readiness has capacity while background routes are stalled", async () => {
  const runtimeRevision = "b".repeat(64);
  let active = 0;
  let maxActive = 0;
  const startedModels = new Set();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const makeRoute = (modelId, authority) => {
    const proof = { eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
      providerEgressVerified: true, runtimeRevision };
    const runtime = {
      prerequisite: { modelId, connectAuthority: authority },
      verifyRuntime: async () => { startedModels.add(modelId); active += 1; maxActive = Math.max(maxActive, active); await gate; active -= 1; return proof; },
      resolveReadOnlyTarget: async () => ({}),
      createConfinedInstance: async () => ({}),
      drainRetainedInstances: async () => ({ confirmedEmpty: true }),
      probeModelOptions: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await gate;
        active -= 1;
        return { runtimeRevision, modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
          modelOptions: [{ id: modelId, label: "Example", effortOptions: [{ id: "max", label: "Max" }] }] };
      },
    };
    return { modelId, authority, runtimeRevision, runtime };
  };
  const firstRoute = makeRoute("opencode-go/example", "opencode.ai:443");
  const secondRoute = makeRoute("deepseek/example", "api.deepseek.com:443");
  const thirdRoute = makeRoute("longcat/test", "api.longcat.chat:443");
  const fourthRoute = makeRoute("zai-coding-plan/test", "api.z.ai:443");
  const adapter = await createOpenCodeMultiReadOnlyAdapter({ featureDir: path.resolve("scripts"),
    routes: [firstRoute, secondRoute, thirdRoute, fourthRoute] });
  const chosen = [firstRoute, secondRoute, thirdRoute, fourthRoute].sort((a, b) => a.modelId.localeCompare(b.modelId, "en")).at(-1);
  const background = adapter.readinessCheck();
  await new Promise(resolve => setImmediate(resolve));
  const backgroundCount = active;
  const selected = adapter.readinessCheck({ modelId: chosen.modelId });
  await new Promise(resolve => setImmediate(resolve));
  const selectedStarted = startedModels.has(chosen.modelId);
  release();
  await Promise.all([background, selected]);
  assert.equal(backgroundCount, 2);
  assert.equal(selectedStarted, true);
  assert.ok(maxActive <= 3);
});

test("expired background readiness does not start provider checks later", async () => {
  const runtimeRevision = "b".repeat(64);
  let active = 0;
  let maxActive = 0;
  let starts = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const makeRoute = (modelId, authority) => {
    const proof = { eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
      providerEgressVerified: true, runtimeRevision };
    const runtime = {
      prerequisite: { modelId, connectAuthority: authority },
      verifyRuntime: async () => { starts += 1; active += 1; maxActive = Math.max(maxActive, active); await gate; active -= 1; return proof; },
      resolveReadOnlyTarget: async () => ({}),
      createConfinedInstance: async () => ({}),
      drainRetainedInstances: async () => ({ confirmedEmpty: true }),
      probeModelOptions: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await gate;
        active -= 1;
        return { runtimeRevision, modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
          modelOptions: [{ id: modelId, label: "Example", effortOptions: [{ id: "max", label: "Max" }] }] };
      },
    };
    return { modelId, authority, runtimeRevision, runtime };
  };
  const firstRoute = makeRoute("opencode-go/example", "opencode.ai:443");
  const secondRoute = makeRoute("deepseek/example", "api.deepseek.com:443");
  const thirdRoute = makeRoute("longcat/test", "api.longcat.chat:443");
  const fourthRoute = makeRoute("zai-coding-plan/test", "api.z.ai:443");
  const adapter = await createOpenCodeMultiReadOnlyAdapter({ featureDir: path.resolve("scripts"),
    routes: [firstRoute, secondRoute, thirdRoute, fourthRoute], routeReadinessDeadlineMs: 25, selectedRouteReadinessDeadlineMs: 100 });
  const readiness = adapter.readinessCheck();
  await readiness;
  const startsBeforeRelease = starts;
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(startsBeforeRelease, 2);
  assert.equal(starts, 2);
  assert.ok(maxActive <= 2);
});

test("OpenCode shutdown reports running readiness probes as unconfirmed", async () => {
  const runtimeRevision = "b".repeat(64);
  let active = 0;
  let maxActive = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const makeRoute = (modelId, authority) => {
    const proof = { eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
      providerEgressVerified: true, runtimeRevision };
    const runtime = {
      prerequisite: { modelId, connectAuthority: authority },
      verifyRuntime: async () => { active += 1; maxActive = Math.max(maxActive, active); await gate; active -= 1; return proof; },
      resolveReadOnlyTarget: async () => ({}),
      createConfinedInstance: async () => ({}),
      drainRetainedInstances: async () => ({ confirmedEmpty: true }),
      probeModelOptions: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await gate;
        active -= 1;
        return { runtimeRevision, modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
          modelOptions: [{ id: modelId, label: "Example", effortOptions: [{ id: "max", label: "Max" }] }] };
      },
    };
    return { modelId, authority, runtimeRevision, runtime };
  };
  const firstRoute = makeRoute("opencode-go/example", "opencode.ai:443");
  const secondRoute = makeRoute("deepseek/example", "api.deepseek.com:443");
  const thirdRoute = makeRoute("longcat/test", "api.longcat.chat:443");
  const fourthRoute = makeRoute("zai-coding-plan/test", "api.z.ai:443");
  const adapter = await createOpenCodeMultiReadOnlyAdapter({ featureDir: path.resolve("scripts"),
    routes: [firstRoute, secondRoute, thirdRoute, fourthRoute] });
  const readiness = adapter.readinessCheck();
  await new Promise(resolve => setImmediate(resolve));
  const before = await adapter.shutdown();
  release();
  await readiness;
  await new Promise(resolve => setImmediate(resolve));
  const after = await adapter.shutdown();
  assert.equal(before.confirmedEmpty, false);
  assert.equal(before.ownedProcessesConfirmedEmpty, false);
  assert.equal(after.confirmedEmpty, true);
});

test("registered OpenCode materializes a provider route on the first readiness check", async () => {
  const observed = [];
  const base = descriptor(async () => ready(), async () => ({ refreshed: true }));
  const adapter = createOpenCodeRegisteredAdapter(base, {
    resolveAdapter: async (projectRoot, options) => {
      observed.push({ projectRoot, ...options });
      return options.forReadiness === true ? base : null;
    },
  });
  const project = await adapter.readinessCheck({ projectRoot: "/work/project" });
  assert.equal(project.eligible, true, project.reason);
  const projectless = await adapter.readinessCheck({ projectRoot: null });
  assert.equal(projectless.eligible, true, projectless.reason);
  assert.deepEqual(observed.map((entry) => entry.projectRoot), ["/work/project", null]);
  assert.equal(observed.every((entry) => entry.forReadiness === true), true,
    "readiness asks the facade to materialize the first route");
});

test("registered OpenCode keeps a genuine provider-route absence truthful", async () => {
  const base = descriptor(async () => ready(), async () => ({ refreshed: false }));
  const adapter = createOpenCodeRegisteredAdapter(base, {
    resolveAdapter: async () => null,
  });
  const missing = await adapter.readinessCheck({ projectRoot: "/work/project" });
  assert.equal(missing.eligible, false);
  assert.match(missing.reason, /no ready provider route for this project/);
  const projectless = await adapter.readinessCheck({ projectRoot: null });
  assert.equal(projectless.eligible, false);
  assert.match(projectless.reason, /no ready provider route without a project/);
});

test("registered OpenCode surfaces a materialization failure instead of a false absence", async () => {
  const base = descriptor(async () => ready(), async () => ({ refreshed: false }));
  const adapter = createOpenCodeRegisteredAdapter(base, {
    resolveAdapter: async () => null,
    describeUnavailable: (projectRoot) => projectRoot === null ? null : {
      status: "models-missing",
      reason: "OpenCode CLI model listing is unavailable; retrying in 3s",
    },
  });
  const failed = await adapter.readinessCheck({ projectRoot: "/work/project" });
  assert.equal(failed.eligible, false);
  assert.equal(failed.status, "models-missing");
  assert.match(failed.reason, /CLI model listing is unavailable/);
  const projectless = await adapter.readinessCheck({ projectRoot: null });
  assert.match(projectless.reason, /no ready provider route without a project/);
});

test("registered OpenCode preserves live inventory metadata across registration", () => {
  let modelIds = ["provider-a/model-a"];
  const base = {
    ...descriptor(async () => ready(), async () => ({ refreshed: true })),
    get inventoryModelIds() { return modelIds; },
    get inventoryRuntimeRevision() { return "a".repeat(64); },
  };
  const adapter = createOpenCodeRegisteredAdapter(base);
  assert.deepEqual(adapter.inventoryModelIds, ["provider-a/model-a"]);
  modelIds = ["provider-b/model-b"];
  assert.deepEqual(adapter.inventoryModelIds, ["provider-b/model-b"],
    "registration must not freeze the startup route inventory");
});
