import assert from "node:assert/strict";

import { AcpControlCore } from "../core.mjs";
import { normalizeEvidence } from "../evidence.mjs";
import { createInMemoryTransportPair } from "../in-memory-transport.mjs";
import { AGENT_METHODS, CLIENT_METHODS } from "../protocol-v1.mjs";
import { ManualClock } from "./manual-clock.mjs";
import { ScriptedAgent } from "./scripted-agent.mjs";
import { LabProcessSupervisor } from "./supervisor.mjs";

const BASE_CAPABILITIES = ["session.new", "session.prompt", "session.cancel", "session.update"];
const ALL_CAPABILITIES = [...BASE_CAPABILITIES, "session.resume", "session.close"];
const LAB_CWD = "/tmp/provider-free-acp-phase-a";

async function flushUntil(predicate, label) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await new Promise((resolve) => queueMicrotask(resolve));
    if (predicate()) return;
  }
  throw new Error(`timed out waiting for ${label}`);
}

function createHarness(options = {}) {
  const { client, agent: agentTransport } = createInMemoryTransportPair();
  const clock = new ManualClock();
  const agent = new ScriptedAgent(agentTransport, {
    capabilities: options.agentCapabilities,
    handlers: options.handlers,
  });
  const core = new AcpControlCore({
    transport: client,
    clock,
    connectionId: options.connectionId ?? "lab-connection",
    coreInstanceId: options.coreInstanceId ?? "lab-core-instance",
    hostCapabilities: options.hostCapabilities ?? ALL_CAPABILITIES,
    requestTimeoutMs: 100,
    promptRequestTimeoutMs: options.promptRequestTimeoutMs ?? 100,
    maxEventsPerJob: options.maxEventsPerJob,
    maxRequestTombstones: options.maxRequestTombstones,
  });
  return { agent, clock, core };
}

async function initializedHarness(options = {}) {
  const harness = createHarness(options);
  await harness.core.initialize();
  harness.agent.assertHealthy();
  return harness;
}

async function createJob(core, clientJobRef = "lab-job") {
  return core.createSession({ cwd: LAB_CWD, clientJobRef });
}

function terminalSummary(terminal) {
  return {
    outcome: terminal.outcome,
    completeness: terminal.completeness,
    cleanup: terminal.cleanup,
    stopReason: terminal.stopReason,
    reason: terminal.reason,
    admissible: terminal.admissible,
  };
}

async function capabilityReduction() {
  const { core } = await initializedHarness({ hostCapabilities: BASE_CAPABILITIES });
  assert.deepEqual(core.effectiveCapabilities, [...BASE_CAPABILITIES].sort());
  return { effectiveCapabilities: core.effectiveCapabilities };
}

async function happyPath() {
  const handlers = {
    [AGENT_METHODS.session_prompt](frame, agent) {
      agent.sendNotification(CLIENT_METHODS.session_update, {
        sessionId: frame.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ready" } },
      });
      agent.sendResult(frame.id, { stopReason: "end_turn" });
    },
  };
  const { agent, core } = await initializedHarness({ handlers });
  const job = await createJob(core);
  const terminal = await core.prompt(job.jobId, "hello");
  assert.deepEqual(terminalSummary(terminal), {
    outcome: "SUCCEEDED",
    completeness: "COMPLETE",
    cleanup: "NOT_REQUIRED",
    stopReason: "NORMAL_COMPLETION",
    reason: "END_TURN",
    admissible: true,
  });
  assert.equal(core.observe(job.jobId).events.some((event) => event.type === "SESSION_UPDATE"), true);
  agent.assertHealthy();
  return terminalSummary(terminal);
}

async function interleavedAttribution() {
  const prompts = [];
  const expectedBytes = new Map();
  const handlers = {
    [AGENT_METHODS.session_prompt](frame, agent) {
      prompts.push(frame);
      if (prompts.length !== 2) return;
      for (const pending of [prompts[1], prompts[0]]) {
        const text = pending.params.prompt[0].text === "first" ? "one" : "second-event";
        expectedBytes.set(pending.params.sessionId, Buffer.byteLength(text));
        agent.sendNotification(CLIENT_METHODS.session_update, {
          sessionId: pending.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          },
        });
        agent.sendResult(pending.id, { stopReason: "end_turn" });
      }
    },
  };
  const { agent, core } = await initializedHarness({ handlers });
  const first = await createJob(core, "first");
  const second = await createJob(core, "second");
  const [firstTerminal, secondTerminal] = await Promise.all([
    core.prompt(first.jobId, "first"),
    core.prompt(second.jobId, "second"),
  ]);
  assert.equal(firstTerminal.admissible, true);
  assert.equal(secondTerminal.admissible, true);
  for (const job of [core.observe(first.jobId), core.observe(second.jobId)]) {
    const update = job.events.find((event) => event.type === "SESSION_UPDATE");
    const projected = JSON.parse(update.evidence.preview);
    assert.equal(projected.content.text.bytes, expectedBytes.get(job.sessionId));
    assert.equal(projected.content.text.omitted, true);
  }
  agent.assertHealthy();
  return { jobs: 2, crossedResponseOrder: true, attributionExact: true };
}

async function cancelReconciled() {
  let promptFrame;
  const handlers = {
    [AGENT_METHODS.session_prompt](frame) {
      promptFrame = frame;
    },
  };
  const supervisor = new LabProcessSupervisor();
  try {
    const { agent, core } = await initializedHarness({ handlers });
    const job = await createJob(core);
    const started = await supervisor.startInertTree();
    core.registerCleanupObligation(job.jobId, started.scopeId);
    const pending = core.prompt(job.jobId, "cancel me");
    await flushUntil(() => Boolean(promptFrame), "held prompt");
    core.cancel(job.jobId);
    await flushUntil(
      () => agent.received.some((frame) => frame.method === AGENT_METHODS.session_cancel),
      "cancel notification",
    );
    agent.sendResult(promptFrame.id, { stopReason: "cancelled" });
    const beforeCleanup = await pending;
    assert.equal(beforeCleanup.cleanup, "UNPROVEN");
    const cleanup = await supervisor.reap(started.scopeId);
    const reconciled = core.attestCleanup(job.jobId, cleanup);
    assert.deepEqual(terminalSummary(reconciled.terminal), {
      outcome: "CANCELLED",
      completeness: "COMPLETE",
      cleanup: "CONFIRMED_EMPTY",
      stopReason: "CANCEL_REQUESTED",
      reason: "CANCELLED_BY_PARENT",
      admissible: false,
    });
    return terminalSummary(reconciled.terminal);
  } finally {
    await supervisor.dispose();
  }
}

async function resumeAllowed() {
  const handlers = {
    [AGENT_METHODS.session_resume](frame, agent) {
      agent.sendResult(frame.id, {
        configOptions: [
          {
            id: "model",
            name: "Model",
            type: "select",
            currentValue: "fixture/resumed-model",
            options: [{ value: "fixture/resumed-model", name: "Resumed Model" }],
          },
        ],
      });
    },
  };
  const { agent, core } = await initializedHarness({ handlers });
  const job = await core.resumeSession({ sessionId: "resumed-session", cwd: LAB_CWD, clientJobRef: "resume" });
  assert.equal(job.sessionId, "resumed-session");
  assert.equal(job.phase, "BOUND");
  assert.deepEqual(job.configSelections, [
    {
      id: "model", type: "select", currentValue: "fixture/resumed-model", name: "Model",
      options: [{ value: "fixture/resumed-model", name: "Resumed Model" }],
    },
  ]);
  agent.assertHealthy();
  return { resumed: true, phase: job.phase, model: job.configSelections[0].currentValue };
}

async function resumeDenied() {
  const { core } = await initializedHarness({ agentCapabilities: {} });
  await assert.rejects(
    core.resumeSession({ sessionId: "denied-session", cwd: LAB_CWD }),
    (error) => error.code === "CAPABILITY_DENIED",
  );
  return { denied: true, reason: "CAPABILITY_DENIED" };
}

async function wireRelease() {
  const { core } = await initializedHarness();
  const job = await createJob(core);
  await core.prompt(job.jobId, "done");
  const released = await core.release(job.jobId);
  assert.equal(released.releaseMode, "wire");
  return { releaseMode: released.releaseMode };
}

async function localRelease() {
  const { core } = await initializedHarness({ agentCapabilities: {} });
  const job = await createJob(core);
  await core.prompt(job.jobId, "done");
  const released = await core.release(job.jobId);
  assert.equal(released.releaseMode, "local");
  return { releaseMode: released.releaseMode };
}

async function cleanupAttested() {
  const { core } = await initializedHarness();
  const job = await createJob(core);
  core.registerCleanupObligation(job.jobId, "owned-cleanup-scope");
  assert.throws(
    () => core.attestCleanup(job.jobId, { scopeId: "owned-cleanup-scope", status: "CONFIRMED_EMPTY" }),
    (error) => error.code === "INVALID_TRANSITION",
  );
  const beforeCleanup = await core.prompt(job.jobId, "done");
  assert.equal(beforeCleanup.cleanup, "UNPROVEN");
  assert.equal(beforeCleanup.admissible, false);
  const reconciled = core.attestCleanup(job.jobId, {
    scopeId: "owned-cleanup-scope",
    status: "CONFIRMED_EMPTY",
  });
  assert.equal(reconciled.terminal.cleanup, "CONFIRMED_EMPTY");
  assert.equal(reconciled.terminal.admissible, true);
  return terminalSummary(reconciled.terminal);
}

async function protocolVersionFailure() {
  const handlers = {
    [AGENT_METHODS.initialize](frame, agent) {
      agent.sendResult(frame.id, { protocolVersion: 2, agentCapabilities: {} });
    },
  };
  const { core } = createHarness({ handlers });
  await assert.rejects(core.initialize(), (error) => error.code === "UNSUPPORTED_PROTOCOL_VERSION");
  assert.equal(core.state, "FAULTED");
  return { state: core.state, reason: "UNSUPPORTED_PROTOCOL_VERSION" };
}

async function sessionIdCollision() {
  const handlers = {
    [AGENT_METHODS.session_new](frame, agent) {
      agent.sendResult(frame.id, { sessionId: "reused-session" });
    },
  };
  const { core } = await initializedHarness({ handlers });
  await assert.rejects(
    core.createSession({ cwd: LAB_CWD, clientJobRef: { unsafe: true } }),
    (error) => error.code === "INVALID_REQUEST",
  );
  assert.equal(core.state, "READY");
  const first = await createJob(core, "first");
  await assert.rejects(createJob(core, "second"), (error) => error.code === "IDENTITY_COLLISION");
  assert.equal(core.state, "FAULTED");
  assert.equal(core.observe(first.jobId).terminal.admissible, false);
  return {
    rejected: true,
    reason: "IDENTITY_COLLISION",
    state: core.state,
    allInadmissible: true,
    invalidClientReferenceRejectedBeforeRequest: true,
  };
}

async function unknownSession() {
  // An update for a session this connection never bound is not a peer fault:
  // it is counted, withheld from every job, and the connection stays usable.
  const { agent, core } = await initializedHarness();
  const job = await createJob(core, "unknown-session");
  agent.sendNotification(CLIENT_METHODS.session_update, {
    sessionId: "foreign-session",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "wrong" } },
  });
  await flushUntil(() => core.diagnostics.unknownSessionUpdates === 1, "unknown-session count");
  assert.equal(core.state, "READY");
  assert.equal(core.observe(job.jobId).updateCount, 0);
  const terminal = await core.prompt(job.jobId, "still live");
  assert.equal(terminal.outcome, "SUCCEEDED");
  await core.release(job.jobId);
  return { state: core.state, ignoredUnknownSessionUpdates: core.diagnostics.unknownSessionUpdates,
    delivered: false, connectionRetained: true };
}

async function malformedFrame() {
  const { agent, core } = await initializedHarness();
  agent.sendRaw({ jsonrpc: "2.0", unexpected: true });
  await flushUntil(() => core.state === "FAULTED", "malformed-frame fault");

  const handlers = {
    [AGENT_METHODS.session_prompt](frame, scriptedAgent) {
      scriptedAgent.sendResult(frame.id, { stopReason: "not-an-acp-stop-reason" });
    },
  };
  const { core: malformedResultCore } = await initializedHarness({
    handlers,
    connectionId: "malformed-result-connection",
    coreInstanceId: "malformed-result-core",
  });
  const job = await createJob(malformedResultCore, "malformed-result");
  const terminal = await malformedResultCore.prompt(job.jobId, "malformed result");
  assert.equal(malformedResultCore.state, "FAULTED");
  assert.equal(terminal.reason, "MALFORMED_MESSAGE");
  assert.equal(terminal.admissible, false);

  const malformedErrorHandlers = {
    [AGENT_METHODS.session_prompt](frame, scriptedAgent) {
      scriptedAgent.sendRaw({ jsonrpc: "2.0", id: frame.id, error: "not-a-json-rpc-error" });
    },
  };
  const { core: malformedErrorCore } = await initializedHarness({
    handlers: malformedErrorHandlers,
    connectionId: "malformed-error-connection",
    coreInstanceId: "malformed-error-core",
  });
  const malformedErrorJob = await createJob(malformedErrorCore, "malformed-error");
  const malformedErrorTerminal = await malformedErrorCore.prompt(malformedErrorJob.jobId, "malformed error");
  assert.equal(malformedErrorCore.state, "FAULTED");
  assert.equal(malformedErrorTerminal.reason, "MALFORMED_MESSAGE");
  assert.equal(malformedErrorTerminal.admissible, false);
  return {
    state: core.state,
    reason: "MALFORMED_MESSAGE",
    malformedResultState: malformedResultCore.state,
    malformedResultInadmissible: true,
    malformedErrorState: malformedErrorCore.state,
    malformedErrorInadmissible: true,
  };
}

async function unknownResponse() {
  const { agent, core } = await initializedHarness();
  agent.sendResult(9999, {});
  await flushUntil(() => core.state === "FAULTED", "unknown-response fault");
  return { state: core.state, reason: "UNKNOWN_RESPONSE" };
}

async function lateDuplicateResponse() {
  const handlers = {
    [AGENT_METHODS.initialize](frame, agent) {
      const result = {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
      };
      agent.sendResult(frame.id, result);
      agent.sendResult(frame.id, result);
    },
  };
  const { core } = createHarness({ handlers });
  await core.initialize();
  await flushUntil(() => core.state === "READY", "duplicate-response classification");
  assert.equal(core.state, "READY");
  return { state: core.state, duplicateApplied: false };
}

async function permissionDenial() {
  const { agent, core } = await initializedHarness();
  const job = await createJob(core);
  agent.sendRaw({
    jsonrpc: "2.0",
    id: "permission-1",
    method: CLIENT_METHODS.session_request_permission,
    params: {
      sessionId: job.sessionId,
      toolCall: { toolCallId: "permission-tool", title: "fixture permission" },
      options: [],
    },
  });
  await flushUntil(() => agent.responses.some((frame) => frame.id === "permission-1"), "permission denial");
  const response = agent.responses.find((frame) => frame.id === "permission-1");
  assert.deepEqual(response.result, { outcome: { outcome: "cancelled" } });
  assert.equal(core.observe(job.jobId).phase, "BOUND");
  return { deniedOnWire: true, stateChanged: false };
}

async function requestTimeout() {
  const handlers = { [AGENT_METHODS.initialize]() {} };
  const { clock, core } = createHarness({ handlers });
  const pending = core.initialize();
  const rejection = assert.rejects(pending, (error) => error.code === "REQUEST_TIMEOUT");
  await flushUntil(() => clock.pendingCount === 1, "request timer");
  assert.throws(() => core.shutdown(), (error) => error.code === "ACTIVE_REQUESTS");
  clock.advance(100);
  await rejection;
  assert.equal(core.state, "FAULTED");
  return { state: core.state, reason: "REQUEST_TIMEOUT", shutdownBlockedWhilePending: true };
}

async function promptTimeout() {
  const handlers = { [AGENT_METHODS.session_prompt]() {} };
  const { agent, clock, core } = await initializedHarness({ handlers });
  const job = await createJob(core, "prompt-timeout");
  const pending = core.prompt(job.jobId, "timeout");
  await flushUntil(() => clock.pendingCount === 1, "prompt timer");
  clock.advance(100);
  // The deadline requests cancellation and waits a bounded grace period; a
  // silent agent faults only when that period ends.
  await flushUntil(() => agent.received.some((frame) => frame.method === AGENT_METHODS.session_cancel), "deadline cancel");
  assert.equal(core.state, "READY");
  assert.equal(clock.pendingCount, 1);
  clock.advance(15_000);
  const terminal = await pending;
  assert.equal(core.state, "FAULTED");
  assert.deepEqual(terminalSummary(terminal), {
    outcome: "FAILED",
    completeness: "INCOMPLETE",
    cleanup: "NOT_REQUIRED",
    stopReason: "DEADLINE_EXPIRED",
    reason: "REQUEST_TIMEOUT",
    admissible: false,
  });
  return { ...terminalSummary(terminal), cancelRequestedBeforeFault: true, graceMs: 15_000 };
}

async function deadlineRecovered() {
  let promptFrame = null;
  const handlers = {
    [AGENT_METHODS.session_prompt](frame) { promptFrame = frame; },
  };
  const { agent, clock, core } = await initializedHarness({ handlers });
  const job = await createJob(core, "deadline-recovered");
  const pending = core.prompt(job.jobId, "slow turn");
  await flushUntil(() => promptFrame !== null, "held prompt");
  clock.advance(100);
  await flushUntil(() => agent.received.some((frame) => frame.method === AGENT_METHODS.session_cancel), "deadline cancel");
  agent.sendResult(promptFrame.id, { stopReason: "cancelled" });
  const terminal = await pending;
  assert.equal(core.state, "READY");
  assert.deepEqual(terminalSummary(terminal), {
    outcome: "FAILED",
    completeness: "INCOMPLETE",
    cleanup: "NOT_REQUIRED",
    stopReason: "DEADLINE_EXPIRED",
    reason: "REQUEST_TIMEOUT",
    admissible: false,
  });
  assert.equal(clock.pendingCount, 0);
  promptFrame = null;
  const next = core.recoverSession(job.jobId, "after-deadline");
  assert.equal(next.sessionId, job.sessionId);
  const again = core.prompt(next.jobId, "continue");
  await flushUntil(() => promptFrame !== null, "recovered prompt");
  agent.sendResult(promptFrame.id, { stopReason: "end_turn" });
  const recovered = await again;
  assert.equal(recovered.outcome, "SUCCEEDED");
  assert.equal(core.observe(job.jobId).releaseMode, "recovered");
  await core.release(next.jobId);
  return { ...terminalSummary(terminal), connectionRetained: true, sessionRecovered: true,
    recoveredTurn: terminalSummary(recovered) };
}

async function cancelledPromptTimeout() {
  const handlers = { [AGENT_METHODS.session_prompt]() {} };
  const { agent, clock, core } = await initializedHarness({ handlers });
  const job = await createJob(core, "cancel-timeout");
  const pending = core.prompt(job.jobId, "cancel then timeout");
  await flushUntil(() => clock.pendingCount === 1, "cancelled prompt timer");
  core.cancel(job.jobId);
  // A cancelled turn is bounded by the cancel grace period alone.
  assert.equal(clock.pendingCount, 1);
  clock.advance(100);
  await flushUntil(() => agent.received.some((frame) => frame.method === AGENT_METHODS.session_cancel), "cancel notification");
  assert.equal(core.state, "READY");
  clock.advance(15_000);
  const terminal = await pending;
  assert.equal(core.state, "FAULTED");
  assert.equal(terminal.stopReason, "CANCEL_REQUESTED");
  assert.equal(terminal.reason, "REQUEST_TIMEOUT");
  assert.equal(terminal.failure.deadline, "cancel");
  assert.equal(terminal.completeness, "INCOMPLETE");
  assert.equal(terminal.admissible, false);
  assert.equal(core.observe(job.jobId).subsequentStops.includes("DEADLINE_EXPIRED"), true);
  return { ...terminalSummary(terminal), deadlineRetained: true, deadline: "cancel" };
}

async function cancellationRace() {
  let promptFrame;
  const handlers = {
    [AGENT_METHODS.session_prompt](frame) {
      promptFrame = frame;
    },
  };
  const { agent, core } = await initializedHarness({ handlers });
  const job = await createJob(core, "cancel-race");
  const pending = core.prompt(job.jobId, "race");
  await flushUntil(() => Boolean(promptFrame), "cancel-race prompt");
  core.cancel(job.jobId);
  agent.sendResult(promptFrame.id, { stopReason: "end_turn" });
  const terminal = await pending;
  assert.deepEqual(terminalSummary(terminal), {
    outcome: "CANCELLED",
    completeness: "INCOMPLETE",
    cleanup: "NOT_REQUIRED",
    stopReason: "CANCEL_REQUESTED",
    reason: "CANCEL_RACE_UNRECONCILED",
    admissible: false,
  });
  return terminalSummary(terminal);
}

async function unsolicitedCancellation() {
  const handlers = {
    [AGENT_METHODS.session_prompt](frame, agent) {
      agent.sendResult(frame.id, { stopReason: "cancelled" });
    },
  };
  const { core } = await initializedHarness({ handlers });
  const job = await createJob(core, "unsolicited-cancel");
  const terminal = await core.prompt(job.jobId, "do not cancel");
  assert.deepEqual(terminalSummary(terminal), {
    outcome: "FAILED",
    completeness: "INCOMPLETE",
    cleanup: "NOT_REQUIRED",
    stopReason: "PROTOCOL_VIOLATION",
    reason: "UNSOLICITED_CANCEL",
    admissible: false,
  });
  return terminalSummary(terminal);
}

async function malformedUpdatePayload() {
  const handlers = {
    [AGENT_METHODS.session_prompt](frame, agent) {
      agent.sendNotification(CLIENT_METHODS.session_update, {
        sessionId: frame.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk" },
      });
      agent.sendResult(frame.id, { stopReason: "end_turn" });
    },
  };
  const { core } = await initializedHarness({ handlers });
  const job = await createJob(core, "malformed-update");
  const terminal = await core.prompt(job.jobId, "malformed update");
  assert.equal(core.state, "FAULTED");
  assert.equal(terminal.reason, "MALFORMED_MESSAGE");
  assert.equal(terminal.completeness, "INCOMPLETE");
  assert.equal(terminal.admissible, false);
  return { ...terminalSummary(terminal), state: core.state };
}

async function idleSessionUpdate() {
  // Content for a bound, idle job belongs to no active prompt. It is counted
  // and withheld; the job stays bound and the connection stays ready.
  const { agent, core } = await initializedHarness();
  const job = await createJob(core, "idle-update");
  agent.sendNotification(CLIENT_METHODS.session_update, {
    sessionId: job.sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "idle" } },
  });
  await flushUntil(() => core.diagnostics.strayUpdates === 1, "stray update count");
  const observed = core.observe(job.jobId);
  assert.equal(core.state, "READY");
  assert.equal(observed.phase, "BOUND");
  assert.equal(observed.updateCount, 0);
  assert.equal(observed.events.some((event) => event.type === "SESSION_UPDATE"), false);
  const terminal = await core.prompt(job.jobId, "still bound");
  assert.equal(terminal.outcome, "SUCCEEDED");
  await core.release(job.jobId);
  return { state: core.state, strayUpdates: core.diagnostics.strayUpdates, delivered: false,
    turnAfterStray: terminalSummary(terminal) };
}

async function reorderedPrebindUpdate() {
  const handlers = {
    [AGENT_METHODS.session_new](_frame, agent) {
      agent.sendNotification(CLIENT_METHODS.session_update, {
        sessionId: "prebind-session",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "too early" } },
      });
    },
  };
  // Content sent before the session/new response cannot be attributed. It is
  // withheld and counted; the session still binds from the response.
  const { agent, core } = await initializedHarness({ handlers });
  const pendingSession = core.createSession({ cwd: LAB_CWD, clientJobRef: "prebind-update" });
  await flushUntil(() => core.diagnostics.unknownSessionUpdates === 1, "early content withheld");
  const newRequest = agent.received.find((frame) => frame.method === AGENT_METHODS.session_new);
  agent.sendResult(newRequest.id, { sessionId: "prebind-session" });
  const job = await pendingSession;
  assert.equal(core.state, "READY");
  assert.equal(job.phase, "BOUND");
  assert.equal(job.sessionId, "prebind-session");
  assert.equal(job.updateCount, 0);
  assert.equal(job.events.some((event) => event.type === "SESSION_UPDATE"), false);
  await core.release(job.jobId);
  return { state: core.state, phase: job.phase, updateAccepted: false,
    withheldUnknownSessionUpdates: core.diagnostics.unknownSessionUpdates };
}

async function transportLossFanout() {
  const prompts = [];
  const handlers = {
    [AGENT_METHODS.session_prompt](frame) {
      prompts.push(frame);
    },
  };
  const { agent, core } = await initializedHarness({ handlers });
  const first = await createJob(core, "first");
  const second = await createJob(core, "second");
  const pending = [core.prompt(first.jobId, "first"), core.prompt(second.jobId, "second")];
  await flushUntil(() => prompts.length === 2, "two in-flight prompts");
  agent.close("simulated transport loss");
  const terminals = await Promise.all(pending);
  assert.equal(core.state, "FAULTED");
  assert.equal(terminals.every((terminal) => terminal.completeness === "INCOMPLETE" && !terminal.admissible), true);

  const { client, agent: writeFailureAgentTransport } = createInMemoryTransportPair();
  let rejectWrites = false;
  const writeFailureTransport = {
    send(frame) {
      if (rejectWrites) throw new Error("simulated transport write failure");
      client.send(frame);
    },
    onMessage(handler) {
      client.onMessage(handler);
    },
    onClose(handler) {
      client.onClose(handler);
    },
    close(reason) {
      client.close(reason);
    },
  };
  const writeFailureClock = new ManualClock();
  const writeFailureAgent = new ScriptedAgent(writeFailureAgentTransport);
  const writeFailureCore = new AcpControlCore({
    transport: writeFailureTransport,
    clock: writeFailureClock,
    connectionId: "write-failure-connection",
    coreInstanceId: "write-failure-core",
    hostCapabilities: ALL_CAPABILITIES,
    requestTimeoutMs: 100,
  });
  await writeFailureCore.initialize();
  writeFailureAgent.assertHealthy();
  const writeFailureJob = await createJob(writeFailureCore, "write-failure");
  rejectWrites = true;
  const writeFailureTerminal = await writeFailureCore.prompt(writeFailureJob.jobId, "fail on write");
  assert.equal(writeFailureCore.state, "FAULTED");
  assert.deepEqual(terminalSummary(writeFailureTerminal), {
    outcome: "FAILED",
    completeness: "INCOMPLETE",
    cleanup: "NOT_REQUIRED",
    stopReason: "LOSS_DETECTED",
    reason: "TRANSPORT_WRITE_FAILED",
    admissible: false,
  });

  return {
    affectedJobs: terminals.length,
    state: core.state,
    allInadmissible: true,
    writeFailureState: writeFailureCore.state,
    writeFailureInadmissible: !writeFailureTerminal.admissible,
  };
}

async function postTerminalUpdate() {
  const { agent, core } = await initializedHarness();
  const job = await createJob(core);
  await core.prompt(job.jobId, "done");
  agent.sendNotification(CLIENT_METHODS.session_update, {
    sessionId: job.sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" } },
  });
  await flushUntil(
    () => core.observe(job.jobId).events.some((event) => event.type === "POST_TERMINAL_UPDATE_REJECTED"),
    "post-terminal rejection",
  );
  const terminal = core.observe(job.jobId).terminal;
  assert.equal(terminal.outcome, "SUCCEEDED");
  assert.equal(terminal.completeness, "INCOMPLETE");
  assert.equal(terminal.reason, "POST_TERMINAL_UPDATE");
  assert.equal(terminal.admissible, false);
  return { terminalInvalidated: true, lateUpdateApplied: false, admissible: terminal.admissible };
}

async function evidenceBound() {
  let promptFrame;
  const handlers = {
    [AGENT_METHODS.session_prompt](frame) {
      promptFrame = frame;
    },
  };
  const { agent, core } = await initializedHarness({ handlers, maxEventsPerJob: 3 });
  const job = await createJob(core);
  const pending = core.prompt(job.jobId, "overflow");
  await flushUntil(() => Boolean(promptFrame), "evidence-bound prompt");
  core.cancel(job.jobId);
  for (let index = 0; index < 20; index += 1) {
    agent.sendNotification(CLIENT_METHODS.session_update, {
      sessionId: job.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `overflow-${index}` } },
    });
  }
  await flushUntil(
    () => core.observe(job.jobId).subsequentStops.includes("EVIDENCE_BOUND_EXCEEDED"),
    "evidence bound",
  );
  assert.equal(core.state, "FAULTED", "overflow now closes the connection immediately");
  const terminal = await pending;
  const observed = core.observe(job.jobId);
  assert.equal(terminal.completeness, "INCOMPLETE");
  assert.equal(terminal.reason, "EVIDENCE_BOUND_EXCEEDED");
  assert.equal(terminal.admissible, false);
  assert.deepEqual(observed.subsequentStops, ["EVIDENCE_BOUND_EXCEEDED", "PROTOCOL_VIOLATION"]);
  return { ...terminalSummary(terminal), laterStopCausesBounded: true };
}

async function secretRedaction() {
  const canaries = [
    ["sk", "proj", "abcdefghijklmnopqrstuvwxyz"].join("-"),
    "Authorization: Basic dXNlcjpwYXNzd29yZA==",
    "cookie=sessionid123",
    "-----BEGIN PRIVATE KEY-----not-a-real-key",
    "opaque-refresh-value",
  ];
  const evidence = normalizeEvidence(
    {
      apiKey: canaries[0],
      authorizationHeader: canaries[1],
      cookieLine: canaries[2],
      nested: { refreshToken: canaries[4] },
      privateMaterial: canaries[3],
      samples: Array.from({ length: 1000 }, (_, index) => index),
    },
    {
      allowedKeys: [
        "apiKey",
        "authorizationHeader",
        "cookieLine",
        "nested",
        "privateMaterial",
        "refreshToken",
        "samples",
      ],
      maxBytes: 256,
    },
  );
  for (const canary of canaries) assert.equal(evidence.preview.includes(canary), false);
  assert.equal(evidence.truncated, true);
  assert.equal(evidence.truncationReason, "MAX_BYTES");
  assert.match(evidence.redactedSha256, /^[a-f0-9]{64}$/);
  assert.equal(evidence.retainedBytes <= 256, true);
  return {
    canaryRetained: false,
    arbitraryStringsOmitted: true,
    truncated: evidence.truncated,
    truncationReason: evidence.truncationReason,
    redactedDigestRecorded: true,
    retainedBytesBounded: true,
  };
}

async function firstStopCause() {
  let promptFrame;
  const handlers = {
    [AGENT_METHODS.session_prompt](frame) {
      promptFrame = frame;
    },
  };
  const { agent, core } = await initializedHarness({ handlers });
  const job = await createJob(core);
  const pending = core.prompt(job.jobId, "race");
  await flushUntil(() => Boolean(promptFrame), "race prompt");
  core.cancel(job.jobId);
  agent.close("loss after cancel");
  const terminal = await pending;
  const observed = core.observe(job.jobId);
  assert.equal(terminal.stopReason, "CANCEL_REQUESTED");
  assert.equal(observed.subsequentStops.includes("LOSS_DETECTED"), true);
  assert.equal(terminal.admissible, false);
  return { firstStop: terminal.stopReason, laterLossRetained: true, admissible: terminal.admissible };
}

async function cleanupUnproven() {
  const { core } = await initializedHarness();
  const job = await createJob(core);
  core.registerCleanupObligation(job.jobId, "pending-cleanup-scope");
  const terminal = await core.prompt(job.jobId, "done");
  assert.equal(terminal.outcome, "SUCCEEDED");
  assert.equal(terminal.cleanup, "UNPROVEN");
  assert.equal(terminal.admissible, false);
  return terminalSummary(terminal);
}

async function descendantReap() {
  const supervisor = new LabProcessSupervisor();
  try {
    const started = await supervisor.startInertTree();
    assert.equal(started.observedMembers >= 2, true);
    const attestation = await supervisor.reap(started.scopeId);
    assert.equal(attestation.status, "CONFIRMED_EMPTY");
    assert.equal(attestation.remainingMembers, 0);
    assert.equal(attestation.escalated, true);
    return {
      observedDescendantTree: true,
      status: attestation.status,
      remainingMembers: attestation.remainingMembers,
      boundedEscalation: attestation.escalated,
    };
  } finally {
    await supervisor.dispose();
  }
}

async function foreignScopeRejected() {
  const supervisor = new LabProcessSupervisor();
  try {
    const started = await supervisor.startInertTree();
    await assert.rejects(supervisor.reap("foreign-scope"), (error) => error.code === "UNKNOWN_SCOPE");
    const attestation = await supervisor.reap(started.scopeId);
    assert.equal(attestation.status, "CONFIRMED_EMPTY");
    return { foreignScopeRejected: true, ownedScopeCleaned: true };
  } finally {
    await supervisor.dispose();
  }
}

async function coreLossOrphanReap() {
  const supervisor = new LabProcessSupervisor();
  try {
    const handlers = { [AGENT_METHODS.session_prompt]() {} };
    const { agent, core } = await initializedHarness({ handlers });
    const job = await createJob(core, "core-loss-orphan");
    const started = await supervisor.startInertTree();
    core.registerCleanupObligation(job.jobId, started.scopeId);
    const pending = core.prompt(job.jobId, "lose the core");
    await flushUntil(() => core.observe(job.jobId).phase === "TURN_ACTIVE", "active core-loss prompt");
    const ownerLoss = await supervisor.simulateOwnerLoss(started.scopeId);
    assert.equal(ownerLoss.ownerAbsent, true);
    assert.equal(ownerLoss.remainingMembers >= 1, true);
    agent.close("simulated core loss");
    const terminal = await pending;
    assert.equal(terminal.completeness, "INCOMPLETE");
    assert.equal(terminal.cleanup, "UNPROVEN");
    const cleanup = await supervisor.reap(started.scopeId);
    assert.equal(cleanup.status, "CONFIRMED_EMPTY");
    const reconciled = core.attestCleanup(job.jobId, cleanup);
    assert.equal(reconciled.terminal.completeness, "INCOMPLETE");
    assert.equal(reconciled.terminal.cleanup, "CONFIRMED_EMPTY");
    assert.equal(reconciled.terminal.admissible, false);
    return {
      ownerAbsent: ownerLoss.ownerAbsent,
      orphanMembersObserved: ownerLoss.remainingMembers,
      cleanup: reconciled.terminal.cleanup,
      completeness: reconciled.terminal.completeness,
      admissible: reconciled.terminal.admissible,
    };
  } finally {
    await supervisor.dispose();
  }
}

export const SCENARIOS = Object.freeze([
  { id: "H1_CAPABILITY_REDUCTION", class: "success", run: capabilityReduction },
  { id: "H2_HAPPY_PATH", class: "success", run: happyPath },
  { id: "H3_INTERLEAVED_ATTRIBUTION", class: "success", run: interleavedAttribution },
  { id: "H4_CANCEL_RECONCILED", class: "success", run: cancelReconciled },
  { id: "H5_RESUME_ALLOWED", class: "success", run: resumeAllowed },
  { id: "H6_RESUME_DENIED", class: "success", run: resumeDenied },
  { id: "H7_WIRE_RELEASE", class: "success", run: wireRelease },
  { id: "H8_LOCAL_RELEASE", class: "success", run: localRelease },
  { id: "H9_CLEANUP_ATTESTED", class: "success", run: cleanupAttested },
  { id: "H10_DEADLINE_RECOVERED", class: "success", run: deadlineRecovered },
  { id: "F1_PROTOCOL_VERSION", class: "failure", run: protocolVersionFailure },
  { id: "F2_SESSION_ID_COLLISION", class: "failure", run: sessionIdCollision },
  { id: "F3_UNKNOWN_SESSION", class: "failure", run: unknownSession },
  { id: "F4_MALFORMED_FRAME", class: "failure", run: malformedFrame },
  { id: "F5_UNKNOWN_RESPONSE", class: "failure", run: unknownResponse },
  { id: "F6_LATE_DUPLICATE_RESPONSE", class: "failure", run: lateDuplicateResponse },
  { id: "F7_PERMISSION_DENIAL", class: "failure", run: permissionDenial },
  { id: "F8_REQUEST_TIMEOUT", class: "failure", run: requestTimeout },
  { id: "F9_TRANSPORT_LOSS_FANOUT", class: "failure", run: transportLossFanout },
  { id: "F10_POST_TERMINAL_UPDATE", class: "failure", run: postTerminalUpdate },
  { id: "F11_EVIDENCE_BOUND", class: "failure", run: evidenceBound },
  { id: "F12_SECRET_REDACTION", class: "failure", run: secretRedaction },
  { id: "F13_FIRST_STOP_CAUSE", class: "failure", run: firstStopCause },
  { id: "F14_CLEANUP_UNPROVEN", class: "failure", run: cleanupUnproven },
  { id: "F15_PROMPT_TIMEOUT", class: "failure", run: promptTimeout },
  { id: "F16_CANCELLED_PROMPT_TIMEOUT", class: "failure", run: cancelledPromptTimeout },
  { id: "F17_CANCELLATION_RACE", class: "failure", run: cancellationRace },
  { id: "F18_UNSOLICITED_CANCELLATION", class: "failure", run: unsolicitedCancellation },
  { id: "F19_MALFORMED_UPDATE_PAYLOAD", class: "failure", run: malformedUpdatePayload },
  { id: "F20_IDLE_SESSION_UPDATE", class: "failure", run: idleSessionUpdate },
  { id: "F21_REORDERED_PREBIND_UPDATE", class: "failure", run: reorderedPrebindUpdate },
  { id: "P1_DESCENDANT_REAP", class: "process", run: descendantReap },
  { id: "P2_FOREIGN_SCOPE_REJECTED", class: "process", run: foreignScopeRejected },
  { id: "P3_CORE_LOSS_ORPHAN_REAP", class: "process", run: coreLossOrphanReap },
]);
