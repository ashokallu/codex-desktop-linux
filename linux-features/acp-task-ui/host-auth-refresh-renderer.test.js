"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { rendererBridgeSource } = require("./host-renderer-bridge.js");
const { ROUTES } = require("./host-main-bridge.js");

test("auth metadata failures, settings and polling preserve exact writer choices and unrelated catalogs", async () => {
  const revision = "a".repeat(64), calls = [];
  const agents = ["grok-build", "mcode", "muse"].map(kind => ({ kind, label: kind, eligible: true,
    status: "ready", catalogRevision: revision, runtimeRevision: revision,
    modelOptions: [{ id: kind + "-model", label: kind, effortOptions: [{ id: "max", label: "Max" }] }],
    capabilities: { readOnly: true, isolatedWorktree: true },
    nativeWriteTuples: [{ modelId: kind + "-model", effortId: "max", revision }],
    ...(["grok-build", "mcode"].includes(kind) ? { authRefresh: {
      supported: true, automatic: true, status: "current", ownerLoginRequired: false } } : {}) }));
  const context = { post: async (route, payload) => {
    calls.push(route);
    const kind = payload.params.kind;
    if (route === ROUTES.eligibleAgents) return { ok: true, json: { agents, eligibleAgents: agents } };
    if (route === ROUTES.refreshAgentAuth) return { ok: false, error: "AUTH_REFRESH_FAILED", json: {
      kind, authRefresh: { supported: true, automatic: true, status: "retry-later", ownerLoginRequired: false,
        reasonCode: "GROK_AUTH_REFRESH_FAILED", credential: "must never reach the renderer" } } };
    if (route === ROUTES.setAgentAuthAutomatic) return { ok: true, json: { kind,
      authRefresh: { supported: true, automatic: payload.params.enabled, status: "current" } } };
    if (route === ROUTES.readAgentAuthStatus) return { ok: true, json: { entries: [{ kind: "mcode",
      credentialExpiry: { expiresAt: "2099-01-01T00:00:00Z", entries: [], reauth: "mcode" },
      authRefresh: { supported: true, automatic: true, status: "refreshed", reasonCode: "unsafe token text" } }] } };
    throw Error("Unexpected route " + route);
  } };
  vm.runInNewContext(rendererBridgeSource({ initialEnabledForTests: true, requestAsset: "fake.js", requestExportName: "post" })
    .replace('import("./fake.js")', "Promise.resolve({post:post})"), context);
  const bridge = context.__codexLinuxAcpTaskUiBridge;
  await bridge.refreshEligibleAgents();
  const original = bridge.agents.find(row => row.kind === "mcode"), unrelated = bridge.agents.find(row => row.kind === "muse");
  const outcome = await bridge.refreshAgentAuth({ kind: "mcode" });
  assert.equal(outcome.error, "AUTH_REFRESH_FAILED");
  const failed = bridge.agents.find(row => row.kind === "mcode");
  assert.equal(failed.eligible, true);
  assert.equal(JSON.stringify(failed.nativeWriteTuples), JSON.stringify(original.nativeWriteTuples));
  assert.equal(JSON.stringify(failed.modelOptions), JSON.stringify(original.modelOptions));
  assert.equal(failed.authRefresh.status, "retry-later");
  assert.equal(failed.authRefresh.credential, undefined);
  assert.equal(bridge.agents.find(row => row.kind === "muse"), unrelated);
  assert.equal((await bridge.setAgentAuthAutomatic({ kind: "mcode", enabled: false })).configured, true);
  assert.equal(bridge.agents.find(row => row.kind === "mcode").authRefresh.automatic, false);
  assert.equal(await bridge.refreshAgentAuthStatus(), true);
  const refreshed = bridge.agents.find(row => row.kind === "mcode");
  assert.equal(refreshed.authRefresh.status, "refreshed");
  assert.equal(refreshed.credentialExpiry.expiresAt, "2099-01-01T00:00:00Z");
  assert.equal(refreshed.authRefresh.reasonCode, undefined);
  assert.equal(calls.filter(route => route === ROUTES.eligibleAgents).length, 1);
  const before = calls.length;
  assert.match((await bridge.refreshAgentAuth({ kind: "mimo" })).error, /does not support/);
  assert.equal(calls.length, before);
});

function refreshFixture({ includeAuth = true } = {}) {
  const revision = "b".repeat(64), kinds = ["grok-build", "mcode"];
  const auth = { supported: true, automatic: true, status: "current", ownerLoginRequired: false };
  const agents = kinds.map(kind => ({ kind, label: kind, eligible: true, status: "ready",
    catalogRevision: revision, runtimeRevision: revision,
    modelOptions: [{ id: kind + "-model", label: kind, effortOptions: [{ id: "max", label: "Max" }] }],
    capabilities: { readOnly: true, isolatedWorktree: true },
    nativeWriteTuples: [{ modelId: kind + "-model", effortId: "max", revision }],
    ...(includeAuth ? { authRefresh: auth } : {}) }));
  const timers = new Map();
  let statusCalls = 0;
  const context = { setInterval(fn, delay) { timers.set(delay, fn); return {}; }, clearInterval() {},
    post: async (route, payload) => {
      const kind = payload.params.kind;
      if (route === ROUTES.eligibleAgents) return { ok: true, json: { agents, eligibleAgents: agents } };
      if (route === ROUTES.readAgentAuthStatus) {
        statusCalls++;
        return { ok: true, json: { entries: kinds.map(kind => ({ kind, authRefresh: auth })) } };
      }
      if (route === ROUTES.setAgentAuthAutomatic) return { ok: true, json: { kind,
        authRefresh: { ...auth, automatic: payload.params.enabled } } };
      const agent = { ...agents.find(row => row.kind === kind) };
      delete agent.authRefresh; // The model endpoint does not return host auth metadata.
      const modelResult = { kind, refreshed: true, eligibleAgent: { kind, label: kind }, agent };
      if (route === ROUTES.refreshAgentModels) return { ok: true, json: modelResult };
      if (route === ROUTES.refreshAgentAuth) return { ok: true, json: { ...modelResult,
        routeReady: true, authRefreshed: true, authRefresh: auth } };
      throw Error("Unexpected route " + route);
    } };
  vm.runInNewContext(rendererBridgeSource({ initialEnabledForTests: true, requestAsset: "fake.js", requestExportName: "post" })
    .replace('import("./fake.js")', "Promise.resolve({post:post})"), context);
  return { bridge: context.__codexLinuxAcpTaskUiBridge, tick: () => timers.get(60000)(),
    statusCalls: () => statusCalls };
}

test("model and successful auth refresh retain each agent's automatic preference", async () => {
  const { bridge } = refreshFixture();
  await bridge.refreshEligibleAgents();
  for (const kind of ["grok-build", "mcode"]) {
    assert.equal((await bridge.refreshAgentModels({ kind })).refreshed, true);
    const afterModels = bridge.agents.find(row => row.kind === kind);
    assert.equal(afterModels.authRefresh?.automatic, true, kind + " lost auto refresh after model discovery");
    assert.equal(afterModels.capabilities.isolatedWorktree, true);
    assert.equal((await bridge.refreshAgentAuth({ kind })).refreshed, true);
    assert.equal(bridge.agents.find(row => row.kind === kind).authRefresh?.automatic, true,
      kind + " lost auto refresh after a successful auth refresh");
  }
  await bridge.setAgentAuthAutomatic({ kind: "mcode", enabled: false });
  await bridge.refreshAgentModels({ kind: "mcode" });
  assert.equal(bridge.agents.find(row => row.kind === "mcode").authRefresh?.automatic, false,
    "a model refresh must not re-enable an owner opt-out");
});

test("status polling can recover auth metadata when neither row has it", async () => {
  const fixture = refreshFixture({ includeAuth: false });
  await fixture.bridge.refreshEligibleAgents();
  fixture.tick();
  await new Promise(setImmediate);
  assert.equal(fixture.statusCalls(), 1);
  for (const kind of ["grok-build", "mcode"])
    assert.equal(fixture.bridge.agents.find(row => row.kind === kind).authRefresh?.automatic, true);
});

test("a late inventory or auth response cannot undo a newer auto-refresh choice", async () => {
  for (const delayedRoute of [ROUTES.eligibleAgents, ROUTES.readAgentAuthStatus, ROUTES.refreshAgentAuth]) {
    for (const startDuringChoice of [false, true]) {
      const revision = "c".repeat(64), kind = "mcode";
      const auth = { supported: true, automatic: true, status: "current" };
      const agent = { kind, label: "MiniMax Code", eligible: true, status: "ready",
        catalogRevision: revision, runtimeRevision: revision,
        modelOptions: [{ id: "model", label: "Model", effortOptions: [{ id: "max", label: "Max" }] }],
        authRefresh: auth };
      let inventoryCalls = 0, release, releaseChoice;
      const context = { post: async (route, payload) => {
        if (route === ROUTES.eligibleAgents && ++inventoryCalls === 1)
          return { ok: true, json: { agents: [agent], eligibleAgents: [agent] } };
        if (route === delayedRoute) return new Promise(resolve => {
          const refreshedAgent = { ...agent }; delete refreshedAgent.authRefresh;
          const json = route === ROUTES.eligibleAgents ? { agents: [agent], eligibleAgents: [agent] } :
            route === ROUTES.readAgentAuthStatus ? { entries: [{ kind, authRefresh: auth }] } :
              { kind, refreshed: true, routeReady: true, authRefresh: auth,
                eligibleAgent: { kind, label: agent.label }, agent: refreshedAgent };
          release = () => resolve({ ok: true, json });
        });
        if (route === ROUTES.setAgentAuthAutomatic) {
          const result = { ok: true, json: { kind, authRefresh: { ...auth, automatic: payload.params.enabled } } };
          return startDuringChoice ? new Promise(resolve => { releaseChoice = () => resolve(result); }) : result;
        }
        throw Error("Unexpected route " + route);
      } };
      vm.runInNewContext(rendererBridgeSource({ initialEnabledForTests: true, requestAsset: "fake.js", requestExportName: "post" })
        .replace('import("./fake.js")', "Promise.resolve({post:post})"), context);
      const bridge = context.__codexLinuxAcpTaskUiBridge;
      await bridge.refreshEligibleAgents();
      let choice;
      if (startDuringChoice) {
        choice = bridge.setAgentAuthAutomatic({ kind, enabled: false });
        await new Promise(setImmediate);
        assert.equal(typeof releaseChoice, "function");
      }
      const stale = delayedRoute === ROUTES.eligibleAgents ? bridge.refreshEligibleAgents({ force: true }) :
        delayedRoute === ROUTES.readAgentAuthStatus ? bridge.refreshAgentAuthStatus() : bridge.refreshAgentAuth({ kind });
      await new Promise(setImmediate);
      assert.equal(typeof release, "function");
      if (startDuringChoice) { releaseChoice(); await choice; }
      else await bridge.setAgentAuthAutomatic({ kind, enabled: false });
      release();
      await stale;
      assert.equal(bridge.agents.find(row => row.kind === kind).authRefresh.automatic, false,
        delayedRoute + " overwrote the later owner choice");
    }
  }
});
