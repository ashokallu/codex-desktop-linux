import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createStoredAcpActivityReader } from "./host-runtime.mjs";
import { createChildTaskStore } from "./child-task-store-v2.mjs";

test("ACP-off activity reads the real journal-backed store", async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "stored-acp-activity-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir });
  const made = await store.create({ parentTaskId: "task", agentKind: "cursor", targetMode: "read-only",
    target: "/fixture/workspace", actor: "user", text: "fixture prompt" });
  const reader = await createStoredAcpActivityReader({ rootDir });
  const result = await reader.list({ conversationId: "task" });
  assert.equal(result.ok, true);
  assert.equal(result.json.storedOnly, true);
  assert.equal(result.json.children.length, 1);
  assert.equal(result.json.children[0].childId, made.childId);
  assert.equal(JSON.stringify(result).includes("fixture prompt"), false);
  const detail = await reader.read({ conversationId: "task", childId: made.childId });
  assert.equal(detail.json.storedOnly, true);
  assert.equal(detail.json.child.messages[0].text, "fixture prompt");
  assert.equal((await reader.read({ conversationId: "other-task", childId: made.childId })).ok, false);
  assert.equal((await reader.read({ conversationId: "task", childId: "../bad" })).ok, false);
});

test("ACP-off activity lists only the requested task without asserting liveness or exposing worktree paths", async () => {
  let calls = 0;
  const reader = await createStoredAcpActivityReader({ featureDir: "/fixture/feature", rootDir: "/fixture/state",
    storeFactory: () => ({ list: async ({ parentTaskId }) => {
      calls++;
      assert.equal(parentTaskId, "task");
      return { children: [
        { childId: "one", parentTaskId: "task", agentKind: "cursor", targetMode: "isolated-worktree",
          status: "running", target: "/private/worktree", activityState: "working", activityObservedAt: "2026-01-01",
          worktree: { path: "/private/worktree", sourcePath: "/private/project", lifecycleState: "active" },
          messages: [{ text: "must not leave the store" }] },
        { childId: "other", parentTaskId: "other-task", agentKind: "pi", targetMode: "read-only", status: "failed" },
      ] };
    }, read: async () => ({ child: { childId: "one", parentTaskId: "task", agentKind: "cursor",
      targetMode: "isolated-worktree", status: "running", messages: [], binding: { sessionId: "secret-session" },
      worktree: { path: "/private/worktree", sourcePath: "/private/project", lifecycleState: "active" } } }) }) });
  const result = await reader.list({ conversationId: "task" });
  assert.equal(result.ok, true);
  assert.equal(result.json.storedOnly, true);
  assert.equal(result.json.children.length, 1);
  const child = result.json.children[0];
  assert.equal(child.activityState, "unknown");
  assert.equal(child.activityObservedAt, null);
  assert.equal(child.resumeUnavailable, true);
  assert.equal(child.target, null);
  assert.equal(child.worktree.path, null);
  assert.equal(child.worktree.sourcePath, null);
  assert.equal(child.worktreeVerification, "deferred");
  assert.equal(JSON.stringify(result).includes("must not leave the store"), false);
  const detail = await reader.read({ conversationId: "task", childId: "one" });
  assert.equal(detail.json.child.worktree.path, null);
  assert.equal(Object.hasOwn(detail.json.child, "binding"), false);
  assert.equal((await reader.list({ conversationId: "../bad" })).ok, false);
  assert.equal(calls, 1, "invalid task IDs never reach storage");
});

test("ACP-off activity reports a storage failure without exposing error details", async () => {
  const reader = await createStoredAcpActivityReader({ featureDir: "/fixture/feature", rootDir: "/fixture/state",
    storeFactory: () => ({ list: async () => { throw Error("sensitive internal path"); } }) });
  const result = await reader.list({ conversationId: "task" });
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.error, /sensitive internal path/);
});

test("ACP-off activity keeps resumed consistent for bound successors and interrupted re-resumes", async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "stored-acp-resumed-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir });
  const binding = { sessionId: "sess-a", connectionId: "conn-a", provider: "cursor", model: "model" };

  const failedFirst = await store.create({ parentTaskId: "task", agentKind: "cursor", targetMode: "read-only",
    target: "/workspace", actor: "user", text: "failed first attempt" });
  await store.setBinding({ childId: failedFirst.childId, ...binding });
  await store.setStatus({ childId: failedFirst.childId, status: "failed" });
  const claimFail = await store.claimResume({ childId: failedFirst.childId, parentTaskId: "task",
    expectedBinding: binding, sessionHomeChildId: failedFirst.childId, actor: "user", text: "" });
  const failedFirstClaimed = (await store.read({ childId: failedFirst.childId })).child;
  await store.restorePrelaunchResume({ childId: failedFirst.childId, attemptId: claimFail.attemptId,
    expectedBinding: binding, expectedHistoryHead: failedFirstClaimed.historyHead });

  const reopenedThenInterrupted = await store.create({ parentTaskId: "task", agentKind: "cursor", targetMode: "read-only",
    target: "/workspace", actor: "user", text: "reopened once" });
  await store.setBinding({ childId: reopenedThenInterrupted.childId, ...binding, sessionId: "sess-b" });
  await store.setStatus({ childId: reopenedThenInterrupted.childId, status: "failed" });
  const okClaim = await store.claimResume({ childId: reopenedThenInterrupted.childId, parentTaskId: "task",
    expectedBinding: { ...binding, sessionId: "sess-b" }, sessionHomeChildId: reopenedThenInterrupted.childId, actor: "user", text: "" });
  await store.markResumeContact({ childId: reopenedThenInterrupted.childId, attemptId: okClaim.attemptId });
  await store.setBinding({ childId: reopenedThenInterrupted.childId, ...binding, sessionId: "sess-b",
    connectionId: "conn-b", resumeAttemptId: okClaim.attemptId });
  await store.setStatus({ childId: reopenedThenInterrupted.childId, status: "running" });
  await store.markResumeOpen({ childId: reopenedThenInterrupted.childId, attemptId: okClaim.attemptId });
  await store.setStatus({ childId: reopenedThenInterrupted.childId, status: "succeeded" });
  const retryClaim = await store.claimResume({ childId: reopenedThenInterrupted.childId, parentTaskId: "task",
    expectedBinding: { ...binding, sessionId: "sess-b", connectionId: "conn-b" },
    sessionHomeChildId: reopenedThenInterrupted.childId, actor: "user", text: "" });
  const reopenedClaimed = (await store.read({ childId: reopenedThenInterrupted.childId })).child;
  await store.restorePrelaunchResume({ childId: reopenedThenInterrupted.childId, attemptId: retryClaim.attemptId,
    expectedBinding: { ...binding, sessionId: "sess-b", connectionId: "conn-b" },
    expectedHistoryHead: reopenedClaimed.historyHead });

  const unboundSuccessor = await store.create({ parentTaskId: "task", agentKind: "cursor", targetMode: "read-only",
    target: "/workspace", resumedFromChildId: failedFirst.childId, sessionHomeChildId: failedFirst.childId,
    actor: "user", text: "unbound" });
  await store.setStatus({ childId: unboundSuccessor.childId, status: "failed" });

  const boundSource = await store.create({ parentTaskId: "task", agentKind: "cursor", targetMode: "read-only",
    target: "/workspace", actor: "user", text: "source" });
  await store.setStatus({ childId: boundSource.childId, status: "failed" });
  const boundSuccessor = await store.create({ parentTaskId: "task", agentKind: "cursor", targetMode: "read-only",
    target: "/workspace", resumedFromChildId: boundSource.childId, sessionHomeChildId: boundSource.childId,
    actor: "user", text: "bound successor" });
  await store.setBinding({ childId: boundSuccessor.childId, ...binding, sessionId: "sess-c" });
  await store.setStatus({ childId: boundSuccessor.childId, status: "succeeded" });

  const reader = await createStoredAcpActivityReader({ rootDir });
  const listed = await reader.list({ conversationId: "task" });
  assert.equal(listed.ok, true);
  const byId = new Map(listed.json.children.map(row => [row.childId, row]));
  assert.equal(byId.get(failedFirst.childId).resumed, false);
  assert.equal(byId.get(reopenedThenInterrupted.childId).resumed, true);
  assert.equal(byId.get(unboundSuccessor.childId).resumed, false);
  assert.equal(byId.get(boundSuccessor.childId).resumed, true);
  assert.equal((await reader.read({ conversationId: "task", childId: reopenedThenInterrupted.childId })).json.child.resumed, true);
  assert.equal((await reader.read({ conversationId: "task", childId: boundSuccessor.childId })).json.child.resumed, true);
  assert.equal((await reader.read({ conversationId: "task", childId: unboundSuccessor.childId })).json.child.resumed, false);
  assert.equal(Object.hasOwn(byId.get(boundSuccessor.childId), "binding"), false);
});
