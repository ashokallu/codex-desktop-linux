import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store.mjs";
import { createChildTaskStore as createJournalStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { AcpControlCore } from '../../scripts/acp/core.mjs';
import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { ScriptedAgent } from '../../scripts/acp/lab/scripted-agent.mjs';

// Success receipts retain their owner account. Model-facing reads and failures
// use bounded structured projections: replies occur once, partial evidence
// stays labeled, and historical replies cannot become current approvals.

const modelOptions = [{ id: "test-model", label: "Test model",
  effortOptions: [{ id: "high", label: "High" }] }];
const config = { kind: "test-agent", modelId: "test-model", effortId: "high",
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
  runtimeRevision: "d".repeat(64) };

async function waitFor(predicate, message, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(message);
}

async function fixture({ journal = false } = {}) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-report-line-"));
  const replies = { next: [], prompts: [] };
  let sessions = 0;
  const host = createAcpChildTaskHost({ rootDir, storeFactory: journal ? createJournalStore : createChildTaskStore });
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test Agent",
    admission: { admittedBy: "report test", roleId: "test-readonly", evidence: "fake" },
    readOnlyRole: { admittedBy: "report test", roleId: "test-readonly", evidence: "fake" },
    readinessCheck: async () => ({ eligible: true, status: "ready",
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => {
      if (replies.onResolve) await replies.onResolve();
      return { target: "/workspace" };
    },
    createSession: async (options) => { if (replies.onCreate) await replies.onCreate(options); sessions += 1; return { sessionId: `session-${sessions}`,
      connectionId: `connection-${sessions}`, jobId: `job-${sessions}-0`, provider: "test-agent", model: "test-model" }; },
    resumeSession: async ({ sessionId }) => { sessions += 1; return { sessionId,
      connectionId: `connection-${sessions}`, jobId: `job-${sessions}-0`, provider: "test-agent", model: "test-model" }; },
    sendMessage: async ({ text } = {}) => {
      replies.prompts.push(text);
      if (replies.onSend) await replies.onSend();
      const messages = replies.next.splice(0);
      if (replies.fail) {
        // The agent answered and then its turn ended incomplete, the way
        // Codex CLI does when it is out of quota.
        replies.fail = false;
        return { messages, turnComplete: false, sessionClosed: true, cleanupComplete: true,
          terminalSummary: { outcome: "FAILED", completeness: "INCOMPLETE", reason: "REMOTE_ERROR" } };
      }
      return { messages, turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: `job-${sessions}-next` };
    },
    cancel: async (request) => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const threadId = "parent-thread";
  const selection = { conversationId: threadId, agentKinds: ["test-agent"], agentConfigs: [config] };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await host.grantCommit({ ...selection, threadId, turnId: "turn-1", intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  let calls = 0;
  const source = (extra = {}) => ({ conversationId: threadId, sourceThreadId: threadId, sourceTurnId: "turn-1",
    sourceHostId: "local", sourceCallId: `call-${++calls}`, ...extra });
  const send = (extra = {}) => host.codexSend(source({ agentKind: "test-agent", message: "Reply with the marker",
    label: "Acceptance probe", targetMode: "read-only", acknowledgedDirectBranch: false, actor: "codex", ...extra }));
  return { host, rootDir, replies, source, send, threadId };
}

test('startup status is immediate and scoped before and after child creation', async () => {
  const { host, rootDir, replies, source, send } = await fixture();
  let releaseResolve, enteredResolve, releaseCreate, enteredCreate, releasePrompt, enteredPrompt;
  const resolving = new Promise(resolve => { enteredResolve = resolve; });
  const resolveGate = new Promise(resolve => { releaseResolve = resolve; });
  const creating = new Promise(resolve => { enteredCreate = resolve; });
  const createGate = new Promise(resolve => { releaseCreate = resolve; });
  const prompting = new Promise(resolve => { enteredPrompt = resolve; });
  const promptGate = new Promise(resolve => { releasePrompt = resolve; });
  replies.onResolve = async () => { enteredResolve(); await resolveGate; };
  replies.onCreate = async options => {
    options.onStartupPhase('runtime-verification-begin');
    enteredCreate(); await createGate;
  };
  replies.onSend = async () => { enteredPrompt(); await promptGate; };
  let pending;
  try {
    const preparation = await host.prepareGrant({ conversationId: 'parent-thread',
      agentKinds: ['test-agent'], agentConfigs: [config] });
    assert.equal(preparation.ok, true, preparation.error);
    pending = send({ message: 'private prompt for startup test' });
    await new Promise(resolve => setImmediate(resolve));
    const grantWait = await host.codexStartupStatus(source());
    assert.equal(grantWait.json.requests[0]?.phase, 'grant-check',
      'the status remains available while the send waits for a pending grant');
    assert.equal(host.abortGrant({ intentId: preparation.json.intentId }).ok, true);
    await resolving;
    const start = Date.now();
    const before = await host.codexStartupStatus(source());
    assert.equal(before.ok, true);
    assert.ok(Date.now() - start < 500, 'status must not wait on startup or the journal');
    assert.equal(before.json.requests.length, 1);
    assert.equal(before.json.requests[0].phase, 'host-admission');
    assert.equal(before.json.requests[0].childId, null);
    assert.match(before.json.requests[0].attemptId, /^at_[a-f0-9]{32}$/);
    assert.equal(before.json.requests[0].agentKind, 'test-agent');
    assert.equal(before.json.requests[0].providerAcceptance, 'unknown');
    assert.doesNotMatch(JSON.stringify(before), /private prompt for startup test/);
    const other = await host.codexStartupStatus(source({ sourceTurnId: 'other-turn' }));
    assert.deepEqual(other.json.requests, [], 'another turn cannot see the pending call');
    assert.equal((await host.codexStartupStatus(source({ sourceHostId: 'remote' }))).ok, false);
    releaseResolve();
    await creating;
    const verifying = await host.codexStartupStatus(source());
    assert.equal(verifying.json.requests[0].phase, 'runtime-verification');
    assert.ok(verifying.json.requests[0].childId);
    assert.equal(verifying.json.requests[0].providerAcceptance, 'not-applicable');
    assert.ok(Number.isSafeInteger(verifying.json.requests[0].hostCpuMs));
    const listed = await host.list({ conversationId: 'parent-thread', sessionState: 'all' });
    const pendingChild = listed.json.children.find(child => child.childId === verifying.json.requests[0].childId);
    assert.equal(pendingChild.phase, 'runtime-verification');
    assert.equal(pendingChild.providerAcceptance, 'not-applicable');
    assert.ok(Number.isSafeInteger(verifying.json.requests[0].hostEventLoopActiveMs));
    releaseCreate();
    await prompting;
    const during = await host.codexStartupStatus(source());
    assert.equal(during.json.requests.length, 1);
    assert.ok(during.json.requests[0].childId, 'child identity is available once created');
    assert.notEqual(during.json.requests[0].phase, 'grant-check');
    releasePrompt();
    assert.equal((await pending).ok, true);
    assert.deepEqual((await host.codexStartupStatus(source())).json.requests, []);
    const timings = (await fs.readFile(path.join(rootDir, 'route-timings.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    const attempt = timings.filter(row => row.attemptId === before.json.requests[0].attemptId);
    for (const stage of ['attempt-grant-check', 'attempt-routing', 'attempt-host-admission',
      'attempt-child-bound', 'attempt-after-child', 'attempt-finished'])
      assert.ok(attempt.some(row => row.stage === stage), stage);
    assert.equal(attempt.find(row => row.stage === 'attempt-child-bound').childRef,
      createHash('sha256').update(verifying.json.requests[0].childId).digest('hex'));
    assert.ok(attempt.some(row => row.stage === 'adapter-phase' && row.adapterPhase === 'runtime-verification'));
    assert.doesNotMatch(JSON.stringify(attempt), /private prompt for startup test/);
  } finally {
    releaseResolve(); releaseCreate(); releasePrompt();
    if (pending) await pending.catch(() => {});
    await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test("a prompt-free resume reports reopening and retains the failed-turn label", async () => {
  const { host, rootDir, replies, source, send, threadId } = await fixture({ journal: true });
  try {
    replies.fail = true;
    replies.next.push({ messageId: "partial-reply", actor: "agent", text: "unfinished work" });
    const failed = await send();
    assert.equal(failed.ok, false);
    const id = failed.childId;
    const promptsBefore = replies.prompts.length;
    const selection = { conversationId: threadId, agentKinds: ["test-agent"], agentConfigs: [config] };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true);
    const granted = await host.grantCommit({ ...selection, threadId, turnId: "turn-2", intentId: prepared.json.intentId });
    assert.equal(granted.ok, true);
    const nextTurn = extra => source({ ...extra, sourceTurnId: "turn-2" });
    const check = await host.codexCheckFailedTurns(nextTurn({ statuses: ["open"], turnScope: "current" }));
    assert.equal(check.ok, true);
    assert.equal(check.json.turnScope, "all");
    assert.equal(check.json.failedTurnCount, 1);
    assert.deepEqual(check.json.children.map(child => [child.childId, child.turnStatus]), [[id, "failed"]]);
    assert.equal(replies.prompts.length, promptsBefore);
    const reopened = await host.codexSend(nextTurn({ resumeChildId: id, agentKind: "test-agent",
      message: "", targetMode: "read-only", actor: "codex" }));
    assert.equal(reopened.ok, true, reopened.error);
    assert.equal(reopened.json.promptFree, true);
    assert.match(reopened.json.report, /reopened .*no message was sent/);
    assert.equal(reopened.json.display.title, "Test Agent's session reopened");
    assert.equal(replies.prompts.length, promptsBefore);
    const read = await host.codexRead(nextTurn({ childId: id }));
    assert.equal(read.ok, true, read.error);
    assert.equal(read.json.display.title, "Test Agent: failed turn, session open");
    assert.match(read.json.report, /reply incomplete/);
  } finally { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); }
});

test("a one-click prompt-free resume needs only the saved child id", async () => {
  const { host, rootDir, replies, source, send } = await fixture({ journal: true });
  try {
    replies.fail = true;
    replies.next.push({ messageId: "partial-reply", actor: "agent", text: "unfinished work" });
    const failed = await send();
    assert.equal(failed.ok, false);
    const id = failed.childId;
    const promptsBefore = replies.prompts.length;
    // One click: the caller supplies no agent, model, effort, target, access,
    // settings or scope. The host reopens the saved session from its own
    // binding where the current grant permits it.
    const reopened = await host.codexSend(source({ resumeChildId: id, message: "", actor: "codex" }));
    assert.equal(reopened.ok, true, reopened.error);
    assert.equal(reopened.json.childId, id);
    assert.equal(reopened.json.resumed, true);
    assert.equal(reopened.json.promptFree, true);
    assert.equal(replies.prompts.length, promptsBefore, "resume does not replay a prompt");
    // The saved history stays authoritative: the failed turn and its partial
    // reply are still the recorded turn.
    const read = await host.codexRead(source({ childId: id }));
    assert.equal(read.ok, true, read.error);
    assert.equal(read.json.display.title, "Test Agent: failed turn, session open");
    assert.match(read.json.report, /reply incomplete/);
  } finally { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); }
});

test("a resume still refuses an agent the current grant does not permit", async () => {
  const { host, rootDir, replies, source, send } = await fixture({ journal: true });
  try {
    replies.fail = true;
    const failed = await send();
    assert.equal(failed.ok, false);
    const id = failed.childId;
    // Rebuild this turn's grant without the saved session's agent. The saved
    // binding alone is not a grant, so the host must refuse before contact.
    const selection = { conversationId: "parent-thread", agentKinds: [], agentConfigs: [] };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await host.grantCommit({ ...selection, threadId: "parent-thread", turnId: "turn-2",
      intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
    const target = source({ sourceTurnId: "turn-2", resumeChildId: id, message: "", actor: "codex" });
    const reopened = await host.codexSend(target);
    assert.equal(reopened.ok, false);
    assert.match(reopened.error ?? "", /not selected|not recorded|grant|agent/i);
  } finally { await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true }); }
});

test("the shared protocol exposes a blocked initialize through startup status", async () => {
  const { host, rootDir, replies, source, send } = await fixture();
  const pair = createInMemoryTransportPair();
  let initializeFrame, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const agent = new ScriptedAgent(pair.agent, { handlers: { initialize(frame) { initializeFrame = frame; entered(); } } });
  const core = new AcpControlCore({ transport: pair.client,
    clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: timer => clearTimeout(timer) },
    connectionId: 'profile-fixture', coreInstanceId: 'profile-fixture' });
  replies.onCreate = async () => { await core.initialize(); };
  let pending;
  try {
    pending = send();
    await waiting;
    const observed = await host.codexStartupStatus(source());
    assert.equal(observed.json.requests[0].phase, 'protocol-initialize');
    assert.ok(observed.json.requests[0].phaseElapsedMs >= 0);
    assert.ok(Number.isSafeInteger(observed.json.requests[0].hostCpuMs));
    agent.sendResult(initializeFrame.id, { protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: {} }, agentInfo: { name: 'fixture', version: '1' } });
    assert.equal((await pending).ok, true);
    const lines = (await fs.readFile(path.join(rootDir, 'startup-timings.jsonl'), 'utf8')).trim().split('\n');
    assert.ok(lines.some(line => JSON.parse(line).phase === 'acp-initialize-begin'));
    const timings = (await fs.readFile(path.join(rootDir, 'route-timings.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(timings.some(row => row.stage === 'adapter-phase' && row.adapterPhase === 'pre-protocol'));
    assert.ok(timings.some(row => row.stage === 'adapter-phase' && row.adapterPhase === 'protocol-initialize'));
    core.shutdown();
  } finally {
    if (initializeFrame && core.state === 'NEGOTIATING') agent.sendResult(initializeFrame.id,
      { protocolVersion: 1, agentCapabilities: { sessionCapabilities: {} } });
    if (pending) await pending.catch(() => {});
    if (core.state === 'READY') core.shutdown();
    await host.shutdown(); await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test("the grant account names every agent with its model and effort, states independent concurrency, and comes first", async () => {
  const { host, rootDir, source } = await fixture();
  try {
    const granted = await host.codexGrant(source());
    assert.equal(granted.ok, true, granted.error);
    assert.equal(Object.keys(granted.json)[0], "report", "the report is the first thing the model reads");
    assert.equal(granted.json.report,
      "This turn's ACP council: Test Agent (test-agent) on test-model at high effort. " +
      "Independent child sessions can run concurrently; an explicit owner request may override these scheduling preferences. " +
      "Follow-ups to a busy child are queued in order or steered when supported.");
    assert.deepEqual(granted.json.display, { title: "ACP council for this turn: one agent", body: null, agent: null });
    assert.doesNotMatch(granted.json.report, /Report to the owner|quoting|say in your reply/i,
      "the account is a statement of fact, not an instruction");
    assert.deepEqual(granted.json.agents.map((agent) => agent.kind), ["test-agent"], "the rest of the result is unchanged");
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test("an explicitly cleared council has a neutral account instead of a refusal", async () => {
  const { host, rootDir, source, threadId, send } = await fixture();
  try {
    const empty = { conversationId: threadId, agentKinds: [], agentConfigs: [] };
    const prepared = await host.prepareGrant(empty);
    assert.equal(prepared.ok, true);
    assert.equal((await host.grantCommit({ ...empty, threadId, turnId: "turn-1",
      intentId: prepared.json.intentId })).ok, true);
    const granted = await host.codexGrant(source());
    assert.equal(granted.ok, true);
    assert.equal(granted.error, undefined);
    assert.equal(Object.keys(granted.json)[0], "report");
    assert.equal(granted.json.report, "No council selected for this turn.");
    assert.deepEqual(granted.json.display,
      { title: "No council selected for this turn", body: null, agent: null });
    assert.deepEqual(granted.json.agents, []);
    assert.equal(granted.json.councilWorkflow.selection, "none");
    assert.equal(granted.json.councilWorkflow.state, "not-selected");
    assert.equal(granted.json.councilWorkflow.held, false);
    assert.equal(granted.json.councilWorkflow.executionMode, "main-executor");
    assert.equal(granted.json.councilWorkflow.mainMayExecute, true);
    assert.equal((await send()).ok, false, "a successful empty query grants no provider access");
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test("every ACP operation explains an empty or unrecorded council without a generic host refusal", async () => {
  const { host, rootDir, source, threadId } = await fixture();
  try {
    const empty = { conversationId: threadId, agentKinds: [], agentConfigs: [] };
    const prepared = await host.prepareGrant(empty);
    assert.equal((await host.grantCommit({ ...empty, threadId, turnId: "turn-1",
      intentId: prepared.json.intentId })).ok, true);
    const operations = [
      (params) => host.codexSend({ ...params, agentKind: "test-agent", message: "Inspect", targetMode: "read-only" }),
      (params) => host.codexList(params),
      (params) => host.codexRead({ ...params, childId: "ct-unread" }),
      (params) => host.codexRead({ ...params, childId: "ct-unread", mode: "observe" }),
      (params) => host.codexCancel({ ...params, childId: "ct-unread" }),
    ];
    for (const [turn, code] of [
      ["turn-1", "council_empty"],
      ["unrecorded-turn", "council_not_recorded"],
    ]) {
      const calls = code === "council_not_recorded"
        ? [...operations, (params) => host.codexGrant(params)] : operations;
      for (const call of calls) {
        const result = await call(source({ sourceTurnId: turn }));
        assert.equal(result.ok, false, "unavailable operations must not become successes");
        assert.equal(result.code, code);
        assert.equal(result.projection, "compact-failure");
        assert.equal(result.error, code === "council_empty"
          ? "No council selected for this turn. ACP agents are disabled."
          : "No council selection was recorded for this turn. Select a council and send a message to use ACP agents.");
        assert.equal(result.display.body, null);
        assert.equal(result.errorTextComplete, true);
        assert.match(result.nextAction, /current turn grant/);
        assert.doesNotMatch(result.error, /host refused|selection was lost/i);
      }
    }
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test("a settled send identifies the agent and directs the reader to the result", async () => {
  const { host, rootDir, replies, source, send } = await fixture();
  try {
    replies.next.push({ messageId: "reply-1", actor: "agent", text: "ACP_ACCEPTANCE_OK from Test Agent" });
    const sent = await send();
    assert.equal(sent.ok, true, sent.error);
    assert.equal(Object.keys(sent.json)[0], "report");
    const id = sent.json.childId;
    assert.equal(sent.json.report,
      `Test Agent (test-agent) completed the request for ACP child ${id} ("Acceptance probe"); read the child for its result; status running.`);
    assert.deepEqual(sent.json.display, { title: "Request completed for Test Agent", body: null, agent: "Test Agent" });

    const read = await host.codexRead(source({ childId: id }));
    assert.equal(read.ok, true, read.error);
    const followUp = await host.codexSend(source({ childId: id, message: "Second round", targetMode: "read-only",
      acknowledgedDirectBranch: false, actor: "codex" }));
    assert.equal(followUp.ok, true, followUp.error);
    assert.match(followUp.json.report, /completed the request.*read the child for its result/);
    assert.equal(followUp.json.display.title, "Request completed for Test Agent");
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test("a compact read includes the latest reply once, and never presents stale or missing replies as the answer", async () => {
  const { host, rootDir, replies, source, send } = await fixture();
  try {
    // No reply at all yet.
    const opened = await send({ message: "First question", label: "Silence" });
    assert.equal(opened.ok, true, opened.error);
    const silentId = opened.json.childId;
    const silent = await host.codexRead(source({ childId: silentId }));
    assert.equal(silent.ok, true, silent.error);
    assert.equal(Object.keys(silent.json)[0], "report");
    assert.equal(silent.json.child.response.state, "none");
    assert.equal(silent.json.child.response.complete, false);
    assert.equal(silent.json.child.response.messages, 0);
    assert.equal(silent.json.child.messages.filter(message => message.actor === "agent").length, 0);
    assert.deepEqual(silent.json.display, { title: "Test Agent has not replied yet", body: null, agent: "Test Agent" });
    // The silent child holds this turn's exchange until it is closed.
    const closed = await host.codexCancel(source({ childId: silentId }));
    assert.equal(closed.ok, true, closed.error);

    // A compact read retains a small multi-line reply once, without repeating
    // a report quote or a display preview.
    replies.next.push({ messageId: "reply-1", actor: "agent",
      text: "  ACP_ACCEPTANCE_OK\n\n  I am   Test Agent.  " + "x".repeat(2000) });
    const answered = await send({ message: "Answer now" });
    assert.equal(answered.ok, true, answered.error);
    const id = answered.json.childId;
    const read = await host.codexRead(source({ childId: id }));
    assert.equal(read.ok, true, read.error);
    assert.equal(read.json.child.response.state, "answered");
    assert.equal(read.json.child.response.complete, true);
    assert.equal(read.json.child.response.messages, 1);
    const reply = read.json.child.messages.find(message => message.actor === "agent");
    assert.equal(reply.text, "  ACP_ACCEPTANCE_OK\n\n  I am   Test Agent.  " + "x".repeat(2000));
    assert.equal(read.json.display.title, "Test Agent replied");
    assert.equal(read.json.display.body, null, "compact projection includes text once");
    assert.doesNotMatch(read.json.report, /ACP_ACCEPTANCE_OK/);

    // A newer message with no answer yet: the old reply is labelled previous.
    const pending = await host.codexSend(source({ childId: id, message: "Third question", targetMode: "read-only",
      acknowledgedDirectBranch: false, actor: "codex" }));
    assert.equal(pending.ok, true, pending.error);
    const stale = await host.codexRead(source({ childId: id }));
    assert.equal(stale.json.child.response.state, "previous");
    assert.equal(stale.json.child.response.complete, false);
    assert.equal(stale.json.child.response.messages, 0);
    assert.equal(stale.json.child.messages.filter(message => message.actor === "agent").length, 0);
    assert.equal(stale.json.display.title, "Test Agent has not answered the latest message yet");
    assert.equal(stale.json.display.body, null);
    const durable = await host.read({ conversationId: "parent-thread", childId: id });
    assert.equal(durable.ok, true, durable.error);
    assert.equal(durable.json.child.messages.find(message => message.messageId === "reply-1").text, reply.text,
      "the full historical reply remains available to the owner");

    const listed = await host.codexList(source({ sessionState: "all", view: "full" }));
    assert.equal(listed.ok, true, listed.error);
    const ordered = [id, silentId].sort((left, right) => left.localeCompare(right));
    const status = new Map([[id, "running"], [silentId, "cancelled"]]);
    const rows = ordered.map((childId) => `Test Agent (test-agent) ${childId} (${status.get(childId)})`);
    assert.equal(listed.json.report, `2 of 2 matching ACP child session(s) in this task: ${rows.join("; ")}.`);
    assert.deepEqual(listed.json.display, { title: "2 of 2 ACP child sessions in this task",
      body: rows.join("\n"), agent: null });
    const open = await host.codexList(source());
    assert.deepEqual(open.json.children.map((child) => child.childId), [id]);
    assert.equal(open.json.view, "compact");
    assert.equal(open.json.children[0].continuity, undefined, "default list omits role history");
    const closedPage = await host.codexList(source({ sessionState: "closed", turnScope: "current", limit: 1 }));
    assert.deepEqual(closedPage.json.children.map((child) => child.childId), [silentId]);
    assert.equal(closedPage.json.nextOffset, null);
    const firstPage = await host.codexList(source({ sessionState: "all", limit: 1 }));
    assert.equal(firstPage.json.children.length, 1);
    assert.equal(firstPage.json.totalMatching, 2);
    assert.equal(firstPage.json.nextOffset, 1);
    const secondPage = await host.codexList(source({ sessionState: "all", limit: 1, offset: 1 }));
    assert.equal(secondPage.json.children.length, 1);
    assert.equal(secondPage.json.nextOffset, null);
    assert.notEqual(firstPage.json.children[0].childId, secondPage.json.children[0].childId);
    const pastEnd = await host.codexList(source({ sessionState: "all", offset: 2 }));
    assert.equal(pastEnd.json.totalMatching, 2);
    assert.match(pastEnd.json.report, /at offset 2; 2 match all \/ all/);
    assert.equal((await host.codexList(source({ sessionState: "invalid" }))).ok, false);
    assert.equal((await host.codexList(source({ view: "full", limit: 11 }))).ok, false);

    const cancelled = await host.codexCancel(source({ childId: id }));
    assert.equal(cancelled.ok, true, cancelled.error);
    assert.equal(cancelled.json.report, `ACP child ${id} (Test Agent (test-agent)) was cancelled; status cancelled.`);
    assert.equal(cancelled.json.display.title, "Cancelled Test Agent's session");
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test("current-turn listing excludes an older turn while all-turn listing retains it", async () => {
  const { host, rootDir, source, send, threadId } = await fixture();
  try {
    const old = await send({ label: "Older turn" });
    assert.equal(old.ok, true, old.error);
    const selection = { conversationId: threadId, agentKinds: ["test-agent"], agentConfigs: [config] };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await host.grantCommit({ ...selection, threadId, turnId: "turn-2",
      intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
    const currentSource = extra => source({ sourceTurnId: "turn-2", ...extra });
    const fresh = await host.codexSend(currentSource({ agentKind: "test-agent", message: "New turn",
      label: "Current turn", targetMode: "read-only", acknowledgedDirectBranch: false, actor: "codex" }));
    assert.equal(fresh.ok, true, fresh.error);
    const current = await host.codexList(currentSource({ turnScope: "current" }));
    assert.deepEqual(current.json.children.map(child => child.childId), [fresh.json.childId]);
    const all = await host.codexList(currentSource({ turnScope: "all" }));
    assert.equal(all.json.totalMatching, 2);
    assert.deepEqual(new Set(all.json.children.map(child => child.childId)),
      new Set([old.json.childId, fresh.json.childId]));

    const panelRequest = { conversationId: threadId, agentKind: "test-agent", agentConfig: config,
      targetMode: "read-only", acknowledgedDirectBranch: false,
      label: "Manual panel child", message: "Owner panel probe" };
    const ownerGrant = await host.commitOwnerDirectSend(panelRequest);
    assert.equal(ownerGrant.ok, true, ownerGrant.error);
    const panel = await host.send({ ...panelRequest, ownerDirectToken: ownerGrant.json.ownerDirectToken });
    assert.equal(panel.ok, true, panel.error);
    const beforeFollowUp = await host.codexList(currentSource({ turnScope: "current" }));
    assert.deepEqual(beforeFollowUp.json.children.map(child => child.childId), [fresh.json.childId]);
    const allWithPanel = await host.codexList(currentSource({ turnScope: "all", sessionState: "all" }));
    const panelRow = allWithPanel.json.children.find(child => child.childId === panel.json.childId);
    assert.equal(panelRow.originTurnId, null, "panel creation has no Codex turn binding");
    const followed = await host.codexSend(currentSource({ childId: panel.json.childId,
      message: "Codex follow-up", targetMode: "read-only",
      acknowledgedDirectBranch: false, actor: "codex" }));
    assert.equal(followed.ok, true, followed.error);
    const afterFollowUp = await host.codexList(currentSource({ turnScope: "current" }));
    assert.deepEqual(new Set(afterFollowUp.json.children.map(child => child.childId)),
      new Set([fresh.json.childId, panel.json.childId]));
    const panelAfter = await host.codexList(currentSource({ turnScope: "all", sessionState: "all" }));
    assert.equal(panelAfter.json.children.find(child => child.childId === panel.json.childId).originTurnId, null,
      "the immutable creation field survives a Codex follow-up");
    assert.equal((await host.codexRead(currentSource({ childId: panel.json.childId }))).ok, true);
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test("the orchestrator can read same-chat session statistics after switching agents", async () => {
  const { host, rootDir, replies, source, send, threadId } = await fixture();
  try {
    replies.next.push({ messageId: "usage-reply", actor: "agent", text: "Previous session result" });
    const old = await send();
    assert.equal(old.ok, true, old.error);
    const observedAt = new Date().toISOString();
    const store = createChildTaskStore({ rootDir });
    await store.setStatus({ childId: old.json.childId, status: "running",
      usageUsd: 0.0123, usageSource: "estimated", usageObservedAt: observedAt,
      usageTokens: { inputTokens: 101, outputTokens: 12, source: "agent-artifact", observedAt },
      usageSpeed: { meanTokensPerSecond: 9, medianTokensPerSecond: 9, requestCount: 1,
        source: "agent-artifact", observedAt } });

    const otherConfig = { ...config, kind: "other-agent" };
    let deliveredPrompt = null;
    host.registerAgentAdapter({ kind: "other-agent", label: "Other agent",
      readOnlyRole: { roleId: "other-readonly" },
      readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
        expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true,
        confinementVerified: true, runtimeRevision: config.runtimeRevision, modelOptions,
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
      discoverModelOptions: async () => ({ refreshed: false }),
      resolveTarget: async () => ({ target: "/workspace" }),
      createSession: async () => ({ sessionId: "other-session", jobId: "other-job",
        connectionId: "other-connection", provider: "other-agent", model: "test-model" }),
      sendMessage: async ({ text }) => {
        deliveredPrompt = text;
        return { messages: [{ messageId: "other-reply", actor: "agent", text: "received" }],
          turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: "other-next" };
      },
      cancel: async () => ({ cancelled: false }), shutdown: async () => ({ confirmedEmpty: true }) });
    const selected = { conversationId: threadId, agentKinds: ["other-agent"], agentConfigs: [otherConfig] };
    const prepared = await host.prepareGrant(selected);
    assert.equal(prepared.ok, true, prepared.error);
    assert.equal((await host.grantCommit({ ...selected, threadId, turnId: "turn-2",
      intentId: prepared.json.intentId })).ok, true);
    const current = extra => source({ sourceTurnId: "turn-2", ...extra });

    const list = await host.codexList(current({ sessionState: "all", turnScope: "all", view: "full" }));
    assert.equal(list.ok, true, list.error);
    const row = list.json.children.find(child => child.childId === old.json.childId);
    assert.equal(row?.usageTokens?.inputTokens, 101);
    assert.equal(row?.usageSpeed?.meanTokensPerSecond, 9);
    assert.equal(row?.usageUsd, 0.0123);
    const read = await host.codexRead(current({ childId: old.json.childId }));
    assert.equal(read.ok, true, read.error);
    assert.equal(read.json.child.usageTokens.outputTokens, 12);
    assert.equal(read.json.child.usageSource, "estimated");
    assert.equal((await host.codexSend(current({ childId: old.json.childId, message: "Not selected",
      targetMode: "read-only", actor: "codex" }))).ok, false, "reading never grants dispatch");
    const handoff = JSON.stringify({ input: row.usageTokens.inputTokens, output: row.usageTokens.outputTokens,
      speed: row.usageSpeed.meanTokensPerSecond, cost: row.usageUsd, costSource: row.usageSource });
    const sent = await host.codexSend(current({ agentKind: "other-agent", message: handoff,
      targetMode: "read-only", actor: "codex" }));
    assert.equal(sent.ok, true, sent.error);
    assert.equal(deliveredPrompt, handoff, "the selected agent receives the sanitized metadata");

    const foreignSelection = { ...selected, conversationId: "another-chat" };
    const foreignPrepared = await host.prepareGrant(foreignSelection);
    assert.equal(foreignPrepared.ok, true, foreignPrepared.error);
    assert.equal((await host.grantCommit({ ...foreignSelection, threadId: "another-chat", turnId: "foreign-turn",
      intentId: foreignPrepared.json.intentId })).ok, true);
    const foreign = await host.codexRead({ conversationId: "another-chat", sourceThreadId: "another-chat",
      sourceTurnId: "foreign-turn", sourceHostId: "local", sourceCallId: "foreign-read", childId: old.json.childId });
    assert.equal(foreign.ok, false, "another chat cannot read this session");
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test("a refused call states the host's exact error, and carries the agent's last words when it has any", async () => {
  const { host, rootDir, replies, source, send } = await fixture();
  try {
    const refused = await host.codexGrant(source({ sourceTurnId: "turn-never-granted" }));
    assert.equal(refused.ok, false);
    assert.equal(refused.projection, "compact-failure");
    assert.equal(refused.error,
      "No council selection was recorded for this turn. Select a council and send a message to use ACP agents.");
    assert.equal(refused.code, "council_not_recorded");
    assert.equal(refused.display.body, null);
    const empty = await host.codexList(source());
    assert.equal(empty.json.report, "No ACP child sessions match open / all in this task.");

    // Codex CLI answered "You've hit your usage limit ..." and then its turn
    // ended incomplete. The refusal names the terminal codes and quotes the
    // sentence, so the owner learns what actually happened.
    replies.next.push({ messageId: "reply-quota", actor: "agent",
      text: "You've hit your usage limit. Visit https://example.invalid/usage or try again at 10:40 PM.\n\n" });
    replies.fail = true;
    const quota = await send({ label: "Identity probe" });
    assert.equal(quota.ok, false);
    assert.equal(quota.status, "failed");
    assert.match(quota.error, /REMOTE_ERROR/);
    assert.equal(quota.projection, "compact-failure");
    assert.equal(quota.code, "host_refused");
    assert.equal(quota.display.body, null);
    assert.doesNotMatch(quota.report, /You've hit your usage limit/);
    assert.deepEqual(quota.agentSaid, { agentKind: "test-agent", lead: "Before its session closed",
      text: "You've hit your usage limit. Visit https://example.invalid/usage or try again at 10:40 PM.",
      textComplete: true });
    const stored = await host.codexRead(source({ childId: quota.childId }));
    assert.match(stored.json.child.progress.title, /Agent turn failed: REMOTE_ERROR/,
      "an unlisted but well-formed reason code survives into the record");
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test("independent children start concurrently without reading earlier replies", async () => {
  const { host, rootDir, replies, source, send } = await fixture();
  try {
    replies.next.push({ messageId: "reply-1", actor: "agent", text: "First reply" });
    const [first, second] = await Promise.all([send({ label: "First" }), send({ label: "Second" })]);
    assert.equal(first.ok, true, first.error);
    assert.equal(second.ok, true, second.error);
    assert.notEqual(first.json.childId, second.json.childId);
    const third = await send({ label: "Third before any read" });
    assert.equal(third.ok, true, third.error);
    for (const child of [first, second, third]) {
      const read = await host.codexRead(source({ childId: child.json.childId }));
      assert.equal(read.ok, true, read.error);
      assert.equal(read.json.child.childId, child.json.childId);
    }
    const denied = await send({ sourceTurnId: "ungranted-turn" });
    assert.equal(denied.ok, false, "concurrency cannot bypass exact grants");
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test("an active follow-up queues only its own child while independent dispatch proceeds", async () => {
  const { host, rootDir, replies, source, send } = await fixture();
  let release;
  let running;
  try {
    const first = await send();
    const held = new Promise((resolve) => { release = resolve; });
    let entered;
    const started = new Promise((resolve) => { entered = resolve; });
    replies.onSend = async () => { replies.onSend = null; entered(); await held; };
    running = host.codexSend(source({ childId: first.json.childId, message: "Hold this follow-up" }));
    await started;
    const activePrompts = replies.prompts.length;
    const queued = await host.codexSend(source({ childId: first.json.childId, message: "Overlap" }));
    assert.equal(queued.ok, true, queued.error);
    assert.equal(queued.json.queued, true, "a second same-child message is accepted into the ordered queue");
    assert.match(queued.json.report, /Follow-up queued.*after the current turn settles/);
    assert.equal(queued.json.display.title, "Follow-up queued for Test Agent");
    assert.equal(queued.json.queuePosition, 1);
    assert.equal(replies.prompts.length, activePrompts, "the queued follow-up does not reach the adapter early");
    const independent = await send({ label: "Independent while follow-up active" });
    assert.equal(independent.ok, true, independent.error);
    release();
    assert.equal((await running).ok, true);
    await waitFor(() => replies.prompts.includes("Overlap"), "the queued follow-up was not dispatched");
    assert.equal(replies.prompts.filter(text => text === "Overlap").length, 1);
    await waitFor(async () => {
      const read = await host.read({ conversationId: "parent-thread", childId: first.json.childId });
      return read.json?.followUps?.recent?.some(item =>
        item.messageId === queued.json.messageId && item.state === "delivered");
    }, "the queued follow-up did not settle");
    const read = await host.read({ conversationId: "parent-thread", childId: first.json.childId });
    assert.equal(read.ok, true, read.error);
    assert.ok(read.json.child.messages.some(message => message.messageId === queued.json.messageId &&
      message.text === "Overlap"));
  } finally { release?.(); await running; await fs.rm(rootDir, { recursive: true, force: true }); }
});


test("failed follow-up cannot project an older approval as its response", async () => {
  const { host, rootDir, replies, source, send } = await fixture();
  try {
    replies.next.push({ messageId: "old-approval", actor: "agent", text: "APPROVE old artifact" });
    const first = await send();
    replies.fail = true;
    const failed = await send({ childId: first.json.childId, agentKind: undefined, label: undefined, message: "Review new artifact" });
    assert.equal(failed.ok, false);
    assert.equal(failed.projection, "compact-failure");
    assert.equal(failed.display.body, null);
    assert.equal(failed.agentSaid, undefined);
    assert.doesNotMatch(failed.report, /APPROVE/);
    const read = await host.codexRead(source({ childId: first.json.childId }));
    assert.equal(read.json.child.response.state, "previous");
    assert.equal(read.json.child.response.complete, false);
    assert.equal(read.json.child.response.messages, 0);
    assert.equal(read.json.child.status, "failed");
    assert.doesNotMatch(JSON.stringify(read.json), /APPROVE old artifact/);
    const durable = await host.read({ conversationId: "parent-thread", childId: first.json.childId });
    assert.equal(durable.ok, true, durable.error);
    assert.ok(durable.json.child.messages.some(message => message.text === "APPROVE old artifact"),
      "previous approval is preserved only in historical evidence");
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});
