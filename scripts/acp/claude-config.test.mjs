import assert from "node:assert/strict";
import test from "node:test";

import { ClaudeNotificationTransport, TRUSTED_HOST_SYSTEM_PROMPT_APPEND } from "./claude-notification-transport.mjs";
import { AcpControlCore } from "./core.mjs";
import { createInMemoryTransportPair } from "./in-memory-transport.mjs";
import { ScriptedAgent } from "./lab/scripted-agent.mjs";

const clock = {
  schedule(callback, delayMs) { return setTimeout(callback, delayMs); },
  cancel(token) { clearTimeout(token); },
};

function config(currentValue) {
  return [{
    id: "effort",
    name: "Effort",
    type: "select",
    currentValue,
    options: [
      { value: "default", name: "Default" },
      { value: "xhigh", name: "Extra high" },
    ],
  }];
}

function harness(returnedValue = "xhigh", targetMode = "read-only") {
  const pair = createInMemoryTransportPair();
  const agent = new ScriptedAgent(pair.agent, {
    handlers: {
      initialize(frame, scripted) {
        scripted.sendResult(frame.id, {
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {} } },
          agentInfo: { name: "claude-adapter-fixture", version: "0.76.0" },
        });
        scripted.sendNotification("_auth/status_update", { status: "authenticated" });
      },
      "session/new"(frame, scripted) {
        scripted.sendResult(frame.id, { sessionId: "claude-session", configOptions: config("default") });
      },
      "session/set_config_option"(frame, scripted) {
        scripted.sendResult(frame.id, { configOptions: config(returnedValue) });
      },
    },
  });
  const transport = new ClaudeNotificationTransport(pair.client, { targetMode });
  const core = new AcpControlCore({
    transport,
    clock,
    connectionId: "claude-config-test",
    coreInstanceId: "claude-config-test",
    hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close"],
  });
  return { agent, core, transport };
}

function transportStub() {
  return { send() {}, onMessage() {}, onClose() {}, close() {} };
}

test("Claude transport rejects unknown modes and preserves the read-only metadata error", () => {
  assert.throws(() => new ClaudeNotificationTransport(transportStub(), { targetMode: "write" }),
    /requires an exact target mode/);
  const transport = new ClaudeNotificationTransport(transportStub());
  assert.throws(() => transport.send({ method: "session/new", params: { _meta: {} } }),
    /Claude read-only session requires core-owned parameters without metadata/);
});

test("Claude extension notification stays outside the core; exact config is confirmed", async () => {
  const { agent, core, transport } = harness();
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace" });
  const sessionRequest = agent.received.find((frame) => frame.method === "session/new");
  assert.deepEqual(sessionRequest.params._meta.claudeCode.options, {
    tools: [],
    settingSources: [],
    mcpServers: {},
  });
  assert.match(sessionRequest.params._meta.systemPrompt, /read-only ACP contributor/);
  assert.deepEqual(job.configSelections, [{
    id: "effort", type: "select", currentValue: "default", name: "Effort",
    options: [{ value: "default", name: "Default" }, { value: "xhigh", name: "Extra high" }],
  }]);
  await assert.rejects(core.setConfigOption(job.jobId, "effort", "not-advertised"),
    (error) => error.code === "CAPABILITY_DENIED");
  assert.equal(agent.received.some((frame) => frame.method === "session/set_config_option"), false);
  const configured = await core.setConfigOption(job.jobId, "effort", "xhigh");
  assert.equal(core.state, "READY");
  assert.equal(transport.authStatusUpdates, 1);
  assert.deepEqual(configured.configSelections, [{
    id: "effort", type: "select", currentValue: "xhigh", name: "Effort",
    options: [{ value: "default", name: "Default" }, { value: "xhigh", name: "Extra high" }],
  }]);
  assert.equal(agent.received.at(-1).method, "session/set_config_option");
  await core.release(job.jobId);
  core.shutdown();
  agent.assertHealthy();
});

test("configuration echo mismatch faults closed before a prompt", async () => {
  const { agent, core } = harness("default");
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace" });
  await assert.rejects(core.setConfigOption(job.jobId, "effort", "xhigh"), (error) => error.code === "IDENTITY_MISMATCH");
  assert.equal(core.state, "FAULTED");
  assert.equal(agent.received.some((frame) => frame.method === "session/prompt"), false);
  agent.assertHealthy();
});

test("isolated-worktree enables built-in tools without project settings or MCP servers", async () => {
  const { agent, core } = harness("xhigh", "isolated-worktree");
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace" });
  const sessionRequest = agent.received.find((frame) => frame.method === "session/new");
  assert.deepEqual(sessionRequest.params._meta, {
    claudeCode: { options: { settingSources: [], mcpServers: {} } },
  });
  assert.equal(Object.hasOwn(sessionRequest.params._meta.claudeCode.options, "tools"), false);
  await core.release(job.jobId);
  core.shutdown();
  agent.assertHealthy();
});


test("project read context enables only file inspection tools and keeps ambient settings disabled", () => {
  let sent;
  const wire = { send(frame) { sent = frame; }, onMessage() {}, onClose() {}, close() {} };
  const transport = new ClaudeNotificationTransport(wire, { projectRead: true });
  transport.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/workspace", mcpServers: [] } });
  assert.deepEqual(sent.params._meta.claudeCode.options, {
    tools: ["Read", "Glob", "Grep"], settingSources: [], mcpServers: {},
  });
  assert.match(sent.params._meta.systemPrompt, /read-only project specialist/);
});

test("a trusted-host session keeps Claude's own tools and settings for every workspace target", () => {
  for (const targetMode of ["read-only", "isolated-worktree", "current-branch"]) {
    let sent;
    const wire = { send(frame) { sent = frame; }, onMessage() {}, onClose() {}, close() {} };
    const transport = new ClaudeNotificationTransport(wire,
      { targetMode, projectRead: true, accessMode: "trusted-full-host" });
    assert.equal(transport.accessMode, "trusted-full-host");
    transport.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/host/project", mcpServers: [] } });
    // No confined tool list, no settings isolation, and no replaced role prompt.
    assert.deepEqual(sent.params._meta, { systemPrompt: { append: TRUSTED_HOST_SYSTEM_PROMPT_APPEND } }, targetMode);
    assert.equal(sent.params.cwd, "/host/project");
    assert.match(TRUSTED_HOST_SYSTEM_PROMPT_APPEND, /desktop user's ordinary OS account/);
    assert.match(TRUSTED_HOST_SYSTEM_PROMPT_APPEND, /do not have root privileges/);
    assert.throws(() => transport.send({ method: "session/new", params: { _meta: {} } }),
      /Claude trusted-host session requires core-owned parameters without metadata/);
  }
  assert.equal(new ClaudeNotificationTransport(transportStub()).accessMode, "confined");
  assert.throws(() => new ClaudeNotificationTransport(transportStub(), { accessMode: "host" }),
    /requires an exact access mode/);
});
