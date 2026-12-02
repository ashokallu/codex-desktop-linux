import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createTrustedHostRoutes } from "./host-trusted-host-access.mjs";

// One-click owner start: the renderer supplies the task, the agent and a
// prepared message; the host derives the run target, process access,
// workspace and send details from the current turn grant. These tests are
// provider-free: the adapter records what the host derived and never contacts
// a provider.

const modelOptions = [{ id: "test-model", label: "Test model",
  effortOptions: [{ id: "high", label: "High" }, { id: "low", label: "Low" }] }];
const catalogRevision = createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex");
const runtimeRevision = "a".repeat(64);
const config = { kind: "test-agent", modelId: "test-model", effortId: "high",
  catalogRevision, runtimeRevision };

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function sourceRepo(root) {
  const source = path.join(root, "source");
  mkdirSync(source);
  git(source, ["init", "-q"]);
  git(source, ["config", "user.name", "fixture"]);
  git(source, ["config", "user.email", "fixture@example.invalid"]);
  writeFileSync(path.join(source, "README.md"), "base\n");
  git(source, ["add", "."]);
  git(source, ["commit", "-qm", "base"]);
  return source;
}

function fixture(t, { trustedHostRoutes = null, assignedFolder = null } = {}) {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "acp-granted-start-"));
  const store = createChildTaskStore({ rootDir });
  const service = createAcpChildTaskHost({ rootDir, storeFactory: () => store,
    ...(trustedHostRoutes === null ? {} : { trustedHostRoutes }),
    ...(assignedFolder === null ? {} : { assignedFolder }) });
  const sessions = [], prompts = [];
  const browserAccesses = [];
  let sendError = null;
  let readinessGate = null, readinessEntered = false;
  let targetGate = null, targetEntered = false;
  service.registerAgentAdapter({
    kind: "test-agent", label: "Test agent",
    ...(trustedHostRoutes === null ? {} : { trustedHost: true }),
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    worktreeRole: { admittedBy: "provider-free test", roleId: "test-worktree", evidence: "mock" },
    assignedFolderWriterRole: { admittedBy: "provider-free test", roleId: "test-assigned-writer", evidence: "mock" },
    directBranchRole: { admittedBy: "provider-free test", roleId: "test-direct", evidence: "mock" },
    readinessCheck: async () => {
      if (readinessGate !== null) { readinessEntered = true; await readinessGate; }
      return { eligible: true, status: "ready",
        expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
        runtimeIdentityVerified: true, confinementVerified: true,
        runtimeRevision, modelOptions,
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } };
    },
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async ({ targetMode }) => {
      if (targetGate !== null) { targetEntered = true; await targetGate; }
      return { target: targetMode === "isolated-worktree" ? "/worktrees/w1" : "/workspace" };
    },
    createSession: async ({ childId, selection, trustedHost }) => {
      sessions.push({ childId, selection: structuredClone(selection), trustedHost: trustedHost != null });
      // The browser capability the host handed to this child. The broker reads
      // it from the launch context, so the adapter sees the same object.
      browserAccesses.push(process[Symbol.for('codex-desktop.acp.browser-access.v1')]?.getStore() ?? null);
      return { sessionId: `session-${childId}`, connectionId: `conn-${childId}`,
        jobId: `job-${childId}`, provider: "test-agent", model: "test-model" };
    },
    sendMessage: async ({ text }) => {
      prompts.push(text);
      if (sendError !== null) throw sendError;
      return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: "job-2",
        messages: [{ messageId: "reply-1", actor: "agent", text: "answer" }] };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  t.after(async () => {
    await service.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  });
  async function grant({ agentConfigs = [config], projectRoot = null, trustedHosts = null,
    conversationId = "task-granted", turnId = "turn-granted", browserAgents = null } = {}) {
    const selection = { conversationId,
      agentKinds: [...new Set(agentConfigs.map((entry) => entry.kind))],
      agentConfigs, projectRoot,
      ...(trustedHosts === null ? {} : { trustedHosts }),
      ...(browserAgents === null ? {} : { browserAgents }) };
    const prepared = await service.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await service.grantCommit({ ...selection, threadId: conversationId,
      turnId, intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
    return { conversationId, turnId };
  }
  return { rootDir, service, store, sessions, prompts, grant, browserAccesses,
    setSendError: (error) => { sendError = error; },
    // Hold the adapter readiness await so a test can revoke/supersede the
    // grant in the middle of the one-click derivation.
    gateReadiness: () => {
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      readinessGate = held; readinessEntered = false;
      return {
        entered: async () => {
          for (let attempt = 0; attempt < 500 && !readinessEntered; attempt++)
            await new Promise((resolve) => setTimeout(resolve, 5));
          assert.equal(readinessEntered, true, "adapter readiness was reached");
        },
        release: () => { readinessGate = null; release(); },
      };
    },
    // Hold workspace target resolution so a test can revoke the grant inside
    // sendAdmission, after the one-click derivation already minted its token.
    gateTarget: () => {
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      targetGate = held; targetEntered = false;
      return {
        entered: async () => {
          for (let attempt = 0; attempt < 500 && !targetEntered; attempt++)
            await new Promise((resolve) => setTimeout(resolve, 5));
          assert.equal(targetEntered, true, "workspace target resolution was reached");
        },
        release: () => { targetGate = null; release(); },
      };
    } };
}

test("a reused start idempotency key for a different request is rejected as a conflict", async (t) => {
  const f = fixture(t);
  await f.grant({ agentConfigs: [config, { ...config, effortId: "low" }] });
  const params = { conversationId: "task-granted", agentKind: "test-agent",
    modelId: "test-model", effortId: "high", message: "Bound prepared start",
    idempotencyKey: "owner-start-bound" };
  const first = await f.service.startGrantedChild({ ...params });
  assert.equal(first.ok, true, first.error);
  assert.equal(f.sessions.length, 1);

  const wrongMessage = await f.service.startGrantedChild({
    ...params, message: "A different prepared start" });
  assert.equal(wrongMessage.ok, false);
  assert.equal(wrongMessage.code, "idempotency_key_conflict",
    "the key is bound to the exact prepared message");
  assert.equal(wrongMessage.delivery, "not-dispatched");

  const wrongTuple = await f.service.startGrantedChild({ ...params, effortId: "low" });
  assert.equal(wrongTuple.ok, false);
  assert.equal(wrongTuple.code, "idempotency_key_conflict",
    "the key is bound to the exact model and effort");
  assert.equal(wrongTuple.delivery, "not-dispatched");
  assert.equal(f.sessions.length, 1, "mismatched reuse never starts a session");
  assert.equal(f.prompts.length, 1, "mismatched reuse never delivers a prompt");

  const duplicate = await f.service.startGrantedChild({ ...params });
  assert.equal(duplicate.ok, true, duplicate.error);
  assert.equal(duplicate.deduplicated, true,
    "the original request still replays its first receipt");
  assert.equal(duplicate.json.childId, first.json.childId);
});

test("a mismatched start idempotency key is rejected while the first call is in flight", async (t) => {
  const f = fixture(t);
  await f.grant();
  const gate = f.gateReadiness();
  const params = { conversationId: "task-granted", agentKind: "test-agent",
    message: "In-flight prepared start", idempotencyKey: "owner-start-inflight" };
  const firstPromise = f.service.startGrantedChild({ ...params });
  await gate.entered();

  const mismatched = await f.service.startGrantedChild({
    ...params, message: "Another prepared start while the first is in flight" });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.code, "idempotency_key_conflict");
  assert.equal(mismatched.delivery, "not-dispatched",
    "in-flight mismatched reuse is refused without waiting for the first dispatch");

  gate.release();
  const first = await firstPromise;
  assert.equal(first.ok, true, first.error);
  assert.equal(f.sessions.length, 1);
  assert.equal(f.prompts.length, 1);
});

test("one-click start derives the read-only target and project from the current grant", async (t) => {
  const f = fixture(t);
  const project = mkdtempSync(path.join(f.rootDir, "project-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  await f.grant({ projectRoot: project });

  const result = await f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Review the granted change" });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.grantedStart.targetMode, "read-only");
  assert.equal(result.json.grantedStart.accessMode, "ordinary");
  assert.equal(result.json.grantedStart.modelId, "test-model");
  assert.equal(result.json.grantedStart.effortId, "high");
  assert.equal(result.json.grantedStart.projectRoot, project);
  assert.equal(f.sessions.length, 1, "the host started exactly one session");
  assert.equal(f.sessions[0].selection.modelId, "test-model");
  assert.equal(f.sessions[0].selection.effortId, "high");
  assert.equal(f.sessions[0].trustedHost, false);
  assert.equal(f.prompts.length, 1);
  assert.ok(f.prompts[0].endsWith("Review the granted change"),
    "the prepared message reaches the granted session");
  const child = (await f.store.read({ childId: result.json.childId })).child;
  assert.equal(child.targetMode, "read-only");
  assert.equal(child.projectRoot, project);
  assert.equal(child.agentKind, "test-agent");
});

test("one-click start derives an isolated workspace and source checkout from the grant", async (t) => {
  const f = fixture(t);
  const source = sourceRepo(f.rootDir);
  await f.grant({ agentConfigs: [{ ...config, targetMode: "isolated-worktree" }],
    projectRoot: source });

  const result = await f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Make the granted change" });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.grantedStart.targetMode, "isolated-worktree");
  const child = (await f.store.read({ childId: result.json.childId })).child;
  assert.equal(child.targetMode, "isolated-worktree");
  assert.ok(child.worktree, "the child records its isolated worktree");
  assert.equal(child.worktree.sourcePath, source,
    "the worktree source is the granted project, not a renderer path");
  assert.equal(child.projectRoot ?? null, null,
    "an isolated writer keeps the project context on its worktree record");
  assert.equal(result.json.grantedStart.projectRoot, source);
});

test("one-click start derives the granted trusted-host access", async (t) => {
  const routes = createTrustedHostRoutes();
  routes.register("test-agent", { routeId: "test-agent-trusted-host", runtimeDigest: runtimeRevision,
    accessModes: ["trusted-full-host"], launchReady: true,
    runtimeDescriptor: { runtimeDigest: runtimeRevision } });
  const f = fixture(t, { trustedHostRoutes: routes });
  await f.grant({ trustedHosts: [{ agentKind: "test-agent", modelId: "test-model",
    effortId: "high", accessMode: "trusted-full-host", routeId: "test-agent-trusted-host" }] });

  const result = await f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Use the granted host access" });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.grantedStart.accessMode, "trusted-full-host");
  assert.equal(f.sessions.length, 1);
  assert.equal(f.sessions[0].trustedHost, true, "the granted trusted-host selection reached the session");
});

test("one-click start fails closed without a current grant", async (t) => {
  const f = fixture(t);
  const result = await f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Start without authority" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "grant_unavailable");
  assert.equal(result.delivery, "not-dispatched");
  assert.equal(f.sessions.length, 0);
  assert.deepEqual(f.prompts, []);
});

test("one-click start refuses when the grant is revoked during adapter readiness", async (t) => {
  const f = fixture(t);
  await f.grant();
  const gate = f.gateReadiness();
  const pending = f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Start under a grant about to be withdrawn" });
  await gate.entered();
  await f.service.revokeGrant({ conversationId: "task-granted", threadId: "task-granted",
    turnId: "turn-granted" });
  gate.release();
  const result = await pending;
  assert.equal(result.ok, false, "the revoked grant cannot start a session");
  assert.equal(result.code, "grant_unavailable");
  assert.equal(result.delivery, "not-dispatched");
  assert.equal(f.sessions.length, 0, "no provider session was created");
  assert.deepEqual(f.prompts, [], "no prompt reached the provider");
});

test("one-click start refuses when a newer submission supersedes the grant during readiness", async (t) => {
  const f = fixture(t);
  await f.grant();
  const gate = f.gateReadiness();
  const pending = f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Start under a superseded grant" });
  await gate.entered();
  // A later owner submission replaces the active turn grant while the adapter
  // readiness await is still in flight.
  await f.grant({ turnId: "turn-granted-2" });
  gate.release();
  const result = await pending;
  assert.equal(result.ok, false, "the superseded grant cannot start a session");
  assert.equal(result.code, "grant_unavailable");
  assert.equal(result.delivery, "not-dispatched");
  assert.equal(f.sessions.length, 0);
  assert.deepEqual(f.prompts, []);
});

test("one-click isolated start refuses when the grant is revoked during workspace preparation", async (t) => {
  const f = fixture(t);
  const source = sourceRepo(f.rootDir);
  await f.grant({ agentConfigs: [{ ...config, targetMode: "isolated-worktree" }],
    projectRoot: source });
  const gate = f.gateTarget();
  const pending = f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Write after revocation" });
  await gate.entered();
  await f.service.revokeGrant({ conversationId: "task-granted", threadId: "task-granted",
    turnId: "turn-granted" });
  gate.release();
  const result = await pending;
  assert.equal(result.ok, false, "the prompt is not dispatched after revocation");
  assert.equal(result.code, "grant_unavailable");
  assert.equal(result.delivery, "not-dispatched");
  assert.deepEqual(f.prompts, [], "no prompt reached the provider");
});

test("one-click isolated start refuses when a newer submission supersedes the grant during workspace preparation", async (t) => {
  const f = fixture(t);
  const source = sourceRepo(f.rootDir);
  await f.grant({ agentConfigs: [{ ...config, targetMode: "isolated-worktree" }],
    projectRoot: source });
  const gate = f.gateTarget();
  const pending = f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Write under a superseded grant" });
  await gate.entered();
  await f.grant({ agentConfigs: [{ ...config, targetMode: "isolated-worktree" }],
    projectRoot: source, turnId: "turn-granted-2" });
  gate.release();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, "grant_unavailable");
  assert.equal(result.delivery, "not-dispatched");
  assert.deepEqual(f.prompts, [], "the superseded grant reaches no provider");
});

test("one-click start refuses an agent the owner did not grant", async (t) => {
  const f = fixture(t);
  await f.grant();
  const result = await f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "other-agent", message: "Start an unselected agent" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "agent_not_granted");
  assert.equal(result.delivery, "not-dispatched");
  assert.equal(f.sessions.length, 0);
});

test("one-click start refuses a revoked grant", async (t) => {
  const f = fixture(t);
  await f.grant();
  const revoked = await f.service.revokeGrant({ conversationId: "task-granted",
    threadId: "task-granted", turnId: "turn-granted" });
  assert.equal(revoked.ok, true, revoked.error);
  const result = await f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Start after revoke" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "grant_unavailable");
  assert.equal(f.sessions.length, 0);
});

test("one-click start refuses an ambiguous granted tuple", async (t) => {
  const f = fixture(t);
  await f.grant({ agentConfigs: [config, { ...config, effortId: "low" }] });
  const result = await f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Start an ambiguous tuple" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "grant_tuple_ambiguous");
  assert.equal(f.sessions.length, 0);
});

test("one-click start requires a prepared message", async (t) => {
  const f = fixture(t);
  await f.grant();
  for (const message of [undefined, "", "   "]) {
    const result = await f.service.startGrantedChild({ conversationId: "task-granted",
      agentKind: "test-agent", message });
    assert.equal(result.ok, false);
    assert.equal(result.code, "message_required");
  }
  assert.equal(f.sessions.length, 0);
});

test("one-click start reports an adapter failure as a held child, never a delivered prompt", async (t) => {
  const f = fixture(t);
  await f.grant();
  f.setSendError(new Error("transport write failed after contact"));
  const result = await f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Start and fail" });
  assert.equal(result.ok, false);
  assert.ok(typeof result.childId === "string" && result.childId.length > 0,
    "the host still identifies the child it created");
  assert.notEqual(result.delivery, "delivered");
  const child = (await f.store.read({ childId: result.childId })).child;
  assert.ok(["reconciliation-required", "failed"].includes(child.status),
    `an adapter failure is held, not reported as success: ${child.status}`);
});

test("one-click start derives a granted assigned workspace folder", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "acp-granted-start-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const f = fixture(t, { assignedFolder: { home, env: {}, uid: process.getuid() } });
  const folder = mkdtempSync(path.join(f.rootDir, "assigned-"));
  const assignedConfig = { ...config, targetMode: "current-branch",
    workspace: { path: folder, access: "read-write" } };
  await f.grant({ agentConfigs: [assignedConfig] });

  const result = await f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Work in the granted folder" });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.grantedStart.targetMode, "current-branch");
  assert.deepEqual(JSON.parse(JSON.stringify(result.json.grantedStart.workspace)),
    { path: folder, access: "read-write" });
  const child = (await f.store.read({ childId: result.json.childId })).child;
  assert.equal(child.targetMode, "current-branch");
  assert.equal(child.target, folder, "the session runs on the granted folder");
  assert.equal(child.assignedWorkspace.path, folder);

  const followUp = await f.service.sendGrantedFollowUp({ conversationId: "task-granted",
    childId: result.json.childId, message: "Continue in the granted folder",
    acknowledgedDirectBranch: true });
  assert.equal(followUp.ok, true, followUp.error);
  assert.equal(followUp.json.grantedFollowUp.targetMode, "current-branch");
  assert.equal(followUp.json.grantedFollowUp.accessMode, "ordinary");
  assert.equal(f.prompts.length, 2, "the saved workspace settings reach the follow-up");
});

test("one-click start derives a private workspace when the grant has no project", async (t) => {
  const f = fixture(t);
  await f.grant({ agentConfigs: [{ ...config, targetMode: "isolated-worktree" }] });

  const result = await f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Work in the private workspace" });

  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.grantedStart.targetMode, "isolated-worktree");
  assert.equal(result.json.grantedStart.projectRoot, null);
  const child = (await f.store.read({ childId: result.json.childId })).child;
  assert.equal(child.targetMode, "isolated-worktree");
  assert.ok(child.worktree, "the private workspace produced an isolated worktree");
  assert.ok(child.worktree.sourcePath.includes("projectless-workspaces"),
    "the source is the host private workspace, not a renderer path");

  const followUp = await f.service.sendGrantedFollowUp({ conversationId: "task-granted",
    childId: result.json.childId, message: "Continue in the private workspace" });
  assert.equal(followUp.ok, true, followUp.error);
  assert.equal(followUp.json.grantedFollowUp.targetMode, "isolated-worktree");
  assert.equal(f.prompts.length, 2);
});

test("one-click start selects among several granted model and effort choices", async (t) => {
  const f = fixture(t);
  await f.grant({ agentConfigs: [config, { ...config, effortId: "low" }] });

  const ambiguous = await f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Start without choosing a tuple" });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, "grant_tuple_ambiguous");
  assert.equal(f.sessions.length, 0, "an ambiguous start contacts no agent");

  const selected = await f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Start the low-effort tuple",
    modelId: "test-model", effortId: "low" });
  assert.equal(selected.ok, true, selected.error);
  assert.equal(selected.json.grantedStart.modelId, "test-model");
  assert.equal(selected.json.grantedStart.effortId, "low");
  assert.equal(f.sessions[0].selection.effortId, "low");

  const notGranted = await f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Start an ungranted tuple",
    modelId: "test-model", effortId: "max" });
  assert.equal(notGranted.ok, false);
  assert.equal(notGranted.code, "grant_tuple_missing");
  assert.equal(f.sessions.length, 1);

  const incomplete = await f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Start with half a tuple", modelId: "test-model" });
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.code, "grant_tuple_invalid");
});

test("concurrent duplicate one-click starts dispatch one session and share its receipt", async (t) => {
  const f = fixture(t);
  await f.grant();
  const params = { conversationId: "task-granted", agentKind: "test-agent",
    message: "One prepared start" };
  const [first, second] = await Promise.all([
    f.service.startGrantedChild({ ...params }),
    f.service.startGrantedChild({ ...params }),
  ]);
  assert.equal(first.ok, true, first.error);
  assert.equal(second.ok, true, second.error);
  assert.equal(first.json.childId, second.json.childId,
    "the duplicate returns the first exact receipt");
  assert.equal(f.sessions.length, 1, "one session was created");
  assert.equal(f.prompts.length, 1, "the prompt was delivered once");
});

test("a supplied idempotency key returns the first start receipt instead of starting again", async (t) => {
  const f = fixture(t);
  await f.grant();
  const params = { conversationId: "task-granted", agentKind: "test-agent",
    message: "Idempotent prepared start", idempotencyKey: "owner-start-1" };
  const first = await f.service.startGrantedChild({ ...params });
  const recovered = await f.service.inspectWorkflowReadiness({ conversationId: params.conversationId, workflow: "start", startAttemptKeys: [params.idempotencyKey] });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.json.startAttempts?.length, 1);
  assert.equal(recovered.json.startAttempts[0].childId, first.json.childId);
  const missing = await f.service.inspectWorkflowReadiness({ conversationId: params.conversationId, workflow: "start", startAttemptKeys: ["different-attempt"] });
  assert.equal(missing.json.startAttempts, undefined);
  assert.equal(first.ok, true, first.error);
  const duplicate = await f.service.startGrantedChild({ ...params });
  assert.equal(duplicate.ok, true, duplicate.error);
  assert.equal(duplicate.deduplicated, true, "the replay is marked as a duplicate");
  assert.equal(duplicate.json.childId, first.json.childId, "the first receipt is returned");
  assert.equal(f.sessions.length, 1, "no second session was created");
  assert.equal(f.prompts.length, 1, "the prompt was delivered once");

  const invalid = await f.service.startGrantedChild({ ...params, idempotencyKey: "bad\\nkey" });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, "idempotency_key_invalid");
});

// --- P2-01: revocation inside the adapter's final send window -------------

// An adapter whose prompt callback first revokes the derived grant (after
// the host's own last check) and then re-asserts dispatch authority. The
// host's final-send recheck must refuse with zero prompts delivered.
function revokingFixture(t) {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "acp-granted-revoke-window-"));
  const store = createChildTaskStore({ rootDir });
  const service = createAcpChildTaskHost({ rootDir, storeFactory: () => store });
  const sessions = [], prompts = [];
  let revokeBeforeCallback = false;
  service.registerAgentAdapter({
    kind: "test-agent", label: "Test agent",
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    worktreeRole: { admittedBy: "provider-free test", roleId: "test-worktree", evidence: "mock" },
    directBranchRole: { admittedBy: "provider-free test", roleId: "test-direct", evidence: "mock" },
    readinessCheck: async () => ({ eligible: true, status: "ready",
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async ({ childId, selection }) => {
      sessions.push({ childId, selection: structuredClone(selection) });
      return { sessionId: `session-${childId}`, connectionId: `conn-${childId}`,
        jobId: `job-${childId}`, provider: "test-agent", model: "test-model" };
    },
    sendMessage: async ({ text, assertPromptRouteNotPaused }) => {
      if (revokeBeforeCallback) {
        revokeBeforeCallback = false;
        await service.revokeGrant({ conversationId: "task-revoke", threadId: "task-revoke",
          turnId: "turn-revoke" });
      }
      await assertPromptRouteNotPaused();
      prompts.push(text);
      return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: "job-2",
        messages: [{ messageId: "reply-1", actor: "agent", text: "answer" }] };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  t.after(async () => {
    await service.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  });
  async function grant() {
    const selection = { conversationId: "task-revoke",
      agentKinds: ["test-agent"], agentConfigs: [config], projectRoot: null };
    const prepared = await service.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await service.grantCommit({ ...selection, threadId: "task-revoke",
      turnId: "turn-revoke", intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
  }
  return { service, sessions, prompts, grant,
    revokeBeforeNextCallback: () => { revokeBeforeCallback = true; } };
}

test("a revocation after the host's last check and before the adapter's final send is refused for start", async (t) => {
  const f = revokingFixture(t);
  await f.grant();
  f.revokeBeforeNextCallback();
  const result = await f.service.startGrantedChild({ conversationId: "task-revoke",
    agentKind: "test-agent", message: "Start under a revoked-in-handshake grant" });
  assert.equal(result.ok, false, "the final-send recheck refuses the revoked grant");
  assert.equal(result.delivery, "uncertain", "the dispatched-then-failed send is honest, never delivered");
  assert.deepEqual(f.prompts, [], "zero prompts were delivered");
  assert.equal(f.sessions.length, 1, "the session was created but nothing reached the provider");
});

test("a revocation after the host's last check and before the adapter's final send is refused for follow-up", async (t) => {
  const f = revokingFixture(t);
  await f.grant();
  const started = await f.service.startGrantedChild({ conversationId: "task-revoke",
    agentKind: "test-agent", message: "Initial work" });
  assert.equal(started.ok, true, started.error);
  assert.deepEqual(f.prompts, ["Initial work"], "the control start delivers without a revocation");
  f.revokeBeforeNextCallback();
  const result = await f.service.sendGrantedFollowUp({ conversationId: "task-revoke",
    childId: started.json.childId, message: "Follow-up under a revoked-in-handshake grant" });
  assert.equal(result.ok, false, "the final-send recheck refuses the revoked grant");
  assert.equal(result.delivery, "uncertain");
  assert.deepEqual(f.prompts, ["Initial work"], "the follow-up prompt never reached the provider");
});

// --- P2-02: same-turn selection replacement binds the derived send --------

test("replacing the granted tuple while a start awaits admission refuses it", async (t) => {
  const f = fixture(t);
  await f.grant();
  const gate = f.gateReadiness();
  const pending = f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Start under a tuple about to be replaced" });
  await gate.entered();
  await f.grant({ agentConfigs: [{ ...config, effortId: "low" }], turnId: "turn-granted" });
  gate.release();
  const result = await pending;
  assert.equal(result.ok, false, "a replaced tuple cannot dispatch an already-derived send");
  assert.equal(result.code, "grant_unavailable");
  assert.equal(result.delivery, "not-dispatched");
  assert.equal(f.sessions.length, 0, "no session was created");
  assert.deepEqual(f.prompts, [], "no prompt reached the provider");
});

test("re-steering with the unchanged tuple still passes admission", async (t) => {
  const f = fixture(t);
  await f.grant();
  const gate = f.gateReadiness();
  const pending = f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Start under an unchanged tuple" });
  await gate.entered();
  await f.grant({ agentConfigs: [{ ...config }], turnId: "turn-granted" });
  gate.release();
  const result = await pending;
  assert.equal(result.ok, true, result.error);
  assert.equal(f.sessions.length, 1, "the unchanged re-steering dispatched once");
  assert.equal(f.prompts.length, 1, "the prepared message reached the provider");
});

// --- P2-06: retryable failures never freeze the key ------------------------

test("a transient pre-dispatch failure leaves the idempotency key retryable", async (t) => {
  const f = fixture(t);
  const params = { conversationId: "task-granted", agentKind: "test-agent",
    message: "Start after a transient refusal", idempotencyKey: "owner-start-retry" };
  const refused = await f.service.startGrantedChild({ ...params });
  assert.equal(refused.ok, false, "without a grant the first attempt fails");
  assert.equal(refused.code, "grant_unavailable");
  assert.equal(refused.delivery, "not-dispatched");
  await f.grant();
  const retried = await f.service.startGrantedChild({ ...params });
  assert.equal(retried.ok, true, retried.error);
  assert.equal(retried.deduplicated !== true, true, "the retry dispatches instead of replaying the refusal");
  assert.equal(f.sessions.length, 1, "the retry started exactly one session");
  assert.equal(f.prompts.length, 1, "the prepared message was delivered exactly once");
});

test("a post-dispatch adapter throw leaves an uncertain receipt under the key", async (t) => {
  const f = fixture(t);
  await f.grant();
  f.setSendError(new Error("transport write failed after contact"));
  const params = { conversationId: "task-granted", agentKind: "test-agent",
    message: "Start that fails after contact", idempotencyKey: "owner-start-uncertain" };
  const first = await f.service.startGrantedChild({ ...params });
  assert.equal(first.ok, false, "the adapter failure is reported, not delivered");
  assert.equal(first.delivery, "uncertain", "dispatched-then-failed is uncertain");
  assert.equal(f.sessions.length, 1, "one child was created");
  assert.equal(f.prompts.length, 1, "the adapter was contacted once");
  const retried = await f.service.startGrantedChild({ ...params });
  assert.equal(retried.ok, false);
  assert.equal(retried.delivery, "uncertain", "the retry returns the uncertain receipt");
  assert.equal(retried.deduplicated, true, "the uncertain outcome is replayed, never re-dispatched");
  assert.equal(f.sessions.length, 1, "the retry started no second session");
  assert.equal(f.prompts.length, 1, "the message was never delivered twice");
});

// --- P2-04: a same-key replay includes the granted details ------------------

test("a same-key start replay equals the original receipt including grantedStart", async (t) => {
  const f = fixture(t);
  await f.grant();
  const params = { conversationId: "task-granted", agentKind: "test-agent",
    message: "Idempotent start with details", idempotencyKey: "owner-start-replay-details" };
  const first = await f.service.startGrantedChild({ ...params });
  assert.equal(first.ok, true, first.error);
  const duplicate = await f.service.startGrantedChild({ ...params });
  assert.equal(duplicate.ok, true, duplicate.error);
  assert.equal(duplicate.deduplicated, true, "the replay is marked as a duplicate");
  const { deduplicated: _deduplicated, ...replayed } = duplicate;
  assert.deepEqual(JSON.parse(JSON.stringify(replayed)), JSON.parse(JSON.stringify(first)),
    "the replayed receipt equals the original, granted details included");
  assert.deepEqual(JSON.parse(JSON.stringify(duplicate.json.grantedStart)),
    JSON.parse(JSON.stringify(first.json.grantedStart)),
    "the replay carries the host-derived granted start details");
});

// --- P2-07: the key is bound to the host derivation ---------------------------

test("reusing a start key after the committed selection changed is a conflict", async (t) => {
  const f = fixture(t);
  await f.grant({ agentConfigs: [config] });
  const params = { conversationId: "task-granted", agentKind: "test-agent",
    message: "Start before re-steering", idempotencyKey: "owner-start-derivation" };
  const first = await f.service.startGrantedChild({ ...params });
  assert.equal(first.ok, true, first.error);
  await f.grant({ agentConfigs: [{ ...config, effortId: "low" }], turnId: "turn-granted" });
  const conflicted = await f.service.startGrantedChild({ ...params });
  assert.equal(conflicted.ok, false);
  assert.equal(conflicted.code, "idempotency_key_conflict",
    "the key was bound to the derivation it was computed from");
  assert.equal(conflicted.delivery, "not-dispatched");
  assert.equal(f.sessions.length, 1, "no second session was started");
  assert.equal(f.prompts.length, 1, "the conflicting reuse delivered nothing");
});

// --- P3-01: the browser capability is bound to one exact turn grant ----------

const BROWSER_TUPLES = [{ kind: "test-agent", modelId: "test-model", effortId: "high" }];

async function startedBrowserChild(t, { turnId = "turn-granted" } = {}) {
  const f = fixture(t);
  await f.grant({ browserAgents: BROWSER_TUPLES, turnId });
  const started = await f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Start with the browser" });
  assert.equal(started.ok, true, started.error);
  const capability = f.browserAccesses.at(-1);
  assert.ok(capability, "the granted child received a browser capability");
  assert.equal(capability.signal.aborted, false, "a live grant holds an open revocation channel");
  return { f, capability };
}

test("a grant that a later turn replaces stops the browser the replaced grant authorized", async (t) => {
  const { f, capability } = await startedBrowserChild(t);
  // A later turn replaces the grant the child was started under.
  await f.grant({ browserAgents: BROWSER_TUPLES, turnId: "turn-replacement" });
  assert.equal(capability.signal.aborted, true,
    "the replaced grant stops the browser it authorized without another browser call");
  // The later grant holds its own browser: the earlier replacement never
  // stops a browser that the newer grant authorized.
  const started = await f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Start under the later grant" });
  assert.equal(started.ok, true, started.error);
  const next = f.browserAccesses.at(-1);
  assert.ok(next, "the child under the later grant received a browser capability");
  assert.equal(next.signal.aborted, false, "the later grant keeps its own browser");
});

test("a revoked grant stops the browser it authorized", async (t) => {
  const { f, capability } = await startedBrowserChild(t);
  const revoked = await f.service.revokeGrant({ conversationId: "task-granted",
    threadId: "task-granted", turnId: "turn-granted" });
  assert.equal(revoked.ok, true, revoked.error);
  assert.equal(capability.signal.aborted, true,
    "the revoked grant stops the browser it authorized without another browser call");
});

test("a cancelled child stops the browser it holds", async (t) => {
  const { f, capability } = await startedBrowserChild(t);
  const childId = f.sessions.at(-1).childId;
  const cancelled = await f.service.cancel({ conversationId: "task-granted", childId });
  assert.equal(cancelled.ok, true, cancelled.error);
  assert.equal(capability.signal.aborted, true,
    "the cancelled child stops its browser without another browser call");
});

test("a child that holds no browser grant is started without a revocation channel", async (t) => {
  const f = fixture(t);
  // The grant names a browser tuple the granted agent tuple does not match.
  await f.grant({ browserAgents: [{ kind: "test-agent", modelId: "test-model", effortId: "low" }] });
  const started = await f.service.startGrantedChild({ conversationId: "task-granted",
    agentKind: "test-agent", message: "Start without the browser" });
  assert.equal(started.ok, true, started.error);
  assert.equal(f.browserAccesses.at(-1), null, "no capability is created for an ungranted tuple");
});

test("revoking one grant stops that grant's browser and no other", async (t) => {
  const { f, capability } = await startedBrowserChild(t);
  // A second thread holds its own grant, with its own browser.
  await f.grant({ conversationId: "task-other", turnId: "turn-other", browserAgents: BROWSER_TUPLES });
  const other = await f.service.startGrantedChild({ conversationId: "task-other",
    agentKind: "test-agent", message: "Start on the other thread" });
  assert.equal(other.ok, true, other.error);
  const otherCapability = f.browserAccesses.at(-1);
  assert.ok(otherCapability, "the other child received a browser capability");
  const revoked = await f.service.revokeGrant({ conversationId: "task-granted",
    threadId: "task-granted", turnId: "turn-granted" });
  assert.equal(revoked.ok, true, revoked.error);
  assert.equal(capability.signal.aborted, true, "the revoked grant stops its own browser");
  assert.equal(otherCapability.signal.aborted, false,
    "another thread's grant keeps its browser");
});
