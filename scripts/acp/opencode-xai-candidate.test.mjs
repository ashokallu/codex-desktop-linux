import assert from "node:assert/strict";
import { test } from "node:test";

import { buildOpenCodeConfig, buildOpenRouterExperimentalConfig,
  requireHostOwnedXaiAccess, requireListedOpenRouterModel } from "./opencode-adapter.mjs";

const NOW = 1_800_000_000_000;

test("xAI OpenCode config exposes one exact model and a denied-tool role", () => {
  const config = buildOpenCodeConfig("xai/grok-4.6");
  assert.deepEqual(Object.keys(config.providers), ["xai"]);
  assert.deepEqual(Object.keys(config.providers.xai.models), ["grok-4.6"]);
  assert.equal(config.agents["readonly-contributor"].model, "xai/grok-4.6");
  assert.equal(config.small_model, "xai/grok-4.6");
  assert.deepEqual(config.permissions, [{ action: "*", resource: "*", effect: "deny" }]);
  assert.deepEqual(config.plugins, []);
  assert.equal(config.update, "disable");
});

test("xAI OpenCode launcher accepts only a fresh host-owned access projection", () => {
  const fresh = { type: "oauth-access", access: "fake-access", expires: NOW + 6 * 60_000 };
  assert.equal(requireHostOwnedXaiAccess(fresh, NOW), "fake-access");
  for (const entry of [null, {}, { ...fresh, type: "key" },
    { ...fresh, refresh: "fake-refresh" }, { ...fresh, access: "" },
    { ...fresh, access: "a\0b" }, { ...fresh, expires: NOW + 5 * 60_000 },
    { ...fresh, expires: "later" }]) {
    assert.throws(() => requireHostOwnedXaiAccess(entry, NOW),
      /no fresh host-owned xAI OAuth access/);
  }
});

test("OpenRouter experimental config binds only one canonical CLI-listed model", () => {
  const model = "openrouter/anthropic/claude-haiku-4.5";
  const listed = ["openrouter/~google/gemini-flash-latest", model, "xai/grok-4.6"];
  assert.equal(requireListedOpenRouterModel(model, listed), model);
  const config = buildOpenRouterExperimentalConfig(model, listed);
  assert.deepEqual(Object.keys(config.providers), ["openrouter"]);
  assert.deepEqual(Object.keys(config.providers.openrouter.models),
    ["anthropic/claude-haiku-4.5"]);
  assert.equal(config.small_model, model);
  assert.deepEqual(config.permissions, [{ action: "*", resource: "*", effect: "deny" }]);
  for (const bad of ["openrouter/../../escape", "openrouter/~anthropic/latest",
    "openrouter/anthropic/claude-haiku-4.5:free", "xai/grok-4.6"])
    assert.throws(() => requireListedOpenRouterModel(bad, listed), /bounded CLI listing/);
  assert.throws(() => requireListedOpenRouterModel(model, ["openrouter/other/model"]),
    /bounded CLI listing/);
  assert.throws(() => requireListedOpenRouterModel(model,
    Array.from({ length: 513 }, (_, index) => `openrouter/test/model-${index}`)),
  /bounded CLI listing/);
});
