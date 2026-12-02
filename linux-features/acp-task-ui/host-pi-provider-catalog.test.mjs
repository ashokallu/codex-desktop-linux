import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { clearPiProviderInventory, createPiProviderCatalog, createPiStoredAuthChecker,
  discoverPiProviderInventory, parsePiListModelsOutput, piProviderOptions,
  readPiConfiguredProviderIds } from "./host-pi-provider-catalog.mjs";

const ALL_PROVIDER_IDS = ["xai", "meta", "deepseek", "xiaomi-token-plan-sgp",
  "kimi-coding", "minimax", "qwen-token-plan"];
const createCatalog = (options) => createPiProviderCatalog({
  configuredProviderIds: ALL_PROVIDER_IDS, ...options });

async function piInventoryHome(t, { auth, models, store } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-provider-inventory-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agentDir = path.join(home, ".pi", "agent");
  await mkdir(agentDir, { recursive: true });
  if (auth !== undefined) await writeFile(path.join(agentDir, "auth.json"), JSON.stringify(auth));
  if (models !== undefined) await writeFile(path.join(agentDir, "models.json"), JSON.stringify(models));
  if (store !== undefined) await writeFile(path.join(agentDir, "models-store.json"), JSON.stringify(store));
  return home;
}

function observation(providerId, overrides = {}) {
  const authority = { "xiaomi-token-plan-sgp": "token-plan-sgp.xiaomimimo.com:443",
    meta: "api.meta.ai:443", deepseek: "api.deepseek.com:443", xai: "api.x.ai:443" }[providerId];
  return { providerId,
    modelOptions: [{ id: `${providerId}/test-model`, label: "Test model",
      effortOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }],
    modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
    runtimeIdentityVerified: true, confinementVerified: true, acpConfigEchoVerified: true,
    cleanupComplete: true, providerEgress: { connectAuthority: authority,
      acceptedConnections: 0, rejectedAuthorities: 0, closed: true, socketRemoved: true },
    promptCount: 0, ...overrides };
}

test("Pi static provider options identify API-key candidates without granting them", () => {
  const options = piProviderOptions({ configuredProviderIds: ALL_PROVIDER_IDS });
  assert.deepEqual(options.map((provider) => provider.id), ALL_PROVIDER_IDS);
  assert.ok(options.every((provider) => provider.eligible === false && provider.reason));
  assert.match(options.find((provider) => provider.id === "xiaomi-token-plan-sgp").reason,
    /independently admitted confined Pi route/);
  options[0].eligible = true;
  assert.equal(piProviderOptions({ configuredProviderIds: ALL_PROVIDER_IDS })[0].eligible, false);
});

test("Pi provider options follow configured Pi inventory, not a stale advertised catalog", async t => {
  await clearPiProviderInventory();
  t.after(() => clearPiProviderInventory());
  const home = await piInventoryHome(t, {
    auth: { deepseek: { type: "api_key", key: "fixture" },
      "qwen-token-plan": { type: "api_key", key: "fixture" } },
    models: { providers: { "qwen-token-plan": { modelOverrides: {} },
      "xiaomi-token-plan-sgp": { modelOverrides: {} },
      "unity-litellm": { name: "Unity LiteLLM", baseUrl: "http://127.0.0.1:4000/v1",
        apiKey: "fixture", models: [{ id: "local-model" }] } } },
    // Pi keeps refreshed provider catalogs after a local logout/removal.
    store: { "xiaomi-token-plan-sgp": { checkedAt: 1, models: [{ id: "mimo-v2.6-pro" }] },
      xai: { checkedAt: 1, models: [{ id: "grok-4.7" }] } },
  });
  assert.deepEqual(readPiConfiguredProviderIds({ home }),
    ["deepseek", "qwen-token-plan", "unity-litellm"]);
  const options = piProviderOptions({ home });
  assert.deepEqual(options.map((provider) => provider.id),
    ["deepseek", "qwen-token-plan", "unity-litellm"]);
  const custom = options.find((provider) => provider.id === "unity-litellm");
  assert.equal(custom.label, "Unity LiteLLM");
  assert.equal(custom.eligible, false);
  assert.match(custom.reason, /no supported route for this provider/i);
  assert.equal(options.some((provider) => provider.id === "xiaomi-token-plan-sgp"), false);
});

test("Pi CLI discovery supplies environment and custom providers without an env-var table", async t => {
  await clearPiProviderInventory();
  t.after(() => clearPiProviderInventory());
  const home = await piInventoryHome(t, {
    auth: { deepseek: { type: "api_key", key: "fixture" } }, models: { providers: {} },
  });
  const cli = path.join(home, "fake-pi");
  await writeFile(cli, `#!/bin/sh
cat <<'EOF'
provider          model           context  max-out  thinking  images
env-only-provider  env-model       1M       131.1K   yes       no
deepseek          deepseek-flash  1M       384K     yes       yes
EOF
`, { mode: 0o755 });
  const discovered = await discoverPiProviderInventory({ cliPath: cli, home, env: {} });
  assert.equal(discovered.ok, true);
  assert.deepEqual(discovered.providers.map((provider) => provider.id).sort(),
    ["deepseek", "env-only-provider"]);
  assert.deepEqual(discovered.providers.find((provider) => provider.id === "env-only-provider").models,
    ["env-model"]);
  assert.deepEqual(readPiConfiguredProviderIds({ home }), ["deepseek", "env-only-provider"]);
  const options = piProviderOptions({ home });
  assert.deepEqual(options.map((provider) => provider.id), ["deepseek", "env-only-provider"]);
  assert.match(options.find((provider) => provider.id === "env-only-provider").reason,
    /no supported route for this provider/i);
});

test("Pi inventory reuses a fresh snapshot and refreshes changed or explicitly requested configuration", async t => {
  clearPiProviderInventory();
  t.after(() => clearPiProviderInventory());
  const home = await piInventoryHome(t, { auth: {}, models: { providers: {} } });
  let calls = 0;
  const options = { home, cliPath: path.join(home, "fake-pi"), env: {},
    execFileImpl: async () => { calls++; return { stdout: "No models available.\n" }; } };
  assert.equal((await discoverPiProviderInventory(options)).ok, true);
  assert.equal((await discoverPiProviderInventory(options)).ok, true);
  assert.equal(calls, 1, "readiness checks reuse the current Pi listing");
  await discoverPiProviderInventory({ ...options, force: true });
  assert.equal(calls, 2, "an explicit refresh asks Pi again");
  await writeFile(path.join(home, ".pi", "agent", "models.json"), JSON.stringify({ providers: { custom: {} } }));
  await discoverPiProviderInventory(options);
  assert.equal(calls, 3, "a changed provider configuration invalidates the snapshot");
});

test("Pi dynamic discovery cannot resurrect a provider removed from configuration", async t => {
  await clearPiProviderInventory();
  t.after(() => clearPiProviderInventory());
  const home = await piInventoryHome(t, {
    auth: { "xiaomi-token-plan-sgp": { type: "api_key", key: "fixture" } }, models: { providers: {} },
  });
  const cli = path.join(home, "fake-pi");
  await writeFile(cli, `#!/bin/sh
cat <<'EOF'
provider                 model          context  max-out  thinking  images
xiaomi-token-plan-sgp    mimo-v2.6-pro  1M       131.1K   yes       no
EOF
`, { mode: 0o755 });
  assert.equal((await discoverPiProviderInventory({ cliPath: cli, home, env: {} })).ok, true);
  assert.deepEqual(piProviderOptions({ home }).map((provider) => provider.id),
    ["xiaomi-token-plan-sgp"]);
  await writeFile(path.join(home, ".pi", "agent", "auth.json"), "{}");
  assert.deepEqual(piProviderOptions({ home }), []);
});

test("Pi provider inventory handles missing and malformed configuration without hiding routes", async t => {
  await clearPiProviderInventory();
  t.after(() => clearPiProviderInventory());
  const missing = await piInventoryHome(t, { auth: {}, models: { providers: {} } });
  assert.deepEqual(piProviderOptions({ home: missing }), []);

  const malformed = await piInventoryHome(t, { models: { providers: {
    "custom-route": { name: "Custom route", models: [{ id: "custom-model" }] } } } });
  await writeFile(path.join(malformed, ".pi", "agent", "auth.json"), "{not-json");
  const options = piProviderOptions({ home: malformed });
  assert.deepEqual(options.map((provider) => provider.id), [...ALL_PROVIDER_IDS, "custom-route"]);
  assert.ok(options.filter((provider) => ALL_PROVIDER_IDS.includes(provider.id))
    .every((provider) => provider.eligible === false && /inventory is unreadable/i.test(provider.reason)));
  assert.match(options.find((provider) => provider.id === "custom-route").reason,
    /no supported route for this provider/i);
});

test("Pi provider inventory does not block on a FIFO in place of configuration", async t => {
  const home = await piInventoryHome(t, { models: { providers: {} } });
  execFileSync("mkfifo", [path.join(home, ".pi", "agent", "auth.json")]);
  const moduleUrl = new URL("./host-pi-provider-catalog.mjs", import.meta.url).href;
  const source = `import { piProviderOptions } from ${JSON.stringify(moduleUrl)};
    if (!piProviderOptions({ home: process.argv[1] }).length) process.exitCode = 1;`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source, home], { timeout: 3000 });
  assert.equal(result.error, undefined, "inventory must return without waiting for a FIFO writer");
  assert.equal(result.status, 0);
});

test("Pi provider parsing rejects malformed list output and keeps advertised custom models", () => {
  assert.equal(parsePiListModelsOutput("warning with spaces\n"), null);
  assert.deepEqual(parsePiListModelsOutput("No models available. Use /login to add a provider.\n"), []);
  const parsed = parsePiListModelsOutput("provider  model  context  max-out  thinking  images\n" +
    "custom-route  alpha  1M  131.1K  yes  no\ncustom-route  beta  262.1K  32.8K  no  yes\n");
  assert.deepEqual(parsed, [{ id: "custom-route", label: "custom-route", source: "pi-list-models",
    models: ["alpha", "beta"] }]);
});

test("Pi provider options treat an auth-only built-in provider as dispatchable, not unsupported", async t => {
  await clearPiProviderInventory();
  t.after(() => clearPiProviderInventory());
  const home = await piInventoryHome(t, {
    auth: { "acme-builtin": { type: "api_key", key: "fixture" } }, models: { providers: {} },
  });
  await chmod(path.join(home, ".pi/agent/auth.json"), 0o600);
  await writeFile(path.join(home, ".pi", "agent", "models-store.json"), JSON.stringify({
    "acme-builtin": { checkedAt: 1, models: [
      { id: "model-a", provider: "acme-builtin", baseUrl: "https://api.acme.example/v1" },
    ] },
  }), { mode: 0o600 });
  const options = piProviderOptions({ home });
  const builtin = options.find((provider) => provider.id === "acme-builtin");
  assert.ok(builtin);
  assert.equal(builtin.eligible, false);
  assert.match(builtin.reason, /independently admitted confined Pi route/i);
  assert.doesNotMatch(builtin.reason, /no supported route/i);
  assert.deepEqual(readPiConfiguredProviderIds({ home }), ["acme-builtin"]);
});

test("Pi catalog dispatches a generic built-in provider with its store authority", async t => {
  const home = await piInventoryHome(t, {
    auth: { "acme-builtin": { type: "api_key", key: "fixture" } }, models: { providers: {} },
  });
  await chmod(path.join(home, ".pi/agent/auth.json"), 0o600);
  await writeFile(path.join(home, ".pi", "agent", "models-store.json"), JSON.stringify({
    "acme-builtin": { checkedAt: 1, models: [
      { id: "model-a", provider: "acme-builtin", baseUrl: "https://api.acme.example/v1" },
    ] },
  }), { mode: 0o600 });
  const catalog = createPiProviderCatalog({
    configuredProviderIds: ["acme-builtin"], home, env: {},
    checkStoredAuth: async ({ providerId }) => ({ providerId, ready: true, authType: "api_key",
      source: "pi-auth-check-no-refresh" }),
    probeProviderModelOptions: async ({ providerId }) => ({
      providerId,
      modelOptions: [{ id: "acme-builtin/model-a", label: "Model A",
        effortOptions: [{ id: "low", label: "Low" }] }],
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
      runtimeIdentityVerified: true, confinementVerified: true, acpConfigEchoVerified: true,
      cleanupComplete: true,
      providerEgress: { connectAuthority: "api.acme.example:443", acceptedConnections: 0,
        rejectedAuthorities: 0, closed: true, socketRemoved: true },
      promptCount: 0,
    }),
  });
  const result = await catalog.discoverProviderModelOptions({ providerId: "acme-builtin" });
  assert.equal(result.refreshed, true);
  assert.equal(result.modelOptions[0].id, "acme-builtin/model-a");
  const options = catalog.providerOptions();
  assert.equal(options.find((p) => p.id === "acme-builtin").eligible, false);
  assert.match(options.find((p) => p.id === "acme-builtin").reason, /independently admitted/i);
});

test("Pi unsupported custom providers stay visible but cannot become dispatch routes", async () => {
  const configured = [...ALL_PROVIDER_IDS, "custom-route"];
  const options = piProviderOptions({ configuredProviderIds: configured });
  const custom = options.find((provider) => provider.id === "custom-route");
  assert.equal(custom.eligible, false);
  assert.match(custom.reason, /no supported route for this provider/i);
  const catalog = createCatalog({ configuredProviderIds: configured,
    checkStoredAuth: async ({ providerId }) => ({ providerId, ready: true, authType: "api_key",
      source: "pi-auth-check-no-refresh" }),
    probeProviderModelOptions: async ({ providerId }) => observation(providerId),
  });
  const result = await catalog.discoverProviderModelOptions({ providerId: "custom-route" });
  assert.equal(result.refreshed, false);
  assert.match(result.reason, /not supported|no supported route/i);
});

test("Pi candidate lists stored-auth providers but never grants route eligibility", async () => {
  const calls = [];
  const catalog = createCatalog({
    checkStoredAuth: async ({ providerId }) => {
      calls.push(`auth:${providerId}`);
      return { providerId, ready: true, authType: ["xai", "meta"].includes(providerId) ? "oauth" : "api_key",
        source: "pi-auth-check-no-refresh" };
    },
    probeProviderModelOptions: async ({ providerId }) => {
      calls.push(`acp:${providerId}`);
      return observation(providerId);
    },
  });
  assert.deepEqual(catalog.providerOptions().map((provider) => provider.id), ALL_PROVIDER_IDS);
  assert.ok(catalog.providerOptions().every((provider) => provider.eligible === false));
  assert.match(catalog.providerOptions().find((provider) => provider.id === "xiaomi-token-plan-sgp").reason,
    /independently admitted confined Pi route/);
  for (const providerId of ["xai", "meta", "deepseek", "xiaomi-token-plan-sgp"]) {
    const result = await catalog.discoverProviderModelOptions({ providerId });
    assert.equal(result.refreshed, true);
    assert.equal(result.eligible, false);
    assert.equal(result.reason, catalog.providerOptions().find((provider) => provider.id === providerId).reason);
    assert.equal(result.modelOptions[0].id, `${providerId}/test-model`);
    assert.deepEqual(result.modelOptions[0].effortOptions.map((effort) => effort.id), ["low", "high"]);
    result.modelOptions[0].effortOptions.length = 0;
    assert.equal(catalog.providerCatalog(providerId).modelOptions[0].effortOptions.length, 2);
  }
  assert.deepEqual(calls, ["auth:xai", "acp:xai", "auth:meta", "acp:meta",
    "auth:deepseek", "acp:deepseek", "auth:xiaomi-token-plan-sgp", "acp:xiaomi-token-plan-sgp"]);
});

test("Pi candidate preserves a bounded Xiaomi catalog including Meta models and max effort", async () => {
  const catalog = createCatalog({
    checkStoredAuth: async ({ providerId }) => ({ providerId, ready: true, authType: "api_key",
      source: "pi-auth-check-no-refresh" }),
    probeProviderModelOptions: async ({ providerId }) => observation(providerId, {
      modelOptions: Array.from({ length: 389 }, (_, index) => ({
        id: index === 0 ? "xiaomi-token-plan-sgp/meta/muse-spark-1.3-contributor" :
          `xiaomi-token-plan-sgp/model-${index}:batch`,
        label: index === 0 ? "Meta Muse Spark" : `Model ${index}`,
        effortOptions: [{ id: "max", label: "Max" }, { id: "future-effort", label: "Future effort" }],
      })),
    }),
  });
  assert.equal((await catalog.discoverProviderModelOptions({ providerId: "meta" })).refreshed, false);
  const observed = await catalog.discoverProviderModelOptions({ providerId: "xiaomi-token-plan-sgp" });
  assert.equal(observed.refreshed, true);
  assert.equal(observed.eligible, false);
  assert.equal(observed.modelOptions.length, 389);
  assert.equal(observed.modelOptions[0].id, "xiaomi-token-plan-sgp/meta/muse-spark-1.3-contributor");
  assert.equal(observed.modelOptions[0].effortOptions[0].id, "max");
  assert.equal(observed.modelOptions[0].effortOptions[1].id, "future-effort");
  assert.match(observed.reason, /independently admitted confined Pi route/);
});

test("Pi candidate exposes every model in the provider's catalog", async () => {
  const catalog = createCatalog({
    checkStoredAuth: async ({ providerId }) => ({ providerId, ready: true, authType: "api_key",
      source: "pi-auth-check-no-refresh" }),
    probeProviderModelOptions: async ({ providerId }) => observation(providerId, {
      modelOptions: [
        { id: "xiaomi-token-plan-sgp/mimo-v2.5", label: "Mimo v2.5",
          effortOptions: [{ id: "high", label: "High" }] },
        { id: "xiaomi-token-plan-sgp/mimo-v2.6-flash", label: "Mimo v2.6 Flash",
          effortOptions: [{ id: "high", label: "High" }] },
      ],
    }),
  });
  const observed = await catalog.discoverProviderModelOptions({ providerId: "xiaomi-token-plan-sgp" });
  assert.equal(observed.refreshed, true);
  assert.deepEqual(observed.modelOptions.map((model) => model.id),
    ["xiaomi-token-plan-sgp/mimo-v2.5", "xiaomi-token-plan-sgp/mimo-v2.6-flash"]);
  const retiredOnly = createCatalog({
    checkStoredAuth: async ({ providerId }) => ({ providerId, ready: true, authType: "api_key",
      source: "pi-auth-check-no-refresh" }),
    probeProviderModelOptions: async ({ providerId }) => observation(providerId, {
      modelOptions: [{ id: "xiaomi-token-plan-sgp/mimo-v2.5", label: "Mimo v2.5",
        effortOptions: [{ id: "high", label: "High" }] }],
    }),
  });
  assert.equal((await retiredOnly.discoverProviderModelOptions({ providerId: "xiaomi-token-plan-sgp" })).refreshed, true);
  assert.equal(retiredOnly.providerCatalog("xiaomi-token-plan-sgp").modelOptions[0].id, "xiaomi-token-plan-sgp/mimo-v2.5");
});

test("Pi candidate rejects oversized or path-ambiguous Xiaomi model catalogs", async () => {
  for (const modelOptions of [
    Array.from({ length: 513 }, (_, index) => ({ id: `xiaomi-token-plan-sgp/model-${index}`,
      label: `Model ${index}`, effortOptions: [{ id: "low", label: "Low" }] })),
    [{ id: "xiaomi-token-plan-sgp/meta/../other", label: "Unsafe",
      effortOptions: [{ id: "low", label: "Low" }] }],
    [{ id: "xiaomi-token-plan-sgp/meta//muse", label: "Ambiguous",
      effortOptions: [{ id: "low", label: "Low" }] }],
  ]) {
    const catalog = createCatalog({
      checkStoredAuth: async ({ providerId }) => ({ providerId, ready: true, authType: "api_key",
        source: "pi-auth-check-no-refresh" }),
      probeProviderModelOptions: async ({ providerId }) => observation(providerId, { modelOptions }),
    });
    assert.equal((await catalog.discoverProviderModelOptions({ providerId: "xiaomi-token-plan-sgp" })).refreshed, false);
    assert.equal(catalog.providerCatalog("xiaomi-token-plan-sgp"), null);
  }
});

test("Pi candidate preserves ACP-discovered xAI and Meta model catalogs without admitting them", async () => {
  const options = {
    xai: ["grok-4.3", "grok-4.5", "grok-4.6", "grok-4.7"],
    meta: ["muse-spark-1.2-contributor", "muse-spark-1.3", "muse-spark-1.3-contributor"],
  };
  const catalog = createCatalog({
    checkStoredAuth: async ({ providerId }) => ({ providerId, ready: true, authType: "oauth",
      source: "pi-auth-check-no-refresh" }),
    probeProviderModelOptions: async ({ providerId }) => observation(providerId, {
      modelOptions: options[providerId].map((model) => ({ id: `${providerId}/${model}`,
        label: model, effortOptions: ["off", "minimal", "low", "medium", "high", "xhigh"]
          .map((id) => ({ id, label: id })) })),
    }),
  });
  for (const providerId of Object.keys(options)) {
    const result = await catalog.discoverProviderModelOptions({ providerId });
    assert.equal(result.refreshed, true);
    assert.equal(result.eligible, false);
    assert.deepEqual(result.modelOptions.map((model) => model.id),
      options[providerId].map((model) => `${providerId}/${model}`));
    assert.deepEqual(result.modelOptions[0].effortOptions.map((effort) => effort.id),
      ["off", "minimal", "low", "medium", "high", "xhigh"]);
  }
});

test("Pi candidate rejects unavailable or mismatched auth before ACP probing", async () => {
  let probes = 0;
  let ready = false;
  let authType = "api_key";
  const catalog = createCatalog({
    checkStoredAuth: async ({ providerId }) => ({ providerId, ready, authType,
      source: "pi-auth-check-no-refresh" }),
    probeProviderModelOptions: async ({ providerId }) => { probes += 1; return observation(providerId); },
  });
  assert.equal((await catalog.discoverProviderModelOptions({ providerId: "other" })).refreshed, false);
  assert.equal((await catalog.discoverProviderModelOptions({ providerId: "xiaomi-token-plan-sgp" })).refreshed, false);
  assert.equal(probes, 0);
  ready = true;
  assert.equal((await catalog.discoverProviderModelOptions({ providerId: "xiaomi-token-plan-sgp" })).refreshed, true);
  authType = "oauth";
  assert.equal((await catalog.discoverProviderModelOptions({ providerId: "xiaomi-token-plan-sgp" })).refreshed, false);
  assert.equal(catalog.providerCatalog("xiaomi-token-plan-sgp").modelOptions[0].id,
    "xiaomi-token-plan-sgp/test-model",
    "a failed auth refresh retains the previous informational snapshot");
  authType = "api_key";
  ready = false;
  assert.equal((await catalog.discoverProviderModelOptions({ providerId: "xiaomi-token-plan-sgp" })).refreshed, false);
  assert.equal(catalog.providerCatalog("xiaomi-token-plan-sgp").modelOptions[0].id,
    "xiaomi-token-plan-sgp/test-model");
  assert.equal(probes, 1);
});

test("Pi candidate hides a removed provider but keeps a configured provider that is unavailable", async () => {
  let probes = 0;
  let auth = { providerId: "xiaomi-token-plan-sgp", ready: true, authType: "api_key",
    source: "pi-auth-check-no-refresh", state: "ready" };
  const catalog = createCatalog({
    checkStoredAuth: async ({ providerId }) => ({ ...auth, providerId }),
    probeProviderModelOptions: async ({ providerId }) => {
      probes += 1;
      return observation(providerId);
    },
  });
  assert.equal((await catalog.discoverProviderModelOptions({
    providerId: "xiaomi-token-plan-sgp" })).refreshed, true);
  assert.equal(catalog.providerCatalog("xiaomi-token-plan-sgp").modelOptions[0].id,
    "xiaomi-token-plan-sgp/test-model");

  // Pi reports a locally removed provider as not configured. Its stale catalog
  // is discarded and the provider disappears instead of rendering unavailable.
  auth = { providerId: "xiaomi-token-plan-sgp", ready: false, authType: null,
    source: "pi-auth-check-no-refresh", state: "unconfigured" };
  const removed = await catalog.discoverProviderModelOptions({ providerId: "xiaomi-token-plan-sgp" });
  assert.equal(removed.refreshed, false);
  assert.equal(removed.state, "unconfigured");
  assert.match(removed.reason, /no configured credential/i);
  assert.equal(catalog.providerCatalog("xiaomi-token-plan-sgp"), null);
  assert.equal(catalog.providerOptions().some((provider) =>
    provider.id === "xiaomi-token-plan-sgp"), false);
  assert.equal(probes, 1);

  // A configured provider whose check is genuinely unavailable stays visible.
  const unavailable = createCatalog({
    checkStoredAuth: async ({ providerId }) => ({ providerId, ready: false, authType: null,
      source: "pi-auth-check-no-refresh", state: "unavailable" }),
    probeProviderModelOptions: async ({ providerId }) => { probes += 1; return observation(providerId); },
  });
  const gap = await unavailable.discoverProviderModelOptions({ providerId: "xiaomi-token-plan-sgp" });
  assert.equal(gap.refreshed, false);
  assert.equal(gap.state, "unavailable");
  assert.equal(unavailable.providerOptions().some((provider) =>
    provider.id === "xiaomi-token-plan-sgp"), true);
  assert.equal(unavailable.providerCatalog("xiaomi-token-plan-sgp"), null);
  assert.equal(probes, 1, "an auth gap never reaches the confined probe");
});

test("Pi xAI candidate requires stored OAuth and its exact provider authority", async () => {
  let probes = 0;
  let authType = "api_key";
  let authority = "api.x.ai:443";
  const catalog = createCatalog({
    checkStoredAuth: async ({ providerId }) => ({ providerId, ready: true, authType,
      source: "pi-auth-check-no-refresh" }),
    probeProviderModelOptions: async ({ providerId }) => {
      probes += 1;
      return observation(providerId, { providerEgress: { connectAuthority: authority,
        acceptedConnections: 0, rejectedAuthorities: 0, closed: true, socketRemoved: true } });
    },
  });
  assert.equal((await catalog.discoverProviderModelOptions({ providerId: "xai" })).refreshed, false);
  assert.equal(probes, 0);
  authType = "oauth";
  authority = "chatgpt.com:443";
  assert.equal((await catalog.discoverProviderModelOptions({ providerId: "xai" })).refreshed, false);
  assert.equal(catalog.providerCatalog("xai"), null);
  authority = "api.x.ai:443";
  assert.equal((await catalog.discoverProviderModelOptions({ providerId: "xai" })).refreshed, true);
  assert.equal(catalog.providerCatalog("xai").eligible, false);
});

test("Pi candidate rejects cross-provider models, malformed effort, egress, or incomplete cleanup", async () => {
  for (const changed of [
    { modelOptions: [{ id: "deepseek/test-model", label: "Other", effortOptions: [{ id: "low", label: "Low" }] }] },
    { modelOptions: [{ id: "xiaomi-token-plan-sgp/test-model", label: "Test", effortOptions: [{ id: "bad effort\n", label: "Bad" }] }] },
    { modelOptions: [{ id: "xiaomi-token-plan-sgp/test-model", label: "Test", effortOptions: [{ id: "low", label: "Low" }, { id: "low", label: "Duplicate" }] }] },
    { providerEgress: { connectAuthority: "api.deepseek.com:443", acceptedConnections: 0,
      rejectedAuthorities: 0, closed: true, socketRemoved: true } },
    { providerEgress: { connectAuthority: "token-plan-sgp.xiaomimimo.com:443", acceptedConnections: 1,
      rejectedAuthorities: 0, closed: true, socketRemoved: true } },
    { cleanupComplete: false }, { acpConfigEchoVerified: false }, { promptCount: 1 },
    { modelDiscovery: { source: "acp-session-config", observedAt: "2020-01-01T00:00:00.000Z" } },
  ]) {
    const catalog = createCatalog({
      checkStoredAuth: async ({ providerId }) => ({ providerId, ready: true, authType: "api_key",
        source: "pi-auth-check-no-refresh" }),
      probeProviderModelOptions: async ({ providerId }) => observation(providerId, changed),
    });
    assert.equal((await catalog.discoverProviderModelOptions({ providerId: "xiaomi-token-plan-sgp" })).refreshed,
      false, JSON.stringify(changed));
    assert.equal(catalog.providerCatalog("xiaomi-token-plan-sgp"), null);
  }
});

test("Pi auth checker requires absolute paths and never accepts an unknown provider", async () => {
  assert.throws(() => createPiStoredAuthChecker({ cliPath: "pi", home: "/tmp" }), TypeError);
  const check = createPiStoredAuthChecker({ cliPath: "/not/a/real/pi", home: "/tmp" });
  assert.deepEqual(await check({ providerId: "other" }),
    { providerId: "other", ready: false, authType: null, source: "pi-auth-check-no-refresh", state: "unavailable" });
  assert.deepEqual(await check({ providerId: "xiaomi-token-plan-sgp" }),
    { providerId: "xiaomi-token-plan-sgp", ready: false, authType: null, source: "pi-auth-check-no-refresh",
      state: "unavailable" });
});

test("Pi stored-auth timeout reports pending, not a failed login, and never reaches the probe", async () => {
  let probes = 0;
  const catalog = createCatalog({
    checkStoredAuth: async ({ providerId }) => ({ providerId, ready: false, authType: null,
      source: "pi-auth-check-no-refresh", state: "pending" }),
    probeProviderModelOptions: async ({ providerId }) => { probes += 1; return observation(providerId); },
  });
  const result = await catalog.discoverProviderModelOptions({ providerId: "deepseek" });
  assert.equal(result.refreshed, false);
  assert.equal(result.state, "pending");
  assert.match(result.reason, /timed out/);
  assert.doesNotMatch(result.reason, /not ready|login|unavailable|failed/i);
  assert.equal(probes, 0);
});

test("Pi observed stored-auth refusal is auth-failed and never reaches the confined probe", async () => {
  let probes = 0;
  const catalog = createCatalog({
    checkStoredAuth: async ({ providerId }) => ({ providerId, ready: false, authType: null,
      source: "pi-auth-check-no-refresh", state: "auth-failed" }),
    probeProviderModelOptions: async ({ providerId }) => { probes += 1; return observation(providerId); },
  });
  const result = await catalog.discoverProviderModelOptions({ providerId: "deepseek" });
  assert.equal(result.refreshed, false);
  assert.equal(result.state, "auth-failed");
  assert.equal(result.reason, "Pi stored credential is not ready for this provider");
  assert.equal(probes, 0);
  assert.equal(catalog.providerCatalog("deepseek"), null);
});

test("Pi confined probe is single-flight and bounded while an independent sibling still refreshes", async () => {
  let probes = 0, release;
  const gate = new Promise((resolve) => { release = resolve; });
  const catalog = createCatalog({
    readinessDeadlineMs: 25,
    checkStoredAuth: async ({ providerId }) => ({ providerId, ready: true,
      authType: ["xai", "meta"].includes(providerId) ? "oauth" : "api_key", source: "pi-auth-check-no-refresh" }),
    probeProviderModelOptions: async ({ providerId }) => {
      if (providerId === "deepseek") { probes += 1; await gate; }
      return observation(providerId);
    },
  });
  const first = catalog.discoverProviderModelOptions({ providerId: "deepseek" });
  const second = catalog.discoverProviderModelOptions({ providerId: "deepseek" });
  const sibling = await catalog.discoverProviderModelOptions({ providerId: "xai" });
  assert.equal(sibling.refreshed, true, "a held provider never blocks an independent one");
  const [held, joined] = await Promise.all([first, second]);
  assert.equal(held.state, "pending");
  assert.equal(joined.state, "pending");
  assert.equal(probes, 1, "concurrent callers join one confined probe");
  release();
  const settled = await catalog.discoverProviderModelOptions({ providerId: "deepseek" });
  assert.equal(settled.refreshed, true);
  assert.equal(probes, 1);
});

test("Pi stored-auth checker separates removed, unavailable, and credential-refusal results", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-auth-checker-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const held = path.join(root, "held-pi");
  const garbage = path.join(root, "garbage-pi");
  const removed = path.join(root, "removed-pi");
  const invalid = path.join(root, "invalid-pi");
  const refused = path.join(root, "refused-pi");
  await writeFile(held, "#!/bin/sh\nexec sleep 5\n", { mode: 0o755 });
  await writeFile(garbage, "#!/bin/sh\necho not-json\n", { mode: 0o755 });
  await writeFile(removed, "#!/bin/sh\necho '{\"status\":\"not_ready\",\"provider\":\"xiaomi-token-plan-sgp\",\"reason\":\"credentials_not_configured\"}'; exit 1\n", { mode: 0o755 });
  await writeFile(invalid, "#!/bin/sh\necho '{\"status\":\"invalid\",\"provider\":\"xiaomi-token-plan-sgp\",\"reason\":\"invalid_state\"}'; exit 2\n", { mode: 0o755 });
  await writeFile(refused, "#!/bin/sh\necho '{\"authType\":\"api_key\",\"provider\":\"xiaomi-token-plan-sgp\",\"status\":\"missing\"}'; exit 1\n", { mode: 0o755 });
  const provider = "xiaomi-token-plan-sgp";
  const heldCheck = await createPiStoredAuthChecker({ cliPath: held, home: root, timeoutMs: 50 })({ providerId: provider });
  assert.equal(heldCheck.state, "pending");
  assert.equal(heldCheck.ready, false);
  const garbageCheck = await createPiStoredAuthChecker({ cliPath: garbage, home: root })({ providerId: provider });
  assert.equal(garbageCheck.state, "unavailable");
  const removedCheck = await createPiStoredAuthChecker({ cliPath: removed, home: root })({ providerId: provider });
  assert.equal(removedCheck.state, "unconfigured");
  assert.equal(removedCheck.ready, false);
  assert.equal(JSON.stringify(removedCheck).includes("credentials_not_configured"), false,
    "the CLI reason text is never copied");
  const invalidCheck = await createPiStoredAuthChecker({ cliPath: invalid, home: root })({ providerId: provider });
  assert.equal(invalidCheck.state, "unavailable");
  const refusedCheck = await createPiStoredAuthChecker({ cliPath: refused, home: root })({ providerId: provider });
  assert.equal(refusedCheck.state, "auth-failed");
  assert.equal(refusedCheck.ready, false);
  assert.equal(JSON.stringify(refusedCheck).includes("missing"), false, "the CLI status text is never copied");
});
