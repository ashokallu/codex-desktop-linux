import assert from "node:assert/strict";
import test from "node:test";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";

function host() {
  return createAcpChildTaskHost({ rootDir: "/unused-test-state",
    storeFactory: () => Object.fromEntries([
      "create", "appendMessage", "setBinding", "setStatus", "setProgress", "read", "list",
    ].map((name) => [name, async () => ({})])) });
}

function adapter(shutdown) {
  return { kind: "test-agent", label: "Test agent",
    admission: { admittedBy: "test", roleId: "test-readonly", evidence: "test" },
    role: { roleId: "test-readonly" },
    readinessCheck: async () => ({ eligible: false }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }),
    ...(shutdown ? { shutdown } : {}),
  };
}

test("registered ACP adapters must own exact shutdown", () => {
  assert.throws(() => host().registerAgentAdapter(adapter()), /must implement shutdown/);
});

test("shutdown retries unconfirmed cleanup, seals provider routes, and is idempotent", async () => {
  const service = host();
  let calls = 0;
  service.registerAgentAdapter(adapter(async () => ({ confirmedEmpty: ++calls >= 2 })));
  const result = await service.shutdown({ deadlineMs: 1_500 });
  assert.equal(result.confirmedEmpty, true);
  assert.equal(calls, 2);
  assert.match((await service.eligibleAgents()).error, /draining/);
  assert.match((await service.refreshAgentModels({ kind: "test-agent" })).error, /draining/);
  assert.equal((await service.shutdown()).confirmedEmpty, true);
  assert.equal(calls, 2);
});

test("shutdown refuses completion when adapter cleanup remains unconfirmed", async () => {
  const service = host();
  let calls = 0;
  service.registerAgentAdapter(adapter(async () => { calls += 1; return { confirmedEmpty: false }; }));
  const result = await service.shutdown({ deadlineMs: 1_500 });
  assert.equal(result.confirmedEmpty, false);
  assert.deepEqual(result.unconfirmedAdapters, ["test-agent"]);
  assert.equal(calls, 2);
});

test("shutdown waits for an in-flight admission probe before draining adapters", async () => {
  const service = host();
  let releaseProbe;
  let probeStarted;
  const started = new Promise((resolve) => { probeStarted = resolve; });
  const probe = new Promise((resolve) => { releaseProbe = resolve; });
  let shutdownCalled = false;
  const candidate = adapter(async () => {
    shutdownCalled = true;
    return { confirmedEmpty: true };
  });
  candidate.readinessCheck = async () => {
    probeStarted();
    await probe;
    return { eligible: false };
  };
  service.registerAgentAdapter(candidate);
  const inventory = service.eligibleAgents();
  await started;
  const drain = service.shutdown({ deadlineMs: 1_500 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(shutdownCalled, false);
  releaseProbe();
  await inventory;
  assert.equal((await drain).confirmedEmpty, true);
  assert.equal(shutdownCalled, true);
});
