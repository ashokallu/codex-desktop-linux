import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createOpenCode2012RouteRuntime, discoverOpenCodeProviderRoutes,
  openCodeCatalogPath } from "./host-opencode-runtime.mjs";
import { createOpenCodeRegisteredAdapter } from "./host-runtime.mjs";
import { openCodeMultiRuntimeRevision } from "./host-opencode-adapter.mjs";

const candidate = Object.freeze({ authority: "api.deepseek.com:443",
  baseURL: "https://api.deepseek.com" });
const directKey = Object.freeze({ DIRECT_KEY_CANDIDATES: Object.freeze({ deepseek: candidate }) });
const dynamicLauncher = Object.freeze({ startOpenCode2012DynamicDirectKey: async () => ({}) });
const noDynamicLauncher = Object.freeze({});

async function catalogHome(catalog) {
  const home = await mkdtemp(path.join(os.tmpdir(), "opencode-installed-catalog-"));
  const file = openCodeCatalogPath(home);
  await mkdir(path.dirname(file), { recursive: true });
  if (catalog !== null) await writeFile(file,
    typeof catalog === "string" ? catalog : JSON.stringify(catalog), { mode: 0o600 });
  return { home, file };
}

test("OpenCode installed provider discovery distinguishes missing, empty, and available listings", async () => {
  const { home } = await catalogHome({
    deepseek: { name: "DeepSeek", api: "https://api.deepseek.com" },
    custom: { name: "Custom", api: "https://api.example.com/v1" },
  });
  try {
    const missing = await discoverOpenCodeProviderRoutes({ home, models: null,
      launcher: noDynamicLauncher, directKey });
    assert.equal(missing.status, "models-missing");
    assert.deepEqual(missing.routes, []);
    assert.match(missing.reason, /keep the previous routes/);
    const empty = await discoverOpenCodeProviderRoutes({ home, models: [],
      launcher: noDynamicLauncher, directKey });
    assert.equal(empty.status, "empty");
    assert.deepEqual(empty.routes, []);
    assert.deepEqual(empty.providerOptions, []);
    const available = await discoverOpenCodeProviderRoutes({ home,
      models: ["deepseek/two", "deepseek/one"],
      launcher: noDynamicLauncher, directKey });
    assert.equal(available.status, "available");
    assert.deepEqual(available.routes.map((route) => route.modelId), ["deepseek/one"]);
    assert.equal(available.routes[0].authority, "api.deepseek.com:443");
    assert.equal(available.routes[0].route.dynamic, false);
    assert.equal(available.providers[0].dispatch, "source-bound");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("OpenCode installed provider discovery uses installed endpoints only with a dynamic launcher", async () => {
  const { home } = await catalogHome({
    custom: { name: "Custom", api: "https://api.example.com/v1" },
    deepseek: { name: "DeepSeek", api: "https://api.deepseek.com" },
  });
  try {
    const unsupported = await discoverOpenCodeProviderRoutes({ home,
      models: ["custom/model"], launcher: noDynamicLauncher, directKey });
    assert.deepEqual(unsupported.routes, []);
    assert.equal(unsupported.providers[0].dispatch, "unsupported");
    assert.match(unsupported.providers[0].reason, /no source-bound dynamic launcher/);
    assert.equal(unsupported.providerOptions[0].eligible, false);
    assert.match(unsupported.providerOptions[0].reason, /no source-bound dynamic launcher/);

    const dynamic = await discoverOpenCodeProviderRoutes({ home,
      models: ["custom/model"], launcher: dynamicLauncher, directKey });
    assert.equal(dynamic.status, "available");
    assert.equal(dynamic.routes.length, 1);
    assert.equal(dynamic.routes[0].authority, "api.example.com:443");
    assert.equal(dynamic.routes[0].baseURL, "https://api.example.com/v1");
    assert.equal(dynamic.routes[0].route.dynamic, true);
    assert.equal(dynamic.providers[0].dispatch, "dynamic");

    const oauthOnly = await discoverOpenCodeProviderRoutes({ home,
      models: ["custom/model"], launcher: dynamicLauncher,
      directKey: { ...directKey, inspectInstalledCredentialKind: async () => "oauth" } });
    assert.deepEqual(oauthOnly.routes, []);
    assert.match(oauthOnly.providers[0].reason, /uses OAuth/);

    const mismatch = await discoverOpenCodeProviderRoutes({ home,
      models: ["deepseek/model"], launcher: noDynamicLauncher, directKey: {
        DIRECT_KEY_CANDIDATES: { deepseek: { ...candidate,
          baseURL: "https://other.example.com" } } } });
    assert.deepEqual(mismatch.routes, []);
    assert.match(mismatch.providers[0].reason, /differs from the source-bound launcher endpoint/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("OpenCode installed provider discovery keeps source-bound routes when the catalog is missing or unreadable", async () => {
  const missingHome = await catalogHome(null);
  const invalidHome = await catalogHome("{not json");
  try {
    for (const [home, status] of [[missingHome.home, "catalog-missing"],
      [invalidHome.home, "catalog-invalid"]]) {
      const discovery = await discoverOpenCodeProviderRoutes({ home,
        models: ["deepseek/model"], launcher: noDynamicLauncher, directKey });
      assert.equal(discovery.status, status);
      assert.deepEqual(discovery.routes.map((route) => route.modelId), ["deepseek/model"]);
      assert.equal(discovery.routes[0].authority, "api.deepseek.com:443");
      assert.equal(discovery.routes[0].route.dynamic, false);
    }
  } finally {
    await rm(missingHome.home, { recursive: true, force: true });
    await rm(invalidHome.home, { recursive: true, force: true });
  }
});

test("OpenCode dynamic installed routes bind the exact endpoint and stay out of source-bound authority swaps", () => {
  const featureDir = path.resolve("linux-features/acp-task-ui");
  const route = { provider: "custom", authority: "api.example.com:443",
    baseURL: "https://api.example.com/v1", credential: "direct-key", dynamic: true };
  const runtime = createOpenCode2012RouteRuntime({ featureDir, modelId: "custom/model", route });
  assert.equal(runtime.prerequisite.connectAuthority, "api.example.com:443");
  assert.equal(runtime.prerequisite.baseURL, "https://api.example.com/v1");
  assert.equal(runtime.prerequisite.dynamic, true);
  const known = createOpenCode2012RouteRuntime({ featureDir,
    modelId: "deepseek/deepseek-v4-flash",
    route: { provider: "deepseek", authority: "override.example.com:443",
      baseURL: "https://override.example.com/v9", credential: "direct-key", dynamic: true } });
  assert.equal(known.prerequisite.connectAuthority, "override.example.com:443",
    "an explicit installed endpoint must override the fixed source-bound route");
  assert.equal(known.prerequisite.baseURL, "https://override.example.com/v9");
  assert.equal(known.prerequisite.dynamic, true);
  assert.throws(() => createOpenCode2012RouteRuntime({ featureDir, modelId: "custom/model",
    route: { ...route, authority: "other.example.com:443" } }), /requires one exact HTTPS endpoint/);
  assert.throws(() => createOpenCode2012RouteRuntime({ featureDir, modelId: "deepseek/model",
    route: { provider: "deepseek", authority: "api.deepseek.com:443",
      baseURL: "https://other.example.com", credential: "direct-key", dynamic: false } }),
  /does not match the launcher/);
  const revision = openCodeMultiRuntimeRevision([{ modelId: "custom/model",
    authority: "api.example.com:443", runtimeRevision: "a".repeat(64),
    runtime: { prerequisite: runtime.prerequisite } }]);
  assert.match(revision, /^[0-9a-f]{64}$/);
  assert.throws(() => openCodeMultiRuntimeRevision([{ modelId: "custom/model",
    authority: "api.example.com:443", runtimeRevision: "a".repeat(64),
    runtime: { prerequisite: { ...runtime.prerequisite, authority: "other.example.com:443" } } }]),
  /authority, or runtime mismatch/);
});
test("OpenCode registered inventory keeps verified models while the CLI listing is unavailable", async () => {
  const model = { id: "custom/model", label: "Custom model",
    effortOptions: [{ id: "high", label: "High" }] };
  let cli = null;
  const adapter = createOpenCodeRegisteredAdapter({
    readinessCheck: async () => ({ eligible: true, modelOptions: [model],
      runtimeRevision: "a".repeat(64), catalogRevision: "b".repeat(64) }),
    discoverModelOptions: async () => ({ refreshed: true }),
    createSession: async (request) => request,
  }, { getCliCatalog: () => cli, refreshCliCatalog: async () => {} });
  assert.deepEqual((await adapter.readinessCheck()).modelOptions.map((entry) => entry.id),
    ["custom/model"], "a missing listing must keep the working route");
  cli = { models: [] };
  assert.deepEqual((await adapter.readinessCheck()).modelOptions, [],
    "a confirmed empty listing clears the route");
  cli = { models: [{ id: "custom/model", label: "Custom model" }] };
  assert.deepEqual((await adapter.readinessCheck()).modelOptions.map((entry) => entry.id),
    ["custom/model"]);
});

test("effective user and project provider endpoints override the global installed catalog", async () => {
  const { home } = await catalogHome({
    deepseek: { name: "DeepSeek", api: "https://api.deepseek.com" },
    custom: { name: "Custom", api: "https://catalog.example.com/v1" },
  });
  const project = await mkdtemp(path.join(os.tmpdir(), "opencode-project-config-"));
  try {
    const configDir = path.join(home, ".config/opencode");
    await mkdir(configDir, { recursive: true });
    await writeFile(path.join(configDir, "opencode.jsonc"), `{
      // Owner endpoint override; JSONC comments and trailing commas are valid.
      "providers": {
        "deepseek": { "settings": { "baseURL": "https://user.example.com/v1" } },
        "custom": { "settings": { "baseURL": "https://user-custom.example.com/v2" }, },
      },
    }\n`, { mode: 0o600 });
    await writeFile(path.join(project, "opencode.json"), JSON.stringify({
      providers: { deepseek: { settings: { baseURL: "https://project.example.com/v3" } } },
    }), { mode: 0o600 });
    const discovery = await discoverOpenCodeProviderRoutes({ home, projectRoot: project,
      models: ["deepseek/model", "custom/model"], launcher: dynamicLauncher, directKey });
    const deepseek = discovery.providers.find((provider) => provider.id === "deepseek");
    const custom = discovery.providers.find((provider) => provider.id === "custom");
    assert.equal(deepseek.dispatch, "dynamic");
    assert.equal(deepseek.authority, "project.example.com:443");
    assert.equal(discovery.routes.find((route) => route.providerId === "deepseek").baseURL,
      "https://project.example.com/v3");
    assert.equal(custom.dispatch, "dynamic");
    assert.equal(custom.authority, "user-custom.example.com:443");
    assert.equal(discovery.routes.find((route) => route.providerId === "custom").baseURL,
      "https://user-custom.example.com/v2");
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  }
});

test("an unprovable effective config never sends a credential to a catalog endpoint", async () => {
  const broken = await catalogHome({
    custom: { name: "Custom", api: "https://catalog.example.com/v1" },
  });
  const configured = await catalogHome({
    custom: { name: "Custom", api: "https://catalog.example.com/v1" },
  });
  const environment = await catalogHome({
    custom: { name: "Custom", api: "https://catalog.example.com/v1" },
  });
  try {
    const brokenDir = path.join(broken.home, ".config/opencode");
    await mkdir(brokenDir, { recursive: true });
    await writeFile(path.join(brokenDir, "opencode.json"), "{not json", { mode: 0o600 });
    const unavailable = await discoverOpenCodeProviderRoutes({ home: broken.home,
      models: ["custom/model"], launcher: dynamicLauncher, directKey });
    assert.deepEqual(unavailable.routes, []);
    assert.match(unavailable.providers[0].reason, /configuration is unavailable/);

    const configuredDir = path.join(configured.home, ".config/opencode");
    await mkdir(configuredDir, { recursive: true });
    await writeFile(path.join(configuredDir, "opencode.json"), JSON.stringify({
      providers: { custom: { settings: { baseURL: "https://catalog.example.com/v1",
        apiKey: "literal-owner-secret" } } },
    }), { mode: 0o600 });
    const inline = await discoverOpenCodeProviderRoutes({ home: configured.home,
      models: ["custom/model"], launcher: dynamicLauncher, directKey });
    assert.deepEqual(inline.routes, []);
    assert.match(inline.providers[0].reason, /supplies its own credential/);
    assert.doesNotMatch(JSON.stringify(inline), /literal-owner-secret/);

    const environmentDir = path.join(environment.home, ".config/opencode");
    await mkdir(environmentDir, { recursive: true });
    await writeFile(path.join(environmentDir, "opencode.json"), JSON.stringify({
      providers: { custom: { settings: { baseURL: "https://effective.example.com/v4",
        apiKey: "{env:CUSTOM_PROVIDER_KEY}" } } },
    }), { mode: 0o600 });
    const envRoute = await discoverOpenCodeProviderRoutes({ home: environment.home,
      models: ["custom/model"], launcher: dynamicLauncher, directKey });
    assert.equal(envRoute.routes[0].baseURL, "https://effective.example.com/v4");
    assert.deepEqual(envRoute.routes[0].route.env, ["CUSTOM_PROVIDER_KEY"]);
    assert.equal(envRoute.routes[0].route.credentialSource, "environment");
  } finally {
    await rm(broken.home, { recursive: true, force: true });
    await rm(configured.home, { recursive: true, force: true });
    await rm(environment.home, { recursive: true, force: true });
  }
});

test("an effective environment credential is never replaced by a matching source-bound route", async () => {
  const { home } = await catalogHome({
    deepseek: { name: "DeepSeek", api: "https://api.deepseek.com" },
  });
  try {
    const configDir = path.join(home, ".config/opencode");
    await mkdir(configDir, { recursive: true });
    await writeFile(path.join(configDir, "opencode.json"), JSON.stringify({
      providers: { deepseek: { settings: { baseURL: "https://api.deepseek.com",
        env: ["OWNER_DEEPSEEK_KEY"] } } },
    }), { mode: 0o600 });
    const dynamic = await discoverOpenCodeProviderRoutes({ home,
      models: ["deepseek/model"], launcher: dynamicLauncher, directKey });
    const provider = dynamic.providers.find((entry) => entry.id === "deepseek");
    assert.equal(provider.dispatch, "dynamic");
    assert.equal(dynamic.routes[0].route.credentialSource, "environment");
    assert.deepEqual(dynamic.routes[0].route.env, ["OWNER_DEEPSEEK_KEY"]);
    assert.equal(dynamic.routes[0].baseURL, "https://api.deepseek.com");

    const unsupported = await discoverOpenCodeProviderRoutes({ home,
      models: ["deepseek/model"], launcher: noDynamicLauncher, directKey });
    assert.deepEqual(unsupported.routes, []);
    assert.match(unsupported.providers[0].reason, /selects an environment credential/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("projectless OpenCode discovery reuses user-global providers without inventing a project", async () => {
  const { home } = await catalogHome({
    deepseek: { name: "DeepSeek", api: "https://api.deepseek.com" },
  });
  const project = await mkdtemp(path.join(os.tmpdir(), "opencode-project-ignored-"));
  try {
    const configDir = path.join(home, ".config/opencode");
    await mkdir(configDir, { recursive: true });
    await writeFile(path.join(configDir, "opencode.json"), JSON.stringify({
      providers: { deepseek: { settings: { baseURL: "https://user.example.com/v1" } } },
    }), { mode: 0o600 });
    await writeFile(path.join(project, "opencode.json"), JSON.stringify({
      providers: { deepseek: { settings: { baseURL: "https://project.example.com/v3" } } },
    }), { mode: 0o600 });
    await writeFile(path.join(home, "opencode.json"), JSON.stringify({
      providers: { deepseek: { settings: { baseURL: "https://home-project.example.com/v4" } } },
    }), { mode: 0o600 });
    for (const order of [[null, home], [home, null]]) {
      const results = [];
      for (const root of order) {
        const discovery = await discoverOpenCodeProviderRoutes({ home, projectRoot: root,
          models: ["deepseek/model"], launcher: dynamicLauncher, directKey });
        assert.equal(discovery.status, "available");
        results.push(discovery.routes[0].baseURL);
      }
      assert.deepEqual(results, order[0] === null
        ? ["https://user.example.com/v1", "https://home-project.example.com/v4"]
        : ["https://home-project.example.com/v4", "https://user.example.com/v1"],
        "projectless and home-root keep distinct discovery in either order");
    }
    const withProject = await discoverOpenCodeProviderRoutes({ home, projectRoot: project,
      models: ["deepseek/model"], launcher: dynamicLauncher, directKey });
    assert.equal(withProject.routes[0].baseURL, "https://project.example.com/v3");
    const oauth = await discoverOpenCodeProviderRoutes({ home, projectRoot: null,
      models: ["deepseek/model"], launcher: dynamicLauncher,
      directKey: { ...directKey, inspectInstalledCredentialKind: async () => "oauth" } });
    assert.deepEqual(oauth.routes, []);
    assert.match(oauth.providers[0].reason, /uses OAuth/);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  }
});
