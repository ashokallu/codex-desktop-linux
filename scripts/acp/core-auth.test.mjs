import assert from "node:assert/strict";
import test from "node:test";

import { AcpControlCore } from "./core.mjs";
import { createInMemoryTransportPair } from "./in-memory-transport.mjs";
import { ScriptedAgent } from "./lab/scripted-agent.mjs";

const clock = {
  schedule(callback, delayMs) { return setTimeout(callback, delayMs); },
  cancel(token) { clearTimeout(token); },
};

function harness(authMethods, authenticateHandler) {
  const pair = createInMemoryTransportPair();
  const agent = new ScriptedAgent(pair.agent, { handlers: {
    initialize(frame, scripted) {
      scripted.sendResult(frame.id, {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: {} },
        ...(authMethods === undefined ? {} : { authMethods }),
      });
    },
    authenticate(frame, scripted) {
      if (authenticateHandler) authenticateHandler(frame, scripted);
      else scripted.sendResult(frame.id, {});
    },
  } });
  const core = new AcpControlCore({
    transport: pair.client,
    clock,
    connectionId: "auth-test-connection",
    coreInstanceId: "auth-test-core",
  });
  return { agent, core };
}

test("retains advertised auth methods and authenticates only an exact advertised method", async () => {
  const { agent, core } = harness([
    { id: "google", name: "Google Account", description: "Sign in with Google" },
  ]);
  const initialized = await core.initialize();
  assert.deepEqual(initialized.authMethods, [
    { id: "google", name: "Google Account", description: "Sign in with Google" },
  ]);
  assert.deepEqual(core.authMethods, initialized.authMethods);
  initialized.authMethods[0].name = "changed locally";
  assert.equal(core.authMethods[0].name, "Google Account");
  await assert.rejects(core.authenticate("other"), (error) => error.code === "CAPABILITY_DENIED");
  await assert.rejects(core.authenticate(""), (error) => error.code === "INVALID_REQUEST");
  assert.deepEqual(await core.authenticate("google"), { methodId: "google", authenticated: true });
  assert.deepEqual(agent.received.filter((frame) => frame.method === "authenticate")
    .map((frame) => frame.params), [{ methodId: "google" }]);
  const job = await core.createSession({ cwd: "/workspace" });
  await assert.rejects(core.authenticate("google"), (error) => error.code === "ACTIVE_SESSIONS");
  const terminal = await core.prompt(job.jobId, "done");
  assert.equal(terminal.outcome, "SUCCEEDED");
  await core.release(job.jobId);
  core.shutdown();
  agent.assertHealthy();
});

test("rejects missing, duplicate, and malformed auth advertisements before any session", async () => {
  const noMethods = harness(undefined);
  assert.deepEqual((await noMethods.core.initialize()).authMethods, []);
  await assert.rejects(noMethods.core.authenticate("google"), (error) => error.code === "CAPABILITY_DENIED");
  noMethods.core.shutdown();

  for (const authMethods of [
    [{ id: "google", name: "Google" }, { id: "google", name: "Duplicate" }],
    [{ id: "", name: "Google" }],
    [{ id: "google", name: "Google", type: "unsupported" }],
    [{ id: "google", name: "" }],
  ]) {
    const { agent, core } = harness(authMethods);
    await assert.rejects(core.initialize(), (error) => error.code === "MALFORMED_MESSAGE");
    assert.equal(core.state, "FAULTED");
    assert.equal(agent.received.filter((frame) => frame.method === "session/new").length, 0);
  }
});

test("blocks session creation while authentication is pending", async () => {
  let answer;
  const { agent, core } = harness([{ id: "google", name: "Google" }], (frame, scripted) => {
    answer = () => scripted.sendResult(frame.id, {});
  });
  await core.initialize();
  const pending = core.authenticate("google");
  await assert.rejects(core.createSession({ cwd: "/workspace" }),
    (error) => error.code === "ACTIVE_REQUESTS");
  await assert.rejects(core.authenticate("google"), (error) => error.code === "ACTIVE_REQUESTS");
  await new Promise((resolve) => queueMicrotask(resolve));
  answer();
  await pending;
  const job = await core.createSession({ cwd: "/workspace" });
  await core.release(job.jobId);
  core.shutdown();
  agent.assertHealthy();
});

test("faults on a malformed authenticate result rather than treating it as successful", async () => {
  const { core } = harness([{ id: "google", name: "Google" }], (frame, scripted) => {
    scripted.sendResult(frame.id, "not a response object");
  });
  await core.initialize();
  await assert.rejects(core.authenticate("google"), (error) => error.code === "MALFORMED_MESSAGE");
  assert.equal(core.state, "FAULTED");
});
