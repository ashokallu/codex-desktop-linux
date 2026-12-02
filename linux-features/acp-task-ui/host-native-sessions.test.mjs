import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { beforeTransportRefusal } from "./host-catalog-lease.mjs";
import { findNativeSessionsForAdapter, nativeSessionScopes, recordedCheckout } from "./host-native-sessions.mjs";

const recordedChild = (overrides = {}) => ({
  childId: "child-1", agentKind: "codex-acp", targetMode: "read-only",
  projectRoot: "/project-a", binding: { sessionId: "native-1", sessionHomeIdentity: "1:2" },
  label: "Recorded label", modelId: "gpt-test", effortId: "low", status: "succeeded",
  runtimeRevision: "a".repeat(64),
  ...overrides,
});

test("recordedCheckout derives the exact checkout per target mode", () => {
  assert.equal(recordedCheckout(recordedChild()), "/project-a");
  assert.equal(recordedCheckout(recordedChild({ targetMode: "isolated-worktree",
    worktree: { path: "/project-a/tmp/worktrees/w1" } })), "/project-a/tmp/worktrees/w1");
  assert.equal(recordedCheckout(recordedChild({ targetMode: "current-branch",
    currentCheckout: { checkoutPath: "/project-a" } })), "/project-a");
  assert.equal(recordedCheckout(recordedChild({ targetMode: "current-branch",
    currentCheckout: { checkoutPath: "relative" } })), null);
  assert.equal(recordedCheckout(recordedChild({ projectRoot: null })), null);
  assert.equal(nativeSessionScopes([recordedChild({ binding: {} })], { agentKind: "codex-acp" }).size, 0);
});

test("find returns only Desktop-recorded sessions, carrying provider and checkout", async () => {
  const calls = [];
  const adapter = {
    listNativeSessions: async (request) => {
      calls.push(request);
      return { sessions: [
        { sessionId: "native-1", cwd: "/workspace", title: "Native title",
          updatedAt: "2026-01-01T00:00:00Z", checkout: "/project-a" },
        { sessionId: "raw-unrecorded", cwd: "/workspace", title: "Must not leak", checkout: "/project-a" },
      ], nextCursor: null, outOfScopeCount: 1, runtimeRevision: "a".repeat(64),
        scope: { projectRoot: "/project-a", checkout: "/project-a", targetMode: "read-only" } };
    },
    forkSession: async () => { throw new Error("unused"); },
    cancel: async () => ({ cancelled: true, reconciled: true }),
  };
  const verifiedSessionHomes = new Map([["child-1", {
    sessionHome: "/state/session-homes/child-1", sessionHomeChildId: "child-1",
    sessionHomeIdentity: "1:2" }]]);
  const resumeAdmission = new Map([["child-1", true]]);
  const result = await findNativeSessionsForAdapter({ adapter, verifiedSessionHomes, resumeAdmission,
    children: [recordedChild(), recordedChild({ childId: "other", agentKind: "claude",
      binding: { sessionId: "native-9" } })], agentKind: "codex-acp" });
  assert.deepEqual(calls[0].recordedSessionIds, ["native-1"]);
  assert.equal(calls[0].sessionHome, "/state/session-homes/child-1");
  assert.equal(calls[0].sessionHomeChildId, "child-1");
  assert.equal(calls[0].recordedSessions[0].sessionHomeIdentity, "1:2");
  assert.equal(calls[0].target, "/workspace");
  assert.deepEqual(result.sessions.map((entry) => entry.sessionId), ["native-1"]);
  assert.equal(result.sessions[0].childId, "child-1");
  assert.equal(result.sessions[0].provider, "codex-acp");
  assert.equal(result.sessions[0].checkout, "/project-a");
  assert.equal(result.sessions[0].title, "Native title");
  assert.equal(result.sessions[0].canResume, true);
  // The complete verified read-only route exposes Branch: proven fork plus
  // close path, terminal source, and this child's verified home.
  assert.equal(result.sessions[0].branch.available, true);
  assert.equal(result.sessions[0].branch.reason, null);
  assert.equal(result.sessions[0].branch.adapterProven, true);
  assert.equal(JSON.stringify(result).includes("raw-unrecorded"), false);
  assert.equal(result.outOfScopeCount, 2);
});

test("trusted-host and current-branch scopes are held instead of queried", async () => {
  let calls = 0;
  const adapter = { listNativeSessions: async () => { calls += 1;
    return { sessions: [], nextCursor: null, outOfScopeCount: 0 }; } };
  const trusted = await findNativeSessionsForAdapter({ adapter,
    children: [recordedChild({ accessMode: "trusted-full-host" })], agentKind: "codex-acp" });
  assert.equal(trusted.held, true);
  assert.equal(trusted.heldScopeCount, 1);
  const direct = await findNativeSessionsForAdapter({ adapter,
    children: [recordedChild({ targetMode: "current-branch",
      currentCheckout: { checkoutPath: "/project-a" } })],
    agentKind: "codex-acp" });
  assert.equal(direct.heldScopeCount, 1);
  assert.equal(calls, 0);
  const noSeam = await findNativeSessionsForAdapter({ adapter: {}, children: [], agentKind: "codex-acp" });
  assert.equal(noSeam.code, "native_list_unavailable");
  assert.equal(nativeSessionScopes([recordedChild()], { agentKind: "codex-acp" }).size, 1);
});

test("mixed scope reports an unavailable group without hiding available results", async () => {
  const adapter = {
    listNativeSessions: async (request) => {
      if (request.projectRoot === "/project-b") {
        // An active isolated writer scope without history writer authority.
        throw Object.assign(new Error("ACP_WRITER_SCOPE_AUTHORITY_REQUIRED"),
          { code: "ACP_WRITER_SCOPE_AUTHORITY_REQUIRED" });
      }
      return { sessions: [{ sessionId: "native-1", cwd: "/workspace", title: "Available",
        checkout: "/project-a" }], nextCursor: null, outOfScopeCount: 0,
        runtimeRevision: "a".repeat(64),
        scope: { projectRoot: "/project-a", checkout: "/project-a", targetMode: "read-only" } };
    },
  };
  const verifiedSessionHomes = new Map([
    ["child-1", { sessionHome: "/state/session-homes/child-1", sessionHomeChildId: "child-1", sessionHomeIdentity: "1:2" }],
    ["child-2", { sessionHome: "/state/session-homes/child-2", sessionHomeChildId: "child-2", sessionHomeIdentity: "3:4" }],
  ]);
  const result = await findNativeSessionsForAdapter({ adapter, verifiedSessionHomes,
    children: [
      recordedChild(),
      recordedChild({ childId: "child-2", projectRoot: "/project-b",
        binding: { sessionId: "native-2", sessionHomeIdentity: "3:4" } }),
      // Mixed homes inside one scope: this child's home was not verified.
      recordedChild({ childId: "child-3",
        binding: { sessionId: "native-3", sessionHomeIdentity: "5:6" } }),
    ], agentKind: "codex-acp" });
  assert.deepEqual(result.sessions.map((entry) => entry.sessionId), ["native-1"]);
  assert.equal(result.held, false);
  assert.equal(result.code, null);
  assert.ok(result.unavailableHomeCount >= 1);
  assert.ok(result.unavailableScopeCount >= 1);
});

test("mixed homes in one scope query each verified home separately", async () => {
  const calls = [];
  const adapter = {
    listNativeSessions: async (request) => {
      calls.push(request);
      if (request.sessionHome.endsWith("child-2")) throw new Error("SESSION_HOME_CHANGED");
      return { sessions: request.recordedSessionIds.map((sessionId) => ({
        sessionId, cwd: "/workspace", title: "T", checkout: "/project-a" })),
        nextCursor: null, outOfScopeCount: 0, runtimeRevision: "a".repeat(64),
        scope: { projectRoot: "/project-a", checkout: "/project-a", targetMode: "read-only" } };
    },
  };
  const verifiedSessionHomes = new Map([
    ["child-1", { sessionHome: "/state/session-homes/child-1", sessionHomeChildId: "child-1", sessionHomeIdentity: "1:2" }],
    ["child-2", { sessionHome: "/state/session-homes/child-2", sessionHomeChildId: "child-2", sessionHomeIdentity: "3:4" }],
  ]);
  const result = await findNativeSessionsForAdapter({ adapter, verifiedSessionHomes,
    children: [recordedChild(),
      recordedChild({ childId: "child-2", binding: { sessionId: "native-2", sessionHomeIdentity: "3:4" } })],
    agentKind: "codex-acp" });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.sessionHomeChildId).sort(), ["child-1", "child-2"]);
  assert.deepEqual(result.sessions.map((e) => e.sessionId), ["native-1"]);
  assert.equal(result.unavailableHomeCount, 1);
});

test("canResume is false unless the host supplied a real admission for that child", async () => {
  const adapter = {
    listNativeSessions: async () => ({ sessions: [
      { sessionId: "native-1", cwd: "/workspace", title: "T", checkout: "/project-a" }],
      nextCursor: null, outOfScopeCount: 0, runtimeRevision: "a".repeat(64),
      scope: { projectRoot: "/project-a", checkout: "/project-a", targetMode: "read-only" } }),
    forkSession: async () => {}, cancel: async () => ({ reconciled: true }),
  };
  const verifiedSessionHomes = new Map([["child-1", {
    sessionHome: "/state/session-homes/child-1", sessionHomeChildId: "child-1", sessionHomeIdentity: "1:2" }]]);
  const unadmitted = await findNativeSessionsForAdapter({ adapter, verifiedSessionHomes,
    children: [recordedChild()], agentKind: "codex-acp" });
  assert.equal(unadmitted.sessions[0].canResume, false);
  const denied = await findNativeSessionsForAdapter({ adapter, verifiedSessionHomes,
    resumeAdmission: new Map([["child-1", false]]),
    children: [recordedChild()], agentKind: "codex-acp" });
  assert.equal(denied.sessions[0].canResume, false);
});

test("continuation is preserved across multiple profiles and partial results are exposed", async () => {
  const calls = [];
  const adapter = {
    listNativeSessions: async (request) => {
      calls.push(request);
      const home = request.sessionHomeChildId;
      const page2 = typeof request.cursor === "string" && request.cursor.startsWith("page2-");
      return { sessions: [{ sessionId: home === "child-1" ? "native-1" : "native-2",
          cwd: "/workspace", title: page2 ? "Page 2" : "Page 1", checkout: "/project-a" }],
        nextCursor: page2 ? null : `page2-${home}`, outOfScopeCount: 0,
        runtimeRevision: "a".repeat(64),
        scope: { projectRoot: "/project-a", checkout: "/project-a", targetMode: "read-only" } };
    },
    forkSession: async () => {}, cancel: async () => ({ reconciled: true }),
  };
  const verifiedSessionHomes = new Map([
    ["child-1", { sessionHome: "/state/session-homes/child-1", sessionHomeChildId: "child-1", sessionHomeIdentity: "1:2" }],
    ["child-2", { sessionHome: "/state/session-homes/child-2", sessionHomeChildId: "child-2", sessionHomeIdentity: "3:4" }],
  ]);
  const children = [recordedChild(),
    recordedChild({ childId: "child-2", binding: { sessionId: "native-2", sessionHomeIdentity: "3:4" } })];
  const first = await findNativeSessionsForAdapter({ adapter, verifiedSessionHomes,
    resumeAdmission: new Map([["child-1", true], ["child-2", true]]),
    children, agentKind: "codex-acp" });
  assert.equal(first.sessions.length, 2);
  assert.equal(first.partial, true, "remaining pages make the first result explicitly partial");
  assert.ok(typeof first.nextCursor === "string" && first.nextCursor.startsWith("acp-native:v1:"),
    "a bounded composite cursor carries every profile's continuation");
  const second = await findNativeSessionsForAdapter({ adapter, verifiedSessionHomes,
    resumeAdmission: new Map([["child-1", true], ["child-2", true]]),
    children, agentKind: "codex-acp", cursor: first.nextCursor });
  const cursorByHome = Object.fromEntries(calls.slice(2).map((c) => [c.sessionHomeChildId, c.cursor]));
  assert.deepEqual(cursorByHome, { "child-1": "page2-child-1", "child-2": "page2-child-2" },
    "each home receives only its own continuation cursor");
  assert.equal(second.nextCursor, null);
  assert.equal(second.partial, false);
});

test("a later page stays reachable beside held and unavailable siblings", async () => {
  const calls = [];
  let failLaterPage = true;
  const adapter = { listNativeSessions: async (request) => {
    calls.push(request);
    if (request.projectRoot === "/project-b") throw new Error("unavailable");
    if (request.cursor === "page-2" && failLaterPage) { failLaterPage = false; throw new Error("transient"); }
    const later = request.cursor === "page-2";
    return { sessions: [{ sessionId: later ? "native-later" : "native-first", checkout: "/project-a" }],
      nextCursor: later ? null : "page-2", outOfScopeCount: 0, runtimeRevision: "a".repeat(64) };
  } };
  const children = [
    recordedChild({ binding: { sessionId: "native-first" } }),
    recordedChild({ childId: "child-later", sessionHomeChildId: "child-1",
      binding: { sessionId: "native-later" } }),
    recordedChild({ childId: "child-2", projectRoot: "/project-b", binding: { sessionId: "native-b" } }),
    recordedChild({ childId: "child-3", targetMode: "current-branch",
      currentCheckout: { checkoutPath: "/project-a" }, binding: { sessionId: "native-held" } }),
  ];
  const find = (cursor) => findNativeSessionsForAdapter({ adapter, children, agentKind: "codex-acp", cursor });
  const first = await find(null);
  assert.ok(first.nextCursor.startsWith("acp-native:v1:"), "one queried home still gets a scoped cursor");
  assert.equal(first.heldScopeCount, 1);
  assert.equal(first.unavailableHomeCount, 1);
  const retry = await find(first.nextCursor);
  assert.ok(retry.nextCursor, "a failed later page stays reachable");
  assert.equal(retry.partial, true);
  const second = await find(retry.nextCursor);
  assert.deepEqual(second.sessions.map((entry) => entry.childId), ["child-later"]);
  assert.equal(second.nextCursor, null);
  assert.equal(second.heldScopeCount, 1);
  assert.equal(second.partial, true);
  assert.deepEqual(calls.slice(2).map((call) => [call.projectRoot, call.cursor]),
    [["/project-a", "page-2"], ["/project-a", "page-2"]],
    "continuation launches only the continuing home");
});

test("host service findNativeSessions merges adapter titles onto recorded children only", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-native-sessions-"));
  const store = createChildTaskStore({ rootDir });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: () => store });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  const listCalls = [];
  host.registerAgentAdapter({
    kind: "codex-acp", label: "Codex CLI", readOnlyRole: { roleId: "codex-readonly" },
    resumeNeedsSessionHome: true,
    readinessCheck: async () => ({ eligible: true, status: "ready", runtimeRevision: "a".repeat(64),
      runtimeIdentityVerified: true, confinementVerified: true, modelOptions: [],
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unused"); },
    sendMessage: async () => { throw new Error("unused"); },
    cancel: async () => ({ cancelled: true, reconciled: true }),
    shutdown: async () => ({ confirmedEmpty: true }),
    forkSession: async () => { throw new Error("unused"); },
    resumeSession: async () => { throw new Error("unused"); },
    listNativeSessions: async (request) => {
      listCalls.push(request);
      return { sessions: [
        { sessionId: "native-1", cwd: "/workspace", title: "Native title", checkout: "/project-a" },
        { sessionId: "unrecorded", cwd: "/workspace", title: "Leak", checkout: "/project-a" },
      ], nextCursor: null, outOfScopeCount: 1, runtimeRevision: "a".repeat(64),
        scope: { projectRoot: "/project-a", checkout: "/project-a", targetMode: "read-only" } };
    },
  });
  const created = await store.create({ parentTaskId: "parent", agentKind: "codex-acp",
    targetMode: "read-only", target: "/workspace", projectRoot: "/project-a",
    modelId: "gpt-test", effortId: "low", catalogRevision: "b".repeat(64), runtimeRevision: "a".repeat(64), actor: "user", text: "Investigate" });
  // The recorded home must exist on disk with the recorded identity before
  // the service will query it; the service verifies it, never creates it.
  const homesRoot = path.join(rootDir, "session-homes");
  const createdHome = path.join(homesRoot, created.childId);
  await fs.mkdir(createdHome, { recursive: true, mode: 0o700 });
  await fs.chmod(homesRoot, 0o700);
  await fs.chmod(createdHome, 0o700);
  const createdHomeInfo = await fs.stat(createdHome);
  await store.setBinding({ childId: created.childId, sessionId: "native-1",
    connectionId: "conn-1", provider: "codex-acp", model: "gpt-test",
    sessionHomeIdentity: `${createdHomeInfo.dev}:${createdHomeInfo.ino}` });
  await store.setStatus({ childId: created.childId, status: "succeeded" });
  const other = await store.create({ parentTaskId: "other-parent", agentKind: "codex-acp",
    targetMode: "read-only", target: "/workspace", projectRoot: "/project-a",
    modelId: "gpt-test", effortId: "low", catalogRevision: "b".repeat(64), runtimeRevision: "a".repeat(64), actor: "user", text: "Other" });
  await store.setBinding({ childId: other.childId, sessionId: "native-other",
    connectionId: "conn-2", provider: "codex-acp", model: "gpt-test" });

  const result = await host.findNativeSessions({ conversationId: "parent", agentKind: "codex-acp" });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(listCalls[0].recordedSessionIds, ["native-1"]);
  assert.equal(listCalls[0].sessionHome, createdHome);
  assert.equal(listCalls[0].sessionHomeChildId, created.childId);
  assert.deepEqual(result.json.sessions.map((entry) => entry.sessionId), ["native-1"]);
  assert.equal(result.json.sessions[0].canResume, true,
    "a terminal child that clears the host resume fences is admitted");
  assert.equal(result.json.sessions[0].childId, created.childId);
  assert.equal(result.json.sessions[0].provider, "codex-acp");
  assert.equal(result.json.sessions[0].checkout, "/project-a");
  assert.equal(JSON.stringify(result.json).includes("unrecorded"), false);
  assert.equal(JSON.stringify(result.json).includes("native-other"), false);

  const missing = await host.findNativeSessions({ agentKind: "codex-acp" });
  assert.equal(missing.ok, false);
  const unsupported = await host.findNativeSessions({ conversationId: "parent", agentKind: "claude" });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.code, "native_list_unavailable");
});

test("host service branchNativeSession creates a durable distinct child in the same verified home without prompting or leaking provider IDs", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-native-branch-"));
  const store = createChildTaskStore({ rootDir });
  let bindingWriteFails = false;
  let cancellationReconciled = true;
  const hostStore = { ...store, setBinding: async (params) => {
    if (bindingWriteFails) throw new Error("injected branch binding persistence failure");
    return store.setBinding(params);
  } };
  const host = createAcpChildTaskHost({ rootDir, storeFactory: () => hostStore });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  const forkCalls = [], cancelCalls = [];
  let sendCalls = 0, promptCalls = 0;
  host.registerAgentAdapter({
    kind: "codex-acp", label: "Codex CLI", readOnlyRole: { roleId: "codex-readonly" },
    resumeNeedsSessionHome: true,
    readinessCheck: async () => ({ eligible: true, status: "ready", runtimeRevision: "a".repeat(64),
      catalogRevision: "b".repeat(64), runtimeIdentityVerified: true, confinementVerified: true,
      modelOptions: [{ id: "gpt-test", effortOptions: [{ id: "low" }] }],
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unused"); },
    sendMessage: async () => { sendCalls += 1; throw new Error("must not prompt"); },
    cancel: async (request) => { cancelCalls.push(request); return { cancelled: true, reconciled: cancellationReconciled }; },
    shutdown: async () => ({ confirmedEmpty: true }),
    forkSession: async (request) => { forkCalls.push(request);
      return { sessionId: "native-1-branch", jobId: "job-branch", connectionId: "conn-branch",
        provider: "codex-acp", model: "gpt-test", forked: true, forkedFromSessionId: request.sessionId }; },
    listNativeSessions: async () => { throw new Error("unused"); },
  });
  const created = await store.create({ parentTaskId: "parent", agentKind: "codex-acp",
    targetMode: "read-only", target: "/workspace", projectRoot: "/project-a",
    modelId: "gpt-test", effortId: "low", catalogRevision: "b".repeat(64), runtimeRevision: "a".repeat(64), actor: "user", text: "Investigate" });
  const homesRoot = path.join(rootDir, "session-homes");
  const home = path.join(homesRoot, created.childId);
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  await fs.chmod(homesRoot, 0o700); await fs.chmod(home, 0o700);
  const info = await fs.stat(home);
  const homeIdentity = `${info.dev}:${info.ino}`;
  await store.setBinding({ childId: created.childId, sessionId: "native-1",
    connectionId: "conn-1", provider: "codex-acp", model: "gpt-test", sessionHomeIdentity: homeIdentity });
  await store.setStatus({ childId: created.childId, status: "succeeded" });

  // Foreign conversation and mismatched provider identity never fork.
  const foreign = await host.branchNativeSession({ conversationId: "other-parent", childId: created.childId });
  assert.equal(foreign.ok, false); assert.equal(foreign.code, "native_branch_foreign");
  const mismatch = await host.branchNativeSession({ conversationId: "parent", childId: created.childId, sessionId: "someone-else" });
  assert.equal(mismatch.ok, false); assert.equal(mismatch.code, "native_branch_foreign");
  assert.equal(forkCalls.length, 0);

  const result = await host.branchNativeSession({ conversationId: "parent", agentKind: "codex-acp", childId: created.childId });
  assert.equal(result.ok, true, result.error);
  const branchChildId = result.json.childId;
  assert.notEqual(branchChildId, created.childId);
  // No provider session ID (source or forked) reaches the caller.
  assert.equal(JSON.stringify(result.json).includes("native-1"), false);
  assert.equal(forkCalls.length, 1);
  assert.equal(forkCalls[0].childId, branchChildId);
  assert.equal(forkCalls[0].priorChildId, created.childId, "fork reconnects into the same native home");
  assert.equal(forkCalls[0].projectRoot, "/project-a");
  assert.equal(forkCalls[0].selection.modelId, "gpt-test");
  assert.equal(forkCalls[0].selection.runtimeRevision, "a".repeat(64));
  assert.equal(cancelCalls.length, 1, "the forked session is closed without a prompt");
  assert.equal(sendCalls + promptCalls, 0);

  const branch = (await store.read({ childId: branchChildId }))?.child;
  assert.equal(branch.parentTaskId, "parent");
  assert.equal(branch.binding.sessionId, "native-1-branch", "separate provider-session identity is durable");
  assert.equal(branch.binding.sessionHomeIdentity, homeIdentity);
  assert.equal(branch.sessionHomeChildId, created.childId, "resume reconnects into the same native home");
  assert.equal(branch.reopenedFromChildId ?? null, null, "a Branch never consumes the original's linked replacement");
  assert.equal(branch.status, "succeeded");
  assert.equal(branch.projectRoot, "/project-a");
  assert.deepEqual(branch.messages.map((m) => m.text), ["Branch conversation"],
    "no source transcript is copied to the branch child");

  // One writer per profile: a live sibling sharing the home blocks branching.
  const live = await store.create({ parentTaskId: "parent", agentKind: "codex-acp",
    targetMode: "read-only", target: "/workspace", projectRoot: "/project-a",
    sessionHomeChildId: created.childId,
    modelId: "gpt-test", effortId: "low", catalogRevision: "b".repeat(64), runtimeRevision: "a".repeat(64), actor: "user", text: "Live" });
  assert.ok(live.childId, "the live sibling was allocated in its starting state");
  const busy = await host.branchNativeSession({ conversationId: "parent", childId: created.childId });
  assert.equal(busy.ok, false); assert.equal(busy.code, "native_branch_busy");
  assert.equal(forkCalls.length, 1, "a busy profile is never forked again");
  await store.setStatus({ childId: live.childId, status: "cancelled" });
  bindingWriteFails = true;
  cancellationReconciled = false;
  const failed = await host.branchNativeSession({ conversationId: branch.parentTaskId, childId: created.childId });
  assert.equal(failed.code, "native_branch_binding_failed");
  assert.equal(failed.delivery, "uncertain");
  const retained = (await store.read({ childId: failed.childId })).child;
  assert.equal(retained.status, "reconciliation-required");
  assert.equal(retained.reopenedFromChildId ?? null, null);

  const launches = forkCalls.length;
  const held = await host.branchNativeSession({ conversationId: branch.parentTaskId, childId: created.childId });
  assert.equal(held.code, "native_branch_busy");
  assert.equal(forkCalls.length, launches, "unconfirmed cleanup blocks another launch into the profile");
});

test("host service branchNativeSession rejects a concurrent same-home branch while preserving independent homes", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-native-branch-race-"));
  let failIndexPublication = false;
  let reservedBranchId;
  const store = createChildTaskStore({ rootDir, fault(stage) {
    if (failIndexPublication && stage === "native-branch-pending-index-before-publish")
      throw Error("fixture pending output index publication failed");
  } });
  let enabled = true, failRefusalWrite = false, disableAfterClaim = false;
  const hostStore = { ...store,
    async claimNativeBranch(args) {
      reservedBranchId = args.reservedChildId;
      const result = await store.claimNativeBranch(args);
      if (disableAfterClaim) enabled = false;
      return result;
    },
    async setStatus(args) {
      if (failRefusalWrite && args.status === "failed") throw Error("fixture refusal write failed");
      return store.setStatus(args);
    },
  };
  const host = createAcpChildTaskHost({ rootDir, storeFactory: () => hostStore,
    readAcpControlState: () => ({ enabled, generation: 0 }) });
  const peerStore = createChildTaskStore({ rootDir });
  const peer = createAcpChildTaskHost({ rootDir, storeFactory: () => peerStore });
  t.after(async () => {
    await Promise.all([host.shutdown(), peer.shutdown()]);
    await fs.rm(rootDir, { recursive: true, force: true });
  });
  const forkCalls = [], cancelCalls = [], listCalls = [];
  let releaseFork;
  let resumeCalls = 0;
  let runtimeRevisionOverride = null;
  let forkError = null;
  let postForkError = null;
  let distinctForkObserved = false;
  let forkGate = new Promise((resolve) => { releaseFork = resolve; });
  const adapter = {
    kind: "codex-acp", label: "Codex CLI", readOnlyRole: { roleId: "codex-readonly" },
    resumeNeedsSessionHome: true,
    readinessCheck: async () => ({ eligible: true, status: "ready", runtimeRevision: runtimeRevisionOverride ?? "a".repeat(64),
      catalogRevision: "b".repeat(64), runtimeIdentityVerified: true, confinementVerified: true,
      modelOptions: [{ id: "gpt-test", label: "Fixture model", effortOptions: [{ id: "low", label: "Fixture effort" }] }],
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unused"); },
    resumeSession: async () => { resumeCalls++; throw Error("fixture must not reach resume"); },
    sendMessage: async () => { throw new Error("must not prompt"); },
    cancel: async (request) => { cancelCalls.push(request); return { cancelled: true, reconciled: true }; },
    shutdown: async () => ({ confirmedEmpty: true }),
    forkSession: async (request) => { forkCalls.push(request);
      await forkGate;
      if (forkError) throw forkError;
      const reply = { sessionId: `${request.sessionId}-branch`, jobId: `job-${forkCalls.length}`,
        connectionId: "conn-branch", provider: "codex-acp", model: "gpt-test",
        forked: true, forkedFromSessionId: request.sessionId };
      if (postForkError) {
        distinctForkObserved = reply.sessionId !== request.sessionId;
        throw postForkError;
      }
      return reply;
    },
    listNativeSessions: async params => { listCalls.push(params); throw Error("fixture history declined"); },
  };
  host.registerAgentAdapter(adapter);
  peer.registerAgentAdapter(adapter);
  const homesRoot = path.join(rootDir, "session-homes");
  const makeSource = async (sessionId, homeChildId = null) => {
    const createdChild = await store.create({ ...(homeChildId === null ? {} : { sessionHomeChildId: homeChildId }), parentTaskId: "parent", agentKind: "codex-acp",
      targetMode: "read-only", target: "/workspace", projectRoot: rootDir,
      modelId: "gpt-test", effortId: "low", catalogRevision: "b".repeat(64), runtimeRevision: "a".repeat(64), actor: "user", text: "Investigate" });
    const home = path.join(homesRoot, homeChildId ?? createdChild.childId);
    await fs.mkdir(home, { recursive: true, mode: 0o700 });
    await fs.chmod(homesRoot, 0o700); await fs.chmod(home, 0o700);
    const info = await fs.stat(home);
    await store.setBinding({ childId: createdChild.childId, sessionId,
      connectionId: `conn-${sessionId}`, provider: "codex-acp", model: "gpt-test",
      sessionHomeIdentity: `${info.dev}:${info.ino}` });
    await store.setStatus({ childId: createdChild.childId, status: "succeeded" });
    return createdChild;
  };
  const source = await makeSource("native-1");
  // Two identical branches race before any fork is active. The winner's
  // provider fork is gated, so the loser must settle as busy from the
  // reservation alone instead of reaching forkSession or allocating.
  let settled = 0;
  const tracked = [host, peer].map(owner => owner.branchNativeSession({
    conversationId: "parent", agentKind: "codex-acp", childId: source.childId,
  }).then((result) => { settled += 1; return result; }));
  try {
    const deadline = Date.now() + 2000;
    while ((forkCalls.length === 0 || settled === 0) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(forkCalls.length, 1, "only the reservation winner reaches the provider fork");
    assert.equal(settled, 1, "the concurrent same-home branch settles while the winner is gated");
  } finally {
    releaseFork();
  }
  const raced = await Promise.all(tracked);
  assert.equal(raced.filter((result) => result.ok).length, 1);
  const loser = raced.find((result) => !result.ok);
  assert.equal(loser.code, "native_branch_busy");
  assert.equal(forkCalls.length, 1);
  assert.equal(cancelCalls.length, 1, "only the winning fork is closed");

  // The reservation is released at the verified terminal state and does not
  // serialize independent homes: a re-branch of the settled source and a
  // branch of a second home proceed concurrently.
  const otherSource = await makeSource("native-2");
  forkGate = Promise.resolve();
  const independent = await Promise.all([
    host.branchNativeSession({ conversationId: "parent", agentKind: "codex-acp", childId: source.childId }),
    host.branchNativeSession({ conversationId: "parent", agentKind: "codex-acp", childId: otherSource.childId }),
  ]);
  assert.deepEqual(independent.map((result) => result.ok), [true, true],
    independent.map((result) => result.error).join("; "));
  assert.equal(forkCalls.length, 3);

  const alias = await makeSource("fixture-shared-home-alias", source.childId);
  const aliasRecord = (await peerStore.read({ childId: alias.childId })).child;
  await peerStore.claimResume({ childId: alias.childId, parentTaskId: aliasRecord.parentTaskId,
    expectedBinding: aliasRecord.binding, sessionHomeChildId: source.childId, actor: "user", text: "" });
  const beforeResumeWins = forkCalls.length;
  const resumeWins = await host.branchNativeSession({ conversationId: aliasRecord.parentTaskId, childId: source.childId });
  assert.equal(resumeWins.code, "native_branch_busy");
  assert.equal(forkCalls.length, beforeResumeWins);
  await peerStore.setStatus({ childId: alias.childId, status: "cancelled" });

  const sourceRecord = (await store.read({ childId: otherSource.childId })).child;
  const request = { conversationId: sourceRecord.parentTaskId, childId: otherSource.childId };
  await t.test("rejects a stale recorded fork runtime before dispatch", async () => {
    const before = forkCalls.length;
    runtimeRevisionOverride = "f".repeat(64);
    const stale = await host.branchNativeSession(request);
    runtimeRevisionOverride = null;
    assert.equal(stale.ok, false);
    assert.equal(stale.delivery, "not-dispatched");
    assert.equal(stale.childId, undefined);
    assert.equal(forkCalls.length, before);
  });

  await t.test("holds the same fork home after a lost reply and confirmed cleanup", async () => {
    const before = forkCalls.length;
    forkError = Object.assign(new Error("fork reply was lost"), { cleanupUnconfirmed: false });
    const lost = await host.branchNativeSession(request);
    assert.equal(lost.ok, false);
    assert.equal(lost.delivery, "uncertain");
    const retained = (await store.read({ childId: lost.childId })).child;
    assert.equal(retained.status, "reconciliation-required");
    assert.equal(retained.sessionHomeChildId, sourceRecord.childId);
    assert.equal(forkCalls.length, before + 1);

    forkError = null;
    const repeat = await peer.branchNativeSession(request);
    assert.equal(repeat.code, "native_branch_busy");
    assert.equal(repeat.delivery, "not-dispatched");
    assert.equal(forkCalls.length, before + 1);

    const resumeParams = { ...request, childId: null, resumeChildId: otherSource.childId, targetMode: "read-only",
      agentKind: "codex-acp", agentConfig: { kind: "codex-acp", modelId: sourceRecord.modelId,
        effortId: sourceRecord.effortId, catalogRevision: sourceRecord.catalogRevision,
        runtimeRevision: sourceRecord.runtimeRevision }, message: "" };
    const authorized = await peer.commitOwnerDirectSend(resumeParams);
    assert.equal(authorized.ok, true, authorized.error);
    const resume = await peer.send({ ...resumeParams, ownerDirectToken: authorized.json.ownerDirectToken });
    assert.equal(resume.code, "resume_home_unavailable", resume.error);
    assert.equal(resume.delivery, "not-dispatched");
    assert.equal(resumeCalls, 0);
    assert.equal((await peer.findNativeSessions({ conversationId: request.conversationId })).ok, true);
    assert.ok(listCalls.length > 0, "other recorded homes can still be queried");
    assert.ok(listCalls.every(call => call.sessionHomeChildId !== otherSource.childId));
  });

  await t.test("ambiguous provider refusal retains custody", async () => {
    const another = await makeSource("fixture-ambiguous-fork");
    forkError = Object.assign(Error("contradictory fork reply"), { code: "REMOTE_ERROR",
      failure: { code: "REMOTE_ERROR", method: "session/fork", remoteCode: -32603, sessionKnown: false } });
    const params = { ...request, childId: another.childId };
    const result = await host.branchNativeSession(params);
    forkError = null;
    assert.equal(result.delivery, "uncertain");
    assert.equal((await store.read({ childId: result.childId })).child.status, "reconciliation-required");
    assert.equal((await peer.branchNativeSession(params)).code, "native_branch_busy");
  });

  await t.test("confirmed local refusal releases the native home", async () => {
    const another = await makeSource("fixture-confirmed-fork-refusal");
    forkError = beforeTransportRefusal(Object.assign(Error("local fork capability denied"), { code: "CAPABILITY_DENIED" }));
    const params = { ...request, childId: another.childId };
    const result = await host.branchNativeSession(params);
    forkError = null;
    assert.equal(result.delivery, "not-dispatched");
    assert.equal((await store.read({ childId: result.childId })).child.status, "failed");
    assert.equal((await peer.branchNativeSession(params)).ok, true);
  });

  await t.test("bare capability denial after binding a distinct fork keeps the home held", async () => {
    const another = await makeSource("fixture-post-fork-capability");
    postForkError = Object.assign(Error("configuration capability denied after fork"), { code: "CAPABILITY_DENIED" });
    const params = { ...request, childId: another.childId };
    const opened = forkCalls.length;
    const result = await host.branchNativeSession(params);
    postForkError = null;
    assert.equal(distinctForkObserved, true);
    assert.equal(result.delivery, "uncertain");
    assert.equal(result.held, true);
    assert.equal((await store.read({ childId: result.childId })).child.status, "reconciliation-required");
    assert.equal((await peer.branchNativeSession(params)).code, "native_branch_busy");
    assert.equal(forkCalls.length, opened + 1);
  });

  await t.test("partial allocation reports the exact durable home reservation", async () => {
    const another = await makeSource("fixture-partial-native-allocation");
    const opened = forkCalls.length;
    const params = { ...request, childId: another.childId };
    failIndexPublication = true;
    const result = await host.branchNativeSession(params);
    failIndexPublication = false;
    assert.equal(result.code, "native_branch_allocation_failed");
    assert.equal(result.delivery, "not-dispatched");
    assert.equal(result.held, true);
    assert.ok(result.childId === reservedBranchId);
    const attempted = (await peerStore.read({ childId: result.childId })).child;
    assert.equal(attempted.status, "reconciliation-required");
    assert.equal(attempted.recoveryFence?.reason, "IN_PROCESS_RECONCILIATION");
    assert.ok(attempted.sessionHomeChildId === another.childId);
    assert.equal(attempted.binding, undefined);
    assert.equal((await peer.branchNativeSession(params)).code, "native_branch_busy");
    assert.equal(forkCalls.length, opened);
  });

  await t.test("failed refusal write reports the allocated held child", async () => {
    const another = await makeSource("fixture-refusal-write");
    const params = { ...request, childId: another.childId };
    const before = forkCalls.length;
    disableAfterClaim = true;
    failRefusalWrite = true;
    const result = await host.branchNativeSession(params);
    enabled = true;
    disableAfterClaim = false;
    failRefusalWrite = false;
    assert.equal(result.code, "native_branch_settle_failed");
    assert.equal(result.refusalCode, "acp_disabled");
    assert.equal(result.delivery, "not-dispatched");
    assert.equal(result.held, true);
    const attempted = (await peerStore.read({ childId: result.childId })).child;
    assert.equal(attempted.status, "reconciliation-required");
    assert.ok(attempted.sessionHomeChildId === another.childId);
    assert.equal((await peer.branchNativeSession(params)).code, "native_branch_busy");
    assert.equal(forkCalls.length, before);
  });
});

test("host service filters agent ownership before limiting a mixed-agent inventory and admits resume only after its fences", async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-native-mixed-agent-"));
  const store = createChildTaskStore({ rootDir });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: () => store });
  t.after(async () => { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); });
  host.registerAgentAdapter({
    kind: "codex-acp", label: "Codex CLI", readOnlyRole: { roleId: "codex-readonly" },
    resumeNeedsSessionHome: true,
    readinessCheck: async () => ({ eligible: true, status: "ready", runtimeRevision: "a".repeat(64),
      catalogRevision: "b".repeat(64), runtimeIdentityVerified: true, confinementVerified: true,
      modelOptions: [{ id: "gpt-test", effortOptions: [{ id: "low" }] }],
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unused"); },
    resumeSession: async () => { throw new Error("unused"); },
    sendMessage: async () => { throw new Error("unused"); },
    cancel: async () => ({ cancelled: true, reconciled: true }),
    shutdown: async () => ({ confirmedEmpty: true }),
    forkSession: async () => { throw new Error("unused"); },
    listNativeSessions: async (request) => ({
      sessions: request.recordedSessionIds.map((sessionId) => ({
        sessionId, cwd: "/workspace", title: "Native", checkout: "/project-a" })),
      nextCursor: null, outOfScopeCount: 0, runtimeRevision: "a".repeat(64),
      scope: { projectRoot: "/project-a", checkout: "/project-a", targetMode: "read-only" } }),
  });
  // 129 sessions from other agents precede the Codex sessions in inventory.
  for (let i = 0; i < 129; i++) {
    await store.create({ parentTaskId: "parent", agentKind: "other-agent",
      targetMode: "read-only", target: "/workspace", actor: "user", text: "Other " + i });
  }
  const homesRoot = path.join(rootDir, "session-homes");
  const makeCodexChild = async (sessionId, settle) => {
    const createdChild = await store.create({ parentTaskId: "parent", agentKind: "codex-acp",
      targetMode: "read-only", target: "/workspace", projectRoot: "/project-a",
      modelId: "gpt-test", effortId: "low", catalogRevision: "b".repeat(64),
      runtimeRevision: "a".repeat(64), actor: "user", text: "Codex" });
    const home = path.join(homesRoot, createdChild.childId);
    await fs.mkdir(home, { recursive: true, mode: 0o700 });
    await fs.chmod(homesRoot, 0o700); await fs.chmod(home, 0o700);
    const info = await fs.stat(home);
    await store.setBinding({ childId: createdChild.childId, sessionId,
      connectionId: "conn-" + sessionId, provider: "codex-acp", model: "gpt-test",
      sessionHomeIdentity: `${info.dev}:${info.ino}` });
    if (settle) await store.setStatus({ childId: createdChild.childId, status: "succeeded" });
    return createdChild;
  };
  const settled = await makeCodexChild("native-settled", true);
  const live = await makeCodexChild("native-live", false);
  const result = await host.findNativeSessions({ conversationId: "parent", agentKind: "codex-acp" });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.json.sessions.map((e) => e.sessionId).sort(),
    ["native-live", "native-settled"],
    "Codex sessions after 129 foreign sessions are not crowded out by the inventory limit");
  const byId = Object.fromEntries(result.json.sessions.map((e) => [e.childId, e]));
  assert.equal(byId[settled.childId].canResume, true);
  assert.equal(byId[live.childId].canResume, false,
    "a non-terminal child does not pass the host resume fences");
});
