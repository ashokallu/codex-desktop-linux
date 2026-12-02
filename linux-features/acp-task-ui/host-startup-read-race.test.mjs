import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createChildTaskStore } from "./child-task-store-v2.mjs";

for (const scenario of ["normal", "status-failure", "concurrent-cancel"]) test(
  `a grant revoked before adapter creation retires the recorded startup (${scenario})`,
  { timeout: 15_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "acp-startup-revoke-"));
  let childId, releaseStatus, signalStatus;
  const statusHeld = new Promise((resolve) => { signalStatus = resolve; });
  const continueStatus = new Promise((resolve) => { releaseStatus = resolve; });
  const host = createAcpChildTaskHost({ rootDir: root, storeFactory(options) {
    const store = createChildTaskStore(options);
    return { ...store, async create(params) {
      const created = await store.create(params); childId = created.childId; return created;
    }, async setStatus(params) {
      if (scenario === "status-failure" && params.status === "cancelled") throw Error("fixture status failure");
      const result = await store.setStatus(params);
      if (scenario === "concurrent-cancel" && params.status === "cancelled") {
        signalStatus(); await continueStatus;
      }
      return result;
    } };
  } });
  t.after(async () => { await host.shutdown({ deadlineMs: 1_000 }); await rm(root, { recursive: true, force: true }); });
  const modelOptions = [{ id: "model", label: "Model", effortOptions: [{ id: "high", label: "High" }] }];
  const config = { kind: "test-agent", modelId: "model", effortId: "high",
    catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
    runtimeRevision: "a".repeat(64) };
  const role = { admittedBy: "fixture", roleId: "test", evidence: "synthetic adapter" };
  let providerStarts = 0;
  host.registerAgentAdapter({ kind: "test-agent", label: "Test agent", admission: role, readOnlyRole: role,
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { providerStarts += 1; throw Error("unexpected adapter start"); },
    sendMessage: async () => { throw Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }), shutdown: async () => ({ confirmedEmpty: true }) });
  const selection = { conversationId: "thread-1", agentKinds: ["test-agent"], agentConfigs: [config] };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true);
  assert.equal((await host.grantCommit({ ...selection, threadId: "thread-1", turnId: "turn-1",
    intentId: prepared.json.intentId })).ok, true);
  let triggered = false, revoked;
  const write = fs.writeFileSync;
  const hook = t.mock.method(fs, "writeFileSync", function (...args) {
    const result = write.apply(this, args);
    if (!triggered && typeof args[0] === "number" && typeof args[1] === "string" &&
        args[1].includes('"phase":"session-authorize"')) {
      triggered = true;
      // Queue the real host revoke while the following async authorization
      // boundary yields, after the child exists and before createSession.
      queueMicrotask(() => { revoked = host.revokeGrant({ conversationId: "thread-1",
        threadId: "thread-1", turnId: "turn-1" }); });
    }
    return result;
  });
  let result;
  try {
    const pending = host.codexSend({ conversationId: "thread-1", sourceThreadId: "thread-1", sourceTurnId: "turn-1",
      sourceHostId: "local", sourceCallId: "call-1", agentKind: "test-agent", modelId: "model", effortId: "high",
      targetMode: "read-only", message: "Synthetic startup" });
    if (scenario === "concurrent-cancel") {
      await Promise.race([statusHeld, pending.then(() => { throw Error("retirement did not reach the barrier"); })]);
      const cancellation = await host.cancel({ conversationId: "thread-1", childId });
      assert.equal(cancellation.status, "cancelling");
      assert.match(cancellation.error, /retirement is being recorded/u);
      releaseStatus();
    }
    result = await pending;
  } finally { releaseStatus(); hook.mock.restore(); }
  assert.equal(triggered, true, "the test must reach the intended startup boundary");
  assert.equal(revoked?.ok, true);
  assert.equal(providerStarts, 0);
  assert.equal(result.ok, false);
  assert.equal(result.delivery, "not-dispatched");
  assert.ok(result.childId);
  const read = await host.read({ conversationId: "thread-1", childId: result.childId });
  assert.equal(read.ok, true);
  const expectedStatus = scenario === "status-failure" ? "reconciliation-required" : "cancelled";
  assert.equal(result.status, expectedStatus);
  assert.equal(read.json.child.status, expectedStatus, "a never-started adapter must not leave a starting child");
  const shutdown = await host.shutdown({ deadlineMs: 1_000 });
  assert.equal(shutdown.pendingStarts, 0);
  assert.equal(shutdown.confirmedEmpty, true);
});

test("owner-panel reads and cancellation preserve startup; rejected clones retain failed status", { timeout: 20_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "acp-startup-read-"));
  const source = join(root, "source");
  await mkdir(source);
  const git = (...args) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  await writeFile(join(source, "README.md"), "fixture\n");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");

  function newGate() {
    const gate = {};
    gate.wait = new Promise((resolve) => { gate.release = resolve; });
    gate.recorded = new Promise((resolve) => { gate.signal = resolve; });
    return gate;
  }
  let gate = newGate();
  const awaitRecorded = (pending, held) => Promise.race([held.recorded,
    pending.then((result) => { throw new Error("startup settled before checkout was recorded: " + result.error); })]);
  let childId;
  let rejectClone = false;
  let providerStarts = 0;
  const host = createAcpChildTaskHost({ rootDir: join(root, "state"), storeFactory(options) {
    const store = createChildTaskStore(options);
    return { ...store,
      async create(request) {
        const result = await store.create(request);
        childId = result.childId;
        if (rejectClone) git("config", "filter.bad.clean", "/bin/true");
        return result;
      },
      async setWorktree(request) {
        const held = gate;
        const result = await store.setWorktree(request);
        held.signal();
        await held.wait;
        return result;
      },
    };
  } });
  t.after(async () => { await host.shutdown(); await rm(root, { recursive: true, force: true }); });
  const modelOptions = [{ id: "model", label: "Model", effortOptions: [{ id: "high", label: "High" }] }];
  const config = { kind: "test-agent", modelId: "model", effortId: "high",
    catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
    runtimeRevision: "a".repeat(64) };
  const role = { admittedBy: "fixture", roleId: "test", evidence: "fake adapter" };
  host.registerAgentAdapter({ kind: "test-agent", label: "Test agent", admission: role,
    readOnlyRole: role, worktreeRole: role,
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true,
      confinementVerified: true, runtimeRevision: config.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { providerStarts++; return { sessionId: "session", connectionId: "connection",
      jobId: "job", provider: "test-agent", model: "model" }; },
    sendMessage: async () => ({ messages: [{ messageId: "reply", actor: "agent", text: "done" }],
      turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: "next-job" }),
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const request = { conversationId: "parent", agentKind: "test-agent", agentConfig: config,
    targetMode: "isolated-worktree", sourceCheckout: source, message: "Probe startup", acknowledgedDirectBranch: false };
  const grant = await host.commitOwnerDirectSend(request);
  assert.equal(grant.ok, true, grant.error);
  const pending = host.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
  try {
    await awaitRecorded(pending, gate);
    assert.ok(childId, "durable child exists before checkout startup completes");
    const listed = await host.list({ conversationId: "parent" });
    assert.equal(listed.ok, true, listed.error);
    assert.equal(listed.json.children.find((child) => child.childId === childId)?.status, "starting");
    const read = await host.read({ conversationId: "parent", childId });
    assert.equal(read.ok, true, read.error);
    assert.equal(read.json.child.status, "starting");
  } finally {
    gate.release();
  }
  const result = await pending;
  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.childId, childId);
  assert.equal(providerStarts, 1);
  const finalRead = await host.read({ conversationId: "parent", childId });
  assert.equal(finalRead.json.child.status, "running");

  gate = newGate();
  const cancelledRequest = { ...request, message: "Cancel during checkout" };
  const secondGrant = await host.commitOwnerDirectSend(cancelledRequest);
  assert.equal(secondGrant.ok, true, secondGrant.error);
  const second = host.send({ ...cancelledRequest, ownerDirectToken: secondGrant.json.ownerDirectToken });
  try {
    await awaitRecorded(second, gate);
    const cancellation = await host.cancel({ conversationId: "parent", childId });
    assert.equal(cancellation.status, "cancelling");
    const duringCancel = await host.list({ conversationId: "parent" });
    assert.equal(duringCancel.json.children.find((child) => child.childId === childId)?.status, "cancelling");
  } finally {
    gate.release();
  }
  const cancelled = await second;
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(providerStarts, 1, "cancelled startup never dispatches a provider session");
  const cancelledRead = await host.read({ conversationId: "parent", childId });
  assert.equal(cancelledRead.json.child.status, "cancelled");

  git("config", "filter.bad.clean", "/bin/true");
  const unsafeRequest = { ...request, message: "Unsafe source config must fail before dispatch" };
  const unsafeGrant = await host.commitOwnerDirectSend(unsafeRequest);
  assert.equal(unsafeGrant.ok, true, unsafeGrant.error);
  const beforeUnsafe = childId;
  const preflight = await host.send({ ...unsafeRequest, ownerDirectToken: unsafeGrant.json.ownerDirectToken });
  assert.equal(preflight.ok, false);
  assert.equal(preflight.error, "source checkout is not a readable Git repository");
  assert.equal(preflight.childId, undefined, "unsafe source is rejected before child creation");
  assert.equal(childId, beforeUnsafe);
  git("config", "--unset", "filter.bad.clean");
  // A config change after durable creation exercises the later clone gate.
  rejectClone = true;
  const lateGrant = await host.commitOwnerDirectSend(unsafeRequest);
  assert.equal(lateGrant.ok, true, lateGrant.error);
  const unsafe = await host.send({ ...unsafeRequest, ownerDirectToken: lateGrant.json.ownerDirectToken });
  assert.equal(unsafe.ok, false);
  assert.equal(unsafe.status, "failed");
  assert.match(unsafe.error, /host Git refuses executable filters/);
  assert.equal(providerStarts, 1);
  const failedRead = await host.read({ conversationId: "parent", childId: unsafe.childId });
  assert.equal(failedRead.json.child.status, "failed", "a cleanly rejected clone retains its real error status");
});
