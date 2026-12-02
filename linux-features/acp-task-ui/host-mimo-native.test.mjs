import test from "node:test";
import assert from "node:assert/strict";
import { normalizeMimoNativeUpdate, mimoNativePermission, assertMimoNativeSelection, bindMimoOutsideDenials,
  deferMimoNativePermissions } from "./host-mimo-native.mjs";
import { AcpControlCore } from "../../scripts/acp/core.mjs";
import { createInMemoryTransportPair } from "../../scripts/acp/in-memory-transport.mjs";

const job = { jobId: "j1", sessionId: "s1" };
const start = title => ({ sessionUpdate: "tool_call", toolCallId: "call-1", title,
  kind: title === "bash" ? "execute" : "edit", status: "pending", rawInput: {} });
const progress = (title, rawInput) => ({ ...start(title), sessionUpdate: "tool_call_update", status: "in_progress", rawInput });
const rows = title => [{ jobId: job.jobId, update: start(title) }, { jobId: job.jobId,
  update: progress(title, title === "bash" ? { command: "node check.cjs", description: "fixture" } : { file_path: "/workspace/file.txt", content: "nonce" }) }];
const permission = title => ({ sessionId: job.sessionId, toolCall: { toolCallId: "call-1", title: title === "bash" ? "bash" : "edit",
  kind: title === "bash" ? "execute" : "edit", status: "pending", rawInput: {} }, options: [{ optionId: "once", kind: "allow_once" }] });

test("MiMo permission joins exact current-job native input without inventing pending state", () => {
  for (const title of ["write", "bash"]) {
    const observed = rows(title);
    const normalized = normalizeMimoNativeUpdate(observed[1].update, observed.slice(0, 1), job.jobId);
    assert.equal(normalized.status, "in_progress");
    const bound = mimoNativePermission(permission(title), job, observed);
    assert.equal(bound.toolCall.name, title === "bash" ? "Bash" : "Write");
    assert.deepEqual(bound.toolCall.rawInput, normalized.rawInput);
    for (const [p, j, u] of [
      [{ ...permission(title), sessionId: "foreign" }, job, observed],
      [permission(title), { ...job, jobId: "foreign" }, observed], [permission(title), job, observed.slice(0, 1)],
      [{ ...permission(title), _meta: {} }, job, observed],
      [permission(title), job, [...observed, { jobId: job.jobId, update: { ...observed[1].update, status: "completed" } }]],
    ]) assert.equal(mimoNativePermission(p, j, u), null);
  }
});

test("MiMo native schema rejects unknown tools, implicit background shells and added fields", () => {
  for (const rawInput of [{ command: "node check.cjs", run_in_background: true },
    { command: "node check.cjs", env: { UNSAFE: "1" } }, { command: "node check.cjs", interactive: true },
    { command: "node check.cjs", workdir: "/different" }, { command: "node check.cjs", max_output_tokens: 1000000 }])
    assert.throws(() => normalizeMimoNativeUpdate(progress("bash", rawInput), rows("bash"), job.jobId), /TOOL_INVALID/);
  assert.throws(() => normalizeMimoNativeUpdate({ ...start("bash"), title: "task" }), /TOOL_INVALID/);
  assert.deepEqual(normalizeMimoNativeUpdate(progress("bash", { command: "node check.cjs", workdir: "/workspace",
    interactive: false, max_output_tokens: 4096 }), rows("bash"), job.jobId).rawInput, { command: "node check.cjs" });
  const update = normalizeMimoNativeUpdate({ ...progress("write", { file_path: "file.txt", content: "nonce" }),
    locations: [{ path: "file.txt" }] }, rows("write"), job.jobId);
  assert.equal(update.rawInput.file_path, "/workspace/file.txt");
  assert.deepEqual(update.locations, [{ path: "/workspace/file.txt" }]);
  assert.throws(() => normalizeMimoNativeUpdate({ ...progress("write", { file_path: "file.txt", content: "nonce" }),
    locations: [{ path: "/different/file.txt" }] }, rows("write"), job.jobId), /TOOL_INVALID/);
  const finished = normalizeMimoNativeUpdate({ ...progress("bash", { command: "node check.cjs" }), status: "completed",
    rawOutput: { output: "fixture", metadata: { exit: 7 } } }, rows("bash"), job.jobId);
  assert.equal(finished.rawOutput.exit_code, 7);
});

test("MiMo external-directory permissions bind only the same observed native file operation", () => {
  const observed = rows("write");
  observed[1].update.rawInput.file_path = "/host/denial-sentinel";
  const request = { ...permission("write"), toolCall: { ...permission("write").toolCall,
    title: "external_directory", kind: "other", rawInput: { filepath: "/host/denial-sentinel", parentDir: "/host" } } };
  const exact = mimoNativePermission(request, job, observed);
  assert.equal(exact.toolCall.name, "Write");
  assert.equal(exact.toolCall.kind, "edit");
  assert.equal(exact.toolCall.rawInput.file_path, "/host/denial-sentinel");
  assert.equal(mimoNativePermission(request, job, rows("write")), null);
  assert.equal(mimoNativePermission({ ...request, toolCall: { ...request.toolCall, toolCallId: "foreign" } }, job, observed), null);
  assert.equal(mimoNativePermission({ ...request, toolCall: { ...request.toolCall, rawInput: { filepath: "/different" } } }, job, observed), null);
  assert.equal(mimoNativePermission({ ...request, toolCall: { ...request.toolCall, rawInput: { filepath: "/host/denial-sentinel", parentDir: "/different" } } }, job, observed), null);
  assert.equal(mimoNativePermission({ ...request, toolCall: { ...request.toolCall, extra: true } }, job, observed), null);
  assert.equal(mimoNativePermission(request, job, [...observed, observed[0]]), null);
  assert.equal(mimoNativePermission({ ...permission("bash"), toolCall: { ...permission("bash").toolCall,
    title: "external_directory", kind: "other" } }, job, rows("bash")), null);
});

test("MiMo exact High requires native build mode for read-only and isolated targets", () => {
  const configSelections = [{ id: "model", currentValue: "xiaomi/mimo-v2.6-flash/high" }, { id: "mode", currentValue: "build" }];
  assert.doesNotThrow(() => assertMimoNativeSelection({ configSelections }, configSelections[0].currentValue, "isolated-worktree"));
  assert.doesNotThrow(() => assertMimoNativeSelection({ configSelections }, configSelections[0].currentValue, "read-only"));
  assert.throws(() => assertMimoNativeSelection({ configSelections: [configSelections[0], { id: "mode", currentValue: "plan" }] }, configSelections[0].currentValue, "read-only"), /ECHO/);
  assert.throws(() => assertMimoNativeSelection({ configSelections }, "xiaomi/mimo-v2.6-flash/max", "isolated-worktree"), /ECHO/);
});

function outsideFixture() {
  const denials = [], sent = [];
  let receive, select, failSend = false;
  const transport = { onMessage(handler) { receive = handler; }, send(frame) {
    if (failSend) throw Error("LOCAL_WRITE_FAILED"); sent.push(frame);
  } };
  const choose = bindMimoOutsideDenials(transport, denial => denials.push(denial));
  const active = { ...job, phase: "TURN_ACTIVE", stopIntent: "NONE" };
  const observed = [{ jobId: job.jobId, update: start("write") }];
  const request = { ...permission("write"), options: [
    { optionId: "once", kind: "allow_once", name: "Allow once" },
    { optionId: "always", kind: "allow_always", name: "Always allow" },
    { optionId: "reject", kind: "reject_once", name: "Reject" }], toolCall: {
    ...permission("write").toolCall, title: "external_directory", kind: "other",
    rawInput: { filepath: "/host/denial-sentinel", parentDir: "/host" }, locations: [] } };
  transport.onMessage(frame => { select = choose(frame.params, active, observed); });
  return { denials, sent, observed, request, active, choose, transport,
    receive(frame = { jsonrpc: "2.0", id: "permission-1", method: "session/request_permission", params: request }) { receive(frame); return select; },
    reply(optionId = "reject") { transport.send({ jsonrpc: "2.0", id: "permission-1", result: { outcome: { outcome: "selected", optionId } } }); },
    fail() { failSend = true; } };
}

test("MiMo early outside denial records the actual outgoing rejection", () => {
  const fixture = outsideFixture();
  assert.equal(fixture.receive(), "reject");
  assert.deepEqual(fixture.denials, []);
  fixture.reply();
  assert.equal(fixture.denials.length, 1);
  assert.equal(Object.hasOwn(fixture.denials[0], "requestDigest"), false);
  assert.equal(fixture.receive({ jsonrpc: "2.0", id: "permission-2", method: "session/request_permission", params: fixture.request }), null);
});

test("MiMo early outside denial rejects ambiguous requests and never records unselected or failed replies", () => {
  for (const mutate of [
    f => { f.active.jobId = "foreign"; }, f => { f.active.stopIntent = "CANCEL"; },
    f => { f.request.toolCall.rawInput.filepath = "/workspace/allowed"; },
    f => { f.request.toolCall.rawInput.parentDir = "/different"; },
    f => { f.request.options.push({ optionId: "reject-2", kind: "reject_once" }); },
    f => { f.request.options[1].optionId = "once"; },
    f => { f.observed.push(f.observed[0]); },
    f => { f.observed.push({ jobId: job.jobId, update: progress("write", { file_path: "/host/different", content: "actual" }) }); },
  ]) {
    const f = outsideFixture(); mutate(f); assert.equal(f.receive(), null); f.reply(); assert.deepEqual(f.denials, []);
  }
  for (const option of ["once", "other"]) {
    const f = outsideFixture(); assert.equal(f.receive(), "reject"); f.reply(option); assert.deepEqual(f.denials, []);
  }
  const failed = outsideFixture(); failed.receive(); failed.fail();
  assert.throws(() => failed.reply(), /LOCAL_WRITE_FAILED/); assert.deepEqual(failed.denials, []);
  const repeated = outsideFixture(); repeated.receive(); assert.equal(repeated.receive(), null); repeated.reply(); assert.deepEqual(repeated.denials, []);
});

function deferredFixture() {
  let receive, closed, clock = 0;
  const active = { ...job, phase: "TURN_ACTIVE", stopIntent: "NONE" }, observed = [], delivered = [], sent = [], timers = new Set();
  const transport = { onMessage(fn) { receive = fn; }, send(frame) { sent.push(frame); },
    onClose(fn) { closed = fn; }, close() { closed?.(); } };
  deferMimoNativePermissions(transport, { readJob: () => active, now: () => clock,
    schedule(fn, ms) { assert.equal(ms, 1000); timers.add(fn); return fn; }, cancel(fn) { timers.delete(fn); } });
  transport.onMessage(frame => {
    if (frame.method === "session/update") observed.push({ jobId: active.jobId, update: frame.params.update });
    else delivered.push(mimoNativePermission(frame.params, active, observed));
  });
  transport.onClose(() => {});
  const request = { jsonrpc: "2.0", id: "request-1", method: "session/request_permission", params: {
    ...permission("bash"), toolCall: { ...permission("bash").toolCall, locations: [] }, options: [
      { optionId: "once", kind: "allow_once" }, { optionId: "always", kind: "allow_always" }, { optionId: "reject", kind: "reject_once" }] } };
  const emit = update => receive({ jsonrpc: "2.0", method: "session/update", params: { sessionId: active.sessionId, update } });
  return { active, observed, delivered, sent, timers, transport, request, emit, receive: frame => receive(frame),
    advance(ms) { clock += ms; }, expire() { for (const fn of [...timers]) fn(); } };
}

test("MiMo early Bash permission waits for actual same-job input before the unchanged mapper evaluates it", () => {
  for (const early of [true, false]) {
    const f = deferredFixture(), input = progress("bash", { command: "node /workspace/.subscription-shell-check.cjs followup" });
    f.emit(start("bash"));
    if (!early) f.emit(input);
    f.receive(f.request);
    if (early) { assert.deepEqual(f.delivered, []); assert.equal(f.timers.size, 1); f.emit(input); }
    assert.equal(f.delivered.length, 1);
    assert.equal(f.delivered[0].toolCall.rawInput.command, input.rawInput.command);
    assert.deepEqual(f.sent, [], "deferral itself never approves or invents a tool input");
    assert.equal(f.timers.size, 0);
    f.transport.close();
  }
});

test("MiMo deferred input remains fail-closed across timeout, terminal, cancellation and stale jobs", () => {
  for (const mutation of [
    f => f.expire(), f => { f.advance(1000); f.emit(progress("bash", { command: "node check.cjs" })); },
    f => { f.active.jobId = "next-job"; f.emit(progress("bash", { command: "node check.cjs" })); },
    f => { f.active.stopIntent = "CANCEL_REQUESTED"; f.emit(progress("bash", { command: "node check.cjs" })); },
    f => { f.active.phase = "TERMINAL"; f.emit(progress("bash", { command: "node check.cjs" })); },
    f => f.emit({ ...progress("bash", { command: "node check.cjs" }), status: "failed" }),
  ]) {
    const f = deferredFixture(); f.emit(start("bash")); f.receive(f.request); mutation(f);
    assert.deepEqual(f.delivered, []); assert.equal(f.sent.length, 1);
    assert.deepEqual(f.sent[0], { jsonrpc: "2.0", id: f.request.id, result: { outcome: { outcome: "selected", optionId: "reject" } } });
    assert.equal(f.timers.size, 0); f.transport.close();
  }
});

test("MiMo deferral rejects duplicate requests and starts, never holds foreign or malformed input, and clears teardown", () => {
  for (const duplicate of [f => f.receive(f.request), f => f.emit(start("bash"))]) {
    const f = deferredFixture(); f.emit(start("bash")); f.receive(f.request); duplicate(f);
    f.emit(progress("bash", { command: "node check.cjs" }));
    assert.deepEqual(f.delivered, []); assert.equal(f.sent.length, 1); assert.equal(f.timers.size, 0); f.transport.close();
  }
  for (const mutation of [
    f => { f.request.params.sessionId = "foreign"; }, f => { f.request.params.toolCall.toolCallId = "foreign"; },
    f => { f.request.params.toolCall.rawInput = { command: "unobserved" }; }, f => { f.request.params._meta = {}; },
    f => { f.request.params.options.push({ optionId: "extra", kind: "allow_once" }); },
  ]) {
    const f = deferredFixture(); f.emit(start("bash")); mutation(f); f.receive(f.request);
    assert.deepEqual(f.delivered, [null]); assert.equal(f.timers.size, 0); f.transport.close();
  }
  const f = deferredFixture(); f.emit(start("bash")); f.receive(f.request); f.transport.close();
  assert.equal(f.timers.size, 0); f.expire(); assert.deepEqual(f.sent, []);
  const late = deferredFixture(); late.emit(start("bash")); late.receive(late.request); late.expire();
  late.emit(progress("bash", { command: "node check.cjs" }));
  late.receive({ ...late.request, id: "late-request" });
  assert.deepEqual(late.delivered, []); assert.equal(late.sent.length, 2);
  assert.equal(late.sent[1].result.outcome.optionId, "reject"); late.transport.close();
});

test("MiMo deferral bounds pending requests and duplicate RPC identities", () => {
  const f = deferredFixture();
  for (let index = 0; index < 9; index++) {
    const call = "call-" + index;
    f.emit({ ...start("bash"), toolCallId: call });
    f.receive({ ...f.request, id: "rpc-" + index, params: { ...f.request.params,
      toolCall: { ...f.request.params.toolCall, toolCallId: call } } });
  }
  assert.equal(f.timers.size, 8); assert.equal(f.sent.length, 1); assert.deepEqual(f.delivered, []); f.transport.close();
  const duplicate = deferredFixture(); duplicate.emit(start("bash")); duplicate.receive(duplicate.request);
  duplicate.emit({ ...start("bash"), toolCallId: "different-call" });
  duplicate.receive({ ...duplicate.request, params: { ...duplicate.request.params,
    toolCall: { ...duplicate.request.params.toolCall, toolCallId: "different-call" } } });
  assert.equal(duplicate.timers.size, 0); assert.equal(duplicate.sent.length, 1); duplicate.transport.close();
});

test("real ACP core evaluates early MiMo Bash permission only after receiving its full input", async () => {
  const pair = createInMemoryTransportPair(), observed = [], frames = [], order = [];
  let core, activeJob, prompt;
  deferMimoNativePermissions(pair.client, { readJob: () => core.observe(activeJob) });
  core = new AcpControlCore({ transport: pair.client, connectionId: "mimo-order", coreInstanceId: "mimo-order",
    hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close"],
    clock: { schedule: setTimeout, cancel: clearTimeout },
    onSessionUpdate(update, owner) { observed.push({ jobId: owner.jobId, update }); order.push(update.status); },
    permissionDecision(permission, owner) {
      const exact = mimoNativePermission(permission, owner, observed);
      assert.equal(exact.toolCall.rawInput.command, "node check.cjs"); order.push("decision"); return "once";
    } });
  const reply = (frame, result) => pair.agent.send({ jsonrpc: "2.0", id: frame.id, result });
  pair.agent.onMessage(frame => {
    frames.push(frame);
    if (frame.method === "initialize") reply(frame, { protocolVersion: 1, authMethods: [], agentCapabilities: { sessionCapabilities: { close: {} } } });
    else if (frame.method === "session/new") reply(frame, { sessionId: job.sessionId });
    else if (frame.method === "session/close") reply(frame, {});
    else if (frame.method === "session/prompt") {
      prompt = frame;
      const update = value => pair.agent.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: job.sessionId, update: value } });
      update(start("bash"));
      pair.agent.send({ jsonrpc: "2.0", id: "permission", method: "session/request_permission", params: {
        ...permission("bash"), options: [
          { optionId: "once", kind: "allow_once", name: "Once" }, { optionId: "always", kind: "allow_always", name: "Always" },
          { optionId: "reject", kind: "reject_once", name: "Reject" }] } });
      queueMicrotask(() => update(progress("bash", { command: "node check.cjs" })));
    } else if (frame.id === "permission") {
      assert.equal(frame.result.outcome.optionId, "once"); reply(prompt, { stopReason: "end_turn" });
    }
  });
  await core.initialize(); const session = await core.createSession({ cwd: "/workspace" }); activeJob = session.jobId;
  const terminal = await core.prompt(activeJob, "fixture");
  assert.equal(terminal.outcome, "SUCCEEDED"); assert.deepEqual(order, ["pending", "in_progress", "decision"]);
  assert.equal(frames.filter(frame => frame.method === "session/prompt").length, 1);
  assert.equal((await core.release(activeJob)).released, true); core.shutdown();
});
