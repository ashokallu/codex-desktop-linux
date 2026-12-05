"use strict";

Symbol.dispose ??= Symbol("dispose");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const { createDesktopProviderRuntime } = require("./runtime.js");
const { SESSION_CACHE_PROVIDERS } = require("./session-cache-profiles.js");
const { applyRoutingPatch, applyReasoningPatch, descriptors } = require("./patch.js");
const { mergeCatalogs } = require("./merge-model-catalogs.js");
const { loadEnabledLinuxFeatures, loadLinuxFeaturePatchDescriptors } = require("../../scripts/lib/linux-features.js");
const { applyWebviewAssetPatchDescriptors, normalizePatchDescriptors } = require("../../scripts/patches/engine.js");
const { createPatchReport, enabledFeatureFailuresFromReport } = require("../../scripts/lib/patch-report.js");
const example = require("./desktop-model-providers.example.json");
const reasoningContract = require("./fixtures/reasoning-contract-26.1016.json");

function stageCatalogRefresh(root) {
  const node = path.join(root, "resources/cua_node/bin/node");
  const file = path.join(root, ".codex-linux/features/desktop-custom-providers/refresh-model-catalog.mjs");
  fs.mkdirSync(path.dirname(node), { recursive: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(node)) fs.symlinkSync(process.execPath, node);
  fs.copyFileSync(path.join(__dirname, "refresh-model-catalog.mjs"), file);
}

const launchCatalogFixture = JSON.stringify({ models: [
  { slug: "gpt-fixture", context_window: 272000 },
  ...Object.keys(example.model_providers).map(slug => ({ slug, context_window: 1000000 })),
] });

function reasoningFixture() {
  return reasoningContract.format +
    "function project(turn){let y=turn,m,ee=turn.items.length-1,w=[];" +
    "for(let[e,n]of turn.items.entries()){switch(n.type){" + reasoningContract.projection + "}}return w}" +
    reasoningContract.visibilityPrefix + "default:return false}}";
}

function harness() {
  let contents = JSON.stringify(example);
  const calls = [];
  const runtime = createDesktopProviderRuntime({
    sessionCacheProviders: SESSION_CACHE_PROVIDERS,
    rpc: async (method, args) => {
      calls.push([method, args]);
      if (method === "codex-home") return { codexHome: "/owner/.codex" };
      if (contents instanceof Error) throw contents;
      return { contents };
    },
  });
  return { runtime, calls, contents: (value) => { contents = value; } };
}

function routingFixture() {
  return "class Client{hostId=`local`;dispatchMessage=()=>{};" +
    "async sendRequest(e,t,n){if(this.dispatchMessage==null)throw Error(`AppServerRequestClient is missing a message dispatcher`);return e===`config/read`?this.sendConfigReadRequest(t,n):this.enqueueRequest(e,t,n)}" +
    "prewarmConversation(e,t){let n=this.getRequestedThreadHistoryMode(`default`);if(this.params.prewarmedThreadManager.hasPrewarmedThread(e.cwd,e.workspaceRoots,e.serviceName,n))return t[Symbol.dispose]?.(),Promise.resolve(null);return 123}}" +
    "const nativeBridge={executionPaths:{readCodexHome:e=>readNativeCodexHome(e)}};function unwrap(e){return e}" +
    "async function readHome(e){if(nativeBridge?.executionPaths!=null)return unwrap(nativeBridge.executionPaths.readCodexHome(e));throw Error(`Execution paths are unavailable`)}" +
    "function readFile(e,n){return rpc(`read-file`,{params:{hostId:e,path:n}})}" +
    "function modelWrite(model,effort,profile){return {model,effort,profile}}" +
    "function defaults(e){let a=null;function r(){}function i(){}return{" +
    "async writeServiceTier(t,n){let o=a,s=(async()=>(await o?.catch(()=>void 0),r(),e.sendRequest(`config/batchWrite`,{edits:[{keyPath:n==null?`service_tier`:`profiles.${n}.service_tier`,value:t??`default`,mergeStrategy:`upsert`}],filePath:null,expectedVersion:null,reloadUserConfig:!0})))();a=s;try{return await s}finally{a===s&&(a=null,i())}}," +
    "writeModel(t,n,r){return e.sendRequest(`config/batchWrite`,modelWrite(t,n,r))}}}" + reasoningFixture() + "export{Client};";
}

test("MiMo, MiniMax, DeepSeek, QwenCloud and Mistral live reasoning and completed history use raw text only when no summary exists", () => {
  const h = harness();
  const context = { codexLinuxDesktopProviderRuntimeV1: h.runtime };
  vm.createContext(context);
  vm.runInContext(applyReasoningPatch(reasoningFixture()) + ";globalThis.visible=e8n", context);
  for (const model of ["mimo-v2.6-pro", "mimo-v2.6-flash", "MiniMax-M3.1-Flash",
    "deepseek-flash", "deepseek-v4-pro", "deepseek-chat", "qwen3.8-max", "qwen3.8-flash",
    "glm-5.3", "deepseek-v4.1-flash-1017", "mistral-large-4", "zai-glm-5-3",
    "zai-glm-5-3-flash", "deepseek-v4-1-flash-1017"]) {
    const item = { id: "reasoning-1", type: "reasoning", summary: [], content: [] };
    const turn = { params: { model }, status: "inProgress", items: [item] };
    assert.equal(context.project(turn)[0].content, "");
    for (const delta of ["Checking ", "the protocol."]) {
      item.content[0] = (item.content[0] ?? "") + delta;
      const before = structuredClone(item);
      assert.equal(context.project(turn)[0].content, item.content[0]);
      assert.equal(context.visible(item, { conversationTurn: turn }), true);
      assert.deepEqual(item, before, "display must not mutate API replay input");
    }
    turn.status = "completed";
    assert.equal(context.project(turn)[0].completed, true);
    const reopened = structuredClone(turn);
    assert.equal(context.project(reopened)[0].content, "Checking the protocol.");
    assert.equal(context.visible(reopened.items[0], { conversationTurn: reopened }), true);
    item.summary = ["A real provider summary"];
    assert.equal(context.project(turn)[0].content, item.summary[0]);
    assert.equal(h.runtime.reasoningParts(item, turn), item.summary);
  }
});

test("reasoning fallback preserves other models, unknown identity and collaboration model precedence", () => {
  const h = harness(), item = { summary: [], content: ["Provider reasoning"] };
  for (const model of ["gpt-6.1-sol", "muse-wonder-1.0", "muse-wonder-full-1.0",
    "k3.1-pro", "kimi-for-coding", "kimi-for-coding-highspeed", "not-mimo-pro", "not-minimax-pro",
    "not-deepseek-pro", "MiniMax", "minimax", "qwencloud-token", null]) {
    assert.equal(h.runtime.reasoningParts(item, { params: { model } }), item.summary);
  }
  assert.equal(h.runtime.reasoningParts(item, {}), item.summary);
  assert.equal(h.runtime.reasoningParts(item, { params: { model: "gpt-6.1-sol",
    collaborationMode: { settings: { model: "mimo-v2.6-pro" } } } }), item.content);
  assert.equal(h.runtime.reasoningParts(item, { params: { model: "gpt-6.1-sol",
    collaborationMode: { settings: { model: "MiniMax-M3.1-Flash" } } } }), item.content);
  assert.equal(h.runtime.reasoningParts(item, { params: { model: "gpt-6.1-sol",
    collaborationMode: { settings: { model: "deepseek-flash" } } } }), item.content);
  assert.equal(h.runtime.reasoningParts(item, { params: { model: "gpt-6.1-sol",
    collaborationMode: { settings: { model: "qwen3.8-max" } } } }), item.content);
  assert.equal(h.runtime.reasoningParts(item, { params: { model: "mimo-v2.6-pro",
    collaborationMode: { settings: { model: "gpt-6.1-sol" } } } }), item.summary);
  assert.equal(h.runtime.reasoningParts(item, { params: { model: "MiniMax-M3.1-Flash",
    collaborationMode: { settings: { model: "gpt-6.1-sol" } } } }), item.summary);
  assert.equal(h.runtime.reasoningParts(item, { params: { model: "deepseek-flash",
    collaborationMode: { settings: { model: "gpt-6.1-sol" } } } }), item.summary);
  assert.equal(h.runtime.reasoningParts(item, { params: { model: "qwen3.8-max",
    collaborationMode: { settings: { model: "gpt-6.1-sol" } } } }), item.summary);
  assert.equal(h.runtime.reasoningParts({ summary: [], content: null }, { params: { model: "mimo-v2.6-pro" } }).length, 0);
  assert.equal(h.runtime.reasoningParts({ summary: [], content: null }, { params: { model: "MiniMax-M3.1-Flash" } }).length, 0);
  assert.equal(h.runtime.reasoningParts({ summary: [], content: null }, { params: { model: "deepseek-flash" } }).length, 0);
  assert.equal(h.runtime.reasoningParts({ summary: [], content: null }, { params: { model: "qwen3.8-max" } }).length, 0);
});

test("reasoning projection normalizes reasoning part shapes instead of emptying the thinking section", () => {
  const h = harness();
  const context = { codexLinuxDesktopProviderRuntimeV1: h.runtime };
  vm.createContext(context);
  vm.runInContext(applyReasoningPatch(reasoningFixture()) + ";globalThis.visible=e8n", context);
  const model = "MiniMax-M3.1-Flash";
  // The app-server delivers plain text parts; a stored rollout item carries
  // the same text in a text field. Both must reach the native renderer as
  // text the upstream display owner can format.
  const shapes = [
    { id: "reasoning-1", type: "reasoning", summary: [], content: ["Provider reasoning"] },
    { id: "reasoning-2", type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "Provider reasoning" }] },
  ];
  for (const item of shapes) {
    const projected = h.runtime.reasoningParts(item, { params: { model } });
    assert.deepEqual(projected, ["Provider reasoning"]);
    assert.equal(typeof projected[0], "string");
    const turn = { params: { model }, status: "completed", items: [item] };
    assert.equal(context.project(turn)[0].content, "Provider reasoning");
    assert.equal(context.visible(item, { conversationTurn: turn }), true);
    assert.equal(item.summary.length, 0, "display must not mutate API replay input");
  }
  // A summary that carries text always wins, in either shape.
  for (const summary of [["A real provider summary"], [{ type: "summary_text", text: "A real provider summary" }]]) {
    const item = { summary, content: ["Provider reasoning"] };
    assert.equal(h.runtime.reasoningParts(item, { params: { model } }), summary);
  }
  // A malformed item keeps the upstream path instead of throwing inside the
  // render, which would empty the whole thinking section.
  for (const item of [{ summary: [], content: null }, { summary: [], content: [] },
    { summary: [], content: [""] }, { summary: [], content: [{ type: "reasoning_text" }] },
    { summary: [], content: [null] }]) {
    assert.deepEqual(h.runtime.reasoningParts(item, { params: { model } }), item.summary);
  }
  // A summary that is not a list must not throw either.
  assert.deepEqual(h.runtime.reasoningParts({ summary: "not-a-list", content: ["Provider reasoning"] },
    { params: { model } }), ["Provider reasoning"]);
});

test("every routed custom provider declares its reasoning display behavior", () => {
  const h = harness();
  // Providers whose Responses endpoint streams visible thinking as raw
  // reasoning text with no summary parts. The Desktop renderer reads summary
  // parts, so their thinking only appears through the raw-text projection.
  const rawReasoning = new Set(["deepseek", "mimo", "minimax", "qwencloud", "mistral"]);
  // Providers that send real summary parts, which the native renderer shows
  // on its own.
  const summaryParts = new Set(["kimi", "meta"]);
  for (const [model, provider] of Object.entries(example.model_providers)) {
    const item = { summary: [], content: ["Provider reasoning"] };
    const projected = h.runtime.reasoningParts(item, { params: { model } }) === item.content;
    if (rawReasoning.has(provider)) {
      assert.equal(projected, true, `${model} (${provider}) streams raw reasoning text`);
    } else if (summaryParts.has(provider)) {
      assert.equal(projected, false, `${model} (${provider}) sends real summary parts`);
    } else {
      throw Error(`Undeclared reasoning display behavior for ${model} (${provider})`);
    }
  }
});

test("reasoning patch binds both signed display owners and rejects drift or partial application", () => {
  const source = reasoningFixture(), patched = applyReasoningPatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyReasoningPatch(patched), patched);
  for (const broken of [source.replace(".summary);if", ".content);if"),
    source.replace("case`reasoning`:return", "case`unknown`:return"),
    source + source, patched.replace("codexLinuxDesktopProviderRuntimeV1.reasoningParts(n,y)", "n.summary")]) {
    assert.equal(applyReasoningPatch(broken), broken);
    assert.equal(descriptors[1].assetMatch(broken), false);
  }
  const renamed = source.replaceAll("E3n", "formatReasoning").replaceAll("e8n", "hasVisibleReasoning");
  assert.notEqual(applyReasoningPatch(renamed), renamed);
});

test("routing matches the signed 26.1016 native Codex-home owner", () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/routing-contract-26.1016.json"), "utf8"));
  const { home, readFile, send, prewarm, model, tier } = fixture.snippets;
  const source = home + ";function file(e,n){return " + readFile + "}class Client{" + send +
    prewarm + "e.cwd,e.workspaceRoots,e.serviceName,n))return null;return null}" + tier + model + "}export{Client};";
  const patched = applyRoutingPatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyRoutingPatch(patched), patched);
  assert.ok(patched.includes("codexHome:await Gvn(input?.params?.hostId)"));
  const drifted = source.replace("readCodexHome(e)", "readCodexHome(t)");
  assert.equal(applyRoutingPatch(drifted), drifted);
});

function preferenceStorage() {
  const values = new Map();
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), values };
}

test("native Desktop preference writers retain CLI defaults and persist across runtime reloads", async () => {
  const storage = preferenceStorage(), sent = [];
  const context = { window: {}, URL, localStorage: storage, rpc: async () => ({}) };
  vm.createContext(context);
  vm.runInContext(applyRoutingPatch(routingFixture()).replace(/export\{Client\};$/u, "") + ";globalThis.Client=Client", context);
  const nativeDefaults = context.defaults({ getHostId: () => "local", sendRequest: (...args) => { sent.push(args); } });
  assert.equal((await nativeDefaults.writeModel("mimo-v2.6-flash", "high", null)).status, "okOverridden");
  await nativeDefaults.writeServiceTier(null, null);
  assert.equal(sent.length, 0);
  const cli = { config: { model: "gpt-6.1-sol", model_reasoning_effort: "xhigh", service_tier: "priority", model_provider: "openai" }, origins: { model: "upstream" } };
  const client = new context.Client();
  client.sendConfigReadRequest = async () => cli;
  const desktop = await client.sendRequest("config/read", {}, {});
  assert.equal(desktop.config.model, "mimo-v2.6-flash");
  assert.equal(desktop.config.model_reasoning_effort, "high");
  assert.equal(desktop.config.service_tier, "default");
  assert.equal(cli.config.model, "gpt-6.1-sol");
  assert.equal(cli.config.service_tier, "priority");
  assert.equal(desktop.origins.model, undefined);
  assert.equal(cli.origins.model, "upstream");
  const reloaded = createDesktopProviderRuntime({ rpc: async () => {}, storage });
  assert.equal(reloaded.mergeConfigPreferences(cli, "local").config.model, "mimo-v2.6-flash");
  await reloaded.saveModelPreferences(null, null);
  assert.equal(reloaded.mergeConfigPreferences(cli, "local").config.model, cli.config.model);
  assert.equal(reloaded.mergeConfigPreferences(cli, "local").config.service_tier, "default");
  assert.equal(reloaded.mergeConfigPreferences(cli, "remote"), cli);
  const remote = context.defaults({ getHostId: () => "remote", sendRequest: (...args) => { sent.push(args); return { status: "ok" }; } });
  await remote.writeModel("remote-model", "low", null);
  await remote.writeServiceTier("priority", null);
  assert.equal(sent.length, 2);
});

test("Desktop preference storage is profile-scoped and fails without shared-config fallback", async () => {
  const storage = preferenceStorage();
  const runtime = createDesktopProviderRuntime({ rpc: async () => {}, storage });
  await runtime.saveModelPreferences("deepseek-flash", "low", "desktop");
  await runtime.saveServiceTierPreference("priority", "desktop");
  const config = { config: { model: "gpt-6.1-sol", profile: "desktop", profiles: { desktop: { model: "gpt-6-sol" } } } };
  const merged = runtime.mergeConfigPreferences(config, "local");
  assert.equal(merged.config.profiles.desktop.model, "deepseek-flash");
  assert.equal(config.config.profiles.desktop.model, "gpt-6-sol");
  assert.equal(runtime.mergeConfigPreferences({ config: { model: "gpt-6.1-sol" } }, "local").config.model, "gpt-6.1-sol");
  for (const invalid of ["", "x".repeat(201), "two words"]) await assert.rejects(runtime.saveModelPreferences(invalid, "high"), /Desktop model preferences/);
  const broken = createDesktopProviderRuntime({ rpc: async () => {}, storage: { getItem() { return "private malformed JSON"; }, setItem() { throw Error("private write error"); } } });
  assert.throws(() => broken.mergeConfigPreferences({ config: {} }, "local"), /^Error: Cannot read or save Desktop model preferences\.$/);
  await assert.rejects(broken.saveModelPreferences("deepseek-flash", "high"), /^Error: Cannot read or save Desktop model preferences\.$/);
});

test("a new chat without an explicit model uses its saved Desktop provider choice", async () => {
  const storage = preferenceStorage();
  const runtime = createDesktopProviderRuntime({ storage, sessionCacheProviders: SESSION_CACHE_PROVIDERS,
    rpc: async method => method === "codex-home" ? { codexHome: "/owner/.codex" } : { contents: JSON.stringify(example) } });
  await runtime.saveModelPreferences("MiniMax-M3.1-Flash", "max", "work");
  await runtime.saveModelPreferences("gpt-6.1-sol", "high", null);
  const client = { sendRequest: async method => {
    assert.equal(method, "config/read");
    return { config: { profile: "work" } };
  } };
  const started = await runtime.route("thread/start", { model: null, modelProvider: null, threadSource: "user" }, "local", client);
  assert.equal(started.model, "MiniMax-M3.1-Flash");
  assert.equal(started.modelProvider, "minimax");
  assert.equal(started.config.model_reasoning_effort, "max");
  assert.ok(started.config.model_providers.minimax);
  const explicit = await runtime.route("thread/start", { model: "gpt-6.1-sol" }, "local", client);
  assert.equal(explicit.modelProvider, "openai");
  const configured = await runtime.route("thread/start", { model: null, modelProvider: "openai",
    config: { model: "MiniMax-M3.1-Flash" } }, "local", client);
  assert.equal(configured.modelProvider, "minimax");
  assert.equal(configured.model, "MiniMax-M3.1-Flash");
  const ephemeral = { model: null, modelProvider: null, ephemeral: true };
  assert.notEqual((await runtime.route("thread/start", ephemeral, "local", client)).model, "MiniMax-M3.1-Flash");
  const explicitProvider = { model: null, modelProvider: "openai" };
  const defaultProvider = await runtime.route("thread/start", explicitProvider, "local", client);
  assert.equal(defaultProvider.model, "MiniMax-M3.1-Flash");
  assert.equal(defaultProvider.modelProvider, "minimax");
  const explicitCustomProvider = { model: null, modelProvider: "deepseek" };
  assert.equal(await runtime.route("thread/start", explicitCustomProvider, "local", client), explicitCustomProvider);
});

test("a new chat routes the configured default model when no Desktop preference is saved", async () => {
  const storage = preferenceStorage();
  const runtime = createDesktopProviderRuntime({ storage, sessionCacheProviders: SESSION_CACHE_PROVIDERS,
    rpc: async method => method === "codex-home" ? { codexHome: "/owner/.codex" } : { contents: JSON.stringify(example) } });
  const client = { sendRequest: async method => {
    assert.equal(method, "config/read");
    return { config: { model: "MiniMax-M3.1-Flash", model_provider: null }, origins: {} };
  } };
  const started = await runtime.route("thread/start", {
    model: null, modelProvider: null, threadSource: "user", config: {},
  }, "local", client);
  assert.equal(started.model, "MiniMax-M3.1-Flash");
  assert.equal(started.modelProvider, "minimax");
  assert.ok(started.config.model_providers.minimax);
  const nullConfigModel = await runtime.route("thread/start", {
    model: null, modelProvider: null, threadSource: "user", config: { model: null },
  }, "local", client);
  assert.equal(nullConfigModel.model, "MiniMax-M3.1-Flash");
  assert.equal(nullConfigModel.modelProvider, "minimax");

  const profileClient = { sendRequest: async () => ({ config: { profile: "work", model: "gpt-6.1-sol",
    profiles: { work: { model: "MiniMax-M3.1-Flash" } } }, origins: {} }) };
  const profiled = await runtime.route("thread/start", { model: null, modelProvider: null, threadSource: "user" }, "local", profileClient);
  assert.equal(profiled.modelProvider, "minimax");
  await runtime.saveModelPreferences("deepseek-flash", "max", "work");
  const preferred = await runtime.route("thread/start", { model: null, modelProvider: null, threadSource: "user" }, "local", profileClient);
  assert.equal(preferred.modelProvider, "deepseek");
  assert.equal(preferred.config.model_reasoning_effort, "max");
  await runtime.saveModelPreferences(null, null, "work");
  const reset = await runtime.route("thread/start", { model: null, modelProvider: null, threadSource: "user" }, "local", profileClient);
  assert.equal(reset.modelProvider, "minimax");
  const openaiClient = { sendRequest: async () => ({ config: { model: "gpt-6.1-sol" }, origins: {} }) };
  const openai = await runtime.route("thread/start", { model: null, modelProvider: null, threadSource: "user" }, "local", openaiClient);
  assert.equal(openai.modelProvider, "openai");
});

test("provider routing preserves final exports for native feature consumers", () => {
  const { nativeChunkSupport } = require("../computer-use-linux/native-parent-child-relationships.js");
  const source = routingFixture() + "\n//# sourceMappingURL=fixture.js.map\n";
  const patched = applyRoutingPatch(source);
  assert.notEqual(patched, source);
  assert.equal(nativeChunkSupport.exportedLocal({ name: "fixture", source: patched }, "Client", "test"), "Client");
  assert.equal(applyRoutingPatch(patched), patched);
  const composed = patched.replace("export{Client};", "var laterFeatureRuntime=true;export{Client};");
  assert.equal(descriptors[0].assetMatch(composed), true);
  assert.equal(applyRoutingPatch(composed), composed);
});

test("feature is opt-in and rejects other owners of Desktop CLI selection", () => {
  const manifest = require("./feature.json");
  assert.equal(manifest.defaultEnabled, false);
  const featuresRoot = path.resolve(__dirname, "..");
  assert.equal(loadEnabledLinuxFeatures({ featuresRoot, enabledFeatureIds: [manifest.id] })[0].id, manifest.id);
  for (const other of manifest.conflicts) {
    assert.throws(() => loadEnabledLinuxFeatures({ featuresRoot, enabledFeatureIds: [manifest.id, other] }), /conflicts with/);
  }
});

test("model routing keeps OpenAI as default and maps exact custom model IDs", async () => {
  const h = harness();
  const input = { model: "deepseek-flash", config: { test: true } };
  assert.deepEqual(await h.runtime.route("thread/start", input, "local"), {
    ...input, modelProvider: "deepseek", serviceTier: null, config: { test: true, web_search: "disabled",
      model_providers: { deepseek: { name: "DeepSeek", base_url: "https://api.deepseek.com/",
        env_key: "DEEPSEEK_API_KEY", wire_api: "responses", requires_openai_auth: false } } },
  });
  assert.equal(input.modelProvider, undefined);
  assert.equal((await h.runtime.route("thread/start", { model: "gpt-6-sol" }, "local")).modelProvider, "openai");
  assert.equal((await h.runtime.route("thread/start", { model: "deepseek-flash", modelProvider: "openai" }, "local")).modelProvider, "deepseek");
  assert.equal((await h.runtime.route("thread/start", { model: "gpt-6-sol", modelProvider: "openai" }, "local")).modelProvider, "openai");
  assert.equal((await h.runtime.route("thread/start", { model: "deepseek-flash", modelProvider: "another-provider" }, "local")).modelProvider, "another-provider");
  assert.equal((await h.runtime.route("thread/start", {}, "local")).modelProvider, "openai");
  assert.equal(h.calls[1][1].params.path, "/owner/.codex/desktop-model-providers.json");
});

test("QwenCloud maps its Qwen, DeepSeek and GLM models to the Singapore Token Plan", async () => {
  const h = harness();
  const catalog = require("./qwencloud-model-catalog.example.json");
  const merged = mergeCatalogs({ models: [{ slug: "openai-model", service_tiers: ["fast"] }] }, catalog);
  assert.deepEqual(merged.models[0], { slug: "openai-model", service_tiers: ["fast"] });
  for (const model of catalog.models) {
    const input = { model: model.slug, serviceTier: "fast" };
    const routed = await h.runtime.route("thread/start", input, "local");
    assert.equal(routed.modelProvider, "qwencloud");
    assert.equal(routed.serviceTier, null);
    assert.equal(routed.config.web_search, "disabled");
    assert.deepEqual(routed.config.model_providers.qwencloud, {
      name: "QwenCloud Token Plan",
      base_url: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1",
      env_key: "QWENCLOUD_API_KEY", wire_api: "responses", requires_openai_auth: false,
    });
    assert.deepEqual(merged.models.find(entry => entry.slug === model.slug), model);
    assert.equal(model.supports_parallel_tool_calls, false);
    assert.deepEqual(model.experimental_supported_tools, []);
    assert.equal(model.tool_mode, undefined);
    const qwen = model.slug.startsWith("qwen");
    assert.deepEqual(model.supported_reasoning_levels.map(entry => entry.effort),
      qwen ? ["low", "medium", "xhigh", "max"] : ["low", "medium", "high", "xhigh", "max"]);
    assert.equal(model.default_reasoning_level, qwen ? "xhigh" : "medium");
    assert.equal(model.context_window, qwen ? 983616 : 1000000);
    assert.deepEqual(model.input_modalities, model.slug === "glm-5.3" ? ["text"] : ["text", "image"]);
  }
  assert.equal((await h.runtime.route("thread/start", { model: "deepseek-flash" }, "local")).modelProvider, "deepseek");
  assert.equal((await h.runtime.route("thread/start", { model: "gpt-6-sol" }, "local")).modelProvider, "openai");
});

test("Mistral routes its four models to the Mistral provider with the measured effort sets", async () => {
  const h = harness();
  const catalog = require("./mistral-model-catalog.example.json");
  const merged = mergeCatalogs({ models: [{ slug: "openai-model", service_tiers: ["fast"] }] }, catalog);
  assert.deepEqual(merged.models[0], { slug: "openai-model", service_tiers: ["fast"] });
  // The catalog slug is the model id the endpoint receives, so the hosted GLM
  // and DeepSeek entries keep Mistral's own ids and never repeat another
  // provider's slug.
  const efforts = {
    "mistral-large-4": ["low", "medium", "high"],
    "zai-glm-5-3": ["low", "high", "max"],
    "zai-glm-5-3-flash": ["low", "high", "max"],
    "deepseek-v4-1-flash-1017": ["none", "low", "high", "xhigh", "max"],
  };
  assert.deepEqual(catalog.models.map(entry => entry.slug), Object.keys(efforts));
  for (const model of catalog.models) {
    const input = { model: model.slug, serviceTier: "fast" };
    const routed = await h.runtime.route("thread/start", input, "local");
    assert.equal(routed.modelProvider, "mistral");
    assert.equal(routed.serviceTier, null);
    assert.equal(routed.config.web_search, "disabled");
    assert.deepEqual(routed.config.model_providers.mistral, {
      name: "Mistral",
      base_url: "https://api.mistral.ai/v1",
      env_key: "MISTRAL_API_KEY", wire_api: "responses", requires_openai_auth: false,
    });
    assert.deepEqual(merged.models.find(entry => entry.slug === model.slug), model);
    assert.deepEqual(model.supported_reasoning_levels.map(entry => entry.effort), efforts[model.slug]);
    assert.equal(model.default_reasoning_level, "low");
    assert.equal(model.context_window, 1048576);
    assert.equal(model.supports_reasoning_summaries, false);
    assert.equal(model.supports_parallel_tool_calls, true);
    assert.deepEqual(model.input_modalities, model.slug === "zai-glm-5-3" ? ["text"] : ["text", "image"]);
  }
  // A hosted GLM slug that the endpoint rejects must never reach the catalog.
  assert.equal(catalog.models.some(entry => entry.slug.startsWith("vibe-")), false);
  assert.equal((await h.runtime.route("thread/start", { model: "glm-5.3" }, "local")).modelProvider, "qwencloud");
  assert.equal((await h.runtime.route("thread/start", { model: "gpt-6-sol" }, "local")).modelProvider, "openai");
});

test("Muse uses Meta Responses credentials and preserves its native catalog capabilities", async () => {
  const h = harness();
  const input = { model: "muse-wonder-1.0", serviceTier: "fast", config: {
    model_reasoning_effort: "high", model_reasoning_summary: "detailed",
  } };
  const routed = await h.runtime.route("thread/start", input, "local");
  assert.equal(routed.modelProvider, "meta");
  assert.equal(routed.serviceTier, null);
  assert.equal(routed.config.model_reasoning_summary, "auto");
  assert.deepEqual(routed.config.model_providers.meta, {
    name: "Meta Model API", base_url: "https://api.meta.ai/v1", env_key: "MODEL_API_KEY",
    wire_api: "responses", requires_openai_auth: false,
  });
  assert.equal(input.config.model_providers, undefined, "routing leaves inherited configuration intact");
  assert.equal(input.config.model_reasoning_summary, "detailed");
  const client = { sendRequest: async () => ({ thread: {
    modelProvider: "meta", model: "muse-wonder-1.0", reasoningEffort: "high",
  } }) };
  const restored = await h.runtime.route("thread/resume", { threadId: "muse-task" }, "local", client);
  assert.equal(restored.config.model_reasoning_effort, "high");
  assert.equal(restored.config.model_reasoning_summary, "auto");
  assert.deepEqual(restored.config.model_providers.meta, routed.config.model_providers.meta);
  const catalog = require("./muse-model-catalog.example.json");
  const model = mergeCatalogs({ models: [{ slug: "openai-model" }] }, catalog).models[1];
  assert.equal(model.default_reasoning_level, "high");
  assert.equal(model.context_window, 1048576);
  assert.equal(model.auto_compact_token_limit, 900000);
  assert.equal(model.default_reasoning_summary, "auto");
  assert.equal(model.supports_reasoning_summaries, true);
  assert.equal(model.prefer_websockets, false);
  assert.equal(model.tool_mode, null, "Meta Responses uses standard function tools");
  assert.equal(model.apply_patch_tool_type, null, "Meta Responses rejects raw custom tools");
  const { validMuseEffortId } = await import("../../scripts/acp/muse-model-policy.mjs");
  const efforts = model.supported_reasoning_levels.map(({ effort }) => effort);
  assert.ok(efforts.length && efforts.every(validMuseEffortId));
  assert.ok(efforts.includes(model.default_reasoning_level));
  const full = catalog.models.find(entry => entry.slug === "muse-wonder-full-1.0");
  assert.ok(full);
  assert.equal(example.model_providers[full.slug], "meta");
  assert.ok(full.supported_reasoning_levels.every(({ effort }) => validMuseEffortId(effort)));
  assert.ok(full.supported_reasoning_levels.some(({ effort }) => effort === full.default_reasoning_level));
  const fullRoute = await h.runtime.route("thread/start", { model: full.slug }, "local");
  assert.equal(fullRoute.modelProvider, "meta");
  assert.deepEqual(fullRoute.config.model_providers.meta, routed.config.model_providers.meta);
  assert.equal(h.calls.every(([method]) => ["codex-home", "read-file"].includes(method)), true);
});

test("Muse CLI credential selection is restricted to the Meta endpoint and environment key", () => {
  const h = harness();
  for (const update of [
    { credential_source: "other" }, { id: "other" },
    { api: { base_url: "https://other.example/v1", env_key: "MODEL_API_KEY" } },
    { api: { base_url: "https://api.meta.ai/v1", env_key: "MIMO_API_KEY" } },
  ]) {
    const config = structuredClone(example);
    Object.assign(config.providers.find(provider => provider.id === "meta"), update);
    assert.throws(() => h.runtime.normalize(config), /Cannot load Desktop provider configuration/);
  }
});

test("Muse app-tool exclusions stay local to its tasks and survive resume and fork", async () => {
  const h = harness(), config = structuredClone(example);
  // Connector ids and public tool names come from the connected tool registry.
  const tools = ["gmail.create_draft", "gmail.forward_emails", "gmail.send_email", "gmail.update_draft"];
  const connector = "connector_2128aebfecb84f64a069897515042a44";
  config.providers.find(p => p.id === "meta").disabled_app_tools = { [connector]: tools };
  h.contents(JSON.stringify(config));
  const inherited = {
    apps: { [connector]: { enabled: true, tools: { "gmail.read_email": { enabled: true },
      "gmail.send_email": { approval_mode: "prompt" } } }, connector_other: { enabled: false } },
  };
  const before = structuredClone(inherited);
  const started = await h.runtime.route("thread/start", { model: "muse-wonder-1.0", config: inherited }, "local");
  for (const tool of tools) assert.equal(started.config.apps[connector].tools[tool].enabled, false);
  // The app-server reads nested tables: a dotted key is ignored and would
  // silently leave the excluded tool attached to the request.
  assert.equal(Object.keys(started.config).some(key => key.includes("apps.")), false);
  assert.equal(started.config.apps[connector].enabled, true, "inherited app policy remains intact");
  assert.deepEqual(started.config.apps[connector].tools["gmail.read_email"], { enabled: true });
  assert.equal(started.config.apps[connector].tools["gmail.send_email"].approval_mode, "prompt");
  assert.deepEqual(started.config.apps.connector_other, { enabled: false });
  assert.deepEqual(inherited, before, "routing never mutates host or shared CLI settings");
  const client = { sendRequest: async () => ({ thread: {
    modelProvider: "meta", model: "muse-wonder-1.0", reasoningEffort: "high",
  } }) };
  for (const method of ["thread/resume", "thread/fork"]) {
    const restored = await h.runtime.route(method, { threadId: "muse-task", config: inherited }, "local", client);
    for (const tool of tools) assert.equal(restored.config.apps[connector].tools[tool].enabled, false);
  }
  for (const model of ["gpt-6.1-sol", "deepseek-flash", "mimo-v2.6-flash", "MiniMax-M3.1-Flash"]) {
    const other = await h.runtime.route("thread/start", { model, config: inherited }, "local");
    assert.deepEqual(other.config.apps, inherited.apps, "other providers keep their own app policy");
  }
  const remote = { model: "muse-wonder-1.0", config: inherited };
  assert.equal(await h.runtime.route("thread/start", remote, "remote"), remote);
  assert.deepEqual(inherited, before);
});

test("app-tool exclusions reject malformed policy and cannot modify the OpenAI provider", () => {
  const h = harness();
  for (const value of [[], "gmail", { _default: ["gmail.send_email"] }, { constructor: ["gmail.send_email"] },
    { connector_gmail: [] }, { connector_gmail: "gmail.send_email" }, { connector_gmail: [null] },
    { connector_gmail: ["gmail.send_email", "gmail.send_email"] }, { connector_gmail: ["bad\"key"] },
    { connector_gmail: Array.from({ length: 65 }, (_, i) => "tool" + i) },
    Object.fromEntries(Array.from({ length: 33 }, (_, i) => ["connector_" + i, ["tool"]]))]) {
    const config = structuredClone(example);config.providers.find(p => p.id === "meta").disabled_app_tools = value;
    assert.throws(() => h.runtime.normalize(config), /Cannot load Desktop provider configuration/);
  }
  const config = structuredClone(example);config.providers[0].disabled_app_tools = {};
  assert.throws(() => h.runtime.normalize(config), /Cannot load Desktop provider configuration/);
});

test("provider summary overrides survive continuation without changing effort or OpenAI summaries", async () => {
  const h = harness();
  const client = provider => ({ sendRequest: async () => ({ thread: { modelProvider: provider } }) });
  const input = { threadId: "meta", model: "muse-wonder-1.0", effort: "max", summary: "detailed", serviceTier: "fast" };
  const result = await h.runtime.route("turn/start", input, "local", client("meta"));
  assert.deepEqual(result, { ...input, summary: "auto", serviceTier: null });
  const inherited = { threadId: "meta", summary: "detailed" };
  assert.equal((await h.runtime.route("turn/start", inherited, "local", client("meta"))).summary, "auto");
  assert.equal(await h.runtime.route("turn/start", inherited, "local", client("openai")), inherited);
  const ordinary = { threadId: "deepseek", model: "deepseek-flash", summary: "detailed" };
  assert.equal(await h.runtime.route("turn/start", ordinary, "local", client("deepseek")), ordinary);
  for (const invalid of [true, 1, "verbose", {}]) {
    const config = structuredClone(example);config.providers.find(p => p.id === "meta").reasoning_summary = invalid;
    assert.throws(() => h.runtime.normalize(config), /Cannot load Desktop provider configuration/);
  }
  const config = structuredClone(example);config.providers[0].reasoning_summary = "auto";
  assert.throws(() => h.runtime.normalize(config), /Cannot load Desktop provider configuration/);
});

test("OpenAI Fast and standard tiers survive model routing and saved-task restoration", async () => {
  const h = harness();
  const client = { sendRequest: async () => ({ thread: { modelProvider: "openai", model: "gpt-6.1-sol" } }) };
  for (const serviceTier of ["fast", "priority", null]) {
    const start = { model: "gpt-6.1-sol", serviceTier };
    assert.deepEqual(await h.runtime.route("thread/start", start, "local"), {
      ...start, modelProvider: "openai",
    });
    for (const method of ["thread/resume", "thread/fork"]) {
      const restore = { threadId: "openai-task", serviceTier };
      assert.deepEqual(await h.runtime.route(method, restore, "local", client), {
        ...restore, modelProvider: "openai", model: "gpt-6.1-sol",
      });
    }
    const turn = { threadId: "openai-task", model: "gpt-6.1-sol", serviceTier };
    assert.equal(await h.runtime.route("turn/start", turn, "local", client), turn);
  }
});

test("OpenAI Fast preference cannot leak into custom tasks without declared tier support", async () => {
  const h = harness();
  const client = { sendRequest: async () => ({ thread: { modelProvider: "mimo", model: "mimo-v2.6-flash" } }) };
  for (const serviceTier of ["priority", "fast", "ultrafast", null, undefined]) {
    const start = await h.runtime.route("thread/start", { model: "mimo-v2.6-flash", serviceTier }, "local");
    assert.equal(start.serviceTier, null);
    for (const method of ["thread/resume", "thread/fork"]) {
      assert.equal((await h.runtime.route(method, { threadId: "custom", serviceTier }, "local", client)).serviceTier, null);
    }
    if (serviceTier != null) {
      assert.equal((await h.runtime.route("turn/start", { threadId: "custom", serviceTier }, "local", client)).serviceTier, null);
    }
  }
  const config = structuredClone(example);
  config.providers.find(p => p.id === "mimo").service_tiers = ["fast"];
  h.contents(JSON.stringify(config));
  assert.equal((await h.runtime.route("thread/start", { model: "mimo-v2.6-flash", serviceTier: "fast" }, "local")).serviceTier, "fast");
  const supported = { threadId: "custom", serviceTier: "fast" };
  assert.equal(await h.runtime.route("turn/start", supported, "local", client), supported);
  for (const service_tiers of [["fast", "fast"], "fast", ["invalid tier"], [null]]) {
    config.providers.find(p => p.id === "mimo").service_tiers = service_tiers;
    assert.throws(() => h.runtime.normalize(config), /Cannot load/);
  }
});

test("explicit task providers, existing tasks and remote hosts retain upstream behavior", async () => {
  const h = harness();
  for (const [method, params, host] of [
    ["thread/start", { modelProvider: "openai" }, "local"],
    ["thread/start", { model: "deepseek-flash" }, "ssh:remote"],
    ["thread/resume", { model: "deepseek-flash" }, "local"],
    ["turn/start", { model: "deepseek-flash" }, "local"],
    ["config/read", {}, "local"],
  ]) assert.equal(await h.runtime.route(method, params, host), params);
  assert.equal(h.calls.length, 0);
});

test("thread list includes provider histories without erasing explicit filters", async () => {
  const h = harness();
  assert.deepEqual(await h.runtime.route("thread/list", { cursor: "next" }, "local"), { cursor: "next", modelProviders: [] });
  const filtered = { modelProviders: ["openai"] };
  assert.equal(await h.runtime.route("thread/list", filtered, "local"), filtered);
});

test("one model choice routes DeepSeek, MiMo, MiniMax and OpenAI without a provider selector", async () => {
  const h = harness();
  for (const [model, provider, endpoint, envKey] of [
    ["deepseek-flash", "deepseek", "https://api.deepseek.com/", "DEEPSEEK_API_KEY"],
    ["mimo-v2.6-flash", "mimo", "https://api.xiaomimimo.com/v1", "MIMO_API_KEY"],
    ["mimo-v2.6-pro", "mimo", "https://api.xiaomimimo.com/v1", "MIMO_API_KEY"],
    ["MiniMax-M3.1-Flash", "minimax", "https://api.minimax.io/v1", "MINIMAX_API_KEY"],
  ]) {
    const routed = await h.runtime.route("thread/start", { model }, "local");
    assert.equal(routed.modelProvider, provider);
    assert.deepEqual(Object.keys(routed.config.model_providers), [provider]);
    assert.equal(routed.config.model_providers[provider].base_url, endpoint);
    assert.equal(routed.config.model_providers[provider].env_key, envKey);
    assert.equal(routed.config.model_providers[provider].requires_openai_auth, false);
  }
  assert.deepEqual(await h.runtime.route("thread/start", { model: "gpt-6.1-sol" }, "local"), {
    model: "gpt-6.1-sol", modelProvider: "openai",
  });
  assert.equal(h.runtime.renderPicker, undefined);
});

test("config reads refresh; missing, malformed and secret-bearing files never fall back", async () => {
  const h = harness();
  await h.runtime.route("thread/start", {}, "local");
  for (const contents of [new Error("ENOENT private/key"), "not json secret-key", "x".repeat(65537),
    JSON.stringify({ ...example, api_key: "secret-canary" }),
    JSON.stringify({ ...example, providers: [...example.providers, example.providers[0]] }),
    JSON.stringify({ ...example, default_provider: "deepseek" }),
    JSON.stringify({ ...example, model_providers: { model: "missing" } }),
  ]) {
    h.contents(contents);
    await assert.rejects(h.runtime.route("thread/start", {}, "local"), (e) => {
      assert.match(e.message, /Cannot load Desktop provider configuration/);
      assert.doesNotMatch(e.message, /secret|private/);
      return true;
    });
  }
});

test("prototype-named model slugs cannot inherit provider routing", async () => {
  const h = harness();
  assert.equal((await h.runtime.route("thread/start", { model: "toString" }, "local")).modelProvider, "openai");
});

test("custom routes require Responses endpoints and named environment credentials", async () => {
  const h = harness();
  for (const api of [
    { base_url: "http://provider.example/", env_key: "PROVIDER_KEY" },
    { base_url: "https://user:secret@provider.example/", env_key: "PROVIDER_KEY" },
    { base_url: "https://provider.example/?api_key=secret", env_key: "PROVIDER_KEY" },
    { base_url: "https://provider.example/", env_key: "BAD KEY" },
    { base_url: "https://provider.example/", env_key: "PROVIDER_KEY", api_key: "secret" },
    { base_url: "https://provider.example/", env_key: "PROVIDER_KEY", wire_api: "chat" },
  ]) {
    const config = structuredClone(example);
    config.providers[1].api = api;
    h.contents(JSON.stringify(config));
    await assert.rejects(h.runtime.route("thread/start", { model: "deepseek-flash" }, "local"), /Cannot load/);
  }
  const config = structuredClone(example);
  config.providers[1].api.base_url = "http://127.0.0.1:8080/v1/";
  h.contents(JSON.stringify(config));
  const result = await h.runtime.route("thread/start", { model: "deepseek-flash" }, "local");
  assert.equal(result.config.model_providers.deepseek.wire_api, "responses");
  assert.equal(result.config.model_providers.deepseek.requires_openai_auth, false);
});

test("request and prewarm patch is idempotent and executes routing before dispatch", async () => {
  const original = routingFixture();
  const patched = applyRoutingPatch(original);
  assert.notEqual(patched, original);
  assert.equal(applyRoutingPatch(patched), patched);
  assert.ok(descriptors[0].assetMatch(patched));
  const sent = [];
  const context = { window: {}, URL, TextDecoder, Uint8Array, atob, Symbol, localStorage: preferenceStorage(),
    readNativeCodexHome: async hostId => {
      assert.equal(hostId, "local");
      return "/owner/.codex";
    },
    rpc: async (method, args) => {
      assert.equal(method, "read-file");
      assert.equal(args.params.path, "/owner/.codex/desktop-model-providers.json");
      return { contents: JSON.stringify(example) };
    } };
  vm.createContext(context);
  vm.runInContext(patched.replace(/export\{Client\};$/u, "") + ";globalThis.Client=Client", context);
  const client = new context.Client();
  client.enqueueRequest = async (method, params) => {
    if (method === "fs/readFile") {
      assert.equal(params.path, "/owner/.codex/desktop-model-providers.json");
      return { dataBase64: Buffer.from(JSON.stringify(example)).toString("base64") };
    }
    return sent.push([method, params]);
  };
  await client.sendRequest("thread/start", { model: "deepseek-flash" }, {});
  assert.equal(sent[0][1].modelProvider, "deepseek");
  // Without a bridge the renderer leaves a create to the main process, so no
  // Apps override is forwarded and only the provider routing applies.
  assert.equal(sent[0][1].config?.features?.apps, undefined);
  let disposed = false;
  const factory = Object.assign(() => {}, { [Symbol.dispose]: () => { disposed = true; } });
  client.params = { requestClient: client };
  assert.equal(await client.prewarmConversation({}, factory), null);
  assert.equal(disposed, true);
});

test("the signed native home adapter restores saved custom chats before dispatch", async (t) => {
  const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/routing-contract-26.1016.json"), "utf8"));
  const source = routingFixture().replace(
    /async function readHome\(e\)\{[^}]+\}/u,
    fixture.snippets.home,
  ) + "const ol=nativeBridge;function ys(e){return e}";
  // Preserve the native export contract while adding the fixture's bridge.
  const input = source.replace("export{Client};", "") + "export{Client};";
  const patched = applyRoutingPatch(input);
  assert.notEqual(patched, input);
  assert.equal(applyRoutingPatch(patched), patched);
  for (const [model, provider, effort] of [
    ["deepseek-flash", "deepseek", "max"], ["mimo-v2.6-pro", "mimo", "high"],
    ["MiniMax-M3.1-Flash", "minimax", "max"],
    ["muse-wonder-1.0", "meta", "xhigh"], ["muse-wonder-full-1.0", "meta", "high"],
  ]) await t.test(provider + "/" + model, async () => {
    let homeResult = "/owner/.codex/", readResult = JSON.stringify(example);
    const reads = [], dispatched = [];
    const context = { window: {}, URL, TextDecoder, Uint8Array, atob, Symbol, localStorage: preferenceStorage(),
      readNativeCodexHome: async hostId => {
        assert.equal(hostId, "local");
        if (homeResult instanceof Error) throw homeResult;
        return homeResult;
      },
      rpc: async (method, args) => {
        assert.equal(method, "read-file", "home discovery uses the native API");
        assert.equal(args.params.hostId, "local");
        assert.equal(args.params.path, "/owner/.codex/desktop-model-providers.json");
        reads.push(args.params.path);
        return { contents: readResult };
      } };
    vm.createContext(context);
    vm.runInContext(patched.replace(/export\{Client\};$/u, "") + ";globalThis.Client=Client", context);
    const client = new context.Client();
    client.enqueueRequest = async (method, params) => {
      if (method === "fs/readFile") {
        assert.equal(params.path, "/owner/.codex/desktop-model-providers.json");
        reads.push(params.path);
        return { dataBase64: Buffer.from(readResult).toString("base64") };
      }
      if (method === "thread/read") return { thread: { model, modelProvider: provider, reasoningEffort: effort } };
      if (method === "thread/loaded/list") return { data: [], nextCursor: null };
      dispatched.push([method, params]);
      return params;
    };
    for (const method of ["thread/resume", "thread/fork", "thread/start"]) {
      const params = method === "thread/start" ? { model } : { threadId: "saved-custom", modelProvider: "openai" };
      const routed = await client.sendRequest(method, params, {});
      assert.equal(routed.modelProvider, provider);
      assert.equal(routed.model, model);
      // No saved or applied Apps choice exists for these tasks, so the renderer defers
      // the decision to the main process and forwards no override.
      assert.equal(routed.config.features?.apps, undefined);
      assert.equal(routed.config.model_providers[provider].wire_api, "responses");
      if (method !== "thread/start") assert.equal(routed.config.model_reasoning_effort, effort);
    }
    assert.equal(reads.length, 3, "each routing operation rereads the settings");
    assert.equal(dispatched.length, 3);
    for (const invalid of [null, { codexHome: "/wrong-shape" }, "relative/path", new Error("private native error")]) {
      homeResult = invalid;
      await assert.rejects(client.sendRequest("thread/resume", { threadId: "saved-custom" }, {}),
        /^Error: Cannot load Desktop provider configuration\. Check desktop-model-providers\.json\.$/);
    }
    assert.equal(reads.length, 3, "invalid native paths never reach the file RPC");
    homeResult = "/owner/.codex";
    readResult = "private malformed JSON";
    await assert.rejects(client.sendRequest("thread/resume", { threadId: "saved-custom" }, {}), /Cannot load Desktop provider configuration/);
    assert.equal(dispatched.length, 3, "failed loads never dispatch a resume or start");
  });
});

test("routing fails byte-identically on missing, duplicate, mixed and partial contracts", () => {
  const source = routingFixture();
  const patched = applyRoutingPatch(source);
  for (const broken of ["unrelated", source + source, source.replace("prewarmConversation", "renamed"),
    source.replace("writeModel(t,n,r)", "renamedModel(t,n,r)"),
    source.replace("reloadUserConfig:!0", "reloadUserConfig:!1"),
    source.replace("executionPaths.readCodexHome(e)", "executionPaths.readHomeDirectory(e)"),
    source.replace("async function readHome(e)", "async function readHomeWrong(e)") + source.match(/async function readHome\(e\)\{[^}]*\}/u)[0],
    patched.replace(".saveModelPreferences(t,n,r)", ".saveModelPreferences(t,n,null)"),
    patched.replace(".mergeConfigPreferences(await", ".mergeConfigPreferences("),
    patched.replace("codexLinuxDesktopProviderRuntimeV1.saveServiceTierPreference(", "codexLinuxDesktopProviderRuntimeV1.driftedTierPreference("),
    source.replace("export{Client};", ""), source + "var afterExports=1;",
    source + patched, patched.replace(".route(e,t,this.hostId,this)", ".route(e,t,`remote`,this)"),
    patched.replace("requestClient.hostId===`local`", "requestClient.hostId===`other`"),
    patched.replace("var codexLinuxDesktopProviderRuntimeV1", "var partialRuntime"),
  ]) {
    assert.equal(applyRoutingPatch(broken), broken);
    assert.equal(descriptors[0].assetMatch(broken), false);
  }
});

test("resume and fork restore the saved provider and model", async () => {
  const h = harness();
  const client = { sendRequest: async (method, params) => {
    assert.equal(method, "thread/read");
    assert.equal(params.threadId, "saved-task");
    return { thread: { modelProvider: "deepseek", model: "deepseek-flash" } };
  } };
  for (const method of ["thread/resume", "thread/fork"]) {
    const result = await h.runtime.route(method, { threadId: "saved-task", model: null, modelProvider: "openai" }, "local", client);
    assert.equal(result.modelProvider, "deepseek");
    assert.equal(result.model, "deepseek-flash");
    assert.equal(result.config.model_providers.deepseek.requires_openai_auth, false);
    assert.equal(result.config.web_search, "disabled");
  }
  const input = { threadId: "saved-task" };
  h.contents("broken JSON");
  assert.deepEqual(await h.runtime.route("thread/resume", input, "local", { sendRequest: async () => ({ thread: { modelProvider: "openai", model: "gpt-6-sol" } }) }), { ...input, modelProvider: "openai", model: "gpt-6-sol" });
  await assert.rejects(h.runtime.route("thread/resume", input, "local", client), /Cannot load/);
});

test("cold custom resume and fork restore the saved effort over inherited OpenAI defaults", async (t) => {
  const h = harness();
  for (const [model, provider, effort] of [
    ["deepseek-flash", "deepseek", "max"],
    ["deepseek-v4-pro", "deepseek", "max"],
    ["mimo-v2.6-pro", "mimo", "none"],
    ["mimo-v2.6-flash", "mimo", "high"],
    ["MiniMax-M3.1-Flash", "minimax", "max"],
  ]) for (const method of ["thread/resume", "thread/fork"]) await t.test(`${method} ${model} / ${effort}`, async () => {
    const client = { sendRequest: async () => ({ thread: { model, modelProvider: provider, reasoningEffort: effort } }) };
    const input = { threadId: "saved-custom", model: null, modelProvider: "openai",
      config: { model_reasoning_effort: "xhigh", retained: true } };
    const restored = await h.runtime.route(method, input, "local", client);
    assert.equal(restored.model, model);
    assert.equal(restored.modelProvider, provider);
    assert.equal(restored.config.model_reasoning_effort, effort);
    assert.equal(restored.config.retained, true);
    assert.equal(input.config.model_reasoning_effort, "xhigh", "do not mutate native request defaults");
  });
});

test("effort restoration preserves explicit model choices and OpenAI or remote behavior", async () => {
  const h = harness();
  const client = { sendRequest: async () => ({ thread: {
    model: "deepseek-flash", modelProvider: "deepseek", reasoningEffort: "max",
  } }) };
  for (const method of ["thread/resume", "thread/fork"]) {
    const explicit = { threadId: "saved-custom", model: "deepseek-v4-pro", config: { model_reasoning_effort: "high" } };
    assert.equal((await h.runtime.route(method, explicit, "local", client)).config.model_reasoning_effort, "high");
    assert.equal(await h.runtime.route(method, explicit, "ssh:remote", client), explicit);
    const openai = { sendRequest: async () => ({ thread: {
      model: "gpt-6.1-sol", modelProvider: "openai", reasoningEffort: "max",
    } }) };
    const input = { threadId: "saved-openai", config: { model_reasoning_effort: "xhigh" } };
    assert.equal((await h.runtime.route(method, input, "local", openai)).config, input.config);
    for (const reasoningEffort of [null, undefined]) {
      const legacy = { sendRequest: async () => ({ thread: {
        model: "deepseek-flash", modelProvider: "deepseek", reasoningEffort,
      } }) };
      assert.equal((await h.runtime.route(method, input, "local", legacy)).config.model_reasoning_effort, "xhigh");
    }
  }
});

test("existing tasks reject cross-provider model changes including collaboration overrides", async () => {
  const h = harness();
  const client = { sendRequest: async () => ({ thread: { modelProvider: "deepseek" } }) };
  const valid = { threadId: "saved-task", model: "deepseek-flash" };
  assert.equal(await h.runtime.route("turn/start", valid, "local", client), valid);
  for (const params of [{ threadId: "saved-task", model: "gpt-6-sol" },
    { threadId: "saved-task", collaborationMode: { settings: { model: "gpt-6-sol" } } }]) {
    await assert.rejects(h.runtime.route("turn/start", params, "local", client), /new task/);
  }
});

test("enabled-feature enforcement rejects drift instead of reporting it already applied", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-provider-patches-"));
  try {
    const assets = path.join(root, "webview/assets");
    fs.mkdirSync(assets, { recursive: true });
    const routing = path.join(assets, "app-initial-fixture.js"), picker = path.join(assets, "app-primary-fixture.js");
    fs.writeFileSync(routing, routingFixture());
    const nativePicker = "Native model and effort picker stays byte-identical";
    fs.writeFileSync(picker, nativePicker);
    // This fixture isolates request routing; native setup/menu owners are
    // checked against the official bundle in the UI lab.
    const selected = normalizePatchDescriptors(loadLinuxFeaturePatchDescriptors({ enabledFeatureIds: ["desktop-custom-providers"] })
      .filter(descriptor => descriptor.phase === "webview-asset" &&
        [":desktop-provider-routing", ":desktop-provider-reasoning"].some(id => descriptor.id.endsWith(id))));
    const run = () => {
      const report = createPatchReport();
      report.enabledFeatures = ["desktop-custom-providers"];
      applyWebviewAssetPatchDescriptors(root, selected, {}, report);
      return enabledFeatureFailuresFromReport(report);
    };
    assert.equal(run().length, 0);
    assert.equal(run().length, 0);
    assert.equal(fs.readFileSync(picker, "utf8"), nativePicker);
    assert.equal(selected.length, 2);
    fs.writeFileSync(routing, "changed upstream routing contract");
    const originalWarn = console.warn;
    console.warn = () => {};
    try { assert.equal(run().length, 2); } finally { console.warn = originalWarn; }
    assert.equal(fs.readFileSync(routing, "utf8"), "changed upstream routing contract");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("catalog merge retains all providers and their distinct native tool, tier and effort capabilities", () => {
  const bundled = { models: [{ slug: "gpt-6-sol", metadata: "upstream",
    service_tiers: [{ id: "priority", name: "Fast", description: "1.5x speed, increased usage" }] }] };
  const deepseek = { models: [{ slug: "deepseek-flash", metadata: "provider" }] };
  const mimo = require("./mimo-model-catalog.example.json");
  const minimax = { models: [{ slug: "MiniMax-M3.1-Flash", default_reasoning_level: "max",
    supported_reasoning_levels: [{ effort: "high" }, { effort: "max" }] }] };
  const merged = mergeCatalogs(bundled, deepseek, mimo, minimax);
  assert.deepEqual(merged.models, [...bundled.models, ...deepseek.models, ...mimo.models, ...minimax.models]);
  for (const model of mimo.models) {
    assert.equal(model.default_reasoning_level, "low");
    assert.equal(model.use_responses_lite, true);
    assert.equal(model.tool_mode, "code_mode_only");
    assert.deepEqual(model.supported_reasoning_levels.map(entry => entry.effort), ["none", "low", "medium", "high", "max"]);
  }
  assert.throws(() => mergeCatalogs(bundled, deepseek, mimo, deepseek), /unique/);
  assert.throws(() => mergeCatalogs(bundled, { models: [{ slug: "" }] }), /nonempty/);
  assert.throws(() => mergeCatalogs(bundled, {}), /models array/);
});

test("catalog command refuses to overwrite an existing output or follow a symlink", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-provider-catalog-"));
  try {
    const bundled = path.join(root, "bundled.json"), custom = path.join(root, "custom.json"), output = path.join(root, "output.json");
    fs.writeFileSync(bundled, JSON.stringify({ models: [{ slug: "openai-fixture" }] }));
    fs.writeFileSync(custom, JSON.stringify({ models: [{ slug: "custom-fixture" }] }));
    const run = () => spawnSync(process.execPath, [path.join(__dirname, "merge-model-catalogs.js"), bundled, custom, output], { encoding: "utf8" });
    assert.equal(run().status, 0);
    assert.equal(fs.statSync(output).mode & 0o777, 0o600);
    const before = fs.readFileSync(output);
    assert.equal(run().status, 1);
    assert.deepEqual(fs.readFileSync(output), before);
    fs.unlinkSync(output);
    fs.symlinkSync(bundled, output);
    assert.equal(run().status, 1);
    assert.equal(JSON.parse(fs.readFileSync(bundled)).models.length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("Desktop startup policy uses the official CLI independently of provider routing", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "startup-policy-cli-"));
  try {
    const app = path.join(root, "app");
    const provider = path.join(app, ".codex-linux/features/desktop-custom-providers");
    const decisions = path.join(app, ".codex-linux/features/structured-user-decisions");
    const resources = path.join(app, "resources");
    const home = path.join(root, "home");
    for (const directory of [provider, decisions, resources, home]) {
      fs.mkdirSync(directory, { recursive: true });
    }
    const wrapper = path.join(provider, "codex-desktop-provider.sh");
    fs.copyFileSync(path.join(__dirname, "codex-desktop-provider.sh"), wrapper);
    fs.chmodSync(wrapper, 0o755);
    const bundled = path.join(resources, "codex");
    const upstream = path.join(decisions, "codex.upstream");
    fs.writeFileSync(bundled, "#!/bin/bash\nprintf 'composed\\n'\n", { mode: 0o755 });
    fs.writeFileSync(upstream, "#!/bin/bash\nprintf 'official\\n'; printf '%s\\n' \"$@\"\n", { mode: 0o755 });
    const run = (args, env) => spawnSync(wrapper, args, {
      env: { PATH: "/usr/bin:/bin", HOME: home, ...env },
      encoding: "utf8",
    });

    const desktop = { CODEX_LINUX_APP_DIR: app, CODEX_STRUCTURED_USER_DECISIONS_ENABLED: "1" };
    fs.mkdirSync(path.join(home, ".codex"));
    fs.writeFileSync(path.join(home, ".codex/desktop-model-providers.json"), "{}");
    for (const args of [
      ["app-server", "--analytics-default-enabled", "--startup-oauth", "--startup-client-info", "{}"],
      ["app-server", "--print-startup-config", "--startup-sign-out"],
    ]) {
      for (const env of [desktop, {}]) {
        const result = run(args, env);
        assert.equal(result.status, 0);
        assert.deepEqual(result.stdout.trimEnd().split("\n"), ["official", ...args]);
      }
    }
    const normal = run(["app-server", "--stdio"], {});
    assert.equal(normal.stdout.trim(), "composed");

    fs.unlinkSync(upstream);
    assert.equal(run(["app-server", "--startup-oauth"], desktop).status, 69);
    const withoutComposition = run(["app-server", "--startup-oauth"], {});
    assert.equal(withoutComposition.stdout.trim(), "composed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Desktop wrapper scopes its catalog override and leaves shared auth and shell CLI intact", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-provider-test-"));
  try {
    fs.mkdirSync(path.join(root, "resources"));
    const cli = path.join(root, "resources/codex");
    fs.writeFileSync(cli, '#!/usr/bin/env bash\nprintf "%s\\n" "$@" "$CODEX_HOME" "$PATH"\n', { mode: 0o755 });
    const home = path.join(root, 'owner "quoted" \\ home');
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, "desktop-models.json"), launchCatalogFixture);
    stageCatalogRefresh(root);
    const env = { ...process.env, CODEX_LINUX_APP_DIR: root, CODEX_HOME: home, XDG_CONFIG_HOME: path.join(root, "config") };
    // Desktop supplies config flags on both sides of the subcommand. Codex's
    // subcommand parser replaces the earlier config group when later flags
    // exist, so the Desktop catalog must follow the complete native argv.
    const launches = [
      ["app-server", "--listen", "stdio://"],
      ["-c", "features.code_mode_host=true", "app-server", "--remote-control", "--analytics-default-enabled",
        "-c", "plugins.codex-app-tools@openai-bundled.mcp_servers.codex_app.enabled=true",
        "-c", "plugins.code-review@openai-bundled.mcp_servers.code-review.enabled=true"],
    ];
    for (const args of launches) {
      const result = spawnSync("bash", [path.join(__dirname, "codex-desktop-provider.sh"), ...args], { env, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(result.stdout.trimEnd().split("\n"), [...args, "-c",
        `model_catalog_json=${JSON.stringify(path.join(home, "desktop-models.json"))}`, env.CODEX_HOME, env.PATH]);
    }
    const wrapper = path.join(root, ".codex-linux/features/desktop-custom-providers/codex-desktop-provider.sh");
    fs.mkdirSync(path.dirname(wrapper), { recursive: true });
    fs.copyFileSync(path.join(__dirname, "codex-desktop-provider.sh"), wrapper);
    fs.chmodSync(wrapper, 0o755);
    const hook = (extra) => spawnSync("bash", [path.join(__dirname, "launcher-hook.sh")], { env: { ...env, CODEX_CLI_PATH: "", ...extra }, encoding: "utf8" });
    assert.equal(hook().stdout.trimEnd(), `env CODEX_CLI_PATH=${wrapper}`);
    assert.equal(hook({ CODEX_CLI_PATH: cli }).stdout.trimEnd(), `env CODEX_CLI_PATH=${wrapper}`);
    assert.equal(hook({ CODEX_CLI_PATH: wrapper }).stdout.trimEnd(), `env CODEX_CLI_PATH=${wrapper}`);
    assert.equal(hook({ CODEX_CLI_PATH: "/another/cli" }).status, 64);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("packaged launcher composes Computer Use and Desktop provider hooks after an inherited CLI override", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-provider-launcher-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "app with spaces"), home = path.join(root, "home");
  const hooks = path.join(app, ".codex-linux/launcher.d");
  const wrapper = path.join(app, ".codex-linux/features/desktop-custom-providers/codex-desktop-provider.sh");
  for (const dir of [hooks, path.dirname(wrapper), path.join(app, "resources"), path.join(home, ".codex")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(home, ".codex/desktop-models.json"), launchCatalogFixture);
  stageCatalogRefresh(app);
  fs.copyFileSync(path.join(__dirname, "codex-desktop-provider.sh"), wrapper);
  fs.chmodSync(wrapper, 0o755);
  for (const id of ["computer-use-linux", "desktop-custom-providers"]) {
    const feature = path.join(__dirname, "..", id);
    const manifest = JSON.parse(fs.readFileSync(path.join(feature, "feature.json"), "utf8"));
    const entries = [manifest.runtimeHooks.launcher].flat();
    const hook = entries.find(entry => entry.source === "launcher-hook.sh");
    const staged = path.join(hooks, `${id}-${hook.name}`);
    fs.copyFileSync(path.join(feature, hook.source), staged);
    fs.chmodSync(staged, 0o755);
  }
  const launcher = fs.readFileSync(path.join(__dirname, "../../launcher/start.sh.template"), "utf8")
    .replaceAll("__CODEX_LINUX_APP_ID__", "codex-desktop")
    .replaceAll("__CODEX_LINUX_APP_DISPLAY_NAME__", "ChatGPT Community");
  fs.writeFileSync(path.join(app, "start.sh"), launcher, { mode: 0o755 });
  fs.writeFileSync(path.join(app, "ChatGPT"), '#!/bin/sh\nexec "$CODEX_CLI_PATH" "$@"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(app, "resources/codex"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  const result = spawnSync("bash", [path.join(app, "start.sh"), "--provider-launch-check", "--ozone-platform=x11"], {
    env: { ...process.env, HOME: home, CODEX_HOME: path.join(home, ".codex"),
      XDG_CONFIG_HOME: path.join(root, "config"), XDG_CACHE_HOME: path.join(root, "cache"),
      CODEX_CLI_PATH: "/owner/legacy-codex-adapter", CODEX_LINUX_DISABLE_USAGE_REPORTING: "1" },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trimEnd().split("\n"), [
    "--class=codex-desktop", "--provider-launch-check", "--ozone-platform=x11", "-c",
    `model_catalog_json=${JSON.stringify(path.join(home, ".codex/desktop-models.json"))}`]);
});

test("Desktop key files load only into its CLI child and unsafe stores fail without secret output", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-provider-keys-"));
  try {
    const home = path.join(root, "codex-home"), config = path.join(root, "config");
    const keys = path.join(config, "codex-desktop/provider-keys");
    fs.mkdirSync(path.join(root, "resources"));
    fs.mkdirSync(home);
    fs.mkdirSync(keys, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(home, "desktop-models.json"), launchCatalogFixture);
    stageCatalogRefresh(root);
    const cli = path.join(root, "resources/codex");
    fs.writeFileSync(cli, '#!/usr/bin/env bash\n[[ "${DEEPSEEK_API_KEY:-}" == "canary-deepseek" && "${MIMO_API_KEY:-}" == "${EXPECTED_MIMO:-canary-mimo}" ]] || exit 1\nprintf "desktop-keys-ready\\n"\n', { mode: 0o755 });
    const deepseek = path.join(keys, "DEEPSEEK_API_KEY"), mimo = path.join(keys, "MIMO_API_KEY");
    fs.writeFileSync(deepseek, "canary-deepseek\n", { mode: 0o600 });
    fs.writeFileSync(mimo, "canary-mimo\n", { mode: 0o600 });
    const env = { ...process.env, CODEX_LINUX_APP_DIR: root, CODEX_HOME: home, CODEX_LINUX_APP_ID: "codex-desktop", XDG_CONFIG_HOME: config };
    delete env.DEEPSEEK_API_KEY; delete env.MIMO_API_KEY;
    const run = (extra = {}) => spawnSync("bash", [path.join(__dirname, "codex-desktop-provider.sh"), "app-server"], { env: { ...env, ...extra }, encoding: "utf8" });
    const ready = run();
    assert.equal(ready.status, 0, ready.stderr);
    assert.equal(ready.stdout, "desktop-keys-ready\n");
    assert.equal(run({ MIMO_API_KEY: "explicit-override", EXPECTED_MIMO: "explicit-override" }).status, 0);
    assert.equal(spawnSync(cli, [], { env, encoding: "utf8" }).status, 1, "ordinary CLI must not acquire Desktop key files");
    const rejected = () => {
      const result = run();
      assert.equal(result.status, 78);
      assert.doesNotMatch(result.stdout + result.stderr, /canary|explicit-override/);
    };
    fs.chmodSync(keys, 0o755); rejected(); fs.chmodSync(keys, 0o700);
    fs.chmodSync(mimo, 0o644); rejected(); fs.chmodSync(mimo, 0o600);
    fs.writeFileSync(mimo, "canary-mimo\nextra-line"); rejected();
    fs.unlinkSync(mimo); fs.symlinkSync(deepseek, mimo); rejected();
    fs.unlinkSync(mimo); fs.writeFileSync(mimo, "canary-mimo", { mode: 0o600 });
    const reserved = path.join(keys, "PATH");
    fs.writeFileSync(reserved, "/untrusted/bin", { mode: 0o600 }); rejected();
    fs.unlinkSync(reserved);
    fs.chmodSync(mimo, 0o400);
    assert.equal(run().status, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("Desktop reuses the canonical Muse API-key loader for the broker without a credential fallback", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-muse-auth-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home"), config = path.join(root, "config");
  const feature = path.join(root, ".codex-linux/features/desktop-custom-providers");
  const codexHome = path.join(home, ".codex"), muse = path.join(config, "muse");
  const nodeDir = path.join(root, "resources/cua_node/bin");
  for (const dir of [feature, codexHome, muse, nodeDir]) fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(nodeDir, "node"));
  for (const file of ["desktop-cli-launch.mjs", "provider-broker.mjs", "runtime.js", "session-cache.mjs", "session-cache-profiles.js"]) {
    fs.copyFileSync(path.join(__dirname, file), path.join(feature, file));
  }
  const stage = spawnSync("bash", [path.join(__dirname, "stage.sh")], {
    env: { ...process.env, SCRIPT_DIR: path.resolve(__dirname, "../.."), INSTALL_DIR: root }, encoding: "utf8",
  });
  assert.equal(stage.status, 0, stage.stderr);
  assert.deepEqual(fs.readFileSync(path.join(feature, "muse-credential.mjs")),
    fs.readFileSync(path.resolve(__dirname, "../../scripts/acp/muse-credential.mjs")));
  fs.writeFileSync(path.join(codexHome, "desktop-models.json"), launchCatalogFixture);
  stageCatalogRefresh(root);
  const routing = path.join(codexHome, "desktop-model-providers.json");
  fs.writeFileSync(routing, JSON.stringify(example));
  fs.writeFileSync(path.join(root, "resources/codex"), `#!${process.execPath}\n` +
    'console.log(JSON.stringify({method:"test/muse",params:{same:process.env.MODEL_API_KEY===process.env.EXPECTED_KEY,pid:process.pid,args:process.argv.slice(2)}}));\n', { mode: 0o755 });
  const auth = path.join(muse, "auth.json");
  const key = "LLM_fixture_api_key_from_muse_auth";
  const writeAuth = meta => fs.writeFileSync(auth, JSON.stringify({ schema_version: 1, providers: { meta } }), { mode: 0o600 });
  writeAuth({ api_key: key, mechanism: "oauth", access_token: "fixture_oauth_token_must_not_be_selected" });
  const run = (expected = key) => spawnSync("bash", [path.join(__dirname, "codex-desktop-provider.sh"), "app-server"], {
    env: { ...process.env, HOME: home, CODEX_HOME: codexHome, CODEX_LINUX_APP_DIR: root,
      XDG_CONFIG_HOME: config, MODEL_API_KEY: "fixture_stale_environment_key", EXPECTED_KEY: expected }, encoding: "utf8",
  });
  const success = run();
  assert.equal(success.status, 0, success.stderr);
  const output = JSON.parse(success.stdout).params;
  assert.equal(output.same, true);
  assert.notEqual(output.pid, success.pid, "the broker owns the native app-server child");
  assert.deepEqual(output.args, ["app-server", "-c", `model_catalog_json=${JSON.stringify(path.join(codexHome, "desktop-models.json"))}`]);
  writeAuth({ api_key: key + "_renewed" });
  assert.equal(JSON.parse(run(key + "_renewed").stdout).params.same, true, "a later launch rereads Muse auth");
  const rejected = () => {
    const result = run();
    assert.equal(result.status, 78);
    assert.doesNotMatch(result.stdout + result.stderr, /LLM_fixture|fixture_oauth|fixture_stale/);
  };
  fs.chmodSync(auth, 0o644); rejected(); fs.chmodSync(auth, 0o600);
  writeAuth({ mechanism: "oauth", access_token: "fixture_oauth_token_must_not_be_selected" }); rejected();
  const changed = structuredClone(example);
  delete changed.providers.find(provider => provider.id === "meta").credential_source;
  fs.writeFileSync(routing, JSON.stringify(changed));
  assert.equal(JSON.parse(run("fixture_stale_environment_key").stdout).params.same, true,
    "providers without Muse CLI selection retain their existing credential source");
});

test("Desktop refuses a session-cache provider whose endpoint cannot restore stored state", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-session-cache-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home"), codexHome = path.join(home, ".codex");
  const feature = path.join(root, ".codex-linux/features/desktop-custom-providers");
  for (const dir of [feature, codexHome, path.join(root, "resources")]) fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(__dirname, "desktop-cli-launch.mjs"), path.join(feature, "desktop-cli-launch.mjs"));
  fs.copyFileSync(path.join(__dirname, "session-cache-profiles.js"), path.join(feature, "session-cache-profiles.js"));
  fs.copyFileSync(path.join(__dirname, "codex-desktop-provider.sh"), path.join(feature, "codex-desktop-provider.sh"));
  fs.writeFileSync(path.join(root, "resources/codex"), `#!${process.execPath}\nconsole.log("native")\n`, { mode: 0o755 });
  stageCatalogRefresh(root);
  fs.writeFileSync(path.join(codexHome, "desktop-models.json"), launchCatalogFixture);
  const routing = path.join(codexHome, "desktop-model-providers.json");
  const run = () => spawnSync("bash", [path.join(feature, "codex-desktop-provider.sh"), "app-server"], {
    env: { ...process.env, HOME: home, CODEX_HOME: codexHome, CODEX_LINUX_APP_DIR: root,
      XDG_CONFIG_HOME: path.join(root, "config") }, encoding: "utf8" });
  const config = structuredClone(example);
  // The Muse credential source is exercised by its own check; this fixture only
  // covers the session-cache decision.
  delete config.providers.find(provider => provider.id === "meta").credential_source;
  config.providers.find(provider => provider.id === "minimax").session_cache = true;
  fs.writeFileSync(routing, JSON.stringify(config));
  const refused = run();
  assert.equal(refused.status, 78);
  assert.match(refused.stderr, /session caching is unavailable for minimax/);
  assert.match(refused.stderr, /does not give the model the stored context/);
  assert.doesNotMatch(refused.stdout + refused.stderr, /MINIMAX_API_KEY/);
});

test("native provider file adapter decodes UTF-8 and holds wrong-host or invalid payloads before dispatch", async () => {
  const config = structuredClone(example); config.providers[1].label = "DeepSeek 日本語";
  const context = { window: {}, URL, TextDecoder, Uint8Array, atob, Symbol, localStorage: preferenceStorage(),
    readNativeCodexHome: async () => "/owner/.codex" };
  vm.createContext(context);
  vm.runInContext(applyRoutingPatch(routingFixture()).replace(/export\{Client\};$/u, "") + ";globalThis.Client=Client", context);
  const client = new context.Client(); let payload = { dataBase64: Buffer.from(JSON.stringify(config)).toString("base64") }, dispatched = 0, reads = 0;
  client.enqueueRequest = async (method, params) => {
    if (method === "fs/readFile") { reads++; assert.equal(params.path, "/owner/.codex/desktop-model-providers.json"); return payload; }
    dispatched++; return params;
  };
  const routed = await client.sendRequest("thread/start", { model: "deepseek-flash" }, {});
  assert.equal(routed.config.model_providers.deepseek.name, "DeepSeek 日本語");
  assert.equal(dispatched, 1);
  for (payload of [{}, { dataBase64: "!invalid!" }, { dataBase64: Buffer.from([0xc3, 0x28]).toString("base64") }])
    await assert.rejects(client.sendRequest("thread/start", { model: "deepseek-flash" }, {}), /Cannot load Desktop provider configuration/);
  assert.equal(dispatched, 1);
  const adapter = context.window.codexLinuxDesktopProviderRuntimeV1;
  const before = reads;
  await assert.rejects(adapter.route("thread/start", { model: "deepseek-flash" }, "local", { hostId: "remote", enqueueRequest: client.enqueueRequest }), /Cannot load Desktop provider configuration/);
  assert.equal(reads, before);
});

test("provider wrapper ignores a sibling app's key directory", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-provider-isolation-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "app");
  const home = path.join(root, "home");
  fs.mkdirSync(path.join(app, "resources"), { recursive: true });
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(app, "resources", "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const run = (config, appId) => spawnSync("bash", [
    path.join(__dirname, "codex-desktop-provider.sh"), "app-server",
  ], {
    env: {
      HOME: home, PATH: "/usr/bin:/bin", CODEX_HOME: path.join(root, "codex-home"),
      XDG_CONFIG_HOME: config, CODEX_LINUX_APP_DIR: app,
      ...(appId && { CODEX_LINUX_APP_ID: appId }),
    },
    encoding: "utf8",
  });

  const { resolveDesktopName } = require("../../scripts/patches/lib/desktop-name.js");
  const defaultAppId = resolveDesktopName({}).replace(/\.desktop$/, "");
  for (const appId of [undefined, "codex-desktop", "rosterloom"]) {
    const active = appId ?? defaultAppId;
    const sibling = active === "rosterloom" ? "codex-desktop" : "rosterloom";
    const config = path.join(root, appId ?? "default");
    fs.mkdirSync(path.join(config, sibling, "provider-keys"), { recursive: true, mode: 0o700 });
    assert.equal(run(config, appId).status, 0);
    assert.equal(fs.existsSync(path.join(config, active)), false);
    fs.mkdirSync(path.join(config, active, "provider-keys"), { recursive: true, mode: 0o700 });
    assert.equal(run(config, appId).status, 64);
  }
  assert.equal(run(path.join(root, "invalid"), "..").status, 64);
});

test("fresh profile passes app-server arguments and status through without creating settings", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-provider-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "app"), home = path.join(root, "home");
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(app, "resources"), { recursive: true });
  fs.writeFileSync(path.join(app, "resources", "codex"), '#!/bin/bash\nprintf "%s\\0" "$@"\nexit 17\n', { mode: 0o700 });
  const args = ["app-server", "-c", 'config="value with spaces"'];
  const run = () => spawnSync("bash", [path.join(__dirname, "codex-desktop-provider.sh"), ...args], {
    env: { HOME: home, PATH: "/usr/bin:/bin", CODEX_LINUX_APP_ID: "codex-desktop", CODEX_LINUX_APP_DIR: app }, encoding: "utf8",
  });
  const result = run();
  assert.equal(result.status, 17);
  assert.equal(result.stdout, [...args, ""].join("\0"));
  assert.deepEqual(fs.readdirSync(home), []);

  const config = path.join(home, ".codex");
  fs.mkdirSync(config);
  fs.symlinkSync("missing", path.join(config, "desktop-models.json"));
  assert.equal(run().status, 64);
  fs.unlinkSync(path.join(config, "desktop-models.json"));
  fs.writeFileSync(path.join(config, "desktop-model-providers.json"), "{}");
  assert.equal(run().status, 64);
  fs.unlinkSync(path.join(config, "desktop-model-providers.json"));
  fs.mkdirSync(path.join(home, ".config", "codex-desktop", "provider-keys"), { recursive: true });
  assert.equal(run().status, 64);
});

test("fresh profile main runtime permits standard chat and preserves saved provider identity", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-provider-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtime = require("./main-runtime.cjs").createMainRuntime({ codexHome: root, stateDir: root });
  let provider = "openai";
  const client = { hostId: "local", sendRequest: async (method) => {
    assert.equal(method, "thread/read");
    return { thread: { modelProvider: provider, model: "saved-model" } };
  } };
  const route = (method, params) => runtime.route(method, params, "local", client);
  for (const method of ["thread/start", "thread/startAeon"]) {
    const params = { model: "native-model", ephemeral: true };
    assert.equal((await route(method, params)).model, params.model);
  }
  const turn = { threadId: "task", model: "saved-model", serviceTier: "fast" };
  assert.deepEqual(await route("turn/start", turn), turn);
  for (const method of ["thread/resume", "thread/fork"]) {
    const restored = await route(method, { threadId: "task" });
    assert.equal(restored.modelProvider, provider);
    assert.equal(restored.model, turn.model);
  }
  provider = "custom";
  for (const method of ["thread/resume", "thread/fork", "turn/start"]) {
    await assert.rejects(route(method, turn), /no longer configured/);
  }
  assert.deepEqual(fs.readdirSync(root), []);
  const start = () => route("thread/start", { model: "native-model" });
  const routing = path.join(root, "desktop-model-providers.json");
  fs.writeFileSync(path.join(root, "desktop-models.json"), "{}");
  await assert.rejects(start(), /Cannot load Desktop provider/);
  fs.writeFileSync(routing, "{");
  await assert.rejects(start(), /Cannot load Desktop provider/);
  fs.writeFileSync(routing, JSON.stringify(example));
  fs.chmodSync(routing, 0o666);
  await assert.rejects(start(), /Cannot load Desktop provider/);
});

test("fresh profile renderer confirms absent routing before allowing native chat", async () => {
  const context = { window: {}, URL, TextDecoder, Uint8Array, atob, Symbol, localStorage: preferenceStorage(),
    readNativeCodexHome: async () => "/profile" };
  vm.createContext(context);
  vm.runInContext(applyRoutingPatch(routingFixture()).replace(/export\{Client\};$/u, ""), context);
  const runtime = context.window.codexLinuxDesktopProviderRuntimeV1;
  let entries = [], listingFails = false;
  let parentEntries = [{ fileName: "profile" }];
  const client = { hostId: "local", enqueueRequest: async (method, params) => {
    if (method === "fs/readFile") throw Error("read failed");
    assert.equal(method, "fs/readDirectory");
    if (params.path === "/") return { entries: parentEntries };
    assert.equal(params.path, "/profile");
    if (listingFails) throw Error("listing failed");
    return { entries };
  } };
  const start = () => runtime.route("thread/start", { model: "native-model" }, "local", client);
  assert.equal((await start()).model, "native-model");
  for (const fileName of ["desktop-model-providers.json", "desktop-models.json"]) {
    entries = [{ fileName }];
    await assert.rejects(start(), /Cannot load Desktop provider/);
  }
  entries = [];
  listingFails = true;
  await assert.rejects(start(), /Cannot load Desktop provider/);
  parentEntries = [];
  assert.equal((await start()).model, "native-model");
});
