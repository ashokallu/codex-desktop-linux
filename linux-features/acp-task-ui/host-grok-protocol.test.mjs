import assert from "node:assert/strict";
import test from "node:test";
import { parseGrokInitializeCatalog } from "./host-grok-protocol.mjs";
import { grokSelectionConfirmed } from "./host-grok-adapter.mjs";
import { grokAcpConfig } from "./host-grok-runtime.mjs";

function initialize(modelId, context = { totalContextTokens: 500000, contextWindows: [256000, 500000] }) {
  return { protocolVersion: 1, _meta: { agentVersion: "1.0.49", modelState: {
    currentModelId: modelId, availableModels: [{ modelId, name: modelId, _meta: {
      supportsReasoningEffort: true, reasoningEffort: "xhigh",
      reasoningEfforts: [{ id: "xhigh", label: "Extra High" }], ...context,
    } }],
  } } };
}

for (const modelId of ["grok-4.7", "grok-4.7-build-fast"]) {
  test(`${modelId} uses the context advertised by the installed agent`, () => {
    assert.doesNotMatch(grokAcpConfig(modelId), /context_window/);
    const confirmed = parseGrokInitializeCatalog(initialize(modelId));
    assert.equal(grokSelectionConfirmed(confirmed, modelId, "xhigh"), true);
    assert.equal(grokSelectionConfirmed(confirmed, modelId, "high"), false);
    assert.equal(grokSelectionConfirmed(confirmed, "grok-4.5", "xhigh"), false);
    const downgraded = parseGrokInitializeCatalog(initialize(modelId,
      { totalContextTokens: 256000, contextWindows: [256000, 500000] }));
    assert.equal(grokSelectionConfirmed(downgraded, modelId, "xhigh"), true);
    const missing = parseGrokInitializeCatalog(initialize(modelId, {}));
    assert.equal(grokSelectionConfirmed(missing, modelId, "xhigh"), true);
  });
}

test("Grok rejects malformed or inconsistent context metadata and leaves other models unchanged", () => {
  assert.doesNotMatch(grokAcpConfig("grok-4.6"), /context_window/);
  for (const context of [
    { totalContextTokens: 500000, contextWindows: [256000] },
    { totalContextTokens: 500000, contextWindows: [500000, 500000] },
    { totalContextTokens: "500000", contextWindows: [500000] },
    { totalContextTokens: 500000, contextWindows: [-1, 500000] },
  ]) assert.throws(() => parseGrokInitializeCatalog(initialize("grok-4.7", context)), /context-window/);
});

// The bounded memory tools travel with the memory grant, not with the
// project. A project-free session that serves them must be allowed to call
// them, or Grok denies the calls its own transport advertises.
test("a project-free Grok session allows the memory tools its grant carries", () => {
  const granted = grokAcpConfig("grok-4.7", "read-only", { projectTools: false, memoryTools: true });
  assert.match(granted, /MCPTool\(codex-project-tools__memory_search\)/);
  assert.match(granted, /MCPTool\(codex-project-tools__memory_read\)/);
  assert.doesNotMatch(granted, /MCPTool\(codex-project-tools__shell\)/);
  assert.doesNotMatch(granted, /"MCPTool"/);
  // Without a grant the memory tools stay out and MCP stays denied.
  const ungranted = grokAcpConfig("grok-4.7", "read-only", { projectTools: false, memoryTools: false });
  assert.doesNotMatch(ungranted, /memory_search/);
  assert.match(ungranted, /"MCPTool"/);
});
