import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { claudeDiscoveryModelCatalog, selectClaudeDiscoveryModel } from "./host-claude-runtime.mjs";

const OPTIONS = ["model-a", "claude-fable-5", "model-c"].map((value) => ({ value, name: `Label ${value}` }));
const MARKER = "provider-text-marker";

function coreRefusing(refused, { code = "REMOTE_ERROR", remoteCode = -32603, state = "READY" } = {}) {
  const calls = [];
  return { calls, state,
    async setConfigOption(jobId, configId, value) {
      calls.push(value);
      if (!refused.includes(value)) return { jobId };
      throw Object.assign(new Error(MARKER), { code, remoteCode,
        failure: { detail: MARKER }, data: { detail: MARKER } });
    } };
}

async function discover(core) {
  const callable = [], failures = new Map();
  for (const option of OPTIONS) {
    const selection = await selectClaudeDiscoveryModel(core, "job", "model", option.value);
    if (selection.selectionFailure) failures.set(option.value, selection.selectionFailure);
    else callable.push(option.value);
  }
  return { callable, catalog: claudeDiscoveryModelCatalog(OPTIONS, failures) };
}

test("Claude model selection: a refusal is recorded once, sanitised, and skips only that model", async () => {
  for (const [remoteCode, expected] of [[-32603, -32603], [-32602, -32602],
    [undefined, null], [MARKER, null], [2147483648, null]]) {
    const core = coreRefusing(["claude-fable-5"], { remoteCode: remoteCode ?? null });
    const { callable, catalog } = await discover(core);
    assert.deepEqual(core.calls, OPTIONS.map((option) => option.value));
    assert.deepEqual(callable, ["model-a", "model-c"]);
    assert.deepEqual(catalog.map((row) => row.id), core.calls);
    assert.deepEqual(catalog.filter((row) => row.selectionFailure), [{ id: "claude-fable-5",
      label: "Label claude-fable-5", selectionFailure: { code: "REMOTE_ERROR", remoteCode: expected } }]);
    assert.equal(JSON.stringify(catalog).includes(MARKER), false);
  }
});

test("Claude model selection: a later accepted check restores the exact model", async () => {
  await discover(coreRefusing(["claude-fable-5"]));
  const later = await discover(coreRefusing([]));
  assert.deepEqual(later.callable, OPTIONS.map((option) => option.value));
  assert.equal(later.catalog.some((row) => "selectionFailure" in row), false);
});

test("Claude model selection: faults that are not a live refusal fail discovery", async () => {
  for (const fault of [{ state: "FAULTED" }, { code: "SESSION_UNKNOWN" },
    { code: "IDENTITY_MISMATCH" }, { code: "CAPABILITY_DENIED" }, { code: "REQUEST_TIMEOUT" }]) {
    await assert.rejects(discover(coreRefusing(["claude-fable-5"], fault)),
      (error) => error.code === (fault.code ?? "REMOTE_ERROR"));
  }
});

// Both host normalizers are private to large modules, so run their exact source.
async function sourceBetween(file, start, end) {
  const source = await readFile(new URL(file, import.meta.url), "utf8");
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, "catalog normalizer anchor missing");
  return source.slice(from, to);
}

test("Claude model selection: host catalog normalizers keep only the closed failure shape", async () => {
  const trimmed = (value) => typeof value === "string" && value.trim() ? value.trim() : null;
  const service = new Function("trimmed", await sourceBetween("./host-child-task-service.mjs",
    "function normalizeInformationalModelCatalog(value)",
    "function normalizeInformationalProviderCatalog(value)") +
    "return normalizeInformationalModelCatalog;")(trimmed);
  const bridgeBody = await sourceBetween("./host-renderer-bridge.js",
    "var rawCatalog=", "var rawProviders=");
  const bridgeRun = new Function("item", "firstText", `${bridgeBody}return catalog;`);
  const bridge = (rows) => bridgeRun({ availableModelCatalog: rows }, trimmed);
  const row = { id: "claude-fable-5", label: "Fable" };
  for (const normalize of [service, bridge]) {
    for (const remoteCode of [-32603, null]) {
      assert.deepEqual(normalize([{ ...row, extra: MARKER,
        selectionFailure: { code: "REMOTE_ERROR", remoteCode, message: MARKER } }]),
      [{ ...row, selectionFailure: { code: "REMOTE_ERROR", remoteCode } }]);
    }
    for (const selectionFailure of [undefined, null, MARKER, { code: MARKER, remoteCode: -32603 },
      { code: "REMOTE_ERROR" }, { code: "REMOTE_ERROR", remoteCode: MARKER },
      { code: "REMOTE_ERROR", remoteCode: 2147483648 }]) {
      assert.deepEqual(normalize([{ ...row, selectionFailure }]), [row]);
    }
  }
});
