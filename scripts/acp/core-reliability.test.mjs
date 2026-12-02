import assert from "node:assert/strict";
import test from "node:test";
import { AcpControlCore, appendSessionUpdate } from "./core.mjs";
import { createInMemoryTransportPair } from "./in-memory-transport.mjs";
import { StdioJsonRpcTransport } from "./stdio-transport.mjs";
import { ManualClock } from "./lab/manual-clock.mjs";
import { ScriptedAgent } from "./lab/scripted-agent.mjs";

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const chunk = (text = "x", kind = "agent_message_chunk") => ({ sessionUpdate: kind, content: { type: "text", text } });
const remoteFailureFrame = (id, data = {}) => ({ jsonrpc: "2.0", id, error: {
  code: -32000, message: "private tool/path Bearer secret-value", data,
} });
async function fixture(options = {}) {
  const pair = createInMemoryTransportPair(), clock = new ManualClock(), received = [];
  let request;
  const agent = new ScriptedAgent(pair.agent, { handlers: {
    "session/prompt"(frame) { request = frame; },
  } });
  const core = new AcpControlCore({ transport: pair.client, clock, connectionId: "reliable", coreInstanceId: "reliable",
    promptRequestTimeoutMs: 300_000, promptIdleTimeoutMs: 90_000,
    onSessionUpdate: (update, owner) => received.push({ update, owner }), ...options });
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace" });
  const pending = core.prompt(job.jobId, "test");
  await flush();
  return { core, clock, agent, job, pending, received,
    async update(update, sessionId = job.sessionId) {
      agent.sendNotification("session/update", { sessionId, update }); await flush();
    },
    async done() { agent.sendResult(request.id, { stopReason: "end_turn" }); return pending; } };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function observeSettlement(promise) {
  const state = { settled: false };
  promise.then(() => { state.settled = true; }, () => { state.settled = true; });
  return state;
}

test("prompt response observation carries only the exact wire response identity", async () => {
  const observations = [];
  const f = await fixture({ onPromptResponse: (observation) => observations.push(observation) });
  const request = f.agent.received.find((frame) => frame.method === "session/prompt");
  const terminal = await f.done();
  assert.equal(terminal.outcome, "SUCCEEDED");
  assert.deepEqual(observations, [{
    schemaVersion: 1,
    requestId: request.id,
    jobId: f.job.jobId,
    sessionId: f.job.sessionId,
    responseKind: "result",
    wireStopReason: "end_turn",
    errorCode: null,
  }]);
  await f.core.release(f.job.jobId);
  f.core.shutdown();
});

async function outputFenceFixture() {
  const calls = [];
  const f = await fixture({
    onSessionUpdate(update, owner) {
      const ack = deferred();
      calls.push({ update, owner, ack });
      return ack.promise;
    },
  });
  return { f, calls };
}

test("prompt RPC failure retains only fixed diagnostics before a following connection fault", async () => {
  for (const close of [false, true]) {
    const f = await fixture();
    const id = f.agent.received.find(frame => frame.method === "session/prompt").id;
    f.agent.sendRaw(remoteFailureFrame(id, { reasonCode: "REQUIREMENT", completion: "unproved",
      reasonDetail: "REQUIREMENT_SOURCE_INDEX_TYPE",
      sessionRetained: false, path: "/private/path", toolName: "private-tool", token: "secret-value" }));
    if (close) f.agent.close(); // close is queued ahead of the rejected promise continuation
    const terminal = await f.pending;
    assert.deepEqual(terminal.failure, { code: "REMOTE_ERROR", remoteCode: -32000,
      method: "session/prompt", updatesObserved: 0, replaySafe: false,
      messageClass: "REQUIREMENT", reasonDetail: "REQUIREMENT_SOURCE_INDEX_TYPE", completion: "unproved", sessionRetained: false });
    assert.equal(terminal.outcome, "FAILED"); assert.equal(terminal.admissible, false);
    assert.doesNotMatch(JSON.stringify(terminal), /private|secret|Bearer/);
    if (!close) await f.core.release(f.job.jobId);
    f.core.shutdown();
  }
});

test("unknown remote diagnostics are omitted and a prior timeout remains primary", async () => {
  const f = await fixture();
  const id = f.agent.received.find(frame => frame.method === "session/prompt").id;
  f.agent.sendRaw(remoteFailureFrame(id, { reasonCode: "MUSE_PRIVATE_SECRET_VALUE", completion: "private",
    sessionRetained: "secret-value", retryable: "secret-value", nested: { token: "secret-value" } }));
  const terminal = await f.pending;
  assert.deepEqual(terminal.failure, { code: "REMOTE_ERROR", remoteCode: -32000,
    method: "session/prompt", updatesObserved: 0, replaySafe: false,
    messageClass: null, completion: null, sessionRetained: null });
  assert.doesNotMatch(JSON.stringify(terminal), /SECRET|private|secret/);
  await f.core.release(f.job.jobId);
  f.core.shutdown();
  const timeout = await fixture();
  timeout.clock.advance(90_000);
  const request = timeout.agent.received.find(frame => frame.method === "session/prompt");
  timeout.agent.sendRaw(remoteFailureFrame(request.id, { reasonCode: "REQUIREMENT", reasonDetail: "REQUIREMENT_KEYS", completion: "unproved" }));
  const timed = await timeout.pending;
  assert.equal(timed.failure.code, "REQUEST_TIMEOUT");
  assert.equal(timed.failure.messageClass, undefined);
  assert.equal(timed.failure.reasonDetail, undefined);
  await timeout.core.release(timeout.job.jobId);
  timeout.core.shutdown();
});

test("prompt predicate diagnostics require a finite code matching the failure category", async () => {
  const cases = [
    ['REQUIREMENT','REQUIREMENT_SOURCE_INDEX_NEGATIVE',true],
    ['IDS','TOOL_CALL_ID_TYPE',true], ['FLAGS','PROTECTED_WRITE_TYPE',true],
    ['RAW_ARGS_BOUND','RAW_ARGS_LENGTH',true], ['CHOICES_BOUND','CHOICES_TYPE',true],
    ['NO_TURN','REQUEST_ABSENT',false], ['FLAGS','APPROVAL_ID_EMPTY',false],
    ['private-code','REQUEST_ABSENT',false], ['REQUIREMENT',{secret:'private-value'},false],
    ['REQUIREMENT','private-value'.repeat(65536),false], ['REQUIREMENT',null,false],
  ];
  for (const [reasonCode, reasonDetail, retained] of cases) {
    const f = await fixture(), id = f.agent.received.find(frame=>frame.method==='session/prompt').id;
    f.agent.sendRaw(remoteFailureFrame(id,{reasonCode,reasonDetail,completion:'unproved',sessionRetained:false}));
    const terminal = await f.pending;
    assert.equal(Object.hasOwn(terminal.failure,'reasonDetail'),retained);
    if (retained) assert.equal(terminal.failure.reasonDetail,reasonDetail);
    assert.equal(terminal.outcome,'FAILED'); assert.equal(terminal.admissible,false);
    assert.doesNotMatch(JSON.stringify(terminal),/private|secret|Bearer/);
    await f.core.release(f.job.jobId); f.core.shutdown();
  }
});

test("real transport losses retain a safe cause and process exit status", async () => {
  for (const mode of ["exit", "signal", "overflow"]) {
    const script = `
      const readline = require('node:readline');
      readline.createInterface({ input: process.stdin }).on('line', line => {
        const request = JSON.parse(line);
        const send = result => process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:request.id, result}) + '\\n');
        if (request.method === 'initialize') send({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
        else if (request.method === 'session/new') send({ sessionId: 'fixture-session' });
        else if (request.method === 'session/prompt') {
          if (${JSON.stringify(mode)} === 'exit') process.exit(23);
          else if (${JSON.stringify(mode)} === 'signal') process.kill(process.pid, 'SIGTERM');
          else { process.stdout.write('x'.repeat(2048)); setInterval(() => {}, 1000); }
        }
      });`;
    const transport = new StdioJsonRpcTransport({ command: process.execPath, args: ["-e", script],
      env: { PATH: "/usr/bin:/bin" }, expectedExecutables: [process.execPath], maxFrameBytes: 1024 });
    let core;
    try {
      core = new AcpControlCore({ transport, connectionId: "loss-test", coreInstanceId: "loss-test",
        clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout } });
      await transport.ready();
      await core.initialize();
      const job = await core.createSession({ cwd: "/workspace" });
      const terminal = await core.prompt(job.jobId, "test");
      assert.equal(terminal.failure.code, "TRANSPORT_LOST");
      assert.equal(terminal.failure.transportCause, mode === "overflow" ? "frame-overflow" : "process-exit");
      assert.equal(terminal.failure.transportExit, mode === "exit" ? "23" : mode === "signal" ? "SIGTERM" : undefined);
    } finally {
      core?.shutdown();
      transport.close();
      await transport.reap();
    }
  }
});

test("a fault before a delayed prompt error remains primary", async () => {
  const pair=createInMemoryTransportPair(),clock=new ManualClock();
  const agent=new ScriptedAgent(pair.agent,{handlers:{"session/prompt"(){}}});
  const delayed={send:frame=>pair.client.send(frame),close:()=>pair.client.close(),
    onClose:handler=>pair.client.onClose(handler),
    onMessage:handler=>pair.client.onMessage(frame=>queueMicrotask(()=>handler(frame)))};
  const core=new AcpControlCore({transport:delayed,clock,connectionId:'fault-first',coreInstanceId:'fault-first'});
  await core.initialize();const job=await core.createSession({cwd:'/workspace'});
  const pending=core.prompt(job.jobId,'test');await flush();
  agent.sendRaw(remoteFailureFrame(agent.received.find(frame=>frame.method==='session/prompt').id,
    {reasonCode:'REQUIREMENT',completion:'unproved',sessionRetained:false}));
  agent.close();const terminal=await pending;await flush();
  assert.equal(terminal.failure.code,'TRANSPORT_LOST');assert.equal(terminal.failure.messageClass,undefined);
  assert.equal(terminal.admissible,false);assert.equal(core.state,'FAULTED');core.shutdown();
});

test("thousands of chunks retain ordered callbacks, compact evidence and exact continuation", async () => {
  async function run(parts) {
    const f = await fixture();
    for (const text of parts) await f.update(chunk(text));
    const before = f.core.observe(f.job.jobId);
    assert.equal((await f.done()).completeness, "COMPLETE");
    const stream = before.events.find(e => e.stream)?.stream;
    assert.equal(stream.count, parts.length);
    assert.deepEqual(f.received.map(r => r.update.content.text), parts);
    assert.deepEqual(f.received.map(r => r.owner.eventSeq), parts.map((_, i) => stream.firstSeq + i));
    assert.ok(f.received.every(r => r.owner.phase === 'TURN_ACTIVE' && r.owner.stopIntent === 'NONE' && Object.isFrozen(r.owner)));
    assert.equal(stream.lastSeq, stream.firstSeq + parts.length - 1);
    assert.ok(before.eventCount < 10);
    const next = f.core.continueSession(f.job.jobId);
    assert.equal(next.sessionId, f.job.sessionId);
    await f.core.release(next.jobId);
    assert.equal(f.clock.pendingCount, 0);
    f.core.shutdown();
    return stream.digest;
  }
  const parts = Array(1200).fill("x");
  assert.equal(await run(parts), await run(parts));
  assert.notEqual(await run(["xx"]), await run(["x", "x"]));
});

test("diagnostic compaction preserves streamed updates and exact permission decisions", async () => {
  const f = await fixture({ maxEventsPerJob: 8, compactDiagnosticEvents: true,
    permissionDecision: () => "allow" });
  const updates = [];
  for (let index = 0; index < 500; index += 1) {
    const update = chunk(`part-${index}`, index % 2 ? "agent_message_chunk" : "agent_thought_chunk");
    updates.push(update);
    await f.update(update);
    if (index % 20 === 0) {
      f.agent.sendRaw({ jsonrpc: "2.0", id: `permission-${index}`, method: "session/request_permission",
        params: { sessionId: f.job.sessionId, toolCall: { toolCallId: `tool-${index}`, title: "shell" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } });
      await flush();
    }
    assert.ok(f.core.observe(f.job.jobId).eventCount <= 8);
  }
  const observed = f.core.observe(f.job.jobId);
  assert.equal(observed.diagnosticHistory.compacted, true);
  const summaries = observed.events.filter(event => event.type === "DIAGNOSTIC_EVENTS_COMPACTED");
  assert.ok(summaries.length > 0);
  assert.ok(summaries.some(event => event.compacted.types.PERMISSION_ALLOWED_ONCE > 0));
  assert.ok(summaries.every(event => /^[0-9a-f]{64}$/.test(event.compacted.digest)));
  assert.equal(observed.permissionDecisions.length, 25);
  assert.ok(observed.permissionDecisions.every(event => event.type === "PERMISSION_ALLOWED_ONCE" &&
    /^[0-9a-f]{64}$/.test(event.evidence.redactedSha256)));
  assert.ok(observed.permissionDecisions.every((event, index, decisions) =>
    index === 0 || event.seq > decisions[index - 1].seq));
  assert.deepEqual(f.received.map(row => row.update), updates);
  assert.ok(f.received.every((row, index) => index === 0 || row.owner.eventSeq > f.received[index - 1].owner.eventSeq));
  const terminal = await f.done();
  assert.equal(terminal.outcome, "SUCCEEDED");
  assert.equal(terminal.completeness, "COMPLETE");
  assert.equal(terminal.diagnosticHistory, "compacted");
  assert.equal(terminal.permissionHistory, "redacted-records-in-memory");
  assert.equal(f.agent.received.filter(frame => frame.method === "session/prompt").length, 1);
  assert.equal(f.agent.responses.filter(frame => frame.result?.outcome?.optionId === "allow").length, 25);
  const next = f.core.continueSession(f.job.jobId);
  assert.equal(next.sessionId, f.job.sessionId);
  await f.core.release(f.job.jobId);
  await f.core.release(next.jobId);
  f.core.shutdown();
});

test("permission denials remain individually available after diagnostic compaction", async () => {
  const f = await fixture({ maxEventsPerJob: 8, compactDiagnosticEvents: true });
  for (let index = 0; index < 20; index++) {
    f.agent.sendRaw({ jsonrpc: "2.0", id: `denial-${index}`, method: "session/request_permission",
      params: { sessionId: f.job.sessionId, toolCall: { toolCallId: `tool-${index}`, title: "shell" },
        options: [{ optionId: "deny", name: "Deny", kind: "reject_once" }] } });
    await flush();
  }
  const observed = f.core.observe(f.job.jobId);
  assert.equal(observed.diagnosticHistory.compacted, true);
  assert.equal(observed.permissionDecisions.length, 20);
  assert.ok(observed.permissionDecisions.every(event => event.type === "PERMISSION_DENIED"));
  assert.ok(observed.permissionDecisions.every((event, index, decisions) =>
    index === 0 || event.seq > decisions[index - 1].seq));
  assert.equal((await f.done()).permissionHistory, "redacted-records-in-memory");
  await f.core.release(f.job.jobId); f.core.shutdown();
});

test("permission history identifies decisions omitted at the diagnostic bound", async () => {
  const f = await fixture({ maxEventsPerJob: 3, compactDiagnosticEvents: true });
  for (let index = 0; index < 3; index++) {
    f.agent.sendRaw({ jsonrpc: "2.0", id: `bounded-denial-${index}`, method: "session/request_permission",
      params: { sessionId: f.job.sessionId, toolCall: { toolCallId: `tool-${index}`, title: "shell" },
        options: [{ optionId: "deny", name: "Deny", kind: "reject_once" }] } });
    await flush();
  }
  const observed = f.core.observe(f.job.jobId);
  assert.ok(observed.permissionDecisionsOmitted > 0);
  const terminal = await f.done();
  assert.equal(terminal.completeness, "INCOMPLETE");
  assert.equal(terminal.permissionHistory, "incomplete-redacted-records-in-memory");
  assert.equal(terminal.permissionDecisionsOmitted, observed.permissionDecisionsOmitted);
  await f.core.release(f.job.jobId); f.core.shutdown();
});

test("diagnostic compaction does not hide an output persistence failure", async () => {
  let count = 0;
  const f = await fixture({ maxEventsPerJob: 8, compactDiagnosticEvents: true,
    onSessionUpdate: async () => { if (++count === 30) throw new Error("disk full"); } });
  for (let index = 0; index < 30; index += 1)
    await f.update(chunk("evidence", index % 2 ? "agent_message_chunk" : "agent_thought_chunk"));
  const terminal = await f.pending;
  assert.equal(terminal.reason, "OUTPUT_PERSISTENCE_FAILED");
  assert.equal(terminal.completeness, "INCOMPLETE");
  assert.equal(terminal.admissible, false);
  assert.equal(f.core.observe(f.job.jobId).diagnosticHistory.compacted, true);
  f.core.shutdown();
});

test("100 seconds of active work outlives the former 90 second absolute deadline", async () => {
  const f = await fixture();
  f.clock.advance(80_000); await f.update(chunk("first"));
  f.clock.advance(20_000);
  assert.equal(f.core.state, "READY");
  assert.equal((await f.done()).outcome, "SUCCEEDED");
  assert.equal(f.clock.pendingCount, 0); await f.core.release(f.job.jobId); f.core.shutdown();
});

test("idle silence and a perpetual trickle each have an enforced deadline", async () => {
  for (const trickle of [false, true]) {
    const f = await fixture();
    if (trickle) for (let i = 0; i < 3; i++) { f.clock.advance(80_000); await f.update(chunk()); }
    f.clock.advance(trickle ? 60_000 : 90_000);
    await flush();
    // The deadline requests cancellation first; a silent agent faults only
    // after the grace period.
    assert.equal(f.core.state, "READY");
    assert.equal(f.agent.received.filter((frame) => frame.method === "session/cancel").length, 1);
    f.clock.advance(15_000);
    assert.equal((await f.pending).reason, "REQUEST_TIMEOUT");
    assert.equal(f.core.state, "FAULTED"); assert.equal(f.clock.pendingCount, 0);
  }
});

test("whitespace, keepalives and duplicate tool states never extend idle", async () => {
  for (const update of [chunk(" \n"), { sessionUpdate: "available_commands_update", availableCommands: [] },
    { sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "in_progress" }]) {
    const f = await fixture();
    if (update.toolCallId) await f.update({ sessionUpdate: "tool_call", toolCallId: "tool-1", title: "test", status: "in_progress" });
    f.clock.advance(80_000); await f.update(update); f.clock.advance(10_000);
    await flush();
    assert.equal(f.core.observe(f.job.jobId).stopIntent, "DEADLINE_EXPIRED");
    f.clock.advance(15_000);
    assert.equal((await f.pending).reason, "REQUEST_TIMEOUT");
    assert.equal(f.clock.pendingCount, 0);
  }
});

test("changed tool state rearms idle and 120 second overrides are honored", async () => {
  const f = await fixture({ promptIdleTimeoutMs: 120_000 });
  f.clock.advance(100_000);
  await f.update({ sessionUpdate: "tool_call", toolCallId: "tool-1", title: "test", status: "in_progress" });
  f.clock.advance(100_000);
  await f.update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" });
  f.clock.advance(50_000);
  assert.equal((await f.done()).outcome, "SUCCEEDED"); assert.equal(f.clock.pendingCount, 0); await f.core.release(f.job.jobId); f.core.shutdown();
});

test("many completed tools do not prevent a later active tool from receiving its idle allowance", async () => {
  const f = await fixture({ maxEventsPerJob: 8, compactDiagnosticEvents: true,
    promptIdleTimeoutMs: 90_000, promptToolIdleTimeoutMs: 300_000 });
  for (let index = 0; index < 12; index++) {
    await f.update({ sessionUpdate: "tool_call", toolCallId: `done-${index}`, title: "test", status: "completed" });
  }
  await f.update({ sessionUpdate: "tool_call", toolCallId: "long-tool", title: "test", status: "in_progress" });
  f.clock.advance(90_000);
  await flush();
  assert.equal(f.agent.received.filter(frame => frame.method === "session/cancel").length, 0);
  f.clock.advance(180_000);
  assert.equal((await f.done()).outcome, "SUCCEEDED");
  await f.core.release(f.job.jobId); f.core.shutdown();
});

test("more simultaneous tools than diagnostic slots retain the long tool idle allowance", async () => {
  const f = await fixture({ maxEventsPerJob: 8, compactDiagnosticEvents: true,
    promptIdleTimeoutMs: 90_000, promptToolIdleTimeoutMs: 300_000 });
  for (let index = 0; index < 9; index++)
    await f.update({ sessionUpdate: "tool_call", toolCallId: `active-${index}`, title: "test", status: "in_progress" });
  for (let index = 0; index < 8; index++)
    await f.update({ sessionUpdate: "tool_call_update", toolCallId: `active-${index}`, status: "completed" });
  f.clock.advance(90_000); await flush();
  assert.equal(f.agent.received.filter(frame => frame.method === "session/cancel").length, 0);
  assert.equal((await f.done()).outcome, "SUCCEEDED");
  await f.core.release(f.job.jobId); f.core.shutdown();
});

test("an old duplicate completion does not extend idle after diagnostic compaction", async () => {
  const f = await fixture({ maxEventsPerJob: 8, compactDiagnosticEvents: true });
  for (let index = 0; index < 12; index++)
    await f.update({ sessionUpdate: "tool_call", toolCallId: `done-${index}`, title: "test", status: "completed" });
  f.clock.advance(80_000);
  await f.update({ sessionUpdate: "tool_call_update", toolCallId: "done-0", status: "completed" });
  f.clock.advance(10_000); await flush();
  assert.equal(f.core.observe(f.job.jobId).stopIntent, "DEADLINE_EXPIRED");
  f.clock.advance(15_000);
  assert.equal((await f.pending).reason, "REQUEST_TIMEOUT");
  f.core.shutdown();
});

test("malformed and post-terminal text updates retain protocol rejection", async () => {
  for (const scenario of ["malformed", "late"]) {
    const f = await fixture();
    if (scenario === "late") await f.done();
    await f.update(scenario === "malformed" ? { sessionUpdate: "agent_message_chunk", content: { type: "text" } } : chunk(),
      f.job.sessionId);
    assert.equal(f.core.observe(f.job.jobId).terminal.completeness, "INCOMPLETE");
    assert.equal(f.received.length, 0); assert.equal(f.clock.pendingCount, 0); await f.core.release(f.job.jobId); f.core.shutdown();
  }
});

test("an update for a session this connection never bound is counted, not delivered, and not fatal", async () => {
  const f = await fixture();
  await f.update(chunk("not ours"), "foreign-session");
  assert.equal(f.core.state, "READY");
  assert.equal(f.received.length, 0);
  assert.equal(f.core.diagnostics.unknownSessionUpdates, 1);
  assert.equal((await f.done()).outcome, "SUCCEEDED");
  await f.core.release(f.job.jobId); f.core.shutdown();
});

test('a malformed update persists its schema boundary without provider content', async () => {
  const f = await fixture();
  await f.update(chunk('healthy'));
  await f.update({ sessionUpdate: 'private-secret', content: 'private-secret' });
  const terminal = await f.pending;
  assert.equal(terminal.outcome, 'FAILED');
  assert.equal(terminal.reason, 'MALFORMED_MESSAGE');
  assert.equal(terminal.failure.method, 'session/update');
  assert.deepEqual(terminal.failure.validation, { definition: 'SessionNotification', path: '$.update' });
  assert.equal(JSON.stringify(terminal.failure).includes('private-secret'), false);
  assert.equal(terminal.failure.updatesObserved, 1);
  await f.core.release(f.job.jobId); f.core.shutdown();
});

test("invalid idle settings cannot weaken absolute bounds", async () => {
  for (const promptIdleTimeoutMs of [0, 99, 1.5, 300_001, "90000", true]) {
    await assert.rejects(fixture({ promptIdleTimeoutMs }), { code: "INVALID_CONFIGURATION" });
  }
});

test('unexpected update callback failures retain an internal location without provider content', async () => {
  const f = await fixture({ onSessionUpdate() { throw new TypeError('private-secret /private/path'); } });
  await f.update(chunk('private-secret'));
  const terminal = await f.pending;
  assert.equal(terminal.reason, 'MALFORMED_MESSAGE');
  assert.equal(terminal.failure.exception.type, 'TypeError');
  assert.equal(terminal.failure.exception.source, 'core.mjs');
  assert.ok(Number.isSafeInteger(terminal.failure.exception.line));
  assert.doesNotMatch(JSON.stringify(terminal.failure), /private-secret|\/private\/path/);
  await f.core.release(f.job.jobId); f.core.shutdown();
});

test('invalid configuration choices stay rejected and expose only fixed public control values', async () => {
  for (const currentValue of ['auto', 'claude-fable-5-1-20261013', 'private-secret']) {
    const f = await fixture();
    await f.update({ sessionUpdate: 'config_option_update', configOptions: [
      { id: 'mode', name: 'Mode', type: 'select', currentValue, options: [{ value: 'default', name: 'Default' }] },
    ] });
    const terminal = await f.pending;
    assert.equal(terminal.reason, 'MALFORMED_MESSAGE');
    assert.deepEqual(terminal.failure.configurationMismatch, { option: 'mode', selected: currentValue === 'private-secret' ? 'other' : currentValue, advertised: ['default'] });
    assert.doesNotMatch(JSON.stringify(terminal.failure), /private-secret/);
    await f.core.release(f.job.jobId); f.core.shutdown();
  }
});

test('provider-managed model fallback is delivered as an observation without poisoning the turn', async () => {
  const f = await fixture();
  await f.update({ sessionUpdate: 'config_option_update', configOptions: [
    { id: 'model', name: 'Model', type: 'select', currentValue: 'claude-opus-5',
      options: [{ value: 'claude-fable-5-1', name: 'Fable' }] },
  ] });
  assert.equal(f.received[0].update.configOptions[0].currentValue, 'claude-opus-5');
  await f.update(chunk('complete'));
  assert.equal((await f.done()).outcome, 'SUCCEEDED');
  const next = f.core.continueSession(f.job.jobId, 'followup');
  await assert.rejects(f.core.setConfigOption(next.jobId, 'model', 'claude-opus-5'), { code: 'CAPABILITY_DENIED' });
  assert.equal(f.agent.received.some(frame => frame.method === 'session/set_config_option'), false);
  await f.core.release(next.jobId); f.core.shutdown();
});

test("raw update byte limit and callback failure fault once with no later delivery", async () => {
  for (const options of [{}, { onSessionUpdate() { throw Object.assign(new Error("bounded adapter"), { code: "UPDATE_BOUND_EXCEEDED" }); } }]) {
    const f = await fixture(options);
    await f.update(chunk(options.onSessionUpdate ? "x" : "x".repeat(16 * 1024 * 1024)));
    assert.equal((await f.pending).reason, "UPDATE_BOUND_EXCEEDED");
    assert.equal(f.core.state, "FAULTED"); assert.equal(f.clock.pendingCount, 0);
  }
});

test("adapter buffer retains tail beyond 512, resets per turn and rejects count/byte overflow", () => {
  const buffer = [];
  for (let i = 0; i < 65_536; i++) appendSessionUpdate(buffer, { n: i });
  assert.equal(buffer.at(-1).n, 65_535);
  assert.throws(() => appendSessionUpdate(buffer, { n: 65_536 }), { code: "UPDATE_BOUND_EXCEEDED" });
  assert.equal(buffer.length, 65_536);
  buffer.length = 0;
  appendSessionUpdate(buffer, { text: "next" }); assert.equal(buffer[0].text, "next");
  assert.throws(() => appendSessionUpdate(buffer, { text: "x".repeat(16 * 1024 * 1024) }), { code: "UPDATE_BOUND_EXCEEDED" });
  assert.equal(buffer.length, 1);
  buffer.push({ unexpected: true });
  assert.throws(() => appendSessionUpdate(buffer, {}), { code: "UPDATE_BOUND_EXCEEDED" });
});

test("Codex timestamped text chunks do not exhaust the update count", () => {
  const buffer = [];
  for (let index = 0; index < 70_000; index++) {
    appendSessionUpdate(buffer, { jobId: "turn-1", observedAt: String(index), update: chunk("x") });
  }
  assert.equal(buffer.length, 1);
  assert.equal(buffer[0].update.content.text, "x".repeat(70_000));
  assert.equal(buffer[0].observedAt, "69999");
  appendSessionUpdate(buffer, { jobId: "turn-2", observedAt: "later", update: chunk("next") });
  assert.equal(buffer.length, 2, "updates from different turns must not merge");
});

test("empty notifications still hit the raw update bound", async () => {
  const f = await fixture();
  for (let i = 0; i < 65_537; i++) {
    f.agent.sendNotification("session/update", { sessionId: f.job.sessionId, update: chunk("") });
  }
  assert.equal((await f.pending).reason, "UPDATE_BOUND_EXCEEDED");
  assert.equal(f.received.length, 65_536);
  assert.equal(f.clock.pendingCount, 0);
});

test("configured stored evidence capacity is honored for uncoalescible events", async () => {
  const f = await fixture({ maxEventsPerJob: 1024 });
  for (let i = 0; i < 300; i++) await f.update(chunk("x", i % 2 ? "agent_message_chunk" : "agent_thought_chunk"));
  assert.equal((await f.done()).completeness, "COMPLETE");
  assert.equal(f.core.observe(f.job.jobId).limits.maxEvents, 1024);
  await f.core.release(f.job.jobId); f.core.shutdown();
});

test("seven independent connections retain bounded diagnostics through 500 same-session turns", async () => {
  await Promise.all(Array.from({ length: 7 }, async (_, index) => {
    const pair = createInMemoryTransportPair(), clock = new ManualClock();
    const replies = [];
    const agent = new ScriptedAgent(pair.agent, { handlers: {
      "session/prompt"(frame, peer) {
        peer.sendNotification("session/update", { sessionId: frame.params.sessionId, update: chunk("complete") });
        peer.sendResult(frame.id, { stopReason: "end_turn" });
      },
    } });
    const core = new AcpControlCore({ transport: pair.client, clock,
      connectionId: `soak-${index}`, coreInstanceId: `soak-${index}`,
      onSessionUpdate: update => replies.push(update.content.text) });
    await core.initialize();
    let job = await core.createSession({ cwd: "/workspace" });
    const firstId = job.jobId, sessionId = job.sessionId;
    for (let turn = 0; turn < 500; turn++) {
      const result = await core.prompt(job.jobId, `turn ${turn}`);
      assert.equal(result.completeness, "COMPLETE");
      if (turn < 499) job = core.continueSession(job.jobId);
      assert.equal(job.sessionId, sessionId);
      assert.ok(core.retention.retainedJobs <= 9);
    }
    assert.equal(core.retention.expiredJobs, 491);
    assert.throws(() => core.observe(firstId), { code: "JOB_HISTORY_EXPIRED" });
    assert.throws(() => core.observe(`soak-${index}:job-9999`), { code: "UNKNOWN_JOB" });
    // Tombstones still reject known duplicate responses after diagnostic eviction.
    const recentExpired = agent.received.filter(frame => frame.method === "session/prompt").at(-10);
    agent.sendResult(recentExpired.id, { stopReason: "end_turn" });
    await flush();
    assert.equal(core.state, "READY");
    assert.equal(replies.length, 500);
    await core.release(job.jobId);
    assert.equal(core.retention.retainedJobs, 8);
    assert.equal(clock.pendingCount, 0);
    core.shutdown();
    agent.assertHealthy();
  }));
});

test("retention never evicts an unreleased session or cleanup-bearing job", async () => {
  const pair = createInMemoryTransportPair(), clock = new ManualClock();
  new ScriptedAgent(pair.agent, { handlers: {
    "session/prompt"(frame, peer) { peer.sendResult(frame.id, { stopReason: "end_turn" }); },
  } });
  const core = new AcpControlCore({ transport: pair.client, clock, connectionId: "protected", coreInstanceId: "protected" });
  await core.initialize();
  const protectedJob = await core.createSession({ cwd: "/workspace" });
  core.registerCleanupObligation(protectedJob.jobId, "owned-scope");
  await core.prompt(protectedJob.jobId, "protected");
  await core.release(protectedJob.jobId);
  const active = await core.createSession({ cwd: "/workspace" });
  for (let i = 0; i < 20; i++) {
    const job = await core.createSession({ cwd: "/workspace" });
    await core.release(job.jobId);
  }
  assert.equal(core.observe(active.jobId).phase, "BOUND");
  assert.equal(core.observe(protectedJob.jobId).cleanup.status, "UNPROVEN");
  await core.release(active.jobId);
  core.attestCleanup(protectedJob.jobId, { scopeId: "owned-scope", status: "CONFIRMED_EMPTY" });
  assert.equal(core.observe(protectedJob.jobId).cleanup.status, "CONFIRMED_EMPTY");
  core.shutdown();
});

test("long productive turns survive five minutes but remain bounded at thirty minutes", async () => {
  const f = await fixture({ promptRequestTimeoutMs: 1_800_000 });
  for (let i = 0; i < 5; i++) { f.clock.advance(80_000); await f.update(chunk("progress")); }
  assert.equal(f.core.state, "READY");
  assert.equal((await f.done()).outcome, "SUCCEEDED");
  await f.core.release(f.job.jobId); f.core.shutdown();
  const bounded = await fixture({ promptRequestTimeoutMs: 1_800_000 });
  for (let i = 0; i < 22; i++) { bounded.clock.advance(80_000); await bounded.update(chunk("progress")); }
  bounded.clock.advance(40_000);
  await flush();
  // Late progress during the cancel grace period cannot reopen the turn.
  await bounded.update(chunk("too late"));
  bounded.clock.advance(15_000);
  const terminal = await bounded.pending;
  assert.deepEqual(terminal.failure, { code: "REQUEST_TIMEOUT", method: "session/prompt",
    deadline: "absolute", updatesObserved: 22, replaySafe: false });
  assert.equal(bounded.clock.pendingCount, 0);
});

test("idle timeout preserves diagnostic classification and never makes replay safe", async () => {
  const f = await fixture();
  f.clock.advance(90_000);
  await flush();
  f.clock.advance(15_000);
  const terminal = await f.pending;
  assert.equal(terminal.failure.deadline, "idle");
  assert.equal(terminal.failure.updatesObserved, 0);
  assert.equal(terminal.failure.replaySafe, false);
  assert.throws(() => f.core.continueSession(f.job.jobId));
});

test("quiet active tools get a bounded allowance, duplicate states cannot extend it", async () => {
  const f = await fixture({ promptRequestTimeoutMs: 1_800_000, promptToolIdleTimeoutMs: 300_000 });
  await f.update({ sessionUpdate: "tool_call", toolCallId: "build", title: "build", status: "in_progress" });
  f.clock.advance(120_000); await flush();
  assert.equal(f.core.state, "READY");
  await f.update({ sessionUpdate: "tool_call_update", toolCallId: "build", status: "in_progress" });
  f.clock.advance(180_000);
  await flush();
  f.clock.advance(15_000);
  assert.equal((await f.pending).failure.deadline, "idle");
});

test("streamed tool output extends the idle allowance while a bare keepalive does not", async () => {
  const f = await fixture({ promptRequestTimeoutMs: 1_800_000, promptToolIdleTimeoutMs: 300_000 });
  await f.update({ sessionUpdate: "tool_call", toolCallId: "build", title: "build", status: "in_progress" });
  for (let i = 0; i < 4; i++) {
    f.clock.advance(240_000);
    await f.update({ sessionUpdate: "tool_call_update", toolCallId: "build", status: "in_progress",
      content: [{ type: "content", content: { type: "text", text: `line ${i}` } }] });
  }
  assert.equal(f.core.state, "READY");
  await f.update({ sessionUpdate: "tool_call_update", toolCallId: "build", status: "completed" });
  assert.equal((await f.done()).outcome, "SUCCEEDED");
  await f.core.release(f.job.jobId); f.core.shutdown();
});

test("a completed tool restores the normal idle deadline", async () => {
  const f = await fixture({ promptRequestTimeoutMs: 1_800_000, promptToolIdleTimeoutMs: 300_000 });
  await f.update({ sessionUpdate: "tool_call", toolCallId: "build", title: "build", status: "in_progress" });
  f.clock.advance(120_000);
  await f.update({ sessionUpdate: "tool_call_update", toolCallId: "build", status: "completed" });
  f.clock.advance(90_000);
  await flush();
  f.clock.advance(15_000);
  assert.equal((await f.pending).failure.deadline, "idle");
});

test("required text reply produces one consistent empty-result failure and cannot continue", async () => {
  for (const text of [null, "  \n"]) {
    const f = await fixture({ requireTextResponse: true });
    if (text !== null) await f.update(chunk(text));
    const terminal = await f.done();
    assert.equal(terminal.outcome, "FAILED");
    assert.equal(terminal.reason, "EMPTY_RESULT");
    assert.deepEqual(f.core.observe(f.job.jobId).terminal, terminal);
    assert.throws(() => f.core.continueSession(f.job.jobId));
    await f.core.release(f.job.jobId); f.core.shutdown();
  }
  const valid = await fixture({ requireTextResponse: true });
  await valid.update(chunk("result"));
  assert.equal((await valid.done()).outcome, "SUCCEEDED");
  await valid.core.release(valid.job.jobId); valid.core.shutdown();
});


test("a complete turn at its exact evidence limit can continue or release without losing completeness", async () => {
  for (const action of ["continue", "release", "lost"]) {
    const f = await fixture({ maxEventsPerJob: 8 });
    let index = 0;
    while (f.core.observe(f.job.jobId).eventCount < 8) {
      await f.update(chunk("evidence", index++ % 2 ? "agent_message_chunk" : "agent_thought_chunk"));
    }
    const terminal = await f.done();
    assert.equal(terminal.completeness, "COMPLETE");
    assert.equal(terminal.admissible, true);
    if (action === "continue") {
      const next = f.core.continueSession(f.job.jobId);
      assert.equal(next.sessionId, f.job.sessionId);
      assert.equal(next.phase, "BOUND");
      assert.throws(() => f.core.continueSession(f.job.jobId), { code: "INVALID_TRANSITION" });
      await f.core.release(f.job.jobId);
      await f.core.release(next.jobId);
    } else if (action === "lost") {
      f.agent.close("lost after completed result");
      await flush();
      assert.equal(f.core.state, "FAULTED");
      assert.throws(() => f.core.continueSession(f.job.jobId));
      await f.core.release(f.job.jobId);
    } else {
      await f.core.release(f.job.jobId);
      await f.core.release(f.job.jobId);
    }
    const observed = f.core.observe(f.job.jobId);
    assert.deepEqual(observed.terminal, terminal);
    assert.equal(observed.eventCount, 9);
    assert.equal(observed.limits.lifecycleReserve, 1);
    assert.equal(observed.events.at(-1).type, action === "continue" ? "SESSION_CONTINUED" : action === "lost" ? "SESSION_ABANDONED" : "SESSION_RELEASED");
    assert.equal(f.clock.pendingCount, 0);
    f.core.shutdown();
    assert.deepEqual(f.core.observe(f.job.jobId).terminal, terminal);
    assert.equal(f.core.observe(f.job.jobId).eventCount, 9);
  }
});

test("post-response text is rejected while output persistence is pending", async () => {
  const calls = [], unexpected = [];
  const f = await fixture({
    onSessionUpdate() { const ack = deferred(); calls.push(ack); return ack.promise; },
    onUnexpectedOutput(event) { unexpected.push(event); },
  });
  try {
    await f.update(chunk("before"));
    f.agent.sendResult(f.agent.received.find(frame => frame.method === "session/prompt").id, { stopReason: "end_turn" });
    await flush();
    await f.update(chunk("late"));
    assert.equal(calls.length, 1, "post-response text must not reach the output callback");
    assert.deepEqual(unexpected.map(event => event.reason), ["POST_TERMINAL_OUTPUT"]);
  } finally {
    for (const ack of calls) ack.resolve();
    const terminal = await f.pending;
    await f.core.release(f.job.jobId);
    f.core.shutdown();
    assert.equal(terminal.completeness, "INCOMPLETE");
    assert.equal(terminal.admissible, false);
  }
});

test("post-response permission requests are refused while output persistence is pending", async () => {
  const calls = [];
  let decisions = 0;
  const f = await fixture({
    onSessionUpdate() { const ack = deferred(); calls.push(ack); return ack.promise; },
    permissionDecision() { decisions += 1; return "allow"; },
  });
  try {
    await f.update(chunk("before"));
    f.agent.sendResult(f.agent.received.find(frame => frame.method === "session/prompt").id, { stopReason: "end_turn" });
    await flush();
    f.agent.sendRaw({ jsonrpc: "2.0", id: "permission-after-result", method: "session/request_permission",
      params: { sessionId: f.job.sessionId, toolCall: { toolCallId: "tool-late", title: "synthetic" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
    await flush();
    const reply = f.agent.responses.find(frame => frame.id === "permission-after-result");
    assert.equal(decisions, 0);
    assert.deepEqual(reply?.result?.outcome, { outcome: "selected", optionId: "deny" });
  } finally {
    for (const ack of calls) ack.resolve();
    await f.pending;
    await f.core.release(f.job.jobId);
    f.core.shutdown();
  }
});

test("non-success outcomes with pending output are incomplete", async () => {
  for (const stopReason of ["refusal", "max_tokens"]) {
    const { f, calls } = await outputFenceFixture();
    await f.update(chunk("partial"));
    f.agent.sendResult(f.agent.received.find(frame => frame.method === "session/prompt").id, { stopReason });
    const terminal = await f.pending;
    try {
      assert.equal(terminal.completeness, "INCOMPLETE", stopReason);
      assert.equal(terminal.admissible, false, stopReason);
      await assert.rejects(f.core.release(f.job.jobId), { code: "ACTIVE_REQUESTS" });
    } finally {
      for (const call of calls) call.ack.resolve();
      await flush();
      await f.core.release(f.job.jobId);
      f.core.shutdown();
    }
  }
});

test("terminal output callbacks can drain before release without upgrading the result", async () => {
  const { f, calls } = await outputFenceFixture();
  await assert.rejects(f.core.waitForOutputCallbacks(f.job.jobId), { code: "INVALID_TRANSITION" });
  await f.update(chunk("partial"));
  f.agent.sendResult(f.agent.received.find(frame => frame.method === "session/prompt").id, { stopReason: "max_tokens" });
  const terminal = await f.pending;
  assert.equal(terminal.completeness, "INCOMPLETE");
  const controller = new AbortController();
  const interrupted = f.core.waitForOutputCallbacks(f.job.jobId, { signal: controller.signal });
  controller.abort();
  await assert.rejects(interrupted, { code: "OUTPUT_WAIT_ABORTED" });
  await assert.rejects(f.core.release(f.job.jobId), { code: "ACTIVE_REQUESTS" });
  const drain = f.core.waitForOutputCallbacks(f.job.jobId);
  const waiting = observeSettlement(drain);
  await flush();
  assert.equal(waiting.settled, false);
  calls[0].ack.resolve();
  assert.deepEqual(await drain, { drained: true, persistenceFailed: false });
  assert.deepEqual(f.core.observe(f.job.jobId).terminal, terminal, "draining never upgrades a failed turn");
  await f.core.release(f.job.jobId);
  f.core.shutdown();
});

test("draining reports a failed persistence callback without exposing its message", async () => {
  const { f, calls } = await outputFenceFixture();
  await f.update(chunk("partial"));
  f.agent.sendResult(f.agent.received.find(frame => frame.method === "session/prompt").id, { stopReason: "refusal" });
  const terminal = await f.pending;
  const drain = f.core.waitForOutputCallbacks(f.job.jobId);
  calls[0].ack.reject(new Error("private persistence detail"));
  assert.deepEqual(await drain, { drained: true, persistenceFailed: true });
  assert.equal(terminal.completeness, "INCOMPLETE");
  f.core.shutdown();
});

test("successful prompt waits for accepted output acknowledgments before continuation", async () => {
  const { f, calls } = await outputFenceFixture();
  const settlement = observeSettlement(f.pending);
  await f.update(chunk("first"));
  assert.equal(calls.length, 1);
  await f.update(chunk("second"));
  assert.equal(calls.length, 2);
  f.agent.sendResult(f.agent.received.find(frame => frame.method === "session/prompt").id, { stopReason: "end_turn" });
  await flush();
  assert.equal(settlement.settled, false);
  assert.equal(f.core.observe(f.job.jobId).phase, "TURN_ACTIVE");
  calls[1].ack.resolve();
  await flush();
  assert.equal(settlement.settled, false);
  assert.throws(() => f.core.continueSession(f.job.jobId), { code: "ACTIVE_REQUESTS" });
  calls[0].ack.resolve();
  const terminal = await f.pending;
  assert.equal(terminal.outcome, "SUCCEEDED");
  assert.equal(terminal.completeness, "COMPLETE");
  const next = f.core.continueSession(f.job.jobId, "followup");
  assert.equal(next.phase, "BOUND");
  await f.core.release(next.jobId);
  f.core.shutdown();
});

test("a rejected deferred output callback cannot leave a successful complete turn", async () => {
  const { f, calls } = await outputFenceFixture();
  await f.update(chunk("first"));
  f.agent.sendResult(f.agent.received.find(frame => frame.method === "session/prompt").id, { stopReason: "end_turn" });
  await flush();
  assert.equal(f.core.observe(f.job.jobId).terminal, null);
  calls[0].ack.reject(new Error("disk full"));
  const terminal = await f.pending;
  assert.equal(terminal.outcome, "FAILED");
  assert.equal(terminal.completeness, "INCOMPLETE");
  assert.equal(terminal.reason, "OUTPUT_PERSISTENCE_FAILED");
  assert.equal(terminal.admissible, false);
  assert.equal(f.core.state, "FAULTED");
  f.core.shutdown();
});

test("cancellation settles a pending output callback without releasing its fence", async () => {
  const { f, calls } = await outputFenceFixture();
  await f.update(chunk("first"));
  f.agent.sendResult(f.agent.received.find(frame => frame.method === "session/prompt").id, { stopReason: "end_turn" });
  await flush();
  f.core.cancel(f.job.jobId);
  const terminal = await f.pending;
  assert.equal(terminal.outcome, "CANCELLED");
  assert.equal(terminal.reason, "CANCEL_RACE_UNRECONCILED");
  await assert.rejects(f.core.release(f.job.jobId), { code: "ACTIVE_REQUESTS" });
  assert.throws(() => f.core.shutdown(), { code: "ACTIVE_REQUESTS" });
  calls[0].ack.resolve();
  await flush();
  await f.core.release(f.job.jobId);
  f.core.shutdown();
});

test("explicit cancellation of a no-deadline turn retains a hung output durability fence", async () => {
  const ack = deferred();
  const f = await fixture({ promptRequestTimeoutMs: null, promptIdleTimeoutMs: null,
    promptToolIdleTimeoutMs: null, onSessionUpdate: () => ack.promise });
  await f.update(chunk("first"));
  f.agent.sendResult(f.agent.received.find(frame => frame.method === "session/prompt").id, { stopReason: "end_turn" });
  await flush();
  f.clock.advance(3 * 24 * 60 * 60_000);
  assert.equal(f.core.observe(f.job.jobId).terminal, null);
  f.core.cancel(f.job.jobId);
  const terminal = await f.pending;
  assert.equal(terminal.completeness, "INCOMPLETE");
  await assert.rejects(f.core.release(f.job.jobId), { code: "ACTIVE_REQUESTS" });
  ack.resolve();
  await flush();
  await f.core.release(f.job.jobId); f.core.shutdown();
});

test("a connection fault during a pending output callback cannot preserve success", async () => {
  const { f, calls } = await outputFenceFixture();
  await f.update(chunk("first"));
  f.agent.sendResult(f.agent.received.find(frame => frame.method === "session/prompt").id, { stopReason: "end_turn" });
  await flush();
  f.agent.close("lost");
  const terminal = await f.pending;
  assert.equal(terminal.outcome, "FAILED");
  assert.equal(terminal.reason, "TRANSPORT_LOST");
  assert.throws(() => f.core.shutdown(), { code: "ACTIVE_REQUESTS" });
  calls[0].ack.resolve();
  await flush();
  f.core.shutdown();
});

test("output queued after an acknowledgment but before the response is still awaited", async () => {
  const { f, calls } = await outputFenceFixture();
  await f.update(chunk("first"));
  calls[0].ack.promise.then(() => {
    queueMicrotask(() => {
      f.agent.sendNotification("session/update", { sessionId: f.job.sessionId, update: chunk("second") });
    });
  });
  calls[0].ack.resolve();
  await flush();
  assert.equal(calls.length, 2);
  f.agent.sendResult(f.agent.received.find(frame => frame.method === "session/prompt").id, { stopReason: "end_turn" });
  await flush();
  assert.equal(f.core.observe(f.job.jobId).terminal, null);
  calls[1].ack.resolve();
  const terminal = await f.pending;
  assert.equal(terminal.outcome, "SUCCEEDED");
  assert.equal(terminal.completeness, "COMPLETE");
  await f.core.release(f.job.jobId);
  f.core.shutdown();
});

test("asynchronous output persistence failure faults the active prompt without replay", async () => {
  const f = await fixture({ onSessionUpdate: async () => { throw new Error("disk full"); } });
  await f.update(chunk("partial"));
  assert.equal((await f.pending).reason, "OUTPUT_PERSISTENCE_FAILED");
  assert.equal(f.core.state, "FAULTED");
  assert.equal(f.clock.pendingCount, 0);
  f.core.shutdown();
});

test("a refused tool selects the agent's reject_once option and the turn continues", async () => {
  const f = await fixture();
  const ask = (id, kinds) => f.agent.sendRaw({ jsonrpc: "2.0", id, method: "session/request_permission",
    params: { sessionId: f.job.sessionId, toolCall: { toolCallId: `tool-${id}`, title: "shell" },
      options: kinds.map((kind) => ({ optionId: `opt-${kind}`, name: kind, kind })) } });
  ask("p1", ["allow_once", "allow_always", "reject_once", "reject_always"]);
  ask("p2", ["allow_once", "reject_always"]);
  await flush();
  const reply = (id) => f.agent.responses.find((frame) => frame.id === id)?.result;
  // ACP treats a cancelled permission as a cancelled turn; refuse the tool instead.
  assert.deepEqual(reply("p1"), { outcome: { outcome: "selected", optionId: "opt-reject_once" } });
  assert.deepEqual(reply("p2"), { outcome: { outcome: "cancelled" } });
  assert.equal((await f.done()).outcome, "SUCCEEDED");
  await f.core.release(f.job.jobId); f.core.shutdown();
});

test("a cancelled turn after a host tool refusal is a host refusal, not an unsolicited cancel", async () => {
  const f = await fixture();
  f.agent.sendRaw({ jsonrpc: "2.0", id: "refused", method: "session/request_permission",
    params: { sessionId: f.job.sessionId, toolCall: { toolCallId: "tool-refused", title: "shell" },
      options: [{ optionId: "opt-allow", name: "Allow", kind: "allow_once" },
        { optionId: "opt-reject", name: "Reject", kind: "reject_once" }] } });
  await flush();
  assert.deepEqual(f.agent.responses.find((frame) => frame.id === "refused")?.result,
    { outcome: { outcome: "selected", optionId: "opt-reject" } });
  await f.update({ sessionUpdate: "tool_call_update", toolCallId: "tool-refused", status: "failed" });
  // Grok 1.0.80 answers a refused permission with a cancelled prompt even
  // though the host never asked to cancel. The refusal itself was hosted.
  f.agent.sendResult(f.agent.received.find((frame) => frame.method === "session/prompt").id,
    { stopReason: "cancelled" });
  const terminal = await f.pending;
  assert.equal(terminal.outcome, "FAILED");
  assert.equal(terminal.completeness, "INCOMPLETE");
  assert.equal(terminal.stopReason, "HOST_PERMISSION_REFUSED");
  assert.equal(terminal.reason, "PERMISSION_REFUSED");
  assert.equal(terminal.admissible, false);
  // The agent-side session is still consistent, so the owner can continue it.
  const next = f.core.recoverSession(f.job.jobId);
  assert.equal(next.sessionId, f.job.sessionId);
  await f.core.release(next.jobId); f.core.shutdown();
});

test("a refusal does not explain a later cancel after the agent continues working", async () => {
  const f = await fixture();
  f.agent.sendRaw({ jsonrpc: "2.0", id: "refused-earlier", method: "session/request_permission",
    params: { sessionId: f.job.sessionId, toolCall: { toolCallId: "tool-refused", title: "shell" },
      options: [{ optionId: "opt-reject", name: "Reject", kind: "reject_once" }] } });
  await flush();
  await f.update({ sessionUpdate: "tool_call_update", toolCallId: "tool-refused", status: "failed" });
  await f.update(chunk("I will continue with another approach."));
  f.agent.sendResult(f.agent.received.find(frame => frame.method === "session/prompt").id,
    { stopReason: "cancelled" });
  const terminal = await f.pending;
  assert.equal(terminal.reason, "UNSOLICITED_CANCEL");
  await f.core.release(f.job.jobId); f.core.shutdown();
});

test("a cancelled turn without a host refusal remains an unsolicited cancel", async () => {
  const f = await fixture();
  f.agent.sendResult(f.agent.received.find((frame) => frame.method === "session/prompt").id,
    { stopReason: "cancelled" });
  const terminal = await f.pending;
  assert.equal(terminal.outcome, "FAILED");
  assert.equal(terminal.stopReason, "PROTOCOL_VIOLATION");
  assert.equal(terminal.reason, "UNSOLICITED_CANCEL");
  await f.core.release(f.job.jobId); f.core.shutdown();
});

test("ambiguous permission option IDs never select an allow or reject", async () => {
  let decisions = 0;
  const f = await fixture({ permissionDecision: () => { decisions += 1; return "same"; } });
  const ask = (id, options) => f.agent.sendRaw({ jsonrpc: "2.0", id, method: "session/request_permission",
    params: { sessionId: f.job.sessionId, toolCall: { toolCallId: `tool-${id}`, title: "shell" }, options } });
  const option = (optionId, kind) => ({ optionId, name: kind, kind });
  ask("duplicate-allow", [option("same", "allow_once"), option("same", "allow_always"), option("deny", "reject_once")]);
  ask("duplicate-reject", [option("other", "allow_once"), option("deny", "reject_once"), option("deny", "allow_always")]);
  ask("empty", [option("", "allow_once"), option("deny", "reject_once")]);
  ask("oversize", Array.from({ length: 33 }, (_, index) => option(`id-${index}`, "allow_once")));
  ask("unique", [option("same", "allow_once"), option("deny", "reject_once")]);
  await flush();
  const reply = id => f.agent.responses.find(frame => frame.id === id)?.result;
  for (const id of ["duplicate-allow", "duplicate-reject", "empty", "oversize"])
    assert.deepEqual(reply(id), { outcome: { outcome: "cancelled" } });
  assert.deepEqual(reply("unique"), { outcome: { outcome: "selected", optionId: "same" } });
  assert.equal(decisions, 1, "ambiguous requests must not reach the permission policy");
  assert.equal((await f.done()).outcome, "SUCCEEDED");
  await f.core.release(f.job.jobId); f.core.shutdown();
});

test("after a host cancel a permission request is still answered cancelled", async () => {
  const f = await fixture();
  f.core.cancel(f.job.jobId);
  await flush();
  f.agent.sendRaw({ jsonrpc: "2.0", id: "late", method: "session/request_permission",
    params: { sessionId: f.job.sessionId, toolCall: { toolCallId: "tool-late", title: "shell" },
      options: [{ optionId: "opt-reject_once", name: "Reject", kind: "reject_once" }] } });
  await flush();
  assert.deepEqual(f.agent.responses.find((frame) => frame.id === "late")?.result,
    { outcome: { outcome: "cancelled" } });
  f.agent.sendResult(f.agent.received.find((frame) => frame.method === "session/prompt").id, { stopReason: "cancelled" });
  assert.equal((await f.pending).reason, "CANCELLED_BY_PARENT");
  await f.core.release(f.job.jobId); f.core.shutdown();
});
