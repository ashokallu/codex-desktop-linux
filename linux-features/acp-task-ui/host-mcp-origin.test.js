const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { coreIngress, mcpIngress, observeMcpSource, applyCoreIngressSource, applyMcpIngressSource, descriptors } = require("./host-native-origin.js");
const body = (result) => JSON.parse(result.contentItems[0].text);
function fixture({ observed = true } = {}) {
  const handlers = new Set(), controller = new AbortController();
  const request = { callerSource: "codex", hostId: "local", params: {
    namespace: "codex_app", tool: "acp_send_child_task", threadId: "thread", turnId: "turn", callId: "exec-call",
    arguments: { target_mode: "isolated-worktree", intent_id: "fixture-intent", message: "work", effort_id: "high" } } };
  const item = { id: "exec-call", type: "mcpToolCall", server: "codex_app", tool: request.params.tool,
    arguments: structuredClone(request.params.arguments), status: "inProgress" };
  const thread = { id: "thread", turns: [{ turnId: "turn", status: "inProgress", items: [item] }] };
  const connection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler(handler) { handlers.add(handler); return () => handlers.delete(handler); },
    getConversation: () => assert.fail("UI conversation cache is not source authority"),
    getTurn: () => assert.fail("UI turn cache is not source authority"),
    readThread: async () => thread };
  const notify = (event) => {
    observeMcpSource(connection, event);
    for (const handler of handlers) handler(event);
  };
  const start = () => {
    notify({ method: "turn/started", params: { threadId: "thread", turn: { id: "turn", status: "inProgress" } } });
    notify({ method: "item/started", params: { threadId: "thread", turnId: "turn", item } });
  };
  if (observed) start();
  const run = (dispatch = () => ({ ok: true })) => mcpIngress(() => connection, request, controller.signal, dispatch, coreIngress);
  return { request, item, thread, connection, controller, handlers, notify, start, run };
}
test("a failed replay index retires ACP observation without breaking unrelated routing", async () => {
  const f = fixture({ observed: false });
  coreIngress.replayIndices ??= new WeakMap();
  coreIngress.replayIndices.set(f.connection, {
    get() { throw Error("index unavailable"); },
    set() { throw Error("index unavailable"); },
  });
  assert.doesNotThrow(() => f.notify({ method: "turn/started", params: {
    threadId: "thread", turn: { id: "turn", status: "inProgress" } } }));
  let dispatched = false;
  const result = body(await f.run(() => { dispatched = true; }));
  assert.equal(result.reason, "source_replay_unavailable");
  assert.match(result.error, /free space and permissions/);
  assert.equal(result.delivery, "not-dispatched");
  assert.equal(dispatched, false);
  assert.equal(coreIngress(f.connection, { method: "unrelated" }, () => assert.fail()), null);
  assert.equal(mcpIngress(() => f.connection, { params: { namespace: "other" } },
    f.controller.signal, () => assert.fail(), coreIngress), null);
  assertReleased(f);
});
test("an unavailable replay directory reports the cause without breaking the decoder", async () => {
  const f = fixture({ observed: false });
  const previous = process.env.XDG_CACHE_HOME;
  try {
    process.env.XDG_CACHE_HOME = "relative-cache-is-invalid";
    assert.doesNotThrow(() => f.notify({ method: "turn/started", params: {
      threadId: "thread", turn: { id: "turn", status: "inProgress" } } }));
  } finally {
    if (previous === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previous;
  }
  const result = body(await f.run(() => assert.fail("must not dispatch")));
  assert.equal(result.reason, "source_replay_unavailable");
  assert.equal(result.delivery, "not-dispatched");
  assertReleased(f);
});
test("a replay index read failure retires observed MCP calls without dispatch", async () => {
  const f = fixture();
  const state = coreIngress.mcpSources.get(f.connection);
  state.turns.get("thread").items = { get() { throw Error("index unavailable"); } };
  const result = body(await f.run(() => assert.fail("must not dispatch")));
  assert.equal(result.reason, "source_replay_unavailable");
  assert.equal(result.delivery, "not-dispatched");
  assert.equal(state.saturated, true);
  assertReleased(f);
});
test("exact active MCP call snapshots its arguments, dispatches once and releases observers", async () => {
  const f = fixture(); let calls = 0;
  const pending = f.run(async (origin, args) => {
    calls++; assert.equal(origin.callId, f.item.id); assert.equal(args.message, "work");
    origin.assertCurrent(); await origin.assertSource();
    return { ok: true, json: { childId: "child" } };
  });
  f.request.params.arguments.message = "mutated";
  assert.equal((await pending).success, true);
  assert.equal(calls, 1); assert.equal(f.handlers.size, 0);
  f.request.params.arguments = structuredClone(f.item.arguments);
  assert.equal(body(await f.run(() => calls++)).code, "core_request_consumed");
  assert.equal(calls, 1);
  const direct = await coreIngress(f.connection, { id: 123, method: "item/tool/call", params: f.request.params }, () => calls++);
  assert.equal(body(direct).code, "core_request_consumed", "MCP and decoder routes share replay protection");
});
test("concurrent duplicate MCP requests dispatch only once", async () => {
  const f = fixture(); let calls = 0;
  const results = await Promise.all([f.run(() => { calls++; return { ok: true }; }), f.run(() => { calls++; return { ok: true }; })]);
  assert.equal(results.filter((r) => r.success).length, 1);
  assert.equal(calls, 1); assert.equal(f.handlers.size, 0);
});
test("distinct concurrent ACP MCP sends admit and dispatch independently without repo-side serialization", async () => {
  // The P0 batch lost four sends before this ingress ever saw them. The repo
  // side must not add its own serialization: when the upstream host does invoke
  // several distinct code-mode calls together, every one is admitted, verified
  // and dispatched before any of them returns.
  const f = fixture({ observed: false });
  f.notify({ method: "turn/started", params: { threadId: "thread", turn: { id: "turn", status: "inProgress" } } });
  const total = 5, admitted = [];
  let started = 0, becameConcurrent = false, releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const timer = setTimeout(() => releaseGate(), 2000);
  try {
    const runs = [];
    for (let index = 0; index < total; index += 1) {
      const callId = `exec-call-${index}`;
      const args = { target_mode: "isolated-worktree", intent_id: `fixture-intent-${index}`,
        message: `work-${index}`, effort_id: "high" };
      const item = { id: callId, type: "mcpToolCall", server: "codex_app",
        tool: "acp_send_child_task", arguments: structuredClone(args), status: "inProgress" };
      f.notify({ method: "item/started", params: { threadId: "thread", turnId: "turn", item } });
      const request = { callerSource: "codex", hostId: "local", params: {
        namespace: "codex_app", tool: "acp_send_child_task", threadId: "thread", turnId: "turn",
        callId, arguments: args } };
      runs.push(mcpIngress(() => f.connection, request, f.controller.signal, async (origin, admittedArgs) => {
        admitted.push(admittedArgs.intent_id);
        origin.assertCurrent(); await origin.assertSource();
        started += 1;
        if (started === total) { becameConcurrent = true; releaseGate(); }
        await gate;
        return { ok: true, json: { childId: `child-${index}` } };
      }, coreIngress));
    }
    const results = await Promise.all(runs);
    assert.deepEqual(results.map((result) => result.success), Array.from({ length: total }, () => true));
    assert.equal(becameConcurrent, true, "every admitted send reaches dispatch before any returns");
    assert.deepEqual([...admitted].sort(), Array.from({ length: total }, (_, index) => `fixture-intent-${index}`));
    assertReleased(f);
  } finally {
    clearTimeout(timer);
  }
});
test("a retained follow-up survives tool completion but ends with its parent turn", async () => {
  const f = fixture(); let lease;
  const result = await f.run(origin => {
    lease = origin.acquireFollowUpTurnLease();
    return { ok: true };
  });
  assert.equal(result.success, true);
  f.notify({ method: "item/completed", params: { threadId: "thread", turnId: "turn", item: { id: f.item.id } } });
  assert.doesNotThrow(() => lease.assertCurrent());
  f.notify({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn" } } });
  assert.throws(() => lease.assertCurrent(), /retired/);
  lease.release();
  assertReleased(f);
});
test("a replacement transport cannot revive a completed MCP turn", () => {
  const f = fixture();
  f.notify({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn" } } });
  f.connection.connection = {};
  f.item.id = "new-call";
  f.start();
  let state = coreIngress.mcpSources.get(f.connection);
  assert.equal(state.turns.has("thread"), false);
  f.notify({ method: "turn/started", params: { threadId: "thread", turn: { id: "fresh-turn", status: "inProgress" } } });
  state = coreIngress.mcpSources.get(f.connection);
  assert.equal(state.turns.get("thread")?.id, "fresh-turn");
});
test("an excess active turn remains rejected after capacity frees", () => {
  const f = fixture();
  for (let i = 0; i < 512; i++) f.notify({ method: "turn/started", params: {
    threadId: `other-${i}`, turn: { id: `turn-${i}`, status: "inProgress" } } });
  const state = coreIngress.mcpSources.get(f.connection);
  assert.equal(state.turns.has("other-511"), false);
  f.notify({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn" } } });
  f.notify({ method: "turn/started", params: { threadId: "other-511", turn: { id: "turn-511", status: "inProgress" } } });
  assert.equal(state.turns.has("other-511"), false);
  f.notify({ method: "turn/started", params: { threadId: "other-511", turn: { id: "fresh-turn", status: "inProgress" } } });
  assert.equal(state.turns.get("other-511")?.id, "fresh-turn");
});
function pendingFixture() {
  const f = fixture({ observed: false });
  f.notify({ method: "turn/started", params: { threadId: "thread", turn: { id: "turn", status: "inProgress" } } });
  f.startItem = (item = f.item) => f.notify({ method: "item/started", params: {
    threadId: "thread", turnId: "turn", item } });
  return f;
}
const nextEventLoop = () => new Promise(setImmediate);
function assertReleased(f) {
  assert.equal(f.handlers.size, 0);
  assert.equal(coreIngress.mcpSources.get(f.connection).waiters.size, 0);
  assert.equal(require("node:events").getEventListeners(f.controller.signal, "abort").length, 0);
}
for (const delay of [0, 20]) {
  test(`same-session follow-up accepts its authentic notification ${delay}ms after MCP entry`, async () => {
    const f = fixture(); let calls = 0;
    assert.equal((await f.run(() => { calls++; return { ok: true }; })).success, true);
    f.notify({ method: "item/completed", params: { threadId: "thread", turnId: "turn", item: f.item } });
    f.request.params.callId = f.item.id = "exec-followup";
    const evidence = [];
    f.connection.logger = { info: (name, data) => evidence.push({ name, data }) };
    const pending = f.run(() => { calls++; return { ok: true }; });
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay)); else await nextEventLoop();
    observeMcpSource(f.connection, { method: "item/started", params: {
      threadId: "thread", turnId: "turn", item: f.item } }); // No internal-handler or UI-store assistance.
    assert.equal((await pending).success, true); assert.equal(calls, 2);
    assert.equal(evidence[0].name, "acp_mcp_source_registration");
    assert.equal(evidence[0].data.safe.outcome, "observed-after-wait");
    assert.equal(evidence[0].data.safe.deadlineMs, 1000);
    assert.ok(evidence[0].data.safe.waitedMs >= 0);
    assert.doesNotMatch(JSON.stringify(evidence), /"arguments"|"message"|"effort_id"/);
    assertReleased(f);
  });
}
test("registration timeout refuses without consuming, replaying or leaking; a later event does not dispatch", async () => {
  const f = pendingFixture(); let calls = 0;
  const result = body(await f.run(() => { calls++; return { ok: true }; }));
  assert.equal(result.reason, "call_not_observed"); assert.equal(result.delivery, "not-dispatched");
  assert.equal(result.registration.outcome, "timed-out");
  assert.ok(result.registration.waitedMs >= result.registration.deadlineMs);
  assert.equal(coreIngress.connections?.get(f.connection), undefined);
  assertReleased(f);
  f.startItem(); await nextEventLoop(); assert.equal(calls, 0);
});
test("authenticated arrival after the monotonic deadline refuses even if its timer callback is delayed", async () => {
  const f = pendingFixture(); let clock = 0, timer, clears = 0, calls = 0;
  const run = vm.runInNewContext(`(${mcpIngress.toString()})`, { Buffer,
    require: (name) => name === "node:perf_hooks" ? { performance: { now: () => clock } } : require(name),
    setTimeout: (callback) => { timer = callback; return 1; }, clearTimeout: () => { clears++; } });
  const pending = run(() => f.connection, f.request, f.controller.signal,
    () => { calls++; return { ok: true }; }, coreIngress);
  await nextEventLoop(); clock = 1001; f.startItem();
  const result = body(await pending);
  assert.equal(result.registration.outcome, "timed-out"); assert.equal(result.registration.waitedMs, 1001);
  timer(); assert.equal(calls, 0); assert.equal(clears, 1); assertReleased(f);
});
test("an early timer callback retains a timer until the monotonic deadline", async () => {
  const f = pendingFixture(); let clock = 0, timer, scheduled = 0;
  const run = vm.runInNewContext(`(${mcpIngress.toString()})`, { Buffer,
    require: (name) => name === "node:perf_hooks" ? { performance: { now: () => clock } } : require(name),
    setTimeout: (callback) => { timer = callback; scheduled++; return scheduled; }, clearTimeout() {} });
  const pending = run(() => f.connection, f.request, f.controller.signal,
    () => assert.fail("timed-out request dispatched"), coreIngress);
  await nextEventLoop(); clock = 999; timer();
  assert.equal(scheduled, 2); assert.equal(coreIngress.mcpSources.get(f.connection).waiters.size, 1);
  clock = 1000; timer();
  assert.equal(body(await pending).registration.outcome, "timed-out"); assertReleased(f);
});
test("late mismatched arguments refuse promptly and best-effort diagnostics cannot affect dispatch", async () => {
  const f = pendingFixture(); const pending = f.run(() => assert.fail("mismatch dispatched"));
  await nextEventLoop(); f.startItem({ ...f.item, arguments: { ...f.item.arguments, message: "PRIVATE-FORGED" } });
  const result = body(await pending);
  assert.equal(result.reason, "arguments_mismatch"); assert.equal(result.registration.outcome, "refused");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE-FORGED/); assertReleased(f);
  const good = pendingFixture(); good.connection.logger = { info: () => { throw Error("logging failed"); } };
  const admitted = good.run(); await nextEventLoop(); good.startItem();
  assert.equal((await admitted).success, true); assertReleased(good);
});
test("observer-owned waiters retire on abort, call/turn completion, turn replacement or transport change", async () => {
  for (const retire of [
    f => f.controller.abort(),
    f => { f.connection.disposed = true; f.startItem(); },
    f => { f.connection.connection = {}; f.startItem(); },
    f => f.notify({ method: "item/completed", params: { threadId: "thread", turnId: "turn", item: { id: f.item.id } } }),
    f => f.notify({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn" } } }),
    f => f.notify({ method: "turn/started", params: { threadId: "thread", turn: { id: "next", status: "inProgress" } } }),
  ]) {
    const f = pendingFixture(), state = coreIngress.mcpSources.get(f.connection);
    const pending = f.run(() => assert.fail("retired waiter dispatched"));
    await nextEventLoop(); assert.equal(state.waiters.size, 1);
    retire(f); const result = body(await pending);
    assert.equal(result.delivery, "not-dispatched"); assert.equal(result.registration.outcome, "refused");
    assert.equal(state.waiters.size, 0); assertReleased(f);
    f.startItem(); assert.equal(coreIngress.connections?.get(f.connection), undefined);
  }
});
test("unrecorded completed and malformed ACP identities cannot be revived before entry", async () => {
  for (const malformed of [
    { method: "item/completed", item: { id: "exec-call" } },
    ...[item => { item.arguments = null; }, item => { item.arguments = []; },
      item => { item.arguments = { message: "x".repeat(129 * 1024) }; },
      item => { item.status = "completed"; }, item => { item.server = "foreign"; },
      item => { item.type = "dynamicToolCall"; }].map(mutate => {
      const item = structuredClone(fixture().item); mutate(item); return { method: "item/started", item };
    }),
  ]) {
    const f = pendingFixture();
    f.notify({ method: malformed.method, params: { threadId: "thread", turnId: "turn", item: malformed.item } });
    f.startItem(); const result = body(await f.run(() => assert.fail("tombstone revived")));
    assert.ok(["call_completed", "call_ambiguous"].includes(result.reason));
    assert.equal(result.delivery, "not-dispatched"); assertReleased(f);
  }
});
test("unrelated ordinary items and fully named out-of-route MCP tools do not crowd ACP proof slots", async () => {
  const f = pendingFixture();
  for (let i = 0; i < 100; i++) for (const type of ["reasoning", "commandExecution", "mcpToolCall"]) {
    const item = { id: `${type}-${i}`, type, server: "codex_app", tool: "read_thread", status: "completed" };
    for (const method of ["item/started", "item/completed"]) f.notify({ method, params: {
      threadId: "thread", turnId: "turn", item } });
  }
  f.startItem(); assert.equal((await f.run()).success, true);
  const items = coreIngress.mcpSources.get(f.connection).turns.get("thread").items;
  assert.equal(items.get("reasoning-0"), undefined);
  assert.equal(items.get("mcpToolCall-0"), undefined);
  assert.equal(items.get(f.item.id).tool, f.item.tool);
  assertReleased(f);
});
test("waiter overflow refuses only the excess request; admitted calls still dispatch and duplicates dispatch once", async () => {
  const f = pendingFixture(), state = coreIngress.mcpSources.get(f.connection);
  require("node:events").setMaxListeners(100, f.controller.signal);
  let calls = 0; const pending = [];
  for (let i = 0; i < 64; i++) {
    f.request.params.callId = `pending-${i}`;
    pending.push(f.run(() => { calls++; return { ok: true }; }));
  }
  await nextEventLoop(); assert.equal(state.waiters.size, 64);
  f.request.params.callId = "excess";
  assert.equal(body(await f.run(() => assert.fail("overflow dispatched"))).reason, "source_capacity");
  assert.equal(state.turns.get("thread").saturated, false);
  f.startItem({ ...f.item, id: "pending-0" }); assert.equal((await pending[0]).success, true);
  f.controller.abort(); const results = await Promise.all(pending);
  assert.equal(results.filter(result => result.success).length, 1); assert.equal(calls, 1); assertReleased(f);
  const duplicate = pendingFixture(); let dispatches = 0;
  const d = [duplicate.run(() => { dispatches++; return { ok: true }; }),
    duplicate.run(() => { dispatches++; return { ok: true }; })];
  await nextEventLoop(); duplicate.startItem();
  assert.equal((await Promise.all(d)).filter(result => result.success).length, 1);
  assert.equal(dispatches, 1); assertReleased(duplicate);
});
test("the main connection Thread result reaches native checkout in its resolver envelope", async () => {
  const f = fixture(); let calls = 0;
  const result = await f.run(async (origin) => {
    calls++;
    const readback = await origin.readThread("thread", { includeTurns: true });
    assert.deepEqual(readback, { thread: f.thread });
    await origin.assertSource();
    return { ok: true };
  });
  assert.equal(result.success, true); assert.equal(calls, 1);
});
test("main notifications admit a call with no UI conversation or persisted MCP history", async () => {
  const f = fixture(); let reads = 0;
  f.connection.readThread = async () => {
    reads++; return { id: "thread", turns: [{ id: "turn", status: "inProgress", items: [] }] };
  };
  f.connection.getConversation = () => null;
  f.connection.getTurn = () => null;
  assert.equal((await f.run()).success, true);
  assert.equal(reads, 0, "caller attestation must not depend on stored MCP history");
  const stale = fixture();
  stale.connection.readThread = async () => structuredClone(f.thread);
  stale.notify({ method: "item/completed", params: { threadId: "thread", turnId: "turn", item: stale.item } });
  assert.equal(body(await stale.run(() => assert.fail("completed live item dispatched"))).code,
    "mcp_source_unverified");
});
test("claimed pipe identities and unmatched core state cannot dispatch or consume the authentic call", async () => {
  const changes = [
    f => { f.request.callerSource = "chatgpt"; }, f => { f.request.hostId = "remote"; },
    f => { f.connection.hostId = "remote"; }, f => { f.connection.isLocalAppServerConnection = () => false; },
    f => { f.request.params.callId = "mcp-call-fabricated"; }, f => { f.request.params.turnId = "mcp-turn-fallback"; },
    f => { f.request.params.threadId = "foreign"; },
    f => { f.notify({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn" } } }); },
    f => { f.item.status = "completed"; }, f => { f.item.type = "dynamicToolCall"; },
    f => { f.item.server = "foreign"; }, f => { f.item.tool = "foreign"; },
    f => { f.request.params.arguments.message = "forged"; },
  ];
  for (const change of changes) {
    const f = fixture({ observed: false }); f.start(); change(f); f.start();
    const result = await f.run(() => assert.fail("unverified invocation dispatched"));
    assert.equal(result.success, false); assert.equal(body(result).delivery, "not-dispatched");
    assert.equal(coreIngress.connections?.get(f.connection), undefined);
    assert.equal(f.handlers.size, 0);
  }
  const f = fixture(); f.request.params.arguments.message = "forged";
  await f.run(() => assert.fail());
  f.request.params.arguments.message = "work";
  assert.equal((await f.run()).success, true);
});
test("JSON object order is irrelevant but arrays and argument types must match", async () => {
  const f = fixture({ observed: false }); f.item.arguments = { effort_id: "high", message: "work", intent_id: "fixture-intent", target_mode: "isolated-worktree" }; f.start();
  assert.equal((await f.run()).success, true);
  for (const argumentsValue of [[], "{}", { ...fixture().item.arguments, extra: true }]) {
    const bad = fixture({ observed: false }); bad.request.params.tool = bad.item.tool = "acp_cancel_child_task";
    bad.request.params.arguments = argumentsValue; bad.start();
    assert.equal((await bad.run(() => assert.fail())).success, false);
  }
});
test("abort, connection generation, call completion and turn replacement retire pending verification", async () => {
  const changes = [
    f => f.controller.abort(), f => { f.connection.connection = {}; }, f => { f.connection.disposed = true; },
    f => { f.connection.captureRequestLifetime = () => () => { throw Error("retired"); }; },
    f => { f.notify({ method: "item/completed", params: {
      threadId: "thread", turnId: "turn", item: { id: "exec-call" } } }); },
    f => { f.notify({ method: "turn/started", params: {
      threadId: "thread", turn: { id: "replacement", status: "inProgress" } } }); },
    f => { f.notify({ method: "turn/completed", params: {
      threadId: "thread", turn: { id: "turn" } } }); },
  ];
  for (const change of changes) {
    const f = fixture();
    if (changes.indexOf(change) === 3) change(f);
    const pending = f.run(() => assert.fail("retired source dispatched"));
    change(f); assert.equal((await pending).success, false); assert.equal(f.handlers.size, 0);
  }
});
test("origin revalidation refuses call completion across native effect boundaries", async () => {
  const f = fixture(); let effects = 0;
  const result = await f.run(async (origin) => {
    f.notify({ method: "item/completed", params: { threadId: "thread", turnId: "turn", item: f.item } });
    await origin.assertSource(); effects++; return { ok: true };
  });
  assert.equal(result.success, false); assert.equal(effects, 0); assert.equal(f.handlers.size, 0);
});
test("read-only and unrelated requests retain upstream routing; exact cancellation is supported", async () => {
  const f = fixture(); f.request.params.arguments.target_mode = "read-only";
  assert.equal(f.run(() => assert.fail()), null);
  f.request.params.namespace = "foreign"; assert.equal(f.run(() => assert.fail()), null);
  const cancel = fixture({ observed: false }); cancel.request.params.tool = cancel.item.tool = "acp_cancel_child_task";
  cancel.request.params.arguments = cancel.item.arguments = { child_id: "child" };
  cancel.start();
  assert.equal((await cancel.run((origin, args) => {
    assert.equal(origin.tool, "acp_cancel_child_task"); assert.equal(args.child_id, "child"); return { ok: true };
  })).success, true);
});
test("transfer dispatch requires an observed matching core call on the MCP route", async () => {
  const missing = fixture({ observed: false });
  missing.request.params.tool = missing.item.tool = "acp_dispatch_child_transfer";
  missing.request.params.arguments = missing.item.arguments = { transfer_id: "transfer" };
  assert.equal(body(await missing.run(() => assert.fail("unobserved transfer dispatched"))).reason, "source_not_observed");
  const admitted = fixture({ observed: false });
  admitted.request.params.tool = admitted.item.tool = "acp_dispatch_child_transfer";
  admitted.request.params.arguments = admitted.item.arguments = { transfer_id: "transfer" };
  admitted.start();
  const result = await admitted.run((origin, args) => {
    assert.equal(origin.tool, "acp_dispatch_child_transfer");
    assert.equal(args.transfer_id, "transfer");
    return { ok: true };
  });
  assert.equal(result.success, true);
});
test("refusals identify missing, completed and mismatched proof without consuming the real call", async () => {
  const absent = fixture({ observed: false });
  assert.equal(body(await absent.run(() => assert.fail())).reason, "source_not_observed");
  absent.notify({ method: "turn/started", params: { threadId: "thread", turn: { id: "turn", status: "inProgress" } } });
  assert.equal(body(await absent.run(() => assert.fail())).reason, "call_not_observed");
  absent.start(); absent.request.params.arguments.message = "PRIVATE-FORGED-PROMPT";
  const mismatch = body(await absent.run(() => assert.fail()));
  assert.equal(mismatch.reason, "arguments_mismatch");
  assert.doesNotMatch(JSON.stringify(mismatch), /PRIVATE-FORGED-PROMPT/);
  absent.request.params.arguments.message = "work";
  assert.equal((await absent.run()).success, true);
});
test("completed calls and turns cannot be revived by duplicate start events", async () => {
  for (const event of [
    { method: "item/completed", params: { threadId: "thread", turnId: "turn", item: { id: "exec-call" } } },
    { method: "turn/completed", params: { threadId: "thread", turn: { id: "turn" } } },
    { method: "turn/started", params: { threadId: "thread", turn: { id: "replacement", status: "inProgress" } } },
  ]) {
    const f = fixture(); f.notify(event); f.start();
    assert.equal(body(await f.run(() => assert.fail())).code, "mcp_source_unverified");
    assert.equal(coreIngress.connections?.get(f.connection), undefined);
  }
});
test("conflicting or malformed duplicate events invalidate rather than retain source proof", async () => {
  for (const mutate of [
    item => { item.arguments.message = "changed"; }, item => { item.arguments = "{}"; },
    item => { item.arguments.message = "x".repeat(129 * 1024); },
    item => { item.server = "foreign"; }, item => { item.type = "dynamicToolCall"; },
    item => { item.tool = "acp_cancel_child_task"; }, item => { item.status = "completed"; },
  ]) {
    const f = fixture(), changed = structuredClone(f.item); mutate(changed);
    f.notify({ method: "item/started", params: { threadId: "thread", turnId: "turn", item: changed } });
    f.start();
    assert.equal(body(await f.run(() => assert.fail())).reason, "call_ambiguous");
  }
  const exact = fixture(); exact.start(); assert.equal((await exact.run()).success, true);
});
test("foreign notifications, old transport state and item-before-turn cannot attest a call", async () => {
  const f = fixture({ observed: false });
  f.notify({ method: "item/started", params: { threadId: "thread", turnId: "turn", item: f.item } });
  assert.equal((await f.run(() => assert.fail())).success, false);
  f.connection.hostId = "foreign"; f.start(); f.connection.hostId = "local";
  assert.equal((await f.run(() => assert.fail())).success, false);
  f.start(); f.connection.connection = {};
  assert.equal(body(await f.run(() => assert.fail())).reason, "source_not_observed");
  f.start(); assert.equal((await f.run()).success, true);
});
test("more than 256 observed items keep old retired identities fenced", async () => {
  const f = fixture();
  for (let i = 1; i <= 8200; i++) {
    const item = { ...f.item, id: `extra-${i}` };
    f.notify({ method: "item/started", params: { threadId: "thread", turnId: "turn", item } });
    f.notify({ method: "item/completed", params: { threadId: "thread", turnId: "turn", item } });
  }
  assert.equal((await f.run()).success, true);
  assert.deepEqual(coreIngress.mcpSources.get(f.connection).turns.get("thread").items.get("extra-1"), { retired: true });
  f.request.params.callId = "extra-1";
  assert.equal(body(await f.run(() => assert.fail("retired item dispatched"))).reason, "call_completed");
});
test("an excess active thread is refused without poisoning existing threads", async () => {
  const active = fixture();
  for (let i = 1; i <= 512; i++) active.notify({ method: "turn/started", params: {
    threadId: `thread-${i}`, turn: { id: "turn", status: "inProgress" } } });
  assert.equal((await active.run()).success, true);
  assert.equal(coreIngress.mcpSources.get(active.connection).turns.size, 512);
  assert.equal(coreIngress.mcpSources.get(active.connection).turns.has("thread-512"), false);
});
test("more than 8192 closed turns retain their fences without saturating ACP", async () => {
  const closed = fixture();
  for (let i = 0; i < 8200; i++) {
    const turn = { id: `closed-${i}`, status: "inProgress" };
    closed.notify({ method: "turn/started", params: { threadId: "another", turn } });
    closed.notify({ method: "turn/completed", params: { threadId: "another", turn } });
  }
  assert.equal((await closed.run()).success, true);
  const state = coreIngress.mcpSources.get(closed.connection);
  assert.equal(state.closedTurns.has(JSON.stringify(["another", "closed-0"])), true);
  closed.notify({ method: "turn/started", params: { threadId: "another", turn: { id: "closed-0", status: "inProgress" } } });
  assert.equal(state.turns.has("another"), false, "an old closed turn cannot be revived");
});
test("turn replacement retires the old identity even during dispatch", async () => {
  const f = fixture(); let effects = 0;
  const result = await f.run(async origin => {
    f.notify({method:"turn/started",params:{threadId:"thread",turn:{id:"replacement",status:"inProgress"}}});
    await origin.assertSource(); effects++; return {ok:true};
  });
  assert.equal(effects,0); assert.equal(body(result).code,"core_dispatch_failed");
  assert.equal(body(result).delivery,"uncertain", "entered dispatch must be reconciled");
  const state = coreIngress.mcpSources.get(f.connection);
  assert.equal(state.closedTurns.has(JSON.stringify(["thread","turn"])),true);
  f.start(); assert.equal(state.turns.get("thread").id,"replacement", "old turn start cannot replace a genuine new turn");
  f.request.params.turnId="replacement";
  f.notify({method:"item/started",params:{threadId:"thread",turnId:"replacement",item:f.item}});
  assert.equal((await f.run()).success,true);
});
test("two nine-model waves fit without discarding completed-call replay fences", async () => {
  const f = fixture();
  for (let i = 0; i < 144; i++) {
    const item = { ...f.item, id: `wave-${i}` };
    f.request.params.callId = item.id;
    f.notify({ method: "item/started", params: { threadId: "thread", turnId: "turn", item } });
    assert.equal((await f.run()).success, true);
    f.notify({ method: "item/completed", params: { threadId: "thread", turnId: "turn", item } });
  }
  f.request.params.callId = "wave-0";
  assert.equal(body(await f.run(() => assert.fail("completed call replayed"))).reason, "call_completed");
  assert.deepEqual(coreIngress.mcpSources.get(f.connection).turns.get("thread").items.get("wave-0"), { retired: true });
});
const decoder = "this.requestUserInputAutoResolution.observeServerNotification(e);this.requestUserInputAutoResolution.observeServerRequest(e);for(let{methods:t,handler:n}of this.internalServerRequestHandlers){} async handleClientResponse(e,t,n){this.userVerification.remove(e.id),this.turnCwds.observeClientResponse(e)}";
const main = 'const r=require("./bootstrap-current.js"); class WindowContext{getLocalAppServerClient(){return connection}async callDynamicAppTool(e,t){return t.throwIfAborted(),renderer(e,t)}}';
test("injected main MCP entry waits for the injected decoder in an unloaded conversation, including follow-up", async () => {
  const source = 'class Connection{receive(e){if(this.requestUserInputAutoResolution.observeServerNotification(e),this.consume(e))return;} request(e){this.requestUserInputAutoResolution.observeServerRequest(e);for(let{methods:t,handler:n}of this.internalServerRequestHandlers){}} async handleClientResponse(e,t,n){this.userVerification.remove(e.id),this.turnCwds.observeClientResponse(e)}}';
  const bootstrap = { exports: {}, require, Buffer };
  vm.runInNewContext(applyCoreIngressSource(source) + '\nexports.Connection=Connection', bootstrap);
  const f = fixture({ observed: false }), c = new bootstrap.exports.Connection();
  Object.assign(c, f.connection, { requestUserInputAutoResolution: { observeServerNotification() {} },
    consume: () => true }); // Upstream skips UI consumers for an unloaded conversation.
  const ingress = bootstrap.exports.codexLinuxAcpCoreIngressV1;
  let native = 0;
  const window = vm.runInNewContext(applyMcpIngressSource(main, "bootstrap-current.js") + '\nnew WindowContext()', {
    connection: c, Buffer, setTimeout, clearTimeout,
    require: name => name === "./bootstrap-current.js" ? bootstrap.exports : require(name),
    renderer: () => assert.fail("writable request reached renderer"),
    __codexLinuxAcpCoreDispatchV1: async origin => {
      origin.assertCurrent(); await origin.assertSource(); native++; return { ok: true };
    } });
  c.receive({ method: "turn/started", params: { threadId: "thread", turn: { id: "turn", status: "inProgress" } } });
  for (const callId of ["exec-call", "exec-followup"]) {
    f.request.params.callId = f.item.id = callId;
    const pending = window.callDynamicAppTool(f.request, f.controller.signal);
    await nextEventLoop(); assert.equal(ingress.mcpSources.get(c).waiters.size, 1);
    c.receive({ method: "item/started", params: { threadId: "thread", turnId: "turn", item: f.item } });
    assert.equal((await pending).success, true);
    c.receive({ method: "item/completed", params: { threadId: "thread", turnId: "turn", item: f.item } });
    assert.equal(ingress.mcpSources.get(c).waiters.size, 0); assert.equal(f.handlers.size, 0);
    assert.equal(body(await window.callDynamicAppTool(f.request, f.controller.signal)).reason, "call_completed");
  }
  assert.equal(native, 2);
  assert.equal(require("node:events").getEventListeners(f.controller.signal, "abort").length, 0);
});
test("notification hook parses and records proof before an upstream comma-expression consumer", async () => {
  const source = 'class Connection{receive(e){if(this.requestUserInputAutoResolution.observeServerNotification(e),this.consume(e))return;} request(e){this.requestUserInputAutoResolution.observeServerRequest(e);for(let{methods:t,handler:n}of this.internalServerRequestHandlers){}} async handleClientResponse(e,t,n){this.userVerification.remove(e.id),this.turnCwds.observeClientResponse(e)}}';
  const patched = applyCoreIngressSource(source); assert.notEqual(patched, source);
  const context = { exports: {}, require, Buffer };
  vm.runInNewContext(patched + '\nexports.Connection=Connection', context);
  const c = new context.exports.Connection();
  Object.assign(c, { hostId: "local", connection: {}, isLocalAppServerConnection: () => true,
    requestUserInputAutoResolution: { observeServerNotification() {} }, consume() {
      assert.ok(context.exports.codexLinuxAcpCoreIngressV1.mcpSources.get(c), "source is recorded before UI handling");
    } });
  c.receive({ method: "turn/started", params: { threadId: "thread", turn: { id: "turn", status: "inProgress" } } });
  assert.equal(context.exports.codexLinuxAcpCoreIngressV1.mcpSources.get(c).turns.get("thread").id, "turn");
});
test("core ingress preserves dollar-prefixed upstream identifiers", () => {
  const source = 'class Connection{receive($$){if(this.requestUserInputAutoResolution.observeServerNotification($$),this.consume($$))return;} request($$){this.requestUserInputAutoResolution.observeServerRequest($$);for(let{methods:t,handler:n}of this.internalServerRequestHandlers){}} async handleClientResponse($$,t,n){this.userVerification.remove($$.id),this.turnCwds.observeClientResponse($$)}}';
  const patched = applyCoreIngressSource(source);
  assert.notEqual(patched, source);
  assert.ok(patched.includes('observeMcpSource(this,$$)'));
  assert.ok(patched.includes('allowCoreResponse(this,$$)'));
  assert.ok(patched.includes('observePlanApproval(this,$$)'));
  assert.doesNotThrow(() => new vm.Script(patched));
});
test("main patch binds unique semantic ingress and its actual private decoder import", async () => {
  const patched = applyMcpIngressSource(main, "bootstrap-current.js");
  assert.notEqual(patched, main); new vm.Script(patched);
  assert.equal(applyMcpIngressSource(patched, "bootstrap-current.js"), patched);
  for (const bad of [main + main, main.replace('require("./bootstrap-current.js")', 'require("./bootstrap-other.js")'),
    main.replace("getLocalAppServerClient(){", "missingConnection(){"), main.replace("return t.throwIfAborted(),", "return ")]) {
    assert.equal(applyMcpIngressSource(bad, "bootstrap-current.js"), bad);
  }
  const f = fixture(); let native = 0, renderer = 0;
  const script = new vm.Script(patched + "\nnew WindowContext()");
  const context = script.runInNewContext({ connection: f.connection, Buffer, require: (name) =>
    name === "./bootstrap-current.js" ? { codexLinuxAcpCoreIngressV1: coreIngress } : require(name),
    renderer: () => { renderer++; return "readonly"; },
    __codexLinuxAcpCoreDispatchV1: () => { native++; return { ok: true }; } });
  assert.equal((await context.callDynamicAppTool(f.request, f.controller.signal)).success, true);
  f.request.params.arguments.target_mode = "read-only";
  assert.equal(await context.callDynamicAppTool(f.request, f.controller.signal), "readonly");
  assert.equal(native, 1); assert.equal(renderer, 1);
});
test("rspack main routes ACP through the main-owned decoder and forwards ordinary tools", async () => {
  const source = 'exports.modules={};class WindowContext{getLocalAppServerClient(){return connection}' +
    'async callDynamicAppTool(e,t){var r,n;return(t.throwIfAborted(),renderer(e,t))}}';
  const patched = applyMcpIngressSource(source, "decoder.js");
  assert.notEqual(patched, source);
  assert.equal(applyMcpIngressSource(patched, "decoder.js"), patched);
  const f = fixture(); let native = 0, forwarded = 0;
  const window = vm.runInNewContext(patched + '\nnew WindowContext()', {
    exports: {}, connection: f.connection, Buffer, require, setTimeout, clearTimeout,
    __codexLinuxAcpCoreIngressV1: coreIngress,
    __codexLinuxAcpCoreDispatchV1: () => { native++; return { ok: true }; },
    renderer: () => { forwarded++; return "ordinary"; },
  });
  assert.equal((await window.callDynamicAppTool(f.request, f.controller.signal)).success, true);
  f.request.params.arguments.target_mode = "read-only";
  assert.equal(await window.callDynamicAppTool(f.request, f.controller.signal), "ordinary");
  assert.equal(native, 1);
  assert.equal(forwarded, 1);
});
test("descriptor requires one complete core export and one main ingress", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-mcp-ingress-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, ".vite", "build"); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "bootstrap-current.js"), decoder);
  fs.writeFileSync(path.join(dir, "main-current.js"), main);
  const [core, mcp] = descriptors;
  assert.equal(mcp.status(mcp.apply(root)).status, "skipped-optional", "partial contract cannot enable writes");
  assert.equal(core.status(core.apply(root)).status, "applied");
  assert.equal(mcp.status(mcp.apply(root)).status, "applied");
  assert.equal(mcp.status(mcp.apply(root)).status, "already-applied");
  assert.match(applyCoreIngressSource(decoder), /exports\.codexLinuxAcpCoreIngressV1=coreIngress/);
  fs.writeFileSync(path.join(dir, "main-duplicate.js"), main);
  assert.equal(mcp.status(mcp.apply(root)).status, "skipped-optional");
});

test("MCP inheritCodexProject survives call settlement on the same connection but rejects a fresh connection swap", async () => {
  const providerThread = "00000000-0000-4000-8000-000000000003";
  const project = { projectKind: "local", projectId: "fixture-project" };

  // Same connection, item/completed + controller abort while lookup awaits -> still publishes.
  {
    const f = fixture();
    const publications = [];
    const lookup = Promise.withResolvers();
    f.connection.getThreadProjectAssignment = () => lookup.promise;
    f.connection.threadWorkspaceStorage = { threadProjectAssignments: { assignIfUnassigned: async (entries) => {
      publications.push(...entries);
    } } };
    let pendingPublish;
    const result = await f.run(async (origin) => {
      pendingPublish = origin.inheritCodexProject(providerThread);
      return { ok: true };
    });
    assert.equal(result.success, true);
    f.notify({ method: "item/completed", params: { threadId: "thread", turnId: "turn", item: f.item } });
    f.controller.abort();
    lookup.resolve(project);
    await pendingPublish;
    assert.deepEqual(publications, [{ threadId: providerThread, assignment: project, projectless: false }]);
  }

  // Fresh connection swap during lookup -> refuses publication.
  {
    const f = fixture();
    let activeConnection = f.connection;
    const freshConnection = { ...f.connection, connection: {} };
    const publications = [];
    const lookup = Promise.withResolvers();
    f.connection.getThreadProjectAssignment = () => lookup.promise;
    f.connection.threadWorkspaceStorage = { threadProjectAssignments: { assignIfUnassigned: async (entries) => {
      publications.push(...entries);
    } } };
    const result = await mcpIngress(() => activeConnection, f.request, f.controller.signal, async (origin) => {
      const pending = origin.inheritCodexProject(providerThread);
      activeConnection = freshConnection;
      lookup.resolve(project);
      await assert.rejects(pending, /retired/);
      return { ok: true };
    }, coreIngress);
    assert.equal(result.success, true);
    assert.equal(publications.length, 0);
  }

  // Pre-entry signal abort refuses before project lookup starts.
  {
    const f = fixture();
    let lookups = 0;
    f.connection.getThreadProjectAssignment = async () => { lookups++; return project; };
    f.connection.threadWorkspaceStorage = { threadProjectAssignments: { assignIfUnassigned: async () => assert.fail() } };
    const result = await f.run(async (origin) => {
      f.controller.abort();
      await assert.rejects(origin.inheritCodexProject(providerThread), /AbortError/);
      return { ok: true };
    });
    assert.equal(result.success, true);
    assert.equal(lookups, 0);
  }
});
