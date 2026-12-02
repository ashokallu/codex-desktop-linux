import assert from "node:assert/strict";
import test from "node:test";

import { exactOneLineContent } from "./live-content.mjs";

test("accepts only the exact one-line marker with optional final LF", () => {
  const bare = exactOneLineContent(Buffer.from("PHASE_C_ALPHA_OK"), "PHASE_C_ALPHA_OK");
  const terminated = exactOneLineContent(Buffer.from("PHASE_C_ALPHA_OK\n"), "PHASE_C_ALPHA_OK");
  assert.equal(bare?.trailingNewline, false);
  assert.equal(terminated?.trailingNewline, true);
  assert.notEqual(bare.sha256, terminated.sha256);
  for (const content of [
    "PHASE_C_ALPHA_OK\n\n",
    "PHASE_C_ALPHA_OK\r\n",
    "PHASE_C_ALPHA_OK ",
    "PHASE_C_BETA_OK",
    "PHASE_C_ALPHA_OK\nEXTRA",
  ]) {
    assert.equal(exactOneLineContent(Buffer.from(content), "PHASE_C_ALPHA_OK"), null);
  }
});
