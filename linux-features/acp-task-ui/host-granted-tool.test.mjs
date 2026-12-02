import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { dispatchNative } from "./host-native-dispatch.mjs";

const { coreIngress, mcpIngress, observeMcpSource } = createRequire(import.meta.url)("./host-native-origin.js");

// The orchestrator's ACP tool path: acp_send_child_task reaches the host
// through codexSend/nativeSend. A one-click start supplies the message and the
// host derives the granted agent, model, effort, target, workspace and access;
// a follow-up supplies the session and the host derives the saved settings and
// the granted access. These tests are provider-free.

const modelOptions = [{ id: "test-model", label: "Test model",
  effortOptions: [{ id: "high", label: "High" }, { id: "low", label: "Low" }] }];
const otherModelOptions = [{ id: "other-model", label: "Other model",
  effortOptions: [{ id: "high", label: "High" }] }];
const catalogRevision = createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex");
const otherCatalogRevision = createHash("sha256").update(JSON.stringify(otherModelOptions)).digest("hex");
const runtimeRevision = "a".repeat(64);
const config = { kind: "test-agent", modelId: "test-model", effortId: "high",
  catalogRevision, runtimeRevision };
const lowConfig = { ...config, effortId: "low" };
const otherConfig = { kind: "other-agent", modelId: "other-model", effortId: "high",
  catalogRevision: otherCatalogRevision, runtimeRevision };
const CONVERSATION = "task-granted-tool";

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

function fixture(t, options = {}) {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "acp-granted-tool-"));
  const store = createChildTaskStore({ rootDir });
  const service = createAcpChildTaskHost({ rootDir, storeFactory: () => store,
    ...(options.readAcpControlState ? { readAcpControlState: options.readAcpControlState } : {}) });
  const sessions = [], prompts = [];
  function register(kind, models, revision) {
    service.registerAgentAdapter({
      kind, label: kind,
      readOnlyRole: { admittedBy: "provider-free test", roleId: `${kind}-readonly`, evidence: "mock" },
      worktreeRole: { admittedBy: "provider-free test", roleId: `${kind}-worktree`, evidence: "mock" },
      readinessCheck: async () => ({ eligible: true, status: "ready",
        expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
        runtimeIdentityVerified: true, confinementVerified: true,
        runtimeRevision, modelOptions: models,
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
      discoverModelOptions: async () => ({ refreshed: false }),
      resolveTarget: async ({ targetMode }) => ({
        target: targetMode === "isolated-worktree" ? "/worktrees/w1" : "/workspace" }),
      createSession: async ({ childId, selection }) => {
        sessions.push({ kind, childId, selection: structuredClone(selection) });
        return { sessionId: `session-${childId}`, connectionId: `conn-${childId}`,
          jobId: `job-${childId}`, provider: kind, model: selection?.modelId ?? null };
      },
      sendMessage: async ({ text }) => {
        prompts.push(text);
        return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: "job-2",
          messages: [{ messageId: `reply-${prompts.length}`, actor: "agent", text: "answer" }] };
      },
      cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
      shutdown: async () => ({ confirmedEmpty: true }),
    });
  }
  register("test-agent", modelOptions, catalogRevision);
  register("other-agent", otherModelOptions, otherCatalogRevision);
  t.after(async () => {
    await service.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  });
  async function grant({ agentConfigs = [config], projectRoot = null, turnId = "turn-tool",
    councilSelectionScope = "turn" } = {}) {
    const selection = { conversationId: CONVERSATION,
      agentKinds: [...new Set(agentConfigs.map((entry) => entry.kind))],
      agentConfigs, projectRoot, councilSelectionScope };
    const prepared = await service.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await service.grantCommit({ ...selection, threadId: CONVERSATION,
      turnId, intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
    return { turnId };
  }
  // The orchestrator's native tool path: mcpIngress validates the observed
  // core call and dispatchNative forwards it to the host.
  const mcpConnection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {}, readThread: async () => null,
    getConversation: () => null, getTurn: () => null };
  function mcpCall({ turnId = "turn-tool", callId, args }) {
    const item = { type: "mcpToolCall", id: callId, server: "codex_app",
      tool: "acp_send_child_task", status: "inProgress", arguments: structuredClone(args) };
    observeMcpSource(mcpConnection, { method: "turn/started",
      params: { threadId: CONVERSATION, turn: { id: turnId, status: "inProgress" } } });
    observeMcpSource(mcpConnection, { method: "item/started",
      params: { threadId: CONVERSATION, turnId, item } });
    return mcpIngress(() => mcpConnection, { callerSource: "codex", hostId: "local",
      params: { namespace: "codex_app", tool: "acp_send_child_task", threadId: CONVERSATION,
        turnId, callId, arguments: args } }, new AbortController().signal,
      (bound, argumentsValue) => dispatchNative(service, bound, argumentsValue), coreIngress);
  }
  let callSequence = 0;
  function tool(params, turnId = "turn-tool") {
    return service.codexSend({ conversationId: CONVERSATION, sourceThreadId: CONVERSATION,
      sourceTurnId: turnId, sourceHostId: "local",
      sourceCallId: `call-${++callSequence}`, ...params });
  }
  function native(params, origin, turnId = "turn-tool") {
    const callId = `call-${++callSequence}`;
    return service.nativeSend({ conversationId: CONVERSATION, sourceThreadId: CONVERSATION,
      sourceTurnId: turnId, sourceHostId: "local",
      sourceCallId: callId, ...params }, { tool: "acp_send_child_task", hostId: "local",
      threadId: CONVERSATION, turnId, callId, ...origin }, []);
  }
  return { rootDir, service, store, sessions, prompts, grant, tool, native, mcpCall };
}

test("the orchestrator tool starts the granted agent with only a message", async (t) => {
  const f = fixture(t);
  const project = mkdtempSync(path.join(f.rootDir, "project-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  await f.grant({ projectRoot: project });

  const result = await f.tool({ message: "Start the granted agent" });

  assert.equal(result.ok, true, result.error);
  const child = (await f.store.read({ childId: result.json.childId })).child;
  assert.equal(child.agentKind, "test-agent", "the host derived the single granted agent");
  assert.equal(child.modelId, "test-model");
  assert.equal(child.effortId, "high");
  assert.equal(child.targetMode, "read-only", "the granted read-only target was derived");
  assert.equal(child.projectRoot, project, "the granted workspace was derived");
  assert.equal(f.sessions.length, 1);
  assert.equal(f.prompts.length, 1);
});

test("the orchestrator tool selects among several granted model and effort choices", async (t) => {
  const f = fixture(t);
  await f.grant({ agentConfigs: [config, lowConfig] });

  const ambiguous = await f.tool({ message: "Start without choosing a tuple" });
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.error, /multiple model and effort pairs are granted for this agent/);
  assert.equal(f.sessions.length, 0, "an ambiguous start contacts no agent");

  const selected = await f.tool({ message: "Start the low-effort tuple",
    modelId: "test-model", effortId: "low" });
  assert.equal(selected.ok, true, selected.error);
  const child = (await f.store.read({ childId: selected.json.childId })).child;
  assert.equal(child.modelId, "test-model");
  assert.equal(child.effortId, "low", "the selected granted tuple was used");
  assert.equal(f.sessions.length, 1);
});

test("the orchestrator tool needs an explicit agent when several are granted", async (t) => {
  const f = fixture(t);
  await f.grant({ agentConfigs: [config, otherConfig] });

  const ambiguous = await f.tool({ message: "Start without choosing an agent" });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, "agent_ambiguous");
  assert.equal(f.sessions.length, 0);

  const selected = await f.tool({ message: "Start the other agent", agentKind: "other-agent" });
  assert.equal(selected.ok, true, selected.error);
  const child = (await f.store.read({ childId: selected.json.childId })).child;
  assert.equal(child.agentKind, "other-agent");
  assert.equal(child.modelId, "other-model");
});

test("the orchestrator tool follows up with the saved settings and granted access", async (t) => {
  const f = fixture(t);
  await f.grant();
  const started = await f.tool({ message: "Start the granted agent" });
  assert.equal(started.ok, true, started.error);

  const follow = await f.tool({ childId: started.json.childId,
    message: "Continue the saved session" });

  assert.equal(follow.ok, true, follow.error);
  assert.equal(follow.json.childId, started.json.childId, "the follow-up continues the same session");
  assert.equal(f.sessions.length, 1, "no second session was started");
  assert.equal(f.prompts.length, 2);
  assert.ok(f.prompts[1].endsWith("Continue the saved session"));
});

test("a one-prompt grant retains its exact live child through later grants until revoked", async (t) => {
  const f = fixture(t);
  const origin = { assertCurrent() {}, assertSource: async () => {} };
  await f.grant({ councilSelectionScope: "prompt" });
  const start = await f.native({ message: "Start the forked session" }, origin);
  assert.equal(start.ok, true);
  const childId = start.json.childId;
  assert.ok(childId);
  await f.grant({ agentConfigs: [], turnId: "turn-next" });

  const current = await f.service.list({ conversationId: CONVERSATION, grantOnly: true });
  assert.equal(current.json.state, "none");
  assert.equal(current.json.retainedForkCount, 1);
  const discoverable = await f.service.codexList({ conversationId: CONVERSATION,
    sourceThreadId: CONVERSATION, sourceTurnId: "turn-next", sourceHostId: "local" });
  assert.equal(discoverable.ok, true);
  assert.equal(discoverable.json.children.length, 1);
  assert.equal(discoverable.json.children[0].retainedPromptAccess, true);
  const spawn = await f.native({ message: "Create another session" }, origin, "turn-next");
  assert.equal(spawn.ok, false);
  const mismatched = await f.native({ childId, targetMode: "isolated-worktree", message: "Change target" }, origin, "turn-next");
  assert.equal(mismatched.ok, false);

  const followed = await f.native({ childId, message: "Continue the same session" }, origin, "turn-next");
  assert.equal(followed.ok, true);
  assert.equal(followed.json.childId, childId);
  assert.equal(f.sessions.length, 1);
  assert.ok(f.prompts.at(-1).endsWith("Continue the same session"));

  const revoked = await f.service.revokeGrant({ conversationId: CONVERSATION, threadId: CONVERSATION, turnId: "turn-next" });
  assert.equal(revoked.ok, true, revoked.error);
  const refused = await f.native({ childId, message: "Do not deliver" }, origin, "turn-next");
  assert.equal(refused.ok, false);
  assert.equal(f.prompts.length, 2);
});

test("retained prompt-fork children admit exact context occupancy reads", async (t) => {
  const f = fixture(t);
  const origin = { assertCurrent() {}, assertSource: async () => {} };
  await f.grant({ councilSelectionScope: "prompt" });
  const start = await f.native({ message: "Start the retained session" }, origin);
  assert.equal(start.ok, true, start.error);
  await f.grant({ agentConfigs: [], turnId: "turn-next" });
  const occupancy = await f.service.codexContextOccupancy({ conversationId: CONVERSATION,
    sourceThreadId: CONVERSATION, sourceTurnId: "turn-next", sourceHostId: "local",
    sourceCallId: "retained-occupancy", childId: start.json.childId });
  assert.equal(occupancy.ok, true, occupancy.error);
  assert.equal(occupancy.json.childId, start.json.childId);
  const read = await f.service.codexManageQueued({ conversationId: CONVERSATION,
    sourceThreadId: CONVERSATION, sourceTurnId: "turn-next", sourceHostId: "local",
    sourceCallId: "retained-queue-read", childId: start.json.childId,
    messageId: "missing-queued-message", action: "read" });
  assert.notEqual(read.code, "council_empty");
  const edit = await f.service.codexManageQueued({ conversationId: CONVERSATION,
    sourceThreadId: CONVERSATION, sourceTurnId: "turn-next", sourceHostId: "local",
    sourceCallId: "retained-queue-edit", childId: start.json.childId,
    messageId: "missing-queued-message", action: "edit", message: "edited", expectedRevision: "r" });
  assert.equal(edit.code, "retained_queue_access_unavailable",
    "mutating a retained queue still requires current-turn proof");
});

test("turn-start list waits for the in-flight grant commit", async (t) => {
  const f = fixture(t);
  const origin = { assertCurrent() {}, assertSource: async () => {} };
  await f.grant({ councilSelectionScope: "prompt" });
  const start = await f.native({ message: "Start the retained session" }, origin);
  assert.equal(start.ok, true, start.error);
  const next = { conversationId: CONVERSATION, agentKinds: ["test-agent"], agentConfigs: [config] };
  const prepared = await f.service.prepareGrant(next);
  assert.equal(prepared.ok, true, prepared.error);
  const commit = f.service.grantCommit({ ...next, threadId: CONVERSATION, turnId: "turn-next",
    intentId: prepared.json.intentId });
  const listed = await f.service.codexList({ conversationId: CONVERSATION,
    sourceThreadId: CONVERSATION, sourceTurnId: "turn-next", sourceHostId: "local",
    sourceCallId: "turn-start-list" });
  assert.equal(listed.ok, true, listed.error);
  assert.equal((await commit).ok, true);
  assert.ok(listed.json.children.some(child => child.childId === start.json.childId));
});

test("a settled turn does not wait for an unrelated home-draft grant intent", async (t) => {
  const f = fixture(t);
  const origin = { assertCurrent() {}, assertSource: async () => {} };
  await f.grant();
  const started = await f.native({ message: "Start the settled turn" }, origin);
  assert.equal(started.ok, true, started.error);
  const homeDraft = await f.service.prepareGrant({ agentKinds: ["test-agent"], agentConfigs: [config] });
  assert.equal(homeDraft.ok, true, homeDraft.error);
  const startedAt = Date.now();
  const listed = await f.service.codexList({ conversationId: CONVERSATION,
    sourceThreadId: CONVERSATION, sourceTurnId: "turn-tool", sourceHostId: "local",
    sourceCallId: "settled-list" });
  assert.equal(listed.ok, true, listed.error);
  assert.ok(Date.now() - startedAt < 2000, "the settled turn was not blocked by the unbound draft");
});

test("a current-turn grant governs a prompt-fork child instead of retained preemption", async (t) => {
  const f = fixture(t);
  const source = sourceRepo(f.rootDir);
  const head = git(source, ["rev-parse", "HEAD"]);
  const origin = { checkout: { checkoutRoot: source, head },
    assertCurrent() {}, assertCheckout: async () => {}, assertSource: async () => {} };
  const writable = { ...config, targetMode: "isolated-worktree" };
  await f.grant({ agentConfigs: [writable], projectRoot: source, councilSelectionScope: "prompt" });
  const start = await f.native({ message: "Start the retained session" }, origin);
  assert.equal(start.ok, true, start.error);
  await f.grant({ agentConfigs: [writable], projectRoot: source, turnId: "turn-next" });
  const follow = await f.native({ childId: start.json.childId, message: "Use the current grant",
    refreshWorkspace: true }, origin, "turn-next");
  assert.equal(follow.ok, true, follow.error);
  assert.equal(follow.json.childId, start.json.childId);
  assert.equal(f.sessions.length, 1);
  assert.equal(f.prompts.length, 2);
  assert.ok(f.prompts[1].endsWith("Use the current grant"));
});

test("a current-turn grant lets cancel bypass a stale retained fork", async (t) => {
  const f = fixture(t);
  const origin = { assertCurrent() {}, assertSource: async () => {} };
  await f.grant({ councilSelectionScope: "prompt" });
  const start = await f.native({ message: "Start the retained session" }, origin);
  assert.equal(start.ok, true, start.error);
  await f.grant({ agentConfigs: [config], turnId: "turn-next" });
  const cancelled = await f.service.nativeCancel({ conversationId: CONVERSATION,
    sourceThreadId: CONVERSATION, sourceTurnId: "turn-next", sourceHostId: "local",
    sourceCallId: "cancel-current-turn", childId: start.json.childId },
  { tool: "acp_cancel_child_task", hostId: "local", threadId: CONVERSATION,
    turnId: "turn-next", callId: "cancel-current-turn", assertCurrent() {}, assertSource: async () => {} }, []);
  assert.equal(cancelled.ok, true, cancelled.error);
});

test("a default turn-scoped grant does not retain a prompt fork", async (t) => {
  const f = fixture(t);
  const origin = { assertCurrent() {}, assertSource: async () => {} };
  await f.grant({ councilSelectionScope: "turn" });
  const start = await f.native({ message: "Start a turn-scoped session" }, origin);
  assert.equal(start.ok, true, start.error);
  await f.grant({ agentConfigs: [], turnId: "turn-next" });
  const current = await f.service.list({ conversationId: CONVERSATION, grantOnly: true });
  assert.equal(current.json.retainedForkCount, 0);
  const refused = await f.native({ childId: start.json.childId, message: "Do not retain" }, origin, "turn-next");
  assert.equal(refused.ok, false);
  assert.equal(f.prompts.length, 1);
});

test("a retained prompt fork refuses a mismatched native origin", async (t) => {
  const f = fixture(t);
  const origin = { assertCurrent() {}, assertSource: async () => {} };
  await f.grant({ councilSelectionScope: "prompt" });
  const start = await f.native({ message: "Start the retained session" }, origin);
  assert.equal(start.ok, true, start.error);
  await f.grant({ agentConfigs: [], turnId: "turn-next" });
  for (const mismatch of [{ threadId: "other-thread" }, { turnId: "turn-tool" }, { callId: "other-call" }]) {
    const refused = await f.native({ childId: start.json.childId, message: "Do not deliver" }, mismatch, "turn-next");
    assert.equal(refused.ok, false, JSON.stringify(mismatch));
  }
  assert.equal(f.prompts.length, 1);
});

test("ACP control invalidation clears a retained prompt fork", async (t) => {
  let control = { enabled: true, generation: 1 };
  const f = fixture(t, { readAcpControlState: () => control });
  const origin = { assertCurrent() {}, assertSource: async () => {} };
  await f.grant({ councilSelectionScope: "prompt" });
  const start = await f.native({ message: "Start the retained session" }, origin);
  assert.equal(start.ok, true, start.error);
  await f.grant({ agentConfigs: [], turnId: "turn-next" });
  control = { enabled: false, generation: 2 };
  const current = await f.service.list({ conversationId: CONVERSATION, grantOnly: true });
  assert.equal(current.json.retainedForkCount, 0);
  const refused = await f.native({ childId: start.json.childId, message: "Do not deliver" }, origin, "turn-next");
  assert.equal(refused.ok, false);
  assert.equal(f.prompts.length, 1);
});

test("the orchestrator tool derives a writable target from the grant", async (t) => {
  const f = fixture(t);
  const source = sourceRepo(f.rootDir);
  const head = git(source, ["rev-parse", "HEAD"]);
  const origin = { checkout: { checkoutRoot: source, head },
    assertCurrent() {}, assertCheckout: async () => {}, assertSource: async () => {} };
  await f.grant({ agentConfigs: [{ ...config, targetMode: "isolated-worktree" }],
    projectRoot: source });

  const result = await f.native({ message: "Write in the granted target" }, origin);

  assert.equal(result.ok, true, result.error);
  const child = (await f.store.read({ childId: result.json.childId })).child;
  assert.equal(child.targetMode, "isolated-worktree",
    "the granted writable target was derived without target_mode");
  assert.equal(child.worktree.sourcePath, source, "the granted project is the worktree source");
  assert.equal(f.sessions.length, 1);
  assert.equal(f.prompts.length, 1);
});

test("the orchestrator tool sends a one-click follow-up through the native ingress", async (t) => {
  const f = fixture(t);
  await f.grant();
  const started = await f.tool({ message: "Start the granted agent" });
  assert.equal(started.ok, true, started.error);

  // Only the session and the prepared message cross the tool boundary; the
  // host derives the saved tuple and the granted access.
  const frame = await f.mcpCall({ callId: "call-ingress-follow",
    args: { child_id: started.json.childId, message: "Continue from the tool" } });

  assert.ok(frame, "the native ingress owns the follow-up");
  assert.equal(frame.success, true, frame.contentItems?.[0]?.text);
  const body = JSON.parse(frame.contentItems[0].text);
  assert.equal(body.childId, started.json.childId);
  assert.equal(f.sessions.length, 1, "no second session was started");
  assert.equal(f.prompts.length, 2);
  assert.ok(f.prompts[1].endsWith("Continue from the tool"));
});

test("the orchestrator tool starts recovery-first linked replacement through native ingress", async (t) => {
  const f = fixture(t);
  const created = await f.store.create({ parentTaskId: CONVERSATION, agentKind: "test-agent",
    targetMode: "read-only", target: "/workspace", modelId: "test-model", effortId: "high",
    catalogRevision, runtimeRevision, actor: "user", text: "Investigate the failure" });
  await f.store.recordActivity({ childId: created.childId, messageId: created.messageId,
    stage: "failed-unconfirmed", prelaunchInterrupted: true });
  await f.store.appendEvidence({ childId: created.childId, kind: "turn-failure",
    promptMessageId: created.messageId, jobId: null,
    diagnostic: { outcome: "FAILED", completeness: "INCOMPLETE", reason: "PROMPT_PRE_WRITE_REFUSED",
      sessionClosed: true, cleanupComplete: true, detail: "" } });
  await f.store.setStatus({ childId: created.childId, status: "failed" });
  await f.grant();
  const frame = await f.mcpCall({ callId: "call-replacement",
    args: { reopen_child_id: created.childId, recovery_first: true } });
  assert.ok(frame, "the native ingress owns the replacement");
  assert.equal(frame.success, true, frame.contentItems?.[0]?.text);
  const body = JSON.parse(frame.contentItems[0].text);
  assert.notEqual(body.childId, created.childId);
  assert.equal(body.reopenedFromChildId, created.childId);
  assert.equal(body.linkedReplacement, true);
  assert.equal(f.sessions.length, 1);
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0], /Investigate the failure/);
});

test("revoked-turn queue edits remain admitted for non-retained children", async (t) => {
  const f = fixture(t);
  const origin = { assertCurrent() {}, assertSource: async () => {} };
  await f.grant();
  const started = await f.native({ message: "Start the non-retained session" }, origin);
  assert.equal(started.ok, true, started.error);
  const revoked = await f.service.revokeGrant({ conversationId: CONVERSATION,
    threadId: CONVERSATION, turnId: "turn-tool" });
  assert.equal(revoked.ok, true, revoked.error);
  const edit = await f.service.codexManageQueued({ conversationId: CONVERSATION,
    sourceThreadId: CONVERSATION, sourceTurnId: "turn-tool", sourceHostId: "local",
    sourceCallId: "revoked-queue-edit", childId: started.json.childId,
    messageId: "missing-queued-message", action: "edit", message: "edited", expectedRevision: "r" });
  assert.notEqual(edit.code, "retained_queue_access_unavailable");
  assert.notEqual(edit.code, "council_revoked");
});
