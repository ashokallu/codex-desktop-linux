import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { projectPiApiKeyCredential } from "./host-pi-api-key-auth.mjs";

async function fixture(providerId, entry) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-api-key-test-"));
  const runRoot = await mkdtemp(path.join(os.tmpdir(), "pi-api-key-run-"));
  const authFile = path.join(root, "auth.json");
  await writeFile(authFile, JSON.stringify({ openai: { type: "oauth", access: "other" },
    [providerId]: entry }), { mode: 0o600 });
  return { authFile, root, runRoot, async cleanup() {
    await rm(root, { recursive: true });
    await rm(runRoot, { recursive: true });
  } };
}

test("Pi projects only the selected literal DeepSeek API key into private auth", async () => {
  const fixtureData = await fixture("deepseek", { type: "api_key", key: "fixture-only" });
  try {
    const projected = await projectPiApiKeyCredential({ authFile: fixtureData.authFile,
      runRoot: fixtureData.runRoot, providerId: "deepseek" });
    const raw = JSON.parse(await readFile(projected.destination, "utf8"));
    assert.deepEqual(raw, { deepseek: { type: "api_key", key: "fixture-only" } });
    assert.equal((await stat(projected.destination)).mode & 0o077, 0);
  } finally { await fixtureData.cleanup(); }
});

test("Pi rejects command, malformed environment, and wrong-provider API-key material", async () => {
  for (const entry of [{ type: "api_key", key: "!printf key" },
    { type: "api_key", key: "prefix-$TOKEN" },
    { type: "api_key", env: { TOKEN: "fixture-only" } },
    { type: "oauth", access: "fixture-only", refresh: "fixture-only", expires: Date.now() + 60000 }]) {
    const fixtureData = await fixture("xiaomi-token-plan-sgp", entry);
    try {
      await assert.rejects(projectPiApiKeyCredential({ authFile: fixtureData.authFile,
        runRoot: fixtureData.runRoot, providerId: "xiaomi-token-plan-sgp" }), /literal API key/);
    } finally { await fixtureData.cleanup(); }
  }
  const fixtureData = await fixture("deepseek", { type: "api_key", key: "fixture-only" });
  try {
    await assert.rejects(projectPiApiKeyCredential({ authFile: fixtureData.authFile,
      runRoot: fixtureData.runRoot, providerId: "xiaomi-token-plan-sgp" }), /literal API key/);
  } finally { await fixtureData.cleanup(); }
});

test("Pi does not project a key after its configured endpoint changes", async () => {
  const f = await fixture("custom", { type: "api_key", key: "fixture-only" });
  const modelsFile = path.join(f.root, "models.json");
  try {
    await writeFile(modelsFile, JSON.stringify({ providers: { custom: {
      baseUrl: "https://new.example/v1", api: "openai-completions" } } }), { mode: 0o600 });
    const oldRole = { id: "custom", authority: "old.example:443",
      modelConfig: { baseUrl: "https://old.example/v1", api: "openai-completions" } };
    await assert.rejects(projectPiApiKeyCredential({ authFile: f.authFile, runRoot: f.runRoot,
      providerId: "custom", expectedProvider: oldRole }), /provider configuration changed/);
    await assert.rejects(readFile(path.join(f.runRoot, ".pi/agent/auth.json")), { code: "ENOENT" });
    const newRole = { id: "custom", authority: "new.example:443",
      modelConfig: { baseUrl: "https://new.example/v1", api: "openai-completions" } };
    const projected = await projectPiApiKeyCredential({ authFile: f.authFile, runRoot: f.runRoot,
      providerId: "custom", expectedProvider: newRole });
    assert.deepEqual(JSON.parse(await readFile(projected.destination, "utf8")),
      { custom: { type: "api_key", key: "fixture-only" } });
  } finally { await f.cleanup(); }
});

test("Pi binds an environment-backed model-only key to the selected provider", async () => {
  const f = await fixture("custom", { type: "oauth", access: "unused" });
  try {
    await writeFile(path.join(f.root, "models.json"), JSON.stringify({ providers: { custom: {
      baseUrl: "https://api.example/v1", apiKey: "${PI_FIXTURE_KEY}" } } }), { mode: 0o600 });
    const expectedProvider = { id: "custom", authority: "api.example:443",
      modelConfig: { baseUrl: "https://api.example/v1" } };
    const projected = await projectPiApiKeyCredential({ authFile: f.authFile, runRoot: f.runRoot,
      providerId: "custom", expectedProvider, env: { PI_FIXTURE_KEY: "fixture-only" } });
    assert.deepEqual(JSON.parse(await readFile(projected.destination, "utf8")),
      { custom: { type: "api_key", key: "fixture-only" } });
    assert.equal(JSON.stringify(projected).includes("fixture-only"), false);
  } finally { await f.cleanup(); }
});
