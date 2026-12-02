import assert from "node:assert/strict";
import test from "node:test";

import { CLAUDE_ADAPTER_SESSION_CONTROLS } from "./host-claude-adapter.mjs";
import { CLAUDE_SESSION_CONTROLS, claudeEffortRows, claudeFastRow, unclassifiedClaudeControls }
  from "./host-claude-runtime.mjs";

// The table is duplicated so neither module imports the other. A divergence
// would let discovery publish a catalog the session contract does not enforce.
test("the runtime and the adapter classify the same Claude session controls", () => {
  assert.deepEqual(CLAUDE_ADAPTER_SESSION_CONTROLS, CLAUDE_SESSION_CONTROLS);
});

test("the classified set matches the controls this CLI advertises today", () => {
  assert.deepEqual(CLAUDE_SESSION_CONTROLS.map((control) => [control.id, control.category, control.pinned]), [
    ["model", "model", null],
    ["mode", "mode", { readOnly: "default", isolatedWorktree: "acceptEdits",
      trustedHost: "bypassPermissions" }],
    ["effort", "thought_level", null],
    ["fast", "model_config", "off"],
    ["ultracode", "model_config", null],
    ["agent", undefined, "session"],
  ]);
});

test("only an exact id and category pair is classified", () => {
  const job = { configSelections: [
    { id: "model", category: "model", type: "select" },
    { id: "mode", category: "mode", type: "select" },
    { id: "effort", category: "thought_level", type: "select" },
    { id: "fast", category: "model_config", type: "select" },
    { id: "ultracode", category: "model_config", type: "select" },
    { id: "agent", type: "select" },
  ] };
  assert.deepEqual(unclassifiedClaudeControls(job), []);
  assert.equal(claudeEffortRows(job).length, 1);
  assert.equal(claudeFastRow(job)?.id, "fast");

  // A renamed control, a recategorised one, and a new one all fail closed.
  assert.deepEqual(unclassifiedClaudeControls({ configSelections: [
    { id: "thought_level", category: "thought_level", type: "select" },
    { id: "effort", category: "reasoning", type: "select" },
    { id: "verbosity", category: "model_config", type: "select" },
    { id: "mode", type: "select" },
    { id: "agent", category: "model_config", type: "select" },
  ] }), ["thought_level/thought_level", "effort/reasoning", "verbosity/model_config", "mode/no-category", "agent/model_config"]);
});

test("a control that is not a select is not mistaken for one", () => {
  const job = { configSelections: [
    { id: "notes", category: "model_config", type: "text" },
    { id: "model", category: "model", type: "select" },
  ] };
  assert.deepEqual(unclassifiedClaudeControls(job), []);
  assert.equal(claudeFastRow(job), null);
  assert.deepEqual(claudeEffortRows(job), []);
});
