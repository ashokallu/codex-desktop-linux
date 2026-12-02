import assert from "node:assert/strict";
import test from "node:test";

import { AcpControlCore } from "./core.mjs";
import { createInMemoryTransportPair } from "./in-memory-transport.mjs";
import { ManualClock } from "./lab/manual-clock.mjs";
import { ScriptedAgent } from "./lab/scripted-agent.mjs";

function observedClock() {
  const manual = new ManualClock();
  const delays = [];
  return {
    delays,
    manual,
    clock: Object.freeze({
      schedule(callback, delayMs) {
        delays.push(delayMs);
        return manual.schedule(callback, delayMs);
      },
      cancel(token) {
        manual.cancel(token);
      },
    }),
  };
}

function harness({ handlers, requestTimeoutMs, promptRequestTimeoutMs, promptIdleTimeoutMs, promptToolIdleTimeoutMs } = {}) {
  const pair = createInMemoryTransportPair();
  const timing = observedClock();
  const agent = new ScriptedAgent(pair.agent, { handlers });
  const core = new AcpControlCore({
    transport: pair.client,
    clock: timing.clock,
    connectionId: "timeout-test-connection",
    coreInstanceId: "timeout-test-core",
    hostCapabilities: [
      "session.new",
      "session.prompt",
      "session.cancel",
      "session.update",
      "session.resume",
      "session.close",
    ],
    ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
    ...(promptRequestTimeoutMs === undefined ? {} : { promptRequestTimeoutMs }),
    ...(promptIdleTimeoutMs === undefined ? {} : { promptIdleTimeoutMs }),
    ...(promptToolIdleTimeoutMs === undefined ? {} : { promptToolIdleTimeoutMs }),
  });
  return { agent, core, ...timing };
}

async function flushUntil(predicate, label) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await new Promise((resolve) => queueMicrotask(resolve));
    if (predicate()) return;
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("uses 90 seconds only for prompts while default request methods stay at 30 seconds", async () => {
  const { agent, core, delays } = harness();
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace", clientJobRef: "new" });
  await core.prompt(job.jobId, "complete");
  await core.release(job.jobId);
  await core.resumeSession({ sessionId: "resumed-session", cwd: "/workspace", clientJobRef: "resume" });
  assert.deepEqual(delays, [
    30_000, // initialize
    30_000, // session/new
    90_000, // session/prompt
    30_000, // session/close
    30_000, // session/resume
  ]);
  agent.assertHealthy();
});

test("inherits an explicit request timeout unless a prompt timeout overrides it", async () => {
  const inherited = harness({ requestTimeoutMs: 120_000 });
  await inherited.core.initialize();
  const inheritedJob = await inherited.core.createSession({ cwd: "/workspace", clientJobRef: "inherited" });
  await inherited.core.prompt(inheritedJob.jobId, "complete");
  assert.deepEqual(inherited.delays, [120_000, 120_000, 120_000]);
  inherited.agent.assertHealthy();

  const overridden = harness({ requestTimeoutMs: 120_000, promptRequestTimeoutMs: 90_000 });
  await overridden.core.initialize();
  const overriddenJob = await overridden.core.createSession({ cwd: "/workspace", clientJobRef: "overridden" });
  await overridden.core.prompt(overriddenJob.jobId, "complete");
  assert.deepEqual(overridden.delays, [120_000, 120_000, 90_000]);
  overridden.agent.assertHealthy();
});

test("a prompt timeout remains distinct at 90 seconds and fault release is idempotent", async () => {
  const handlers = { "session/prompt"() {} };
  const { agent, core, delays, manual } = harness({ handlers });
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace", clientJobRef: "prompt-timeout" });
  let settled = false;
  const pending = core.prompt(job.jobId, "hold");
  pending.then(() => { settled = true; });
  await flushUntil(() => delays.length === 3, "prompt deadline");
  assert.equal(delays.at(-1), 90_000);

  manual.advance(30_000);
  await new Promise((resolve) => queueMicrotask(resolve));
  assert.equal(settled, false);
  assert.equal(core.state, "READY");
  manual.advance(59_999);
  await new Promise((resolve) => queueMicrotask(resolve));
  assert.equal(settled, false);
  assert.equal(core.state, "READY");
  manual.advance(1);
  await new Promise((resolve) => queueMicrotask(resolve));
  // The deadline fired: the core asked the agent to cancel the turn and is
  // waiting a bounded grace period for its answer before faulting.
  assert.equal(settled, false);
  assert.equal(core.state, "READY");
  assert.equal(delays.at(-1), 15_000);
  assert.equal(agent.received.filter((frame) => frame.method === "session/cancel").length, 1);
  manual.advance(15_000);
  const terminal = await pending;
  assert.equal(core.state, "FAULTED");
  assert.deepEqual({
    outcome: terminal.outcome,
    stopReason: terminal.stopReason,
    reason: terminal.reason,
  }, {
    outcome: "FAILED",
    stopReason: "DEADLINE_EXPIRED",
    reason: "REQUEST_TIMEOUT",
  });
  assert.equal(core.observe(job.jobId).released, true);
  assert.equal(core.observe(job.jobId).releaseMode, "connection-fault");

  const firstRelease = await core.release(job.jobId);
  const secondRelease = await core.release(job.jobId);
  assert.equal(firstRelease.releaseMode, "connection-fault");
  assert.equal(secondRelease.releaseMode, "connection-fault");
  assert.equal(firstRelease.terminal.reason, "REQUEST_TIMEOUT");
  assert.deepEqual(secondRelease, firstRelease);
});

test("rejects unbounded or malformed prompt request timeouts", () => {
  for (const promptRequestTimeoutMs of [99, 90_000.5, 43_200_001, Number.MAX_SAFE_INTEGER + 1]) {
    const pair = createInMemoryTransportPair();
    assert.throws(
      () => new AcpControlCore({
        transport: pair.client,
        clock: observedClock().clock,
        connectionId: "invalid-timeout-connection",
        coreInstanceId: "invalid-timeout-core",
        promptRequestTimeoutMs,
      }),
      (error) => error.code === "INVALID_CONFIGURATION"
        && /promptRequestTimeoutMs must be an integer from 100 through 43200000/.test(error.message),
    );
  }
});

test("maximum prompt budgets survive former deadlines, retain the session, and still cancel immediately", async () => {
  let active;
  const handlers = { 'session/prompt'(frame) { active = frame; },
    'session/cancel'(_frame, agent) { agent.sendResult(active.id, { stopReason: 'cancelled' }); } };
  const f = harness({ handlers, promptRequestTimeoutMs: 43_200_000, promptIdleTimeoutMs: 21_600_000,
    promptToolIdleTimeoutMs: 21_600_000 });
  let currentJobId;
  try {
    await f.core.initialize();
    const job = await f.core.createSession({ cwd: '/workspace' });
    currentJobId = job.jobId;
    const pending = f.core.prompt(job.jobId, 'long task');
    await flushUntil(() => active, 'long prompt');
    f.manual.advance(1_800_001);
    assert.equal(f.core.observe(job.jobId).phase, 'TURN_ACTIVE');
    assert.equal(f.agent.received.filter(frame => frame.method === 'session/cancel').length, 0);
    f.agent.sendResult(active.id, { stopReason: 'end_turn' });
    assert.equal((await pending).outcome, 'SUCCEEDED');
    f.manual.advance(1_800_000);
    const next = f.core.continueSession(job.jobId);
    currentJobId = next.jobId;
    assert.equal(next.sessionId, job.sessionId, 'no idle timer retires a healthy completed session');
    active = null;
    const followup = f.core.prompt(next.jobId, 'follow-up');
    await flushUntil(() => active, 'same-session follow-up');
    f.core.cancel(next.jobId);
    const terminal = await followup;
    assert.notEqual(terminal.outcome, 'SUCCEEDED');
    assert.equal(f.agent.received.filter(frame => frame.method === 'session/cancel').length, 1);
    assert.equal(f.core.state, 'READY');
    f.agent.assertHealthy();
  } finally { if (currentJobId) await f.core.release(currentJobId); f.core.shutdown(); }
});

test("a turn without a host deadline survives days of silence and still accepts explicit cancellation", async () => {
  let active;
  const handlers = { 'session/prompt'(frame) { active = frame; },
    'session/cancel'(_frame, agent) { agent.sendResult(active.id, { stopReason: 'cancelled' }); } };
  const f = harness({ handlers, promptRequestTimeoutMs: null, promptIdleTimeoutMs: null, promptToolIdleTimeoutMs: null });
  let currentJobId;
  try {
    await f.core.initialize();
    const job = await f.core.createSession({ cwd: '/workspace' }); currentJobId = job.jobId;
    const pending = f.core.prompt(job.jobId, 'long task');
    await flushUntil(() => active, 'long prompt');
    f.manual.advance(3 * 24 * 60 * 60_000);
    assert.equal(f.core.observe(job.jobId).phase, 'TURN_ACTIVE');
    assert.equal(f.agent.received.filter(frame => frame.method === 'session/cancel').length, 0);
    f.agent.sendResult(active.id, { stopReason: 'end_turn' });
    assert.equal((await pending).outcome, 'SUCCEEDED');
    const next = f.core.continueSession(job.jobId); currentJobId = next.jobId;
    active = null;
    const followup = f.core.prompt(next.jobId, 'follow-up');
    await flushUntil(() => active, 'follow-up prompt');
    f.core.cancel(next.jobId);
    assert.notEqual((await followup).outcome, 'SUCCEEDED');
    assert.equal(f.agent.received.filter(frame => frame.method === 'session/cancel').length, 1);
  } finally { if (currentJobId) await f.core.release(currentJobId); f.core.shutdown(); }
});

test("an ignored explicit cancel still closes a no-deadline turn after its grace period", async () => {
  const f = harness({ handlers: { 'session/prompt'() {} }, promptRequestTimeoutMs: null,
    promptIdleTimeoutMs: null, promptToolIdleTimeoutMs: null });
  await f.core.initialize();
  const job = await f.core.createSession({ cwd: '/workspace' });
  const pending = f.core.prompt(job.jobId, 'long task');
  await flushUntil(() => f.agent.received.some(frame => frame.method === 'session/prompt'), 'prompt');
  f.core.cancel(job.jobId);
  await flushUntil(() => f.agent.received.some(frame => frame.method === 'session/cancel'), 'cancel');
  f.manual.advance(15_000);
  const terminal = await pending;
  assert.equal(terminal.completeness, 'INCOMPLETE');
  assert.equal(terminal.reason, 'REQUEST_TIMEOUT');
  assert.equal(f.core.state, 'FAULTED');
  await f.core.release(job.jobId);
  f.core.shutdown();
});

test("maximum prompt budgets still enforce their absolute bound and the unchanged cancellation grace", async () => {
  const f = harness({ handlers: { 'session/prompt'() {} }, promptRequestTimeoutMs: 43_200_000,
    promptIdleTimeoutMs: 43_200_000, promptToolIdleTimeoutMs: 43_200_000 });
  try {
    await f.core.initialize(); const job = await f.core.createSession({ cwd: '/workspace' });
    const pending = f.core.prompt(job.jobId, 'hold');
    await flushUntil(() => f.delays.includes(43_200_000), 'maximum deadline');
    f.manual.advance(43_199_999); assert.equal(f.core.observe(job.jobId).phase, 'TURN_ACTIVE');
    f.manual.advance(1); assert.equal(f.delays.at(-1), 15_000);
    f.manual.advance(15_000);
    assert.equal((await pending).reason, 'REQUEST_TIMEOUT');
    assert.equal(f.agent.received.filter(frame => frame.method === 'session/cancel').length, 1);
    assert.equal(f.core.state, 'FAULTED');
  } finally { f.core.shutdown(); }
});

test("session startup budget is separate from ordinary request and turn deadlines", async () => {
  const pair = createInMemoryTransportPair();
  const timing = observedClock();
  const agent = new ScriptedAgent(pair.agent);
  const core = new AcpControlCore({ transport: pair.client, clock: timing.clock,
    connectionId: "startup", coreInstanceId: "startup", sessionStartTimeoutMs: 120_000 });
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace" });
  await core.prompt(job.jobId, "done");
  await core.release(job.jobId);
  assert.deepEqual(timing.delays.slice(0, 3), [30_000, 120_000, 90_000]);
  agent.assertHealthy(); core.shutdown();
});

test("legacy long authentication budgets remain valid without an explicit startup override", async () => {
  const f = harness({ requestTimeoutMs: 200_000 });
  await f.core.initialize();
  const job = await f.core.createSession({ cwd: "/workspace" });
  assert.equal(f.delays[1], 200_000);
  await f.core.release(job.jobId); f.core.shutdown();
});
