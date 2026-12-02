// Native session history (session/list) and conversation fork (session/fork):
// exact negotiated capabilities, validated responses, and no prompt on attach.
import assert from "node:assert/strict";
import test from "node:test";

import { AcpControlCore } from "./core.mjs";
import { createInMemoryTransportPair } from "./in-memory-transport.mjs";
import { ManualClock } from "./lab/manual-clock.mjs";
import { ScriptedAgent } from "./lab/scripted-agent.mjs";

const HOST = ["session.new", "session.prompt", "session.cancel", "session.update",
  "session.close", "session.resume", "session.list", "session.fork"];

function makeCore({ capabilities = { resume: {}, close: {}, list: {}, fork: {} }, handlers = {}, onSessionUpdate = null } = {}) {
  const pair = createInMemoryTransportPair();
  const agent = new ScriptedAgent(pair.agent, { capabilities, handlers: {
    initialize(frame, peer) {
      peer.sendResult(frame.id, { protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: capabilities } });
    },
    ...handlers,
  } });
  const core = new AcpControlCore({ transport: pair.client, clock: new ManualClock(),
    connectionId: "history", coreInstanceId: "history", hostCapabilities: HOST,
    ...(onSessionUpdate ? { onSessionUpdate } : {}) });
  return { core, agent };
}

test("listSessions returns only validated entries and passes the exact cwd and cursor", async () => {
  const calls = [];
  const { core, agent } = makeCore({ handlers: {
    "session/list"(frame, peer) {
      calls.push(frame.params);
      if (!frame.params.cursor) {
        peer.sendResult(frame.id, { sessions: [
          { sessionId: "s-1", cwd: "/repo/a", title: "First", updatedAt: "2026-01-01T00:00:00Z" },
          { sessionId: "s-2", cwd: "/repo/a", title: null, updatedAt: null },
        ], nextCursor: "page-2" });
      } else {
        peer.sendResult(frame.id, { sessions: [{ sessionId: "s-3", cwd: "/repo/a" }] });
      }
    },
  } });
  await core.initialize();
  assert.ok(core.effectiveCapabilities.includes("session.list"));
  assert.ok(core.effectiveCapabilities.includes("session.fork"));
  const first = await core.listSessions({ cwd: "/repo/a" });
  assert.deepEqual(first.sessions.map((entry) => entry.sessionId), ["s-1", "s-2"]);
  assert.equal(first.nextCursor, "page-2");
  const second = await core.listSessions({ cwd: "/repo/a", cursor: first.nextCursor });
  assert.deepEqual(second.sessions.map((entry) => entry.sessionId), ["s-3"]);
  assert.equal(second.nextCursor, null);
  assert.deepEqual(calls, [{ cwd: "/repo/a" }, { cwd: "/repo/a", cursor: "page-2" }]);
  await assert.rejects(core.listSessions({ cwd: "relative/path" }), { code: "INVALID_REQUEST" });
  assert.equal(agent.received.filter((frame) => frame.method === "session/prompt").length, 0);
  core.shutdown();
});

test("listSessions rejects malformed, duplicate, and relative-cwd results", async () => {
  for (const sessions of [
    [{ sessionId: "dup", cwd: "/repo/a" }, { sessionId: "dup", cwd: "/repo/a" }],
    [{ sessionId: "bad", cwd: "relative" }],
    [{ sessionId: "", cwd: "/repo/a" }],
  ]) {
    const { core } = makeCore({ handlers: {
      "session/list"(frame, peer) { peer.sendResult(frame.id, { sessions }); },
    } });
    await core.initialize();
    await assert.rejects(core.listSessions({ cwd: "/repo/a" }), { code: "MALFORMED_MESSAGE" });
    core.shutdown();
  }
});

test("list and fork fail closed when the agent does not advertise them", async () => {
  const { core } = makeCore({ capabilities: { resume: {}, close: {} } });
  await core.initialize();
  await assert.rejects(core.listSessions({ cwd: "/repo/a" }), { code: "CAPABILITY_DENIED" });
  await assert.rejects(core.forkSession({ sessionId: "s-1", cwd: "/repo/a" }), { code: "CAPABILITY_DENIED" });
  core.shutdown();
});

test("forkSession binds a new job to the forked session without prompting or rebinding the source", async () => {
  const { core, agent } = makeCore({ handlers: {
    "session/new"(frame, peer) { peer.sendResult(frame.id, { sessionId: "source-1" }); },
    "session/fork"(frame, peer) {
      assert.equal(frame.params.sessionId, "source-1");
      assert.equal(frame.params.cwd, "/repo/a");
      peer.sendResult(frame.id, { sessionId: "branch-1" });
    },
  } });
  await core.initialize();
  const source = await core.createSession({ cwd: "/repo/a" });
  const forked = await core.forkSession({ sessionId: "source-1", cwd: "/repo/a" });
  assert.equal(forked.sessionId, "branch-1");
  assert.equal(forked.forkedFromSessionId, "source-1");
  assert.notEqual(forked.jobId, source.jobId);
  assert.equal(core.observe(source.jobId).sessionId, "source-1");
  assert.equal(agent.received.filter((frame) => frame.method === "session/prompt").length, 0);
  await core.release(forked.jobId);
  await core.release(source.jobId);
  core.shutdown();
});

test("forkSession fails closed and unwinds both identities when an early control update pre-binds a conflicting session", async () => {
  const updates = [];
  let forkJobId = null;
  const { core, agent } = makeCore({
    onSessionUpdate(update, attribution) { updates.push(attribution); },
    handlers: {
    "session/fork"(frame, peer) {
      peer.sendNotification("session/update", {
        sessionId: "early-session",
        update: { sessionUpdate: "available_commands_update", availableCommands: [] },
      });
      peer.sendResult(frame.id, { sessionId: "different-session" });
    },
  } });
  await core.initialize();
  await assert.rejects(core.forkSession({ sessionId: "source-1", cwd: "/repo/a" }),
    { code: "IDENTITY_MISMATCH" });
  assert.equal(core.state, "FAULTED");
  // Neither the pre-bound nor the response identity remains bound to the job.
  assert.equal(updates.length, 1);
  forkJobId = updates[0].jobId;
  assert.equal(core.observe(forkJobId).sessionId, null);
  assert.equal(core.observe(forkJobId).phase, "TERMINAL");
  assert.equal(agent.received.filter((frame) => frame.method === "session/prompt").length, 0);
  core.shutdown();
});

test("forkSession accepts an early control update that matches its response identity", async () => {
  const { core, agent } = makeCore({ handlers: {
    "session/fork"(frame, peer) {
      peer.sendNotification("session/update", {
        sessionId: "branch-early",
        update: { sessionUpdate: "available_commands_update", availableCommands: [] },
      });
      peer.sendResult(frame.id, { sessionId: "branch-early" });
    },
  } });
  await core.initialize();
  const forked = await core.forkSession({ sessionId: "source-1", cwd: "/repo/a" });
  assert.equal(forked.sessionId, "branch-early");
  assert.equal(core.observe(forked.jobId).sessionId, "branch-early");
  // Both identities must not remain: the source was never bound by the fork.
  agent.sendNotification("session/update", {
    sessionId: "source-1",
    update: { sessionUpdate: "available_commands_update", availableCommands: [] },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(core.observe(forked.jobId).sessionId, "branch-early");
  await core.release(forked.jobId);
  core.shutdown();
});

test("forkSession rejects a fork that returns the source sessionId", async () => {
  const { core } = makeCore({ handlers: {
    "session/fork"(frame, peer) { peer.sendResult(frame.id, { sessionId: "source-1" }); },
  } });
  await core.initialize();
  await assert.rejects(core.forkSession({ sessionId: "source-1", cwd: "/repo/a" }),
    { code: "IDENTITY_MISMATCH" });
  core.shutdown();
});
