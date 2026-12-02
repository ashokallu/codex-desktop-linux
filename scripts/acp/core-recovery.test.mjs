// Turn-scoped failure handling: a deadline, cancellation, provider error or
// refusal ends the turn, not the connection, and a live session can recover
// into a new job without a new process.
import assert from "node:assert/strict";
import test from "node:test";
import { AcpControlCore, beforePromptWriteRefusal } from "./core.mjs";
import { createInMemoryTransportPair } from "./in-memory-transport.mjs";
import { ManualClock } from "./lab/manual-clock.mjs";
import { ScriptedAgent } from "./lab/scripted-agent.mjs";
import { rpcError, rpcNotification } from "./protocol-v1.mjs";

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const chunk = (text) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

test('configuration rejection cannot contaminate a successful or failed prompt',async()=>{
  for(const remote of [false,true]) {
    const f=await fixture({}, {
      'session/new'(frame,peer){peer.sendResult(frame.id,{sessionId:'cfg-isolated',configOptions:[
        {id:'model',name:'Model',type:'select',currentValue:'a',options:[{value:'a',name:'A'},{value:'b',name:'B'}]}]});},
      'session/set_config_option'(frame,peer){peer.sendRaw({jsonrpc:'2.0',id:frame.id,error:{code:-32602,
        message:'config rejected',data:{reasonCode:'IDS',completion:'unproved',sessionRetained:false}}});},
    });
    await assert.rejects(f.core.setConfigOption(f.job.jobId,'model','b'),{code:'REMOTE_ERROR'});
    const pending=f.core.prompt(f.job.jobId,'test');await flush();
    if(remote) f.agent.sendRaw({jsonrpc:'2.0',id:f.prompts.at(-1).id,error:{code:-32000,message:'prompt rejected',
      data:{reasonCode:'REQUIREMENT',completion:'unproved',sessionRetained:false}}});
    else f.answer();
    const terminal=await pending;
    if(remote) assert.deepEqual(terminal.failure,{code:'REMOTE_ERROR',remoteCode:-32000,
      method:'session/prompt',updatesObserved:0,replaySafe:false,
      messageClass:'REQUIREMENT',completion:'unproved',sessionRetained:false});
    else {assert.equal(terminal.outcome,'SUCCEEDED');assert.equal(Object.hasOwn(terminal,'failure'),false);}
    await f.core.release(f.job.jobId);
    f.core.shutdown();
  }
});

async function fixture(options = {}, handlers = {}) {
  const pair = createInMemoryTransportPair(), clock = new ManualClock(), received = [];
  const prompts = [];
  const agent = new ScriptedAgent(pair.agent, { handlers: {
    "session/prompt"(frame) { prompts.push(frame); },
    ...handlers,
  } });
  const core = new AcpControlCore({ transport: pair.client, clock, connectionId: "recovery", coreInstanceId: "recovery",
    promptRequestTimeoutMs: 300_000, promptIdleTimeoutMs: 90_000,
    onSessionUpdate: (update, owner) => received.push({ update, owner }), ...options });
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace" });
  return { core, clock, agent, job, received, prompts,
    async update(update, sessionId = job.sessionId) {
      agent.sendNotification("session/update", { sessionId, update }); await flush();
    },
    answer(stopReason = "end_turn", index = prompts.length - 1) {
      agent.sendResult(prompts[index].id, { stopReason });
    },
    cancels() { return agent.received.filter((frame) => frame.method === "session/cancel").length; } };
}

test("strict steering never falls through to a new prompt and a cancelled turn keeps its session", async () => {
  let steerOutcome = { outcome: "injected" };
  const f = await fixture({}, {
    initialize(frame, agent) {
      agent.sendResult(frame.id, { protocolVersion: 1, _meta: { steering: { supported: true } } });
    },
    "_session/steering"(frame, agent) {
      assert.equal(frame.params._meta.steering.idleBehavior, "promptRequired");
      agent.sendResult(frame.id, steerOutcome);
    },
  });
  const jobId = f.job.jobId;
  assert.equal((await f.core.steerPrompt(jobId, "idle draft")).outcome, "noRunningTurn");
  const pending = f.core.prompt(jobId, "original turn");
  await flush();
  assert.deepEqual(f.core.turnControls(jobId), { interrupt: true, steer: true });
  assert.equal((await f.core.steerPrompt(jobId, "adjust scope")).outcome, "injected");
  steerOutcome = { outcome: "promptRequired", reason: "noRunningTurn" };
  assert.equal((await f.core.steerPrompt(jobId, "late draft")).outcome, "noRunningTurn");
  steerOutcome = { outcome: "startedNewTurn" };
  await assert.rejects(f.core.steerPrompt(jobId, "unexpected reply"), { code: "STEERING_UNCONFIRMED" });
  assert.equal(f.prompts.length, 1);

  f.core.cancel(jobId);
  assert.equal(f.core.turnControls(jobId).interrupt, false);
  await flush();
  assert.equal(f.cancels(), 1);
  f.answer("cancelled");
  const settled = await pending;
  assert.equal(settled.reason, "CANCELLED_BY_PARENT");
  assert.equal(settled.stopReason, "CANCEL_REQUESTED");
  const next = f.core.recoverSession(jobId);
  assert.equal(next.sessionId, f.job.sessionId);
  const correction = f.core.prompt(next.jobId, "separate correction");
  await flush();
  assert.equal(f.prompts.length, 2);
  assert.equal(f.prompts[1].params.sessionId, f.prompts[0].params.sessionId);
  assert.equal(f.agent.received.some(frame => frame.method === "session/close"), false);
  f.answer();
  assert.equal((await correction).outcome, "SUCCEEDED");
  f.agent.assertHealthy();
  await f.core.release(next.jobId);
  f.core.shutdown();
});

test("a racing natural completion never confirms turn cancellation", async () => {
  const f = await fixture();
  const pending = f.core.prompt(f.job.jobId, "turn racing completion");
  await flush();
  assert.equal(f.core.turnControls(f.job.jobId).steer, false);
  assert.equal((await f.core.steerPrompt(f.job.jobId, "unsupported steering draft")).outcome, "noRunningTurn");
  f.core.cancel(f.job.jobId);
  await flush();
  f.answer();
  assert.equal((await pending).reason, "CANCEL_RACE_UNRECONCILED");
  assert.equal(f.cancels(), 1);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.agent.received.some(frame => frame.method === "session/close"), false);
  await f.core.release(f.job.jobId);
  f.core.shutdown();
});

test("a deadline the agent acknowledges fails the turn, keeps the connection, and recovers the session", async () => {
  const f = await fixture();
  const pending = f.core.prompt(f.job.jobId, "slow");
  await flush();
  await f.update(chunk("partial "));
  f.clock.advance(90_000);
  await flush();
  assert.equal(f.cancels(), 1);
  assert.equal(f.core.state, "READY");
  f.answer("cancelled");
  const terminal = await pending;
  assert.equal(terminal.outcome, "FAILED");
  assert.equal(terminal.stopReason, "DEADLINE_EXPIRED");
  assert.equal(terminal.reason, "REQUEST_TIMEOUT");
  assert.deepEqual(terminal.failure, { code: "REQUEST_TIMEOUT", method: "session/prompt", deadline: "idle",
    updatesObserved: 1, replaySafe: false });
  assert.equal(f.core.state, "READY");
  assert.equal(f.clock.pendingCount, 0);
  assert.equal(f.core.observe(f.job.jobId).events.some((event) => event.type === "DEADLINE_EXPIRED"), true);
  assert.throws(() => f.core.continueSession(f.job.jobId), { code: "INVALID_TRANSITION" });
  const next = f.core.recoverSession(f.job.jobId, "after-deadline");
  assert.equal(next.sessionId, f.job.sessionId);
  assert.equal(next.phase, "BOUND");
  assert.equal(f.core.observe(f.job.jobId).releaseMode, "recovered");
  const again = f.core.prompt(next.jobId, "continue");
  await flush();
  f.answer();
  assert.equal((await again).outcome, "SUCCEEDED");
  assert.equal(f.prompts.length, 2);
  await f.core.release(next.jobId);
  f.core.shutdown();
});

test("an absolute deadline also cancels first and recovers when acknowledged", async () => {
  const f = await fixture({ promptIdleTimeoutMs: 300_000 });
  const pending = f.core.prompt(f.job.jobId, "slow");
  await flush();
  f.clock.advance(300_000);
  await flush();
  assert.equal(f.cancels(), 1);
  f.answer("cancelled");
  const terminal = await pending;
  assert.equal(terminal.failure.deadline, "absolute");
  assert.equal(f.core.state, "READY");
  const next = f.core.recoverSession(f.job.jobId);
  assert.equal(next.phase, "BOUND");
  await f.core.release(next.jobId);
  f.core.shutdown();
});

// Antigravity's logged cadence over one 3,950 s architect turn: 396 inter-step
// gaps under 60 s, then three silent phases of 968 s, 853 s and 637 s while it
// planned. AGY_PROMPT_IDLE_TIMEOUT_MS must clear the worst of them, or the host
// cancels a working turn and records the agent's own cancel text as the failure.
const AGY_OBSERVED_SILENCE_MS = 968_000;
const AGY_IDLE_TIMEOUT_MS = 1_200_000;
const AGY_PROMPT_REQUEST_TIMEOUT_MS = 1_800_000;

test("an Antigravity-shaped silent planning phase does not cancel a working turn", async () => {
  const f = await fixture({ promptRequestTimeoutMs: AGY_PROMPT_REQUEST_TIMEOUT_MS,
    promptIdleTimeoutMs: AGY_IDLE_TIMEOUT_MS, promptToolIdleTimeoutMs: AGY_IDLE_TIMEOUT_MS });
  const pending = f.core.prompt(f.job.jobId, "plan");
  await flush();
  await f.update(chunk("planning "));
  // The longest silence actually observed from the agent. Under the former
  // 300 s budget this advanced past the deadline and cancelled the turn.
  f.clock.advance(AGY_OBSERVED_SILENCE_MS);
  await flush();
  assert.equal(f.cancels(), 0, "a silent planning phase must not trigger session/cancel");
  assert.equal(f.core.state, "READY");
  await f.update(chunk("still planning "));
  f.answer();
  const terminal = await pending;
  assert.equal(terminal.outcome, "SUCCEEDED");
  assert.equal(f.cancels(), 0);
  assert.equal(f.clock.pendingCount, 0);
  await f.core.release(f.job.jobId);
  f.core.shutdown();
});

test("the AGY idle budget still trips on an agent that is genuinely dead", async () => {
  const f = await fixture({ promptRequestTimeoutMs: AGY_PROMPT_REQUEST_TIMEOUT_MS,
    promptIdleTimeoutMs: AGY_IDLE_TIMEOUT_MS, promptToolIdleTimeoutMs: AGY_IDLE_TIMEOUT_MS });
  const pending = f.core.prompt(f.job.jobId, "hang");
  await flush();
  f.clock.advance(AGY_IDLE_TIMEOUT_MS);
  await flush();
  assert.equal(f.cancels(), 1, "raising the budget must not disable the tripwire");
  f.answer("cancelled");
  const terminal = await pending;
  assert.equal(terminal.outcome, "FAILED");
  assert.equal(terminal.reason, "REQUEST_TIMEOUT");
  assert.equal(terminal.failure.deadline, "idle");
  // The absolute ceiling still backstops a turn that never answers at all.
  assert.ok(AGY_IDLE_TIMEOUT_MS < AGY_PROMPT_REQUEST_TIMEOUT_MS);
  assert.equal(f.core.state, "READY");
  await f.core.release(f.job.jobId);
  f.core.shutdown();
});

test("a cancel the agent never answers faults after the grace period with a cancel deadline", async () => {
  const f = await fixture();
  const pending = f.core.prompt(f.job.jobId, "hang");
  await flush();
  f.core.cancel(f.job.jobId);
  await flush();
  assert.equal(f.cancels(), 1);
  f.clock.advance(14_999);
  await flush();
  assert.equal(f.core.state, "READY");
  f.clock.advance(1);
  const terminal = await pending;
  assert.equal(f.core.state, "FAULTED");
  assert.equal(terminal.outcome, "FAILED");
  assert.equal(terminal.reason, "REQUEST_TIMEOUT");
  assert.equal(terminal.failure.deadline, "cancel");
  assert.equal(f.clock.pendingCount, 0);
});

test("an acknowledged cancel keeps the session and the next prompt continues it", async () => {
  const f = await fixture();
  const pending = f.core.prompt(f.job.jobId, "long");
  await flush();
  await f.update(chunk("some "));
  f.core.cancel(f.job.jobId);
  f.answer("cancelled");
  const terminal = await pending;
  assert.equal(terminal.outcome, "CANCELLED");
  assert.equal(terminal.reason, "CANCELLED_BY_PARENT");
  assert.equal(terminal.completeness, "COMPLETE");
  assert.equal(f.clock.pendingCount, 0);
  const next = f.core.recoverSession(f.job.jobId);
  const again = f.core.prompt(next.jobId, "resume");
  await flush();
  f.answer();
  assert.equal((await again).outcome, "SUCCEEDED");
  const continued = f.core.continueSession(next.jobId);
  await f.core.release(continued.jobId);
  f.core.shutdown();
});

test("OpenCode retry updates are prompt-scoped and an error retains only bounded retry fields", async () => {
  const observed = [];
  const f = await fixture({ onOpenCodeRetry: (retry, jobId) => observed.push({ retry, jobId }) });
  const jobId = f.job.jobId;
  const nextRetryAt = "2026-10-02T12:00:05.000Z";
  const retry = (value) => ({ sessionUpdate: "session_info_update", _meta: { "opencode/retry": value } });
  const scheduled = retry({ attempt: 1, nextRetryAt, error: { message: "provider detail", status: 429 } });
  await f.update(scheduled);
  assert.equal(observed.length, 0);

  const pending = f.core.prompt(jobId, "test");
  await flush();
  await f.update(scheduled, "unrelated-session");
  await f.update(retry({ attempt: "1" }));
  assert.equal(observed.length, 0);
  await f.update(scheduled);
  await f.update({ sessionUpdate: "session_info_update", title: "A new title" });
  assert.deepEqual(observed, [{ retry: { attempt: 1, nextRetryAt }, jobId }]);
  await f.update(retry(null));
  await f.update(retry({ attempt: 2, nextRetryAt: "invalid" }));
  assert.deepEqual(observed.slice(1), [{ retry: null, jobId }, { retry: { attempt: 2, nextRetryAt: null }, jobId }]);
  assert.equal(f.prompts.length, 1);

  f.agent.sendRaw({ jsonrpc: "2.0", id: f.prompts[0].id,
    error: { code: -32000, message: "provider detail",
      data: { status: 429, retryAfterMs: 5000, response: { body: "provider body" } } },
  });
  const terminal = await pending;
  assert.deepEqual(observed.at(-1), { retry: null, jobId });
  assert.equal(terminal.reason, "REMOTE_ERROR");
  assert.equal(terminal.failure.status, 429);
  assert.equal(terminal.failure.retryAfterMs, 5000);
  assert.equal(terminal.failure.replaySafe, false);
  assert.equal(Object.hasOwn(terminal.failure, "response"), false);
  const recovered = f.core.recoverSession(jobId);
  assert.equal(recovered.sessionId, f.job.sessionId);
  assert.equal(f.prompts.length, 1);
  await f.core.release(recovered.jobId);
  f.core.shutdown();
});

test("OpenCode retry clears on success and transport loss without replay", async () => {
  for (const transportLost of [false, true]) {
    const observed = [];
    const f = await fixture({ onOpenCodeRetry: (retry) => observed.push(retry) });
    const pending = f.core.prompt(f.job.jobId, "test");
    await flush();
    await f.update({ sessionUpdate: "session_info_update", _meta: { "opencode/retry": { attempt: 1 } } });
    if (transportLost) f.agent.close();
    else { await f.update(chunk("done")); f.answer(); }
    const terminal = await pending;
    assert.deepEqual(observed, [{ attempt: 1, nextRetryAt: null }, null]);
    assert.equal(f.prompts.length, 1);
    if (transportLost) {
      assert.equal(terminal.reason, "TRANSPORT_LOST");
      assert.equal(terminal.failure.replaySafe, false);
      assert.throws(() => f.core.recoverSession(f.job.jobId));
    } else {
      assert.equal(terminal.outcome, "SUCCEEDED");
      await f.core.release(f.job.jobId);
    }
    f.core.shutdown();
  }
});

test("a provider error and a refusal end the turn only", async () => {
  for (const mode of ["error", "refusal", "max_tokens"]) {
    const f = await fixture();
    const pending = f.core.prompt(f.job.jobId, "x");
    await flush();
    if (mode === "error") f.agent.sendRaw(rpcError(f.prompts[0].id, -32000, "provider unavailable"));
    else f.answer(mode);
    const terminal = await pending;
    assert.equal(f.core.state, "READY");
    assert.equal(terminal.reason, mode === "error" ? "REMOTE_ERROR" : mode === "refusal" ? "AGENT_REFUSAL" : "MAX_TOKENS");
    const next = f.core.recoverSession(f.job.jobId);
    const again = f.core.prompt(next.jobId, "retry by the owner");
    await flush();
    f.answer();
    assert.equal((await again).outcome, "SUCCEEDED");
    await f.core.release(f.core.continueSession(next.jobId).jobId);
    f.core.shutdown();
  }
});

test("recovery is refused after a connection fault, after success, and after release", async () => {
  const succeeded = await fixture();
  const done = succeeded.core.prompt(succeeded.job.jobId, "ok");
  await flush(); succeeded.answer();
  await done;
  assert.throws(() => succeeded.core.recoverSession(succeeded.job.jobId), { code: "INVALID_TRANSITION" });
  const next = succeeded.core.continueSession(succeeded.job.jobId);
  await succeeded.core.release(next.jobId);
  assert.throws(() => succeeded.core.recoverSession(next.jobId), { code: "INVALID_TRANSITION" });
  succeeded.core.shutdown();

  const faulted = await fixture();
  const pending = faulted.core.prompt(faulted.job.jobId, "hang");
  await flush();
  faulted.clock.advance(90_000); await flush(); faulted.clock.advance(15_000);
  await pending;
  assert.equal(faulted.core.state, "FAULTED");
  assert.throws(() => faulted.core.recoverSession(faulted.job.jobId), { code: "INVALID_TRANSITION" });
});

test("agent-private notifications and non-JSON-RPC frames are counted and never fatal", async () => {
  const f = await fixture();
  const pending = f.core.prompt(f.job.jobId, "x");
  await flush();
  f.agent.sendRaw(rpcNotification("_private/heartbeat", { n: 1 }));
  f.agent.sendRaw(rpcNotification("session/log", { sessionId: f.job.sessionId, level: "info" }));
  f.agent.sendRaw({ level: 30, msg: "pino line", time: 1 });
  f.agent.sendRaw("a bare string");
  await flush();
  assert.equal(f.core.state, "READY");
  assert.deepEqual({ ...f.core.diagnostics }, { nonJsonRpc: 2, notifications: 2, unknownSessionUpdates: 0,
    strayUpdates: 0, postTerminalUpdates: 0, ignoredFrameBound: 65_536 });
  await f.update(chunk("reply"));
  f.answer();
  assert.equal((await pending).outcome, "SUCCEEDED");
  assert.equal(f.received.length, 1);
  await f.core.release(f.job.jobId);
  f.core.shutdown();
});

test("a malformed JSON-RPC frame from the peer still faults the connection", async () => {
  const f = await fixture();
  const pending = f.core.prompt(f.job.jobId, "x");
  await flush();
  f.agent.sendRaw({ jsonrpc: "2.0", id: "x", method: "session/update", params: {} });
  const terminal = await pending;
  assert.equal(f.core.state, "FAULTED");
  assert.equal(terminal.reason, "MALFORMED_MESSAGE");
});

test("trailing tool and usage updates after the result frame keep the turn complete", async () => {
  const f = await fixture();
  const pending = f.core.prompt(f.job.jobId, "x");
  await flush();
  await f.update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "read", status: "in_progress" });
  await f.update(chunk("answer"));
  f.answer();
  const terminal = await pending;
  assert.equal(terminal.admissible, true);
  await f.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
  await f.update({ sessionUpdate: "usage_update", used: 10, size: 100 });
  await f.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "done thinking" } });
  const observed = f.core.observe(f.job.jobId);
  assert.equal(observed.terminal.completeness, "COMPLETE");
  assert.equal(observed.terminal.admissible, true);
  assert.equal(f.core.diagnostics.postTerminalUpdates, 3);
  const next = f.core.continueSession(f.job.jobId);
  // A chunk that belongs to the finished turn but arrives after continuation
  // is withheld from the new job without ending the connection.
  await f.update(chunk("late tail"));
  assert.equal(f.core.state, "READY");
  assert.equal(f.core.diagnostics.strayUpdates, 1);
  assert.equal(f.core.observe(next.jobId).updateCount, 0);
  const again = f.core.prompt(next.jobId, "next");
  await flush();
  f.answer();
  assert.equal((await again).outcome, "SUCCEEDED");
  await f.core.release(f.core.continueSession(next.jobId).jobId);
  f.core.shutdown();
});

test('late reply text after a terminal turn reports metadata without the text', async () => {
  const notices = [];
  const f = await fixture({ onUnexpectedOutput: notice => notices.push(notice) });
  const pending = f.core.prompt(f.job.jobId, 'first'); await flush();
  await f.update(chunk('answer')); f.answer(); await pending;
  await f.update(chunk('private-late-content'));
  assert.deepEqual(notices, [{ reason: 'POST_TERMINAL_OUTPUT', jobId: f.job.jobId }]);
  assert.equal(JSON.stringify(notices).includes('private-late-content'), false);
  await f.core.release(f.job.jobId); f.core.shutdown();
});

test('late reply text between turns reports the prior job without the text', async () => {
  const notices = [];
  const f = await fixture({ onUnexpectedOutput: notice => notices.push(notice) });
  await f.update(chunk('pre-prompt stray'));
  assert.deepEqual(notices, [], 'a session without a prior turn has no prior output to invalidate');
  const pending = f.core.prompt(f.job.jobId, 'first'); await flush();
  await f.update(chunk('answer')); f.answer(); await pending;
  const next = f.core.continueSession(f.job.jobId);
  await f.update(chunk(''));
  assert.deepEqual(notices, [], 'empty updates do not lose content');
  await f.update(chunk('private-between-turns-content'));
  assert.deepEqual(notices, [{ reason: 'BETWEEN_TURNS_OUTPUT', jobId: f.job.jobId }]);
  assert.equal(JSON.stringify(notices).includes('private-between-turns-content'), false);
  assert.equal(f.core.observe(next.jobId).updateCount, 0);
  await f.core.release(next.jobId); f.core.shutdown();
});

test('whitespace-only late reply text is reported without its contents', async t => {
  for (const phase of ['terminal', 'between-turns']) await t.test(phase, async () => {
    const notices = [];
    const f = await fixture({ onUnexpectedOutput: notice => notices.push(notice) });
    const pending = f.core.prompt(f.job.jobId, 'first'); await flush();
    await f.update(chunk('answer')); f.answer(); await pending;
    const job = phase === 'terminal' ? f.job : f.core.continueSession(f.job.jobId);
    await f.update(chunk('\n  '));
    assert.deepEqual(notices, [{ reason: phase === 'terminal' ? 'POST_TERMINAL_OUTPUT' : 'BETWEEN_TURNS_OUTPUT',
      jobId: f.job.jobId }]);
    await f.core.release(job.jobId); f.core.shutdown();
  });
});

test('a failed unexpected-output callback faults the core without leaking its error', async t => {
  for (const variant of ['sync', 'async']) await t.test(variant, async () => {
    const f = await fixture({ onUnexpectedOutput: () => {
      if (variant === 'sync') throw Error('private-callback-error');
      return Promise.reject(Error('private-callback-error'));
    } });
    const pending = f.core.prompt(f.job.jobId, 'first'); await flush();
    await f.update(chunk('answer')); f.answer(); await pending;
    const next = f.core.continueSession(f.job.jobId);
    await f.update(chunk('late')); await flush();
    assert.equal(f.core.state, 'FAULTED');
    assert.equal(f.core.observe(next.jobId).terminal.reason, 'OUTPUT_PERSISTENCE_FAILED');
    assert.equal(JSON.stringify(f.core.observe(next.jobId)).includes('private-callback-error'), false);
    f.core.shutdown();
  });
});

test('late text after recovering a failed turn names the prior job', async () => {
  const notices = [];
  const f = await fixture({ onUnexpectedOutput: notice => notices.push(notice) });
  const pending = f.core.prompt(f.job.jobId, 'slow'); await flush();
  f.clock.advance(90_000); await flush(); f.answer('cancelled'); await pending;
  const next = f.core.recoverSession(f.job.jobId);
  await f.update(chunk('late after recovery'));
  assert.deepEqual(notices, [{ reason: 'BETWEEN_TURNS_OUTPUT', jobId: f.job.jobId }]);
  await f.core.release(next.jobId); f.core.shutdown();
});

test("a rejected config option leaves the job bound and the connection ready", async () => {
  const f = await fixture({}, {
    "session/new"(frame, scripted) {
      scripted.sendResult(frame.id, { sessionId: "cfg-session", configOptions: [
        { id: "model", name: "Model", type: "select", currentValue: "a", options: [{ value: "a", name: "A" }, { value: "b", name: "B" }] }] });
    },
    "session/set_config_option"(frame, scripted) {
      scripted.sendRaw(rpcError(frame.id, -32602, "model b is not available on this plan"));
    },
  });
  await assert.rejects(f.core.setConfigOption(f.job.jobId, "model", "b"), { code: "REMOTE_ERROR" });
  assert.equal(f.core.state, "READY");
  const observed = f.core.observe(f.job.jobId);
  assert.equal(observed.phase, "BOUND");
  assert.equal(observed.events.at(-1).type, "CONFIG_REJECTED");
  const pending = f.core.prompt(f.job.jobId, "x");
  await flush();
  f.answer();
  assert.equal((await pending).outcome, "SUCCEEDED");
  await f.core.release(f.job.jobId);
  f.core.shutdown();
});

test("an unknown session on set_config_option faults instead of a live config refusal", async () => {
  for (const shape of [
    { code: -32602, message: "Unknown session", data: { sessionKnown: false } },
    { code: -32602, message: "Unknown session" },
    // Structured marker alone is enough even if the wording drifts.
    { code: -32000, message: "session identity lost", data: { sessionKnown: false } },
  ]) {
    const f = await fixture({}, {
      "session/new"(frame, scripted) {
        scripted.sendResult(frame.id, { sessionId: "gone-session", configOptions: [
          { id: "model", name: "Model", type: "select", currentValue: "a", options: [{ value: "a", name: "A" }, { value: "b", name: "B" }] }] });
      },
      "session/set_config_option"(frame, scripted) {
        scripted.sendRaw({ jsonrpc: "2.0", id: frame.id, error: {
          code: shape.code, message: shape.message, ...(shape.data ? { data: shape.data } : {}),
        } });
      },
    });
    await assert.rejects(f.core.setConfigOption(f.job.jobId, "model", "b"), (error) => {
      assert.equal(error.code, "SESSION_UNKNOWN");
      assert.equal(error.sessionKnown, false);
      assert.equal(error.remoteCode, shape.code);
      assert.equal(error.failure.sessionKnown, false);
      assert.equal(error.failure.remoteCode, shape.code);
      assert.equal(error.failure.method, "session/set_config_option");
      return true;
    });
    assert.equal(f.core.state, "FAULTED");
    const observed = f.core.observe(f.job.jobId);
    assert.notEqual(observed.events.at(-1)?.type, "CONFIG_REJECTED");
    assert.equal(observed.events.some((event) => event.type === "CONNECTION_FAULT"), true);
    f.core.shutdown();
  }
});

test("an oversized prompt is refused before the wire without faulting the connection", async () => {
  const pair = createInMemoryTransportPair();
  const clock = new ManualClock();
  const agent = new ScriptedAgent(pair.agent);
  let refuseNext = false;
  const transport = { send(frame) {
    if (refuseNext && frame.method === "session/prompt") {
      refuseNext = false;
      const error = new Error("outbound ACP frame exceeds the configured byte limit");
      error.code = "FRAME_TOO_LARGE";
      throw error;
    }
    pair.client.send(frame);
  }, onMessage: (h) => pair.client.onMessage(h), onClose: (h) => pair.client.onClose(h), close: (r) => pair.client.close(r) };
  const core = new AcpControlCore({ transport, clock, connectionId: "big", coreInstanceId: "big" });
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace" });
  refuseNext = true;
  await assert.rejects(core.prompt(job.jobId, "x".repeat(10)), { code: "FRAME_TOO_LARGE" });
  assert.equal(core.state, "READY");
  assert.equal(core.observe(job.jobId).phase, "BOUND");
  assert.equal(clock.pendingCount, 0);
  const terminal = await core.prompt(job.jobId, "small");
  assert.equal(terminal.outcome, "SUCCEEDED");
  await core.release(job.jobId);
  core.shutdown();
  agent.assertHealthy();
});

test("transport write failures retain only a fixed host failure category", async () => {
  const cases = [
    { error: Object.assign(new Error("private host detail"), { code: "TRUSTED_HOST_AUTHORITY_CHANGED" }),
      cause: "trusted-host-authority-changed" },
    { error: new Error("ACP_TOOL_PROMPT_OVERLAP"), cause: "project-tool-prompt-overlap" },
    { error: Object.assign(new Error("private tool detail"), { code: "OWNER_MCP_PROMPT_OVERLAP" }),
      cause: "owner-mcp-prompt-overlap" },
    { error: Object.assign(new Error("private unknown detail"), { code: "PRIVATE_CODE" }), cause: null },
  ];
  for (const { error, cause } of cases) {
    const pair = createInMemoryTransportPair();
    const clock = new ManualClock();
    const agent = new ScriptedAgent(pair.agent);
    const transport = { send(frame) {
      if (frame.method === "session/prompt") throw error;
      pair.client.send(frame);
    }, onMessage: h => pair.client.onMessage(h), onClose: h => pair.client.onClose(h),
    close: r => pair.client.close(r) };
    const core = new AcpControlCore({ transport, clock, connectionId: "failure", coreInstanceId: "failure" });
    await core.initialize();
    const job = await core.createSession({ cwd: "/workspace" });
    const terminal = await core.prompt(job.jobId, "do work");
    assert.equal(terminal.reason, "TRANSPORT_WRITE_FAILED");
    assert.equal(terminal.failure.replaySafe, false);
    assert.equal(terminal.failure.transportCause ?? null, cause);
    assert.doesNotMatch(JSON.stringify(terminal), /private|PRIVATE_CODE/);
    assert.equal(agent.received.some(frame => frame.method === "session/prompt"), false);
    assert.equal(core.state, "FAULTED");
    core.shutdown();
  }
});

test("a proven pre-write prompt refusal keeps the session without replaying it", async () => {
  const pair = createInMemoryTransportPair();
  const clock = new ManualClock();
  const agent = new ScriptedAgent(pair.agent);
  let refuse = true;
  const transport = { send(frame) {
    if (frame.method === "session/prompt" && refuse) {
      refuse = false;
      throw beforePromptWriteRefusal(Object.assign(new Error("private host detail"),
        { code: "TRUSTED_HOST_AUTHORITY_CHANGED" }));
    }
    pair.client.send(frame);
  }, onMessage: h => pair.client.onMessage(h), onClose: h => pair.client.onClose(h),
  close: r => pair.client.close(r) };
  const core = new AcpControlCore({ transport, clock, connectionId: "before-write", coreInstanceId: "before-write",
    recoverPreWriteRefusals: true });
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace" });
  await assert.rejects(core.prompt(job.jobId, "first"), error =>
    error.code === "PROMPT_PRE_WRITE_REFUSED" && error.transportCause === "trusted-host-authority-changed");
  assert.equal(core.state, "READY");
  assert.equal(core.observe(job.jobId).phase, "BOUND");
  assert.equal(agent.received.filter(frame => frame.method === "session/prompt").length, 0);
  assert.equal(clock.pendingCount, 0);
  const result = await core.prompt(job.jobId, "owner-directed follow-up");
  assert.equal(result.outcome, "SUCCEEDED");
  assert.equal(agent.received.filter(frame => frame.method === "session/prompt").length, 1);
  await core.release(job.jobId);
  core.shutdown();
});

test("an unproved pre-write claim still faults the transport", async () => {
  const pair = createInMemoryTransportPair();
  const clock = new ManualClock();
  const agent = new ScriptedAgent(pair.agent);
  const transport = { send(frame) {
    if (frame.method === "session/prompt") throw Object.assign(new Error("unknown write failure"),
      { code: "TRUSTED_HOST_AUTHORITY_CHANGED", refusedBeforeWrite: true });
    pair.client.send(frame);
  }, onMessage: h => pair.client.onMessage(h), onClose: h => pair.client.onClose(h),
  close: r => pair.client.close(r) };
  const core = new AcpControlCore({ transport, clock, connectionId: "unproved", coreInstanceId: "unproved",
    recoverPreWriteRefusals: true });
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace" });
  const terminal = await core.prompt(job.jobId, "do work");
  assert.equal(terminal.reason, "TRANSPORT_WRITE_FAILED");
  assert.equal(terminal.failure.replaySafe, false);
  assert.equal(core.state, "FAULTED");
  assert.equal(agent.received.some(frame => frame.method === "session/prompt"), false);
  core.shutdown();
});

test("a pre-write refusal proof cannot be reused for a later write", async () => {
  const pair = createInMemoryTransportPair();
  const agent = new ScriptedAgent(pair.agent);
  const clock = new ManualClock();
  const error = beforePromptWriteRefusal(new Error("first authority check failed"));
  const transport = { send(frame) {
    if (frame.method === "session/prompt") throw error;
    pair.client.send(frame);
  }, onMessage: h => pair.client.onMessage(h), onClose: h => pair.client.onClose(h),
  close: r => pair.client.close(r) };
  const core = new AcpControlCore({ transport, clock, connectionId: "once", coreInstanceId: "once",
    recoverPreWriteRefusals: true });
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace" });
  await assert.rejects(core.prompt(job.jobId, "first"), { code: "PROMPT_PRE_WRITE_REFUSED" });
  const second = await core.prompt(job.jobId, "second");
  assert.equal(second.reason, "TRANSPORT_WRITE_FAILED");
  assert.equal(second.failure.replaySafe, false);
  assert.equal(core.state, "FAULTED");
  assert.equal(agent.received.some(frame => frame.method === "session/prompt"), false);
  core.shutdown();
});

test("the ignored-frame bound is enforced and initialize honors its own deadline", async () => {
  const f = await fixture();
  for (let i = 0; i < 65_536; i++) f.agent.sendRaw({ noise: i });
  await flush();
  assert.equal(f.core.state, "READY");
  f.agent.sendRaw({ noise: "one too many" });
  await flush();
  assert.equal(f.core.state, "FAULTED");

  const pair = createInMemoryTransportPair();
  const delays = [];
  const manual = new ManualClock();
  const clock = { schedule: (cb, ms) => { delays.push(ms); return manual.schedule(cb, ms); }, cancel: (t) => manual.cancel(t) };
  new ScriptedAgent(pair.agent);
  const core = new AcpControlCore({ transport: pair.client, clock, connectionId: "init", coreInstanceId: "init",
    initializeTimeoutMs: 120_000 });
  await core.initialize();
  assert.deepEqual(delays, [120_000]);
  for (const initializeTimeoutMs of [99, 300_001, 1.5]) {
    assert.throws(() => new AcpControlCore({ transport: createInMemoryTransportPair().client, clock,
      connectionId: "bad", coreInstanceId: "bad", initializeTimeoutMs }), { code: "INVALID_CONFIGURATION" });
  }
  for (const promptCancelGraceMs of [999, 120_001]) {
    assert.throws(() => new AcpControlCore({ transport: createInMemoryTransportPair().client, clock,
      connectionId: "bad", coreInstanceId: "bad", promptCancelGraceMs }), { code: "INVALID_CONFIGURATION" });
  }
});

test("steering handoff preserves both reply orders and a cancelled turn", async () => {
  for (const order of ["steer-first", "prompt-first", "cancel-first"]) {
    let steerId;
    const f = await fixture({}, {
      initialize(frame, agent) {
        agent.sendResult(frame.id, { protocolVersion: 1, _meta: { steering: { supported: true } } });
      },
      "_session/steering"(frame) { steerId = frame.id; },
    });
    try {
      const { jobId, sessionId } = f.job;
      let promptSettled = false;
      const turn = f.core.prompt(jobId, "initial").then(result => { promptSettled = true; return result; });
      await flush();
      const steer = f.core.steerPrompt(jobId, "adjust");
      await flush();
      const cancelled = order === "cancel-first";
      if (cancelled) f.core.cancel(jobId);
      if (order === "steer-first") {
        f.agent.sendResult(steerId, { outcome: "injected" });
        assert.equal((await steer).outcome, "injected");
      }
      if (!cancelled) await f.update(chunk("completed"));
      f.answer(cancelled ? "cancelled" : "end_turn");
      await flush();
      if (order !== "steer-first") {
        assert.equal(promptSettled, false);
        assert.equal(f.core.turnControls(jobId).steer, false);
        f.agent.sendResult(steerId, { outcome: "promptRequired", reason: "noRunningTurn" });
        assert.equal((await steer).outcome, "noRunningTurn");
      }
      await turn;
      const next = cancelled ? f.core.recoverSession(jobId) : f.core.continueSession(jobId);
      assert.equal(next.sessionId, sessionId);
      await f.core.release(next.jobId);
    } finally {
      f.core.shutdown();
    }
  }
});

test("steering deadline preserves the active connection and retires a late reply", async () => {
  let steerId;
  const f = await fixture({ requestTimeoutMs: 100 }, {
    initialize(frame, agent) {
      agent.sendResult(frame.id, { protocolVersion: 1, _meta: { steering: { supported: true } } });
    },
    "_session/steering"(frame) { steerId = frame.id; },
  });
  try {
    const { jobId, sessionId } = f.job;
    const turn = f.core.prompt(jobId, "initial");
    await flush();
    const rejected = assert.rejects(f.core.steerPrompt(jobId, "adjust"), { code: "STEERING_UNCONFIRMED" });
    await flush();
    f.clock.advance(100);
    await rejected;
    f.agent.sendResult(steerId, { outcome: "injected" });
    await f.update(chunk("completed"));
    f.answer();
    assert.equal((await turn).outcome, "SUCCEEDED");
    const next = f.core.continueSession(jobId);
    assert.equal(next.sessionId, sessionId);
    await f.core.release(next.jobId);
  } finally {
    f.core.shutdown();
  }
});

test("resume CWD comes only from the consumed response", async () => {
  let acceptedCwd;
  const f = await fixture({ hostCapabilities: [
    "session.new", "session.prompt", "session.cancel", "session.update", "session.resume",
  ] }, {
    initialize(frame, agent) {
      agent.sendResult(frame.id, { protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {} } } });
    },
    "session/resume"(frame, agent) {
      agent.sendRaw({ jsonrpc: "1.0", id: frame.id, result: { cwd: "/ignored" } });
      agent.sendResult(frame.id, acceptedCwd ? { cwd: acceptedCwd } : {});
      agent.sendResult(frame.id, { cwd: "/duplicate" });
    },
  });
  try {
    const first = await f.core.resumeSession({ sessionId: "saved-one", cwd: "/requested" });
    assert.equal(first.resumeCwd, undefined);
    await f.core.release(first.jobId);
    acceptedCwd = "/accepted";
    const second = await f.core.resumeSession({ sessionId: "saved-two", cwd: "/requested" });
    assert.equal(second.resumeCwd, "/accepted");
    await f.core.release(second.jobId);
  } finally {
    await f.core.release(f.job.jobId);
    f.core.shutdown();
  }
});
