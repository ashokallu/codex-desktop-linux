import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { ACP_TOOL_CLASSES, createAcpChildTaskHost } from "./host-child-task-service.mjs";

const modelOptions = [{ id: "test-model", label: "Test", effortOptions: [{ id: "high", label: "High" }] }];
const agentConfig = { kind: "test-agent", modelId: "test-model", effortId: "high",
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
  runtimeRevision: "c".repeat(64) };

// Several adapters forward the ACP tool-call title verbatim, so it is
// agent-controlled free text. A peek must never carry it to Main.
const AGENT_TEXT = "AGENT_CONTROLLED_TITLE_7f3ac1";
const AGENT_REPLY = "AGENT_REPLY_TEXT_9d21b4";

async function fixture(t, options = {}) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-peek-"));
  const host = createAcpChildTaskHost({ rootDir, ...options, storeFactory: options.storeFactory ?? createChildTaskStore });
  const progressEvents = new Map();
  const outputChunks = new Map();
  let lastJobId = null;
  let pushedText = "";
  // Each held follow-up waits on its own gate, so a test can hold more than
  // one turn and release them one at a time.
  const gates = [];
  const followUpWaiters = [];
  let firstArrival = null;
  const followUpEntered = new Promise((resolve) => { firstArrival = resolve; });
  const releaseFollowUp = () => { for (const gate of gates.splice(0)) gate.release(); };
  const waitForFollowUp = () => new Promise((resolve) => followUpWaiters.push(resolve));
  t.after(async () => {
    releaseFollowUp();
    await host.shutdown();
    await fs.rm(rootDir, { recursive: true, force: true });
  });
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test",
    admission: { admittedBy: "fixture", roleId: "test-readonly", evidence: "fixture only" },
    readOnlyRole: { admittedBy: "fixture", roleId: "test-readonly", evidence: "fixture only" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true,
      confinementVerified: true, runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async ({ childId, onOutputChunk, onProgress }) => {
      progressEvents.set(childId, onProgress);
      // The host checks the turn's final text against the output it received,
      // so the fixture has to answer with exactly what was pushed.
      outputChunks.set(childId, (text, jobId) => {
        pushedText += text;
        return onOutputChunk(text, jobId);
      });
      return { sessionId: `session-${childId}`, connectionId: `connection-${childId}`,
        jobId: "job-1", provider: "test-agent", model: "test-model" };
    },
    sendMessage: async (request) => {
      lastJobId = request.jobId ?? lastJobId;
      if (request.text === "hold follow-up") {
        pushedText = "";
        firstArrival(request);
        for (const waiter of followUpWaiters.splice(0)) waiter(request);
        const gate = {};
        gate.promise = new Promise((resolve) => { gate.release = resolve; });
        gates.push(gate);
        await gate.promise;
        return { messages: [{ messageId: "reply-2", actor: "agent",
          text: pushedText.length ? pushedText : "new visible output" }],
          turnComplete: true, sessionClosed: false, nextJobId: "job-3" };
      }
      // The agent opens a tool call while this prompt is still in flight.
      progressEvents.get(request.childId)?.({ kind: "tool-call", toolCallEvent: "tool_call", toolClass: "read", toolCallId: "tc-1",
        title: AGENT_TEXT, status: "in_progress", observedAt: new Date().toISOString() });
      return { messages: [{ messageId: "reply-1", actor: "agent", text: AGENT_REPLY }],
        turnComplete: true, sessionClosed: false, nextJobId: "job-2" };
    },
    cancel: async (request) => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const base = { conversationId: "parent", agentKind: "test-agent", targetMode: "read-only",
    agentConfig, acknowledgedDirectBranch: false };
  async function send(params) {
    const request = { ...base, ...params };
    const committed = await host.commitOwnerDirectSend(request);
    assert.equal(committed.ok, true, committed.error);
    return host.send({ ...request, ownerDirectToken: committed.json.ownerDirectToken });
  }
  const initial = await send({ message: "initial prompt" });
  assert.equal(initial.ok, true, initial.error);
  const selection = { conversationId: "parent", agentKinds: ["test-agent"], agentConfigs: [agentConfig] };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await host.grantCommit({ ...selection, threadId: "parent", turnId: "turn-1",
    intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const childId = initial.json.childId;
  const source = { conversationId: "parent", sourceThreadId: "parent", sourceTurnId: "turn-1",
    sourceHostId: "local", sourceCallId: "peek-call", childId };
  return { host, rootDir, childId, source, send, followUpEntered, waitForFollowUp, releaseFollowUp,
    progress: progressEvents.get(childId), output: outputChunks.get(childId),
    jobId: () => lastJobId };
}

let peekCalls = 0;
async function peek(f, extra = {}) {
  peekCalls += 1;
  return f.host.codexPeek({ ...f.source, sourceCallId: `peek-${peekCalls}`, ...extra });
}

// Wait for the expected number of progress observations. Store activity can
// be asynchronous even though provider callbacks enter the in-memory ring immediately.
async function waitForProgress(f, expected, attempts = 60) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const current = await peek(f);
    if (current.ok === true && current.json.peek.recentProgress.length >= expected) return current.json.peek;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`progress event ${expected} was never retained`);
}

// A settled turn already records a status progress event, so a new event has
// to be waited for by its position in the ring, not by the ring being non-empty.
async function progressBaseline(f) {
  const current = await peek(f);
  assert.equal(current.ok, true, current.error);
  return current.json.peek.recentProgress.length;
}

test("a peek is a bounded glance that never carries agent-controlled progress text", async (t) => {
  const f = await fixture(t);
  const followUp = f.send({ childId: f.childId, message: "hold follow-up" });
  await f.followUpEntered;
  const base = await progressBaseline(f);
  f.progress({ kind: "tool-call", title: AGENT_TEXT, status: "in_progress", observedAt: new Date().toISOString() });
  await waitForProgress(f, base + 1);

  const glanced = await peek(f, { sourceCallId: "peek-redaction" });
  assert.equal(glanced.ok, true, glanced.error);
  const payload = glanced.json.peek;
  assert.ok(payload.recentProgress.length >= 1, JSON.stringify(payload.recentProgress));
  for (const entry of payload.recentProgress) {
    assert.equal(Object.hasOwn(entry, "title"), false, "a peek must not expose a progress title");
    assert.equal(Object.hasOwn(entry, "content"), false, "a peek must not expose provider content");
    assert.equal(Object.hasOwn(entry, "rawInput"), false, "a peek must not expose tool arguments");
  }
  assert.doesNotMatch(JSON.stringify(glanced.json), new RegExp(AGENT_TEXT));
  assert.doesNotMatch(JSON.stringify(glanced.json), new RegExp(AGENT_REPLY));
  assert.equal(payload.output.preview, undefined, "a peek must not expose output text");
  assert.equal(payload.output.originVerified, false);
  assert.equal(payload.complete, false, "a peek is never a completion claim");
  assert.equal(payload.isComplete, false);
  assert.equal(payload.canObserve, true, "an in-flight child can still be observed");
  f.releaseFollowUp();
  await followUp;
});

test("a peek reports truncation against every event seen, not only the retained ring", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const followUp = f.send({ childId: f.childId, message: "hold follow-up" });
  await f.followUpEntered;
  // The host persists progress on a debounce, so the clock is mocked to drive
  // twenty-one retained events deterministically instead of waiting on wall time.
  try { t.mock.timers.enable({ apis: ["setTimeout"] }); } catch { t.mock.timers.enable(["setTimeout"]); }
  try {
    // The revision of the newest retained event counts every progress event
    // the host has seen for this child, including the ones the ring dropped.
    const baseline = await peek(f, { sourceCallId: "peek-baseline" });
    assert.equal(baseline.ok, true, baseline.error);
    let revision = baseline.json.peek.recentProgress.at(-1)?.revision ?? 0;
    for (let index = 0; index < 21; index += 1) {
      f.progress({ kind: "tool-call", title: `${AGENT_TEXT}_${index}`, status: "in_progress",
        observedAt: new Date().toISOString() });
      let settled = false;
      for (let attempt = 0; attempt < 50 && !settled; attempt += 1) {
        t.mock.timers.tick(600);
        await new Promise((resolve) => setImmediate(resolve));
        const current = await peek(f, { sourceCallId: `settle-${index}-${attempt}` });
        assert.equal(current.ok, true, current.error);
        const newest = current.json.peek.recentProgress.at(-1);
        if (newest && newest.revision > revision) { revision = newest.revision; settled = true; }
      }
      assert.equal(settled, true, `progress event ${index} was never retained`);
    }
    assert.ok(revision > 20, `expected more than twenty progress events, saw ${revision}`);
    const full = await peek(f, { sourceCallId: "peek-full", limitEvents: 20 });
    assert.equal(full.ok, true, full.error);
    assert.equal(full.json.peek.recentProgress.length, 20, "the retained ring is bounded at twenty");
    assert.equal(full.json.peek.progressTruncated, true,
      "events beyond the ring must report truncation even though the ring holds twenty");
    const narrow = await peek(f, { sourceCallId: "peek-narrow", limitEvents: 5 });
    assert.equal(narrow.ok, true, narrow.error);
    assert.equal(narrow.json.peek.recentProgress.length, 5);
    assert.equal(narrow.json.peek.progressTruncated, true);
    assert.doesNotMatch(JSON.stringify(full.json), new RegExp(AGENT_TEXT));
  } finally {
    t.mock.timers.reset();
    f.releaseFollowUp();
    await followUp;
  }
});

test("a burst is retained before the debounced store write and reports the ring truncation", async (t) => {
  const f = await fixture(t);
  const followUp = f.send({ childId: f.childId, message: "hold follow-up" });
  await f.followUpEntered;
  for (let index = 0; index < 21; index += 1) {
    f.progress({ kind: "tool-call", toolCallEvent: "tool_call", toolCallId: `burst-${index}`,
      toolClass: "search", title: AGENT_TEXT, status: "in_progress" });
  }
  const result = await peek(f, { limitEvents: 20 });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.peek.recentProgress.length, 20);
  assert.equal(result.json.peek.progressTruncated, true);
  assert.ok(result.json.peek.recentProgress.every((event) => event.toolClass === "search"));
  assert.doesNotMatch(JSON.stringify(result.json), new RegExp(AGENT_TEXT));
  f.releaseFollowUp();
  await followUp;
});

test("evicted child observation history is bounded and reported as incomplete", async (t) => {
  const f = await fixture(t, { observationChildLimit: 2 });
  assert.ok((await peek(f)).json.peek.recentProgress.length);
  assert.equal((await f.send({ message: "second child" })).ok, true);
  assert.equal((await f.send({ message: "third child" })).ok, true);
  const recentlyEvicted = await peek(f);
  assert.equal(recentlyEvicted.json.peek.progressHistoryAvailable, false);
  assert.equal(recentlyEvicted.json.peek.progressTruncated, true);
  assert.equal((await f.send({ message: "fourth child" })).ok, true);
  assert.equal((await f.send({ message: "fifth child" })).ok, true);
  // The first eviction's individual marker has also aged out of the bounded
  // marker set, so the host must conservatively report missing history.
  const evicted = await peek(f);
  assert.equal(evicted.ok, true, evicted.error);
  assert.equal(evicted.json.peek.progressHistoryAvailable, false);
  assert.equal(evicted.json.peek.progressHistoryMayBeIncomplete, true);
  f.progress({ kind: "tool-call", toolCallEvent: "tool_call_update", toolCallId: "tc-1", status: "completed" });
  const reobserved = await peek(f);
  assert.equal(reobserved.json.peek.progressHistoryAvailable, true);
  assert.equal(reobserved.json.peek.progressHistoryMayBeIncomplete, true);
  assert.equal(reobserved.json.peek.recentProgress.at(-1).promptMessageId, null);
  assert.equal(reobserved.json.peek.recentProgress.at(-1).toolClass, null);
});

test("successful and refused peeks do not repair a stored worktree", async (t) => {
  let ownedStore;
  const f = await fixture(t, { storeFactory: (options) => { ownedStore = createChildTaskStore(options); return ownedStore; } });
  const created = await ownedStore.create({ parentTaskId: "parent", agentKind: "test-agent",
    targetMode: "isolated-worktree", target: "/workspace", actor: "codex", text: "prior work" });
  await ownedStore.setWorktree({ childId: created.childId, sourcePath: "/repo-a", sourceBranch: "main",
    baseHead: "b".repeat(40), branch: `acp/child/${created.childId}`, path: "/worktrees/w1",
    lifecycleState: "active", cleanupEligible: false, proofKind: "owner-panel-selection" });
  const file = path.join(f.rootDir, "children", `${created.childId}.json`);
  const before = await fs.readFile(file);
  const successful = await peek(f, { childId: created.childId });
  assert.equal(successful.ok, true, successful.error);
  assert.equal(successful.json.peek.statusSource, "host-memory");
  assert.deepEqual(await fs.readFile(file), before, "a successful peek must not mark the worktree invalid");
  const refused = await peek(f, { childId: created.childId, limitEvents: 0 });
  assert.equal(refused.ok, false);
  assert.deepEqual(await fs.readFile(file), before, "failure accounting must not read and repair the child");
  assert.equal((await ownedStore.read({ childId: created.childId })).child.worktree.lifecycleState, "active");
});

test("an uncached child refuses a peek without loading or mutating its record", async (t) => {
  const f = await fixture(t);
  const otherStore = createChildTaskStore({ rootDir: f.rootDir });
  const created = await otherStore.create({ parentTaskId: "parent", agentKind: "test-agent",
    targetMode: "read-only", target: "/workspace", actor: "codex", text: "uncached work" });
  await otherStore.setStatus({ childId: created.childId, status: "running" });
  const file = path.join(f.rootDir, "children", `${created.childId}.json`);
  const before = await fs.readFile(file);
  const refused = await peek(f, { childId: created.childId });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "peek_snapshot_unavailable");
  assert.match(refused.error, /not cached.*read the exact child/i);
  assert.deepEqual(await fs.readFile(file), before);
  const repeated = await peek(f, { childId: created.childId });
  assert.equal(repeated.ok, false, "failure handling must not populate the cache through a normal read");
  assert.deepEqual(await fs.readFile(file), before);
  const loaded = await f.host.codexRead({ ...f.source, childId: created.childId, sourceCallId: "load-uncached-child" });
  assert.equal(loaded.ok, true, loaded.error);
  const warmed = await peek(f, { childId: created.childId });
  assert.equal(warmed.ok, true, warmed.error);
});

test("a peek does not reveal whether a foreign child is cached", async (t) => {
  let ownedStore;
  const f = await fixture(t, { storeFactory: (options) => { ownedStore = createChildTaskStore(options); return ownedStore; } });
  const foreign = await ownedStore.create({ parentTaskId: "other-parent", agentKind: "test-agent",
    targetMode: "read-only", target: "/workspace", actor: "codex", text: "foreign work" });
  const unselected = await ownedStore.create({ parentTaskId: "parent", agentKind: "other-agent",
    targetMode: "read-only", target: "/workspace", actor: "codex", text: "unselected work" });
  const otherStore = createChildTaskStore({ rootDir: f.rootDir });
  const cold = await otherStore.create({ parentTaskId: "parent", agentKind: "test-agent",
    targetMode: "read-only", target: "/workspace", actor: "codex", text: "uncached work" });
  const foreignResult = await peek(f, { childId: foreign.childId });
  const unselectedResult = await peek(f, { childId: unselected.childId });
  const coldResult = await peek(f, { childId: cold.childId });
  assert.equal(foreignResult.ok, false);
  assert.equal(unselectedResult.ok, false);
  assert.equal(coldResult.ok, false);
  for (const result of [foreignResult, unselectedResult]) {
    assert.equal(result.code, coldResult.code);
    assert.equal(result.error, coldResult.error);
  }
});

test("a peek refuses waiting, cursor reuse, out-of-range limits and another task's child", async (t) => {
  const f = await fixture(t);
  const followUp = f.send({ childId: f.childId, message: "hold follow-up" });
  await f.followUpEntered;
  for (const [name, params] of [
    ["wait_seconds", { waitSeconds: 30 }],
    ["until_ready", { untilReady: true }],
    ["cursor", { cursor: "acpobs1.unrelated" }],
    ["limit_events below range", { limitEvents: 0 }],
    ["limit_events above range", { limitEvents: 21 }],
  ]) {
    const refused = await peek(f, { sourceCallId: `peek-refuse-${name}`, ...params });
    assert.equal(refused.ok, false, `${name} must be refused`);
  }
  const foreign = await peek(f, { sourceCallId: "peek-foreign", conversationId: "other-task" });
  assert.equal(foreign.ok, false, "a peek must stay bound to its own task");
  f.releaseFollowUp();
  await followUp;
});

test("a peek and an observation report the bounded ACP tool class, never the tool's own text", async (t) => {
  const f = await fixture(t);
  const followUp = f.send({ childId: f.childId, message: "hold follow-up" });
  await f.followUpEntered;
  const base = await progressBaseline(f);
  f.progress({ kind: "tool-call", toolCallEvent: "tool_call", toolCallId: "class-test", toolClass: "execute", title: AGENT_TEXT, status: "in_progress",
    observedAt: new Date().toISOString() });
  await waitForProgress(f, base + 1);

  const glanced = await peek(f, { sourceCallId: "peek-class" });
  assert.equal(glanced.ok, true, glanced.error);
  const latest = glanced.json.peek.recentProgress.at(-1);
  assert.equal(latest.toolClass, "execute");
  assert.equal(latest.toolClassOrigin, "event");

  const observed = await f.host.codexRead({ ...f.source, sourceCallId: "observe-class", mode: "observe" });
  assert.equal(observed.ok, true, observed.error);
  assert.equal(observed.json.observation.progress.toolClass, "execute");
  assert.equal(observed.json.observation.progress.toolClassOrigin, "event");

  // An invalid class is dropped; only the same call's known class may carry.
  f.progress({ kind: "tool-call", toolCallEvent: "tool_call_update", toolCallId: "class-test", toolClass: "rm -rf /", title: AGENT_TEXT, status: "in_progress",
    observedAt: new Date().toISOString() });
  await waitForProgress(f, base + 2);
  const rejected = await peek(f, { sourceCallId: "peek-class-rejected" });
  const after = rejected.json.peek.recentProgress.at(-1);
  assert.equal(after.toolClass, "execute");
  assert.equal(after.toolClassOrigin, "carried");
  assert.doesNotMatch(JSON.stringify(rejected.json), /rm -rf/);
  assert.doesNotMatch(JSON.stringify(rejected.json), new RegExp(AGENT_TEXT));
  f.releaseFollowUp();
  await followUp;
});

test("a tool call is attributed to the prompt that created it, even when a later update arrives after a follow-up started", async (t) => {
  const f = await fixture(t);
  // The fixture's agent opened tool call tc-1 while the first prompt ran.
  await waitForProgress(f, 1);
  const created = (await peek(f, { sourceCallId: "peek-created" })).json.peek.recentProgress
    .find((entry) => entry.promptMessageId !== null);
  assert.ok(created, "a tool call created during a prompt must be attributed to it");
  assert.equal(created.toolClass, "read");
  assert.equal(created.originVerified, false, "peek history labels host prompt hints as unverified");
  const promptA = (await f.host.codexRead({ ...f.source, sourceCallId: "observe-a", mode: "observe" }))
    .json.observation.promptMessageId;
  assert.equal(created.promptMessageId, promptA);

  // A follow-up prompt starts and holds the child.
  const followUp = f.send({ childId: f.childId, message: "hold follow-up" });
  await f.followUpEntered;
  const promptB = (await f.host.codexRead({ ...f.source, sourceCallId: "observe-b", mode: "observe" }))
    .json.observation.promptMessageId;
  assert.notEqual(promptB, promptA, "the follow-up must be a different prompt");

  // A late update of the first prompt's tool call arrives while the follow-up runs.
  const base = await progressBaseline(f);
  f.progress({ kind: "tool-call", toolCallEvent: "tool_call_update", toolClass: "execute", toolCallId: "tc-1", title: AGENT_TEXT,
    status: "completed", observedAt: new Date().toISOString() });
  await waitForProgress(f, base + 1);
  const late = (await peek(f, { sourceCallId: "peek-late" })).json.peek.recentProgress.at(-1);
  assert.equal(late.promptMessageId, promptA,
    "a late update keeps the prompt that created the tool call, not the running one");
  assert.equal(late.toolClass, "execute");
  assert.equal(late.originVerified, false);
  const lateObserved = await f.host.codexRead({ ...f.source, sourceCallId: "observe-late-attribution", mode: "observe" });
  assert.equal(lateObserved.json.observation.progress.originVerified, false,
    "session-scoped ACP notifications do not verify prompt origin");
  assert.doesNotMatch(JSON.stringify(late), new RegExp(AGENT_TEXT));

  // An event with no tool call identity stays unattributed rather than guessed.
  f.progress({ kind: "status", title: AGENT_TEXT, status: "in_progress", observedAt: new Date().toISOString() });
  await waitForProgress(f, base + 2);
  const unattributed = (await peek(f, { sourceCallId: "peek-unattributed" })).json.peek.recentProgress.at(-1);
  assert.equal(unattributed.promptMessageId, null);
  const observed = await f.host.codexRead({ ...f.source, sourceCallId: "observe-unattributed", mode: "observe" });
  assert.equal(observed.json.observation.progress.originVerified, false);
  assert.equal(observed.json.observation.progress.scope, "session-unattributed");
  f.releaseFollowUp();
  await followUp;
});

test("overlapping tool calls carry the class of the matching call only", async (t) => {
  const f = await fixture(t);
  const followUp = f.send({ childId: f.childId, message: "hold follow-up" });
  await f.followUpEntered;
  const base = await progressBaseline(f);
  f.progress({ kind: "tool-call", toolCallEvent: "tool_call", toolCallId: "call-a", toolClass: "read", status: "in_progress" });
  await waitForProgress(f, base + 1);
  f.progress({ kind: "tool-call", toolCallEvent: "tool_call", toolCallId: "call-b", toolClass: "execute", status: "in_progress" });
  await waitForProgress(f, base + 2);
  f.progress({ kind: "tool-call", toolCallEvent: "tool_call_update", toolCallId: "call-a", status: "completed" });
  const glance = await waitForProgress(f, base + 3);
  assert.equal(glance.recentProgress.at(-1).toolClass, "read");
  assert.equal(glance.recentProgress.at(-1).toolClassOrigin, "carried");
  f.progress({ kind: "tool-call", status: "in_progress" });
  const anonymous = await waitForProgress(f, base + 4);
  assert.equal(anonymous.recentProgress.at(-1).toolClass, null, "an anonymous event cannot inherit another call's class");
  f.releaseFollowUp();
  await followUp;
});

test("unseen and evicted call updates remain unattributed to the active prompt", async (t) => {
  const f = await fixture(t);
  await waitForProgress(f, 1);
  const followUp = f.send({ childId: f.childId, message: "hold follow-up" });
  await f.followUpEntered;
  let base = await progressBaseline(f);
  f.progress({ kind: "tool-call", toolCallEvent: "tool_call_update", toolCallId: "unseen", toolClass: "execute", status: "in_progress" });
  let glance = await waitForProgress(f, base + 1);
  assert.equal(glance.recentProgress.at(-1).promptMessageId, null, "an update is not proof of creation");
  assert.equal(glance.recentProgress.at(-1).toolClass, "execute");
  base = await progressBaseline(f);
  f.progress({ kind: "tool-call", toolCallEvent: "tool_call_update", toolCallId: "unseen", status: "completed" });
  glance = await waitForProgress(f, base + 1);
  assert.equal(glance.recentProgress.at(-1).toolClass, "execute", "a known class can carry for the same unseen call");
  assert.equal(glance.recentProgress.at(-1).promptMessageId, null, "later updates do not invent an origin");
  base = await progressBaseline(f);
  for (let index = 0; index < 65; index += 1)
    f.progress({ kind: "tool-call", toolCallEvent: "tool_call", toolCallId: `fresh-${index}`, toolClass: "search", status: "in_progress" });
  f.progress({ kind: "tool-call", toolCallEvent: "tool_call_update", toolCallId: "tc-1", status: "completed" });
  glance = await waitForProgress(f, base + 1);
  const late = glance.recentProgress.at(-1);
  assert.equal(late.promptMessageId, null, "an evicted old call cannot be assigned to a later prompt");
  assert.equal(late.toolClass, null, "an evicted old call cannot inherit a different call's class");
  const observation = await f.host.codexRead({ ...f.source, sourceCallId: "observe-evicted", mode: "observe" });
  assert.equal(observation.json.observation.progress.scope, "session-unattributed");
  assert.equal(observation.json.observation.progress.originVerified, false);
  f.releaseFollowUp();
  await followUp;
});

test("an observation carries the newest output, and only what is new since its cursor", async (t) => {
  const f = await fixture(t);
  const followUp = f.send({ childId: f.childId, message: "hold follow-up" });
  await f.followUpEntered;
  await f.output("FIRST CHUNK", f.jobId());

  // A peek stays content-free: it reports output bytes, never output text.
  const peeked = await peek(f, { sourceCallId: "peek-delta" });
  assert.equal(peeked.ok, true, peeked.error);
  assert.equal(peeked.json.peek.output.delta, undefined, "a peek must not expose output text");
  assert.doesNotMatch(JSON.stringify(peeked.json), /FIRST CHUNK/,
    "a peek must not carry provider output");

  // An observation carries the bounded output produced so far.
  const before = await f.host.codexRead({ ...f.source, sourceCallId: "observe-delta-before", mode: "observe" });
  assert.equal(before.ok, true, before.error);
  assert.equal(before.json.observation.output.delta.text, "FIRST CHUNK");
  assert.equal(before.json.observation.output.delta.bytes, Buffer.byteLength("FIRST CHUNK"));
  assert.equal(before.json.observation.output.delta.truncated, false);
  const cursor = before.json.observation.cursor;

  // The next observation carries only the output produced since that cursor.
  await f.output("SECOND CHUNK", f.jobId());
  const after = await f.host.codexRead({ ...f.source, sourceCallId: "observe-delta-after", mode: "observe",
    cursor, waitSeconds: 5 });
  assert.equal(after.ok, true, after.error);
  assert.equal(after.json.observation.output.delta.text, "SECOND CHUNK");
  assert.doesNotMatch(JSON.stringify(after.json.observation.output.delta), /FIRST CHUNK/);
  assert.equal(after.json.observation.output.delta.ordinal,
    before.json.observation.output.delta.ordinal + 1,
    "the served ordinal advances with the fragments that were delivered");
  f.releaseFollowUp();
  await followUp;
});

test("a bounded output delta never carries more than the agreed budget", async (t) => {
  const f = await fixture(t);
  const followUp = f.send({ childId: f.childId, message: "hold follow-up" });
  await f.followUpEntered;
  const chunk = "x".repeat(1000);
  for (let index = 0; index < 12; index += 1) await f.output(chunk, f.jobId());
  const observed = await f.host.codexRead({ ...f.source, sourceCallId: "observe-delta-cap", mode: "observe" });
  assert.equal(observed.ok, true, observed.error);
  const delta = observed.json.observation.output.delta;
  assert.ok(delta.bytes <= 4 * 1024, `delta carried ${delta.bytes} bytes`);
  assert.equal(delta.truncated, true, "a cut delta must say so");
  f.releaseFollowUp();
  await followUp;
});

test("a new prompt starts a new output baseline instead of skipping its first fragments", async (t) => {
  const f = await fixture(t);
  const first = f.send({ childId: f.childId, message: "hold follow-up" });
  await f.followUpEntered;
  await f.output("FIRST CHUNK", f.jobId());
  const before = await f.host.codexRead({ ...f.source, sourceCallId: "observe-reset-before", mode: "observe" });
  assert.equal(before.ok, true, before.error);
  assert.equal(before.json.observation.output.delta.text, "FIRST CHUNK");
  const cursor = before.json.observation.cursor;
  f.releaseFollowUp();
  await first;

  // The next prompt runs on the same child with its own output ordinals. The
  // old cursor's ordinal belongs to the finished prompt, so it must not skip
  // the new prompt's first fragment.
  const arrived = f.waitForFollowUp();
  const second = f.send({ childId: f.childId, message: "hold follow-up" });
  await arrived;
  await f.output("SECOND PROMPT CHUNK", f.jobId());
  const after = await f.host.codexRead({ ...f.source, sourceCallId: "observe-reset-after", mode: "observe",
    cursor });
  assert.equal(after.ok, true, after.error);
  assert.equal(after.json.observation.output.delta.text, "SECOND PROMPT CHUNK");
  f.releaseFollowUp();
  await second;
});

test("the exposed tool classes are exactly the ACP ToolKind enum", () => {
  const schema = JSON.parse(readFileSync(
    path.join(import.meta.dirname, "..", "..", "scripts", "acp", "schema", "v1", "schema.json"), "utf8"));
  const protocol = schema.$defs.ToolKind.oneOf.map((entry) => entry.const).sort();
  assert.deepEqual([...ACP_TOOL_CLASSES].sort(), protocol,
    "the exposed tool classes must track the ACP ToolKind enum exactly");
});
