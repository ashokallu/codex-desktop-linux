// Shared adapter-to-store binding check for ACP adapter tests.
//
// host-child-task-service persists exactly this shape immediately after
// createSession returns, before the prompt is dispatched. An adapter that
// returns a value the store rejects -- a null where a non-empty string is
// required, a missing connectionId, a provenance string the store does not
// recognise for that agent kind -- fails there, and the owner sees the start
// settle into reconciliation-required with no prompt sent and no agent
// reached. Nothing in an adapter's own unit test catches it, because the
// adapter returned successfully.
//
// Cursor shipped that bug, fixed it, and Claude shipped the same bug again
// from a separate copy of this check. So it lives here once, and every
// adapter test pushes its real createSession result through the real store.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createChildTaskStore } from "./child-task-store.mjs";

// Mirrors the service's own call, including model-only provider-default echo.
function bindingArguments(childId, session) {
  return {
    childId,
    sessionId: session?.sessionId,
    connectionId: session?.connectionId,
    provider: session?.provider,
    model: session?.model,
    ...(session?.observedModelId === undefined ? {} : {
      observedModelId: session.observedModelId,
      observedEffortId: session.observedEffortId,
      observedConfigSource: session.observedConfigSource,
      observedConfigAt: session.observedConfigAt,
    }),
  };
}

export async function assertBindingPersists(agentKind, session, selection = {}) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), `acp-binding-${agentKind}-`));
  try {
    const store = createChildTaskStore({ rootDir });
    const { childId } = await store.create({ parentTaskId: "parent", agentKind,
      targetMode: "read-only", target: "/workspace", actor: "codex", text: "bind", ...selection });
    const sent = bindingArguments(childId, session);
    await store.setBinding(sent);
    const { child } = await store.read({ childId });
    assert.ok(child.binding, `${agentKind} produced no persisted binding`);
    // Every field the adapter reported must survive the round trip. A field
    // silently dropped here is a field the panel and the owner never see.
    for (const [key, value] of Object.entries(sent)) {
      if (key === "childId") continue;
      assert.equal(child.binding[key], value,
        `${agentKind} binding field ${key} did not round-trip through the store`);
    }
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}
