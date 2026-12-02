"use strict";

// Session-scoped slash-command catalog semantics: consume
// `available_commands_update`, replace on updates, and scope commands and
// hints to the exact session binding.
import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_SLASH_COMMANDS,
  SLASH_COMMAND_AGENT_KINDS,
  createSlashCommandCatalog,
  normalizeAvailableCommands,
  slashCommandAgentKind,
} from "./host-slash-commands.mjs";

const update = (availableCommands) => ({
  sessionUpdate: "available_commands_update",
  availableCommands,
});

test("the observed capability gate admits exactly OpenCode, Pi and MiniMax Code", () => {
  assert.deepEqual([...SLASH_COMMAND_AGENT_KINDS], ["opencode", "pi", "mcode"]);
  assert.equal(slashCommandAgentKind("opencode"), true);
  assert.equal(slashCommandAgentKind("pi"), true);
  assert.equal(slashCommandAgentKind("mcode"), true);
  assert.equal(slashCommandAgentKind("claude-code"), false);
  assert.equal(slashCommandAgentKind("codex-acp"), false);
  assert.equal(slashCommandAgentKind(""), false);
  assert.equal(slashCommandAgentKind(undefined), false);
});

test("normalization keeps name, description and input hint and drops unusable rows", () => {
  const result = normalizeAvailableCommands(update([
    { name: "create_plan", description: "Draft a plan", input: { hint: "Describe the goal" } },
    { name: "review", description: "Review the diff" },
    { name: "review", description: "duplicate row" },
    { name: "has space", description: "unusable name" },
    { name: "/slashy", description: "unusable name" },
    { name: "a".repeat(129), description: "over-long name" },
    "not-an-object",
  ]));
  assert.equal(result.ok, true);
  assert.deepEqual(result.commands, [
    { name: "create_plan", description: "Draft a plan", hint: "Describe the goal" },
    { name: "review", description: "Review the diff", hint: "" },
  ]);
});

test("normalization refuses malformed envelopes instead of reporting an empty list", () => {
  assert.equal(normalizeAvailableCommands(undefined).ok, false);
  assert.equal(normalizeAvailableCommands({ sessionUpdate: "plan", availableCommands: [] }).ok, false);
  assert.equal(normalizeAvailableCommands(update({})).ok, false);
  assert.equal(normalizeAvailableCommands(update(Array.from({ length: MAX_SLASH_COMMANDS + 1 },
    () => ({ name: "row", description: "" })))).reason, "available-commands-overflow");
  assert.equal(normalizeAvailableCommands(update([{ name: "a", description: 5 }])).commands.length, 0);
  assert.equal(normalizeAvailableCommands(update([{ name: "a", description: "", input: { hint: 7 } }])).commands.length, 0);
});

test("an update replaces the previous list for the exact session binding", () => {
  const catalog = createSlashCommandCatalog();
  const first = catalog.observe({
    childId: "child-1", sessionId: "session-a",
    update: update([{ name: "one", description: "First", input: { hint: "one hint" } }]),
  });
  assert.equal(first.ok, true);
  const before = catalog.read({ childId: "child-1", sessionId: "session-a" });
  assert.deepEqual(before.commands.map((row) => row.name), ["one"]);
  assert.equal(before.commands[0].hint, "one hint");

  const second = catalog.observe({
    childId: "child-1", sessionId: "session-a",
    update: update([{ name: "two", description: "Second" }]),
  });
  assert.equal(second.ok, true);
  const after = catalog.read({ childId: "child-1", sessionId: "session-a" });
  assert.deepEqual(after.commands.map((row) => row.name), ["two"]);
  assert.ok(after.revision > before.revision, "each replacement advances the revision");
});

test("a valid empty list clears the session's commands", () => {
  const catalog = createSlashCommandCatalog();
  catalog.observe({ childId: "child-1", sessionId: "session-a",
    update: update([{ name: "one", description: "First" }]) });
  catalog.observe({ childId: "child-1", sessionId: "session-a", update: update([]) });
  const read = catalog.read({ childId: "child-1", sessionId: "session-a" });
  assert.deepEqual(read.commands, []);
});

test("reads require the exact session binding", () => {
  const catalog = createSlashCommandCatalog();
  catalog.observe({ childId: "child-1", sessionId: "session-a",
    update: update([{ name: "one", description: "First" }]) });
  assert.deepEqual(catalog.read({ childId: "child-1", sessionId: "session-b" }).commands, []);
  assert.deepEqual(catalog.read({ childId: "child-2", sessionId: "session-a" }).commands, []);
  assert.deepEqual(catalog.read({ childId: "child-1" }).commands, []);
});

test("binding a different session discards the previous session's commands", () => {
  const catalog = createSlashCommandCatalog();
  catalog.observe({ childId: "child-1", sessionId: "session-a",
    update: update([{ name: "one", description: "First" }]) });
  assert.equal(catalog.bind("child-1", "session-b"), true);
  assert.deepEqual(catalog.read({ childId: "child-1", sessionId: "session-a" }).commands, []);
  assert.deepEqual(catalog.read({ childId: "child-1", sessionId: "session-b" }).commands, []);
  // A late update for the retired binding cannot repopulate it.
  const late = catalog.observe({ childId: "child-1", sessionId: "session-a",
    update: update([{ name: "stale", description: "Retired" }]) });
  assert.equal(late.ok, false);
  assert.equal(late.reason, "stale-session-binding");
  assert.deepEqual(catalog.read({ childId: "child-1", sessionId: "session-a" }).commands, []);
});

test("binding the same session keeps observed commands and marks the binding", () => {
  const catalog = createSlashCommandCatalog();
  catalog.observe({ childId: "child-1", sessionId: "session-a",
    update: update([{ name: "one", description: "First" }]) });
  assert.equal(catalog.bind("child-1", "session-a"), true);
  const read = catalog.read({ childId: "child-1", sessionId: "session-a" });
  assert.deepEqual(read.commands.map((row) => row.name), ["one"]);
});

test("a released session leaves no commands behind", () => {
  const catalog = createSlashCommandCatalog();
  catalog.observe({ childId: "child-1", sessionId: "session-a",
    update: update([{ name: "one", description: "First" }]) });
  assert.equal(catalog.discard("child-1"), true);
  assert.deepEqual(catalog.read({ childId: "child-1", sessionId: "session-a" }).commands, []);
});

test("observations need an exact child and session identity", () => {
  const catalog = createSlashCommandCatalog();
  assert.equal(catalog.observe({ childId: "", sessionId: "session-a", update: update([]) }).ok, false);
  assert.equal(catalog.observe({ childId: "child-1", sessionId: "", update: update([]) }).ok, false);
  assert.equal(catalog.observe({ childId: "child-1", sessionId: "session-a",
    update: { sessionUpdate: "available_commands_update" } }).ok, false);
});

test("binding before the announcement answers revision zero until the first publication", () => {
  const catalog = createSlashCommandCatalog();
  assert.equal(catalog.bind("child-1", "session-a"), true);
  const before = catalog.read({ childId: "child-1", sessionId: "session-a" });
  assert.deepEqual(before.commands, []);
  assert.equal(before.revision, 0, "the bind-time cache answers revision zero, not a publication");
  assert.equal(before.observedAt, null);
  catalog.observe({ childId: "child-1", sessionId: "session-a",
    update: update([{ name: "one", description: "First" }]) });
  const after = catalog.read({ childId: "child-1", sessionId: "session-a" });
  assert.deepEqual(after.commands.map((row) => row.name), ["one"]);
  assert.equal(after.revision, 1, "publications count from one");
  assert.notEqual(after.observedAt, null);
});
