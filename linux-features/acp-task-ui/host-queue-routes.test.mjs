import { test } from "node:test";
import assert from "node:assert/strict";
import { ACP_CHILD_TASK_ROUTES } from "./host-runtime.mjs";

test("queued follow-up read, edit, and delete are reachable through the ACP host runtime", () => {
  for (const action of ["readQueuedFollowUpText", "editQueuedFollowUp", "deleteQueuedFollowUp"]) {
    assert.equal(ACP_CHILD_TASK_ROUTES.includes(action), true,
      action + " must be allowed by the runtime route gate");
  }
});
