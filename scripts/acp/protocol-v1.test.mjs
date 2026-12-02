import assert from "node:assert/strict";
import test from "node:test";

import {
  AGENT_METHODS,
  advertisedSessionCapabilities,
  validateAgentMethodParams,
  validateForkSessionResult,
  validateListSessionsResult,
  validatePermissionRequest,
  validateSessionUpdate,
  sessionConfigSelections,
} from "./protocol-v1.mjs";

test('effective model observations never make an unadvertised model selectable', () => {
  const options = [{ id: 'model', name: 'Model', type: 'select', currentValue: 'claude-opus-5',
    options: [{ value: 'claude-fable-5-1', name: 'Fable' }] }];
  assert.throws(() => sessionConfigSelections(options), { code: 'MALFORMED_MESSAGE' });
  const observed = sessionConfigSelections(options, { observedModel: true });
  assert.equal(observed[0].currentValue, 'claude-opus-5');
  assert.deepEqual(observed[0].options.map(option => option.value), ['claude-fable-5-1']);
  assert.throws(() => sessionConfigSelections([{ ...options[0], id: 'effort' }], { observedModel: true }),
    { code: 'MALFORMED_MESSAGE' });
});

const VALID_UPDATES = [
  { sessionUpdate: "user_message_chunk", content: { type: "text", text: "user" } },
  { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "agent" } },
  { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thought" } },
  {
    sessionUpdate: "tool_call",
    toolCallId: "tool-1",
    title: "Run fixture",
    locations: [{ path: "/tmp/fixture", line: null }],
  },
  { sessionUpdate: "tool_call_update", toolCallId: "tool-1" },
  { sessionUpdate: "plan", entries: [] },
  { sessionUpdate: "available_commands_update", availableCommands: [] },
  { sessionUpdate: "current_mode_update", currentModeId: "mode-1" },
  { sessionUpdate: "config_option_update", configOptions: [] },
  { sessionUpdate: "session_info_update" },
  { sessionUpdate: "usage_update", used: 1, size: 2 },
];

test("validates every admitted session/update variant against the pinned schema", () => {
  for (const update of VALID_UPDATES) {
    assert.deepEqual(validateSessionUpdate({ sessionId: "session-1", update }), {
      sessionId: "session-1",
      update,
    });
  }
  const nullableFormattedContent = {
    sessionUpdate: "agent_message_chunk",
    content: {
      type: "resource_link",
      name: "fixture",
      uri: "https://example.invalid/resource",
      size: null,
      annotations: { priority: null },
    },
  };
  assert.deepEqual(
    validateSessionUpdate({ sessionId: "session-1", update: nullableFormattedContent }),
    { sessionId: "session-1", update: nullableFormattedContent },
  );
});

test("rejects missing and malformed discriminator-specific update fields", () => {
  const invalidUpdates = [
    { sessionUpdate: "agent_message_chunk" },
    { sessionUpdate: "agent_message_chunk", content: { type: "text" } },
    { sessionUpdate: "tool_call", toolCallId: "tool-1" },
    { sessionUpdate: "tool_call_update" },
    { sessionUpdate: "plan" },
    { sessionUpdate: "available_commands_update" },
    { sessionUpdate: "current_mode_update" },
    { sessionUpdate: "config_option_update" },
    { sessionUpdate: "usage_update", used: -1, size: 2 },
  ];
  for (const update of invalidUpdates) {
    assert.throws(
      () => validateSessionUpdate({ sessionId: "session-1", update }),
      (error) => error.code === "MALFORMED_MESSAGE",
    );
  }
});

test("validates the complete admitted request and permission shapes", () => {
  assert.deepEqual(
    validateAgentMethodParams(AGENT_METHODS.session_prompt, {
      sessionId: "session-1",
      prompt: [{ type: "text", text: "hello" }],
    }),
    { sessionId: "session-1", prompt: [{ type: "text", text: "hello" }] },
  );
  assert.throws(
    () => validateAgentMethodParams(AGENT_METHODS.session_prompt, {
      sessionId: "session-1",
      prompt: [{ type: "text" }],
    }),
    (error) => error.code === "MALFORMED_MESSAGE",
  );
  assert.deepEqual(
    validatePermissionRequest({
      sessionId: "session-1",
      toolCall: { toolCallId: "tool-1", title: "Fixture" },
      options: [],
    }),
    {
      sessionId: "session-1",
      toolCall: { toolCallId: "tool-1", title: "Fixture" },
      options: [],
    },
  );
  assert.throws(
    () => validatePermissionRequest({ sessionId: "session-1", options: [] }),
    (error) => error.code === "MALFORMED_MESSAGE",
  );
});

test("session/list and fork negotiate only from exact advertised records", () => {
  const advertised = advertisedSessionCapabilities({ agentCapabilities: {
    sessionCapabilities: { list: {}, fork: {}, resume: {} } } });
  assert.ok(advertised.has("session.list"));
  assert.ok(advertised.has("session.fork"));
  const absent = advertisedSessionCapabilities({ agentCapabilities: {
    sessionCapabilities: { list: null, fork: "yes" } } });
  assert.equal(absent.has("session.list"), false);
  assert.equal(absent.has("session.fork"), false);
  assert.deepEqual(validateAgentMethodParams(AGENT_METHODS.session_list, { cwd: "/repo/a" }),
    { cwd: "/repo/a" });
});

test("validates bounded session/list and session/fork results", () => {
  const page = validateListSessionsResult({ sessions: [
    { sessionId: "s-1", cwd: "/repo/a", title: "First", updatedAt: "2026-01-01T00:00:00Z" },
  ], nextCursor: "next" });
  assert.deepEqual(page.sessions.map((entry) => entry.sessionId), ["s-1"]);
  assert.equal(page.nextCursor, "next");
  assert.throws(() => validateListSessionsResult({ sessions: [
    { sessionId: "s-1", cwd: "/repo/a" }, { sessionId: "s-1", cwd: "/repo/a" }] }),
    { code: "MALFORMED_MESSAGE" });
  assert.throws(() => validateListSessionsResult({ sessions: [{ sessionId: "s", cwd: "rel" }] }),
    { code: "MALFORMED_MESSAGE" });
  assert.deepEqual(validateForkSessionResult({ sessionId: "branch-1" }), { sessionId: "branch-1" });
  assert.throws(() => validateForkSessionResult({}), { code: "MALFORMED_MESSAGE" });
  assert.throws(() => validateForkSessionResult({ sessionId: "" }), { code: "MALFORMED_MESSAGE" });
});

test('schema failures identify only the pinned definition and field path', () => {
  assert.throws(() => validateSessionUpdate({ sessionId: 'private-secret', update: { sessionUpdate: 'private-secret' } }), error => {
    assert.deepEqual(error.validation, { definition: 'SessionNotification', path: '$.update' });
    assert.equal(JSON.stringify(error.validation).includes('private-secret'), false);
    return error.code === 'MALFORMED_MESSAGE';
  });
});
