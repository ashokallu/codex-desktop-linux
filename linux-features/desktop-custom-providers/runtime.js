"use strict";

// Kept dependency-free so the same implementation runs in the renderer and in
// offline tests. The renderer receives the existing Desktop RPC, never a key.
function createDesktopProviderRuntime({ rpc, storage = null, appsControl = null, sessionCacheProviders = null }) {
  const configError = "Cannot load Desktop provider configuration. Check desktop-model-providers.json.";
  const preferenceError = "Cannot read or save Desktop model preferences.";
  let pending = null;
  // Every upstream method that configures a task, and what it does to it.
  // The task-creation methods share one configuration channel, so the Apps
  // override and the custom-provider mapping must cover all of them; a method
  // left out here silently keeps upstream's own task configuration.
  const TASK_ROUTES = { "thread/start": "create", "thread/startAeon": "create",
    "thread/resume": "resume", "thread/fork": "fork" };

  function kind(method) {
    return Object.prototype.hasOwnProperty.call(TASK_ROUTES, method) ? TASK_ROUTES[method] : null;
  }

  function routes(method) {
    return kind(method) != null;
  }

  function preferenceKey(profile, kind) {
    if (profile != null && (typeof profile !== "string" || !profile || profile.length > 128)) throw Error(preferenceError);
    return "codex-linux-desktop-model-preferences-v1:" + encodeURIComponent(profile ?? "") + ":" + kind;
  }

  function preferenceStore() {
    const result = storage ?? globalThis.localStorage;
    if (!result) throw Error(preferenceError);
    return result;
  }

  const validModel = value => value === null || (typeof value === "string" && value.length > 0 && value.length <= 200 && !/\s/.test(value));
  const validLevel = value => value === null || (typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value));

  // MiMo, MiniMax, DeepSeek and QwenCloud stream their visible thinking as raw
  // reasoning text and never send summary parts, so the native thinking section
  // renders empty for them. Mistral's own models and the models it hosts do the
  // same: their Responses endpoint returns a reasoning item with an empty
  // summary and the thinking text in its content. The model name is the only
  // wire-protocol signal a turn carries, so match the prefixes those providers
  // publish. Kimi and Meta send real summary parts and keep their upstream
  // display.
  const RAW_REASONING_MODELS = /^(?:mimo-|minimax-|deepseek-|qwen\d|glm-|mistral-|zai-glm-)/i;

  // The native renderer formats reasoning parts as plain text. The app-server
  // delivers them as string parts; a stored rollout item carries the same
  // text in a text field instead. Read both so a different part shape cannot
  // leave the thinking section silently empty.
  function reasoningText(part) {
    if (typeof part === "string") return part;
    return typeof part?.text === "string" ? part.text : "";
  }

  function reasoningParts(item, turn) {
    const summary = item.summary;
    const model = turn?.params?.collaborationMode?.settings?.model ?? turn?.params?.model;
    // Project only for display: keep the original item intact for API replay.
    if (typeof model !== "string" || !RAW_REASONING_MODELS.test(model)) return summary;
    // A real summary always wins: the native renderer shows it unchanged.
    if (Array.isArray(summary) && summary.some(part => reasoningText(part).trim().length > 0)) return summary;
    if (!Array.isArray(item.content)) return summary;
    // Only the projected parts are ours to shape, and the renderer formats
    // plain text. Hand it back the item's own parts when they already are
    // text, and normalize any other part shape instead of returning a part
    // the renderer cannot format.
    if (item.content.every(part => typeof part === "string")) {
      return item.content.some(part => part.trim().length > 0) ? item.content : summary;
    }
    const parts = item.content.map(reasoningText).filter(part => part.trim().length > 0);
    return parts.length > 0 ? parts : summary;
  }

  function readPreference(profile, kind) {
    const text = preferenceStore().getItem(preferenceKey(profile, kind));
    if (text === null) return null;
    if (typeof text !== "string" || text.length > 4096) throw Error(preferenceError);
    const value = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value) || value.version !== 1 ||
        Object.keys(value).some(key => !(kind === "model" ? ["version", "model", "effort"] : ["version", "tier"]).includes(key)) ||
        (kind === "model" ? !validModel(value.model) || !validLevel(value.effort) : !validLevel(value.tier))) throw Error(preferenceError);
    return value;
  }

  // These are private Desktop manager methods, not emulated app-server RPCs.
  // Model + effort share one atomic browser-store value; Fast uses another so
  // independent windows cannot overwrite an unrelated preference field.
  async function saveModelPreferences(model, effort = null, profile = null) {
    try {
      if (!validModel(model) || !validLevel(effort)) throw Error(preferenceError);
      preferenceStore().setItem(preferenceKey(profile, "model"), JSON.stringify({ version: 1, model, effort }));
      return { status: "okOverridden" };
    } catch { throw Error(preferenceError); }
  }

  async function saveServiceTierPreference(tier, profile = null) {
    try {
      tier ??= "default";
      if (!validLevel(tier)) throw Error(preferenceError);
      preferenceStore().setItem(preferenceKey(profile, "tier"), JSON.stringify({ version: 1, tier }));
      return { status: "okOverridden" };
    } catch { throw Error(preferenceError); }
  }

  function mergeConfigPreferences(result, hostId) {
    if (hostId !== "local") return result;
    try {
      const profile = result.config.profile ?? null;
      const model = readPreference(profile, "model"), tier = readPreference(profile, "tier");
      if (!model && !tier) return result;
      const config = { ...result.config };
      const origins = { ...result.origins };
      const prefix = profile == null ? "" : "profiles." + profile + ".";
      const target = profile == null ? config : { ...config.profiles?.[profile] };
      if (model) {
        // Resetting the model inherits the unchanged CLI default.
        if (model.model !== null) { target.model = model.model; delete origins[prefix + "model"]; }
        target.model_reasoning_effort = model.effort;
        delete origins[prefix + "model_reasoning_effort"];
      }
      if (tier) { target.service_tier = tier.tier; delete origins[prefix + "service_tier"]; }
      if (profile != null) config.profiles = { ...config.profiles, [profile]: target };
      return { ...result, config, origins };
    } catch { throw Error(preferenceError); }
  }

  function normalize(value) {
    const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
    const id = (v) => typeof v === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(v);
    if (!object(value) || value.version !== 1 || value.default_provider !== "openai" ||
        Object.keys(value).some((k) => !["version", "default_provider", "providers", "model_providers"].includes(k)) ||
        !Array.isArray(value.providers) || value.providers.length < 1 || value.providers.length > 32 ||
        !object(value.model_providers)) throw Error(configError);
    const ids = new Set();
    const providers = value.providers.map((provider) => {
      if (!object(provider) || !id(provider.id) || ids.has(provider.id) ||
          Object.keys(provider).some((k) => !["id", "label", "description", "api", "web_search", "service_tiers", "reasoning_summary", "disabled_app_tools", "credential_source", "session_cache"].includes(k)) ||
          typeof provider.label !== "string" || !provider.label.trim() || provider.label.length > 100 ||
          (provider.service_tiers != null && (!Array.isArray(provider.service_tiers) || provider.service_tiers.length > 16 ||
            provider.service_tiers.some((tier) => !id(tier)) || new Set(provider.service_tiers).size !== provider.service_tiers.length)) ||
          (provider.web_search != null && provider.web_search !== "disabled") ||
          (provider.reasoning_summary != null && !["none", "auto", "concise", "detailed"].includes(provider.reasoning_summary)) ||
          (provider.description != null && (typeof provider.description !== "string" || provider.description.length > 500))) {
        throw Error(configError);
      }
      const disabledAppTools = Object.create(null);
      if (provider.disabled_app_tools != null) {
        if (!object(provider.disabled_app_tools) || Object.keys(provider.disabled_app_tools).length > 32) throw Error(configError);
        for (const [connector, tools] of Object.entries(provider.disabled_app_tools)) {
          if (!/^connector_[A-Za-z0-9_-]{1,100}$/.test(connector) || !Array.isArray(tools) ||
              tools.length < 1 || tools.length > 64 || new Set(tools).size !== tools.length ||
              tools.some(tool => typeof tool !== "string" || !/^[A-Za-z_][A-Za-z0-9_.:/-]{0,199}$/.test(tool))) throw Error(configError);
          disabledAppTools[connector] = [...tools];
        }
      }
      let api;
      if (provider.id === "openai") {
        if (provider.api != null || provider.web_search != null || provider.service_tiers != null || provider.reasoning_summary != null || provider.disabled_app_tools != null) throw Error(configError);
      } else {
        if (!object(provider.api) || Object.keys(provider.api).some((k) => !["base_url", "env_key"].includes(k)) ||
            typeof provider.api.base_url !== "string" || provider.api.base_url.length > 2048 ||
            typeof provider.api.env_key !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(provider.api.env_key)) throw Error(configError);
        const url = new URL(provider.api.base_url);
        if ((url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) ||
            url.username || url.password || url.search || url.hash) throw Error(configError);
        api = { name: provider.label, base_url: url.href, env_key: provider.api.env_key,
          wire_api: "responses", requires_openai_auth: false };
      }
      ids.add(provider.id);
      // Session caching is only offered to a provider whose endpoint was
      // verified to restore a stored response state. The linked-delta
      // transport sends only the new items, so an endpoint that accepts
      // previous_response_id without replaying the context would silently
      // truncate the conversation. The registry is injected by the installer;
      // without it the option stays closed.
      if (provider.session_cache !== undefined && (typeof provider.session_cache !== "boolean" ||
          !sessionCacheProviders || !Object.prototype.hasOwnProperty.call(sessionCacheProviders, provider.id) ||
          !sessionCacheProviders[provider.id].replaysStoredState ||
          api?.base_url.replace(/\/$/, "") !== sessionCacheProviders[provider.id].endpoint)) throw Error(configError);
      if (provider.credential_source !== undefined &&
          (provider.credential_source !== "muse-cli" || provider.id !== "meta" ||
           api?.env_key !== "MODEL_API_KEY" || !/^https:\/\/api\.meta\.ai\/v1\/?$/.test(api?.base_url))) throw Error(configError);
      return { id: provider.id, label: provider.label, description: provider.description ?? "", api, webSearch: provider.web_search,
        serviceTiers: provider.service_tiers ?? [], reasoningSummary: provider.reasoning_summary, disabledAppTools };
    });
    if (!ids.has("openai")) throw Error(configError);
    const mappings = Object.create(null);
    for (const [model, provider] of Object.entries(value.model_providers)) {
      if (!model || model.length > 200 || /\s/.test(model) || !ids.has(provider)) throw Error(configError);
      mappings[model] = provider;
    }
    return { providers, mappings };
  }

  async function load(client) {
    // Coalesce only concurrent reads. Every later task start rereads disk;
    // a removed or broken configuration must never reuse stale routing.
    if (pending) return pending;
    pending = (async () => {
      try {
        const { codexHome } = await rpc("codex-home", { params: { hostId: "local" } });
        if (typeof codexHome !== "string" || !codexHome.startsWith("/")) throw Error(configError);
        const path = codexHome.replace(/\/+$/, "") + "/desktop-model-providers.json";
        const file = await rpc("read-file", { params: { hostId: "local", path } }, client);
        if (file?.absent === true) return null;
        const { contents } = file;
        if (typeof contents !== "string" || contents.length > 65536) throw Error(configError);
        return normalize(JSON.parse(contents));
      } catch {
        // Desktop file errors can include file contents or private paths.
        throw Error(configError);
      }
    })();
    try { return await pending; } finally { pending = null; }
  }

  function withProvider(params, provider, definition) {
    // Use upstream Apps policy, rather than rewriting tool schemas or changing
    // the shared CLI configuration. An exclusion can only remove tool access.
    // The app-server reads `apps` as nested tables, so emit nested config
    // objects. A dotted key is ignored by the app-server and would silently
    // leave the excluded tool attached to the request.
    const appToolOverrides = {};
    const inheritedApps = params.config?.apps;
    if (Object.keys(definition.disabledAppTools).length) {
      const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
      const apps = { ...(isObject(inheritedApps) ? inheritedApps : {}) };
      for (const [connector, tools] of Object.entries(definition.disabledAppTools)) {
        const inherited = isObject(apps[connector]) ? apps[connector] : {};
        const inheritedTools = isObject(inherited.tools) ? inherited.tools : {};
        apps[connector] = { ...inherited, tools: { ...inheritedTools,
          ...Object.fromEntries(tools.map(tool => [tool, {
            ...(isObject(inheritedTools[tool]) ? inheritedTools[tool] : {}), enabled: false }])) } };
      }
      appToolOverrides.apps = apps;
    }
    return { ...params, modelProvider: provider,
      ...(definition.api ? { serviceTier: definition.serviceTiers.includes(params.serviceTier) ? params.serviceTier : null,
        config: { ...params.config,
        model_providers: { ...params.config?.model_providers, [provider]: definition.api },
        ...(definition.webSearch ? { web_search: definition.webSearch } : {}),
        ...(definition.reasoningSummary ? { model_reasoning_summary: definition.reasoningSummary } : {}),
        ...appToolOverrides,
      } } : {}) };
  }

  async function routeProvider(method, params, hostId, client) {
    if (hostId !== "local") return params;
    // Every task-creation method carries the same request fields.
    const creates = kind(method) === "create";
    if (method === "thread/list") {
      return params?.modelProviders == null ? { ...params, modelProviders: [] } : params;
    }
    if ((method === "thread/resume" || method === "thread/fork") && typeof params?.threadId === "string") {
      // Provider definitions are Desktop-only overrides, not shared CLI config.
      // Rehydrate them using the saved thread's provider. Reading metadata
      // does not resume or generate a turn.
      const thread = (await client.sendRequest("thread/read", {
        threadId: params.threadId, includeTurns: false,
      })).thread;
      const provider = thread.modelProvider;
      // Native resume inputs may contain the process's OpenAI default. The
      // saved task, not that default, owns provider identity after reopening.
      const restored = { ...params, modelProvider: provider, model: params.model ?? thread.model ?? null };
      if (provider === "openai") return restored;
      const config = await load(client);
      const definition = config?.providers.find((p) => p.id === provider);
      if (!definition?.api) throw Error("This task's provider is no longer configured. Restore its Desktop provider settings.");
      if (config.mappings[restored.model] !== provider) throw Error("This task's model is not mapped to its saved provider. Restore its Desktop model mapping.");
      // A cold resume carries the host's default config, including its OpenAI
      // effort. Restore the saved pair: an unsupported inherited effort leaves
      // the native picker without a matching slider selection. Explicit model
      // changes keep their own effort override.
      if (params.model == null && thread.reasoningEffort != null && validLevel(thread.reasoningEffort)) {
        restored.config = { ...restored.config, model_reasoning_effort: thread.reasoningEffort };
      }
      return withProvider(restored, provider, definition);
    }
    if (method === "turn/start" && typeof params?.threadId === "string") {
      const models = [params.model, params.collaborationMode?.settings?.model].filter((model) => typeof model === "string" && model.length > 0);
      if (!models.length && params.serviceTier == null && params.summary == null) return params;
      const thread = (await client.sendRequest("thread/read", { threadId: params.threadId, includeTurns: false })).thread;
      if (thread.modelProvider === "openai" && !models.length && params.serviceTier == null) return params;
      const config = await load(client);
      if (!config) {
        if (thread.modelProvider === "openai") return params;
        throw Error("This task's provider is no longer configured. Restore its Desktop provider settings.");
      }
      if (models.some((model) => (config.mappings[model] ?? "openai") !== thread.modelProvider)) {
        throw Error("Start a new task to use a model from another provider.");
      }
      let result = params;
      if (thread.modelProvider !== "openai") {
        const definition = config.providers.find((p) => p.id === thread.modelProvider);
        if (!definition?.api) throw Error("This task's provider is no longer configured. Restore its Desktop provider settings.");
        if (params.serviceTier != null && !definition.serviceTiers.includes(params.serviceTier)) result = { ...result, serviceTier: null };
        if (definition.reasoningSummary) result = { ...result, summary: definition.reasoningSummary };
      }
      return result;
    }
    if (creates && params != null && typeof params === "object" &&
        params.model == null && typeof params.config?.model === "string" && params.config.model) {
      // Some callers put the chosen model in the start config instead of the
      // top-level field. It must select the provider at thread creation too.
      params = { ...params, model: params.config.model };
    }
    if (creates && params != null && typeof params === "object" &&
        params.model == null && (params.modelProvider == null || params.modelProvider === "openai") && params.ephemeral !== true &&
        (params.threadSource == null || params.threadSource === "user") &&
        params.config?.model == null && typeof client?.sendRequest === "function" &&
        (storage ?? globalThis.localStorage)) {
      // A new Desktop chat can start without a model in the request even when
      // the picker or the effective Codex configuration selected one. Resolve
      // that model before the server fixes the thread's provider.
      const effective = await client.sendRequest("config/read", { cwd: params.cwd ?? null });
      const settings = effective?.config ?? {};
      const profile = settings.profile ?? null;
      const preferred = readPreference(profile, "model");
      const configured = (profile == null ? null : settings.profiles?.[profile]?.model) ?? settings.model;
      const model = preferred?.model ?? configured;
      if (typeof model === "string" && validModel(model)) {
        params = { ...params, model,
          ...(preferred?.model && preferred.effort !== null && !Object.hasOwn(params.config ?? {}, "model_reasoning_effort")
            ? { config: { ...params.config, model_reasoning_effort: preferred.effort } } : {}) };
      }
    }
    if (!creates || params == null || typeof params !== "object" ||
        (params.modelProvider != null && (params.modelProvider !== "openai" || params.model == null))) return params;
    const config = await load(client);
    if (!config) return params;
    const provider = config.mappings[params.model] ?? "openai";
    if (params.modelProvider === "openai" && provider === "openai") return params;
    // Catalog models use the selected provider's own capabilities. Fast mode
    // is not a model family and must not be assumed from a name such as Flash.
    const definition = config.providers.find((p) => p.id === provider);
    return withProvider(params, provider, definition);
  }

  async function route(method, params, hostId, client) {
    const routed = await routeProvider(method, params, hostId, client);
    const taskKind = kind(method);
    return appsControl && taskKind ? appsControl.route(taskKind, routed, hostId, client) : routed;
  }

  return { route, kind, routes, normalize, saveModelPreferences, saveServiceTierPreference, mergeConfigPreferences, reasoningParts, appsControl };
}

module.exports = { createDesktopProviderRuntime };
