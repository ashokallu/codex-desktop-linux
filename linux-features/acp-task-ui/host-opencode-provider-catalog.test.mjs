import assert from "node:assert/strict";
import { test } from "node:test";
import { createOpenCodeProviderCatalog } from "./host-opencode-adapter.mjs";

function evidence(providerId, overrides = {}) {
  return {
    providerId,
    modelOptions: [{ id: `${providerId}/test-model`, label: "Test model",
      effortOptions: [{ id: "high", label: "High" }] }],
    modelDiscovery: { source: "acp-session-config", observedAt: new Date(Date.now()).toISOString() },
    runtimeIdentityVerified: true,
    confinementVerified: true,
    acpConfigEchoVerified: true,
    cleanupComplete: true,
    providerEgress: { acceptedConnections: 0 },
    promptCount: 0,
    ...overrides,
  };
}

test("OpenCode provider catalog offers only the currently configured providers", async () => {
  let calls = 0;
  const catalog = createOpenCodeProviderCatalog(async ({ providerId }) => {
    calls += 1;
    return evidence(providerId);
  }, ["deepseek", "xiaomi-token-plan-sgp"]);
  assert.deepEqual(catalog.providerOptions().map((provider) => provider.id),
    ["deepseek", "xiaomi-token-plan-sgp"]);
  assert.deepEqual(await catalog.discoverProviderModelOptions({ providerId: "xai" }),
    { refreshed: false, reason: "OpenCode provider is not configured" });
  assert.deepEqual(await catalog.discoverProviderModelOptions({ providerId: "meta" }),
    { refreshed: false, reason: "OpenCode provider is not configured" });
  assert.deepEqual(await catalog.discoverProviderModelOptions({ providerId: "../escape" }),
    { refreshed: false, reason: "OpenCode provider is not allowed" });
  assert.equal(calls, 0);
  const refreshed = await catalog.discoverProviderModelOptions({ providerId: "xiaomi-token-plan-sgp" });
  assert.equal(refreshed.refreshed, true);
  assert.equal(refreshed.modelOptions[0].id, "xiaomi-token-plan-sgp/test-model");
  assert.equal(refreshed.modelOptions[0].effortOptions[0].id, "high");
  assert.equal(catalog.providerCatalog("xiaomi-token-plan-sgp").catalogRevision, refreshed.catalogRevision);
  assert.equal(calls, 1);
});

test("OpenCode provider catalog follows a changing configured listing without probing removed providers", async () => {
  let providers = ["deepseek", "zai-coding-plan"];
  let calls = 0;
  const catalog = createOpenCodeProviderCatalog(async ({ providerId }) => {
    calls += 1;
    return evidence(providerId);
  }, () => providers);
  assert.deepEqual(catalog.providerOptions().map((provider) => provider.id),
    ["deepseek", "zai-coding-plan"]);
  assert.equal((await catalog.discoverProviderModelOptions({ providerId: "zai-coding-plan" })).refreshed, true);
  assert.equal(calls, 1);
  providers = ["deepseek"];
  assert.deepEqual(catalog.providerOptions().map((provider) => provider.id), ["deepseek"]);
  assert.equal(catalog.providerCatalog("zai-coding-plan"), null);
  assert.deepEqual(await catalog.discoverProviderModelOptions({ providerId: "zai-coding-plan" }),
    { refreshed: false, reason: "OpenCode provider is not configured" });
  assert.equal(calls, 1);
  providers = ["deepseek", "zai-coding-plan"];
  assert.equal(catalog.providerCatalog("zai-coding-plan"), null,
    "a removed provider's old snapshot must not return after reconfiguration");
  assert.equal((await catalog.discoverProviderModelOptions({ providerId: "zai-coding-plan" })).refreshed, true);
  assert.equal(calls, 2);
});

test("OpenCode provider catalog invents no static provider list and accepts actual model listings", async () => {
  let calls = 0;
  const catalog = createOpenCodeProviderCatalog(async ({ providerId }) => {
    calls += 1;
    return evidence(providerId);
  });
  assert.deepEqual(catalog.providerOptions(), []);
  assert.equal((await catalog.discoverProviderModelOptions({ providerId: "deepseek" })).refreshed, true);
  assert.deepEqual(catalog.providerOptions().map((provider) => provider.id), ["deepseek"]);
  const listed = createOpenCodeProviderCatalog(async ({ providerId }) => evidence(providerId), {
    models: [
      { id: "opencode-go/one", label: "One" },
      { id: "opencode-go/two", label: "Two" },
      { id: "xai/uno", label: "Uno" },
    ],
  });
  assert.deepEqual(listed.providerOptions().map((provider) => [provider.id, provider.label]), [
    ["opencode-go", "OpenCode Go"], ["xai", "xAI"]]);
  assert.equal(calls, 1);
});

test("OpenCode provider catalog keeps a configured failure visible without inventing other providers", async () => {
  let fail = true;
  let calls = 0;
  const catalog = createOpenCodeProviderCatalog(async ({ providerId }) => {
    calls += 1;
    if (providerId === "deepseek" && fail) throw new Error("synthetic probe failure");
    return evidence(providerId);
  }, ["deepseek", "opencode-go"]);
  const failed = await catalog.discoverProviderModelOptions({ providerId: "deepseek" });
  assert.equal(failed.refreshed, false);
  assert.match(failed.reason, /provider probe failed/);
  const options = catalog.providerOptions();
  assert.deepEqual(options.map((provider) => provider.id), ["deepseek", "opencode-go"]);
  assert.equal(options[0].eligible, false);
  assert.match(options[0].reason, /provider probe failed/);
  assert.equal(Object.hasOwn(options[1], "reason"), false);
  assert.equal(catalog.providerCatalog("deepseek"), null);
  fail = false;
  assert.equal((await catalog.discoverProviderModelOptions({ providerId: "deepseek" })).refreshed, true);
  assert.equal(Object.hasOwn(catalog.providerOptions()[0], "reason"), false);
  assert.equal(calls, 2);
});

test("OpenCode provider catalog coalesces concurrent discovery for one provider", async () => {
  let calls = 0;
  let release;
  const catalog = createOpenCodeProviderCatalog(async ({ providerId }) => {
    calls += 1;
    await new Promise((resolve) => { release = resolve; });
    return evidence(providerId);
  }, ["deepseek"]);
  const first = catalog.discoverProviderModelOptions({ providerId: "deepseek" });
  const second = catalog.discoverProviderModelOptions({ providerId: "deepseek" });
  assert.equal(calls, 1);
  release();
  const [left, right] = await Promise.all([first, second]);
  assert.equal(left.refreshed, true);
  assert.equal(right.catalogRevision, left.catalogRevision);
  assert.equal(calls, 1);
});

test("OpenCode provider catalog keeps working routes when the listing is unavailable and clears a confirmed empty listing", async () => {
  let listing = ["deepseek"];
  let calls = 0;
  const catalog = createOpenCodeProviderCatalog(async ({ providerId }) => {
    calls += 1;
    return evidence(providerId);
  }, () => listing);
  assert.equal((await catalog.discoverProviderModelOptions({ providerId: "deepseek" })).refreshed, true);
  assert.equal(calls, 1);
  listing = null;
  assert.deepEqual(catalog.providerOptions().map((provider) => provider.id), ["deepseek"]);
  assert.ok(catalog.providerCatalog("deepseek"));
  assert.equal((await catalog.discoverProviderModelOptions({ providerId: "deepseek" })).refreshed, true);
  assert.equal(calls, 1, "a missing listing reuses the working catalog instead of erasing it");
  listing = [];
  assert.deepEqual(catalog.providerOptions(), []);
  assert.equal(catalog.providerCatalog("deepseek"), null);
  assert.deepEqual(await catalog.discoverProviderModelOptions({ providerId: "deepseek" }),
    { refreshed: false, reason: "OpenCode provider is not configured" });
  assert.equal(calls, 1);
});

test("OpenCode provider catalog short-circuits fresh leases without re-probing", async () => {
  let calls = 0;
  const catalog = createOpenCodeProviderCatalog(async ({ providerId }) => {
    calls += 1;
    return evidence(providerId);
  });
  const first = await catalog.discoverProviderModelOptions({ providerId: "opencode-go" });
  assert.equal(first.refreshed, true);
  const second = await catalog.discoverProviderModelOptions({ providerId: "opencode-go" });
  assert.equal(second.refreshed, true);
  assert.equal(second.catalogRevision, first.catalogRevision);
  assert.equal(calls, 1);
});

test("OpenCode provider catalog re-probes once the lease expires", async () => {
  let calls = 0;
  const catalog = createOpenCodeProviderCatalog(async ({ providerId }) => {
    calls += 1;
    return evidence(providerId);
  });
  assert.equal((await catalog.discoverProviderModelOptions({ providerId: "deepseek" })).refreshed, true);
  assert.equal(calls, 1);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 25 * 3600 * 1000;
    assert.equal((await catalog.discoverProviderModelOptions({ providerId: "deepseek" })).refreshed, true);
    assert.equal(calls, 2);
  } finally {
    Date.now = realNow;
  }
});

test("OpenCode provider catalog fails closed for stale, cross-provider, and billable probes", async () => {
  for (const invalid of [
    { modelDiscovery: { source: "acp-session-config", observedAt: "2020-01-01T00:00:00Z" } },
    { modelOptions: [{ id: "xai/other", label: "Other", effortOptions: [{ id: "high", label: "High" }] }] },
    { providerEgress: { acceptedConnections: 1 } },
    { promptCount: 1 },
    { cleanupComplete: false },
    { acpConfigEchoVerified: false },
    { modelOptions: [{ id: "deepseek/test-model", label: "Test", effortOptions: [] }] },
  ]) {
    const catalog = createOpenCodeProviderCatalog(async () => evidence("deepseek", invalid));
    const result = await catalog.discoverProviderModelOptions({ providerId: "deepseek" });
    assert.equal(result.refreshed, false);
    assert.equal(catalog.providerCatalog("deepseek"), null);
  }
});
