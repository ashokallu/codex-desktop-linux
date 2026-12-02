import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Bounded file sizes preventing denial of service or unbounded memory consumption
const MAX_AUTH_BYTES = 64 * 1024;
const MAX_MODELS_BYTES = 256 * 1024;
const MAX_STORE_BYTES = 2 * 1024 * 1024;

// One exact policy for Pi credential projection, egress, discovery and writes.
// Catalog entries and route matches do not grant access.
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const provider = (id, label, prefix, authority, outputTokens, extra = {}) => ({ id, providerId: id, label,
  roleId: prefix + '-api-key-readonly-contributor', worktreeRoleId: prefix + '-worktree-contributor',
  socketName: 'pi-' + id + '.sock', authority, outputTokens,
  billingMode: 'flat-plan', billingSource: null, billingUrl: null, ...extra });
export const PI_API_KEY_PROVIDERS = freeze([
  provider('deepseek', 'DeepSeek', 'pi-104-deepseek', 'api.deepseek.com:443',
    393216, {
      worktreeRoleId: 'pi-deepseek-worktree-contributor',
      billingMode: 'live-balance', billingSource: 'deepseek-user-balance', billingUrl: 'https://api.deepseek.com/user/balance' }),
  provider('xiaomi-token-plan-sgp', 'Xiaomi Token Plan', 'pi-104-xiaomi', 'token-plan-sgp.xiaomimimo.com:443',
    131072, {
      worktreeRoleId: 'pi-xiaomi-token-plan-sgp-worktree-contributor', socketName: 'pi-xiaomi.sock' }),
  provider('kimi-coding', 'Kimi Coding', 'pi-140-kimi-coding', 'api.kimi.com:443',
    131072),
  provider('minimax', 'MiniMax', 'pi-140-minimax', 'api.minimax.io:443',
    524288),
  provider('qwen-token-plan', 'Qwen Token Plan', 'pi-140-qwen-token-plan', 'token-plan.ap-southeast-1.maas.aliyuncs.com:443',
    131072),
]);

export function isValidPiProviderId(id) {
  return typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id);
}

export function parseHttpsAuthority(baseUrl) {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;
  if (!parsed.hostname || parsed.hostname.includes(" ") || parsed.hostname.includes("\0")) return null;
  const port = parsed.port || "443";
  const numPort = Number(port);
  if (!Number.isInteger(numPort) || numPort < 1 || numPort > 65535) return null;
  return `${parsed.hostname}:${port}`;
}

function isPiModelId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 192 &&
    /^[A-Za-z0-9._~:/-]+$/.test(value) &&
    value.split("/").every(part => part && part !== "." && part !== "..");
}

export function sanitizeModelConfig(rawConfig, expectedAuthority) {
  if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) return null;
  const sanitized = {};
  if (typeof rawConfig.baseUrl === "string") {
    const auth = parseHttpsAuthority(rawConfig.baseUrl);
    if (!auth || auth !== expectedAuthority) return null;
    sanitized.baseUrl = rawConfig.baseUrl;
  }
  if (typeof rawConfig.api === "string" && /^[a-zA-Z0-9._-]{1,64}$/.test(rawConfig.api)) {
    sanitized.api = rawConfig.api;
  }
  if (Array.isArray(rawConfig.models)) {
    const safeModels = [];
    for (const m of rawConfig.models) {
      if (!m || typeof m !== "object" || Array.isArray(m)) continue;
      if (!isPiModelId(m.id)) continue;
      const safeM = { id: m.id };
      if (typeof m.name === "string" && m.name.length <= 128) safeM.name = m.name;
      if (Number.isInteger(m.contextWindow) && m.contextWindow > 0) safeM.contextWindow = m.contextWindow;
      if (Number.isInteger(m.maxTokens) && m.maxTokens > 0) safeM.maxTokens = m.maxTokens;
      if (typeof m.reasoning === "boolean") safeM.reasoning = m.reasoning;
      if (Array.isArray(m.input) && m.input.length <= 8 &&
          m.input.every(value => typeof value === "string" && /^[A-Za-z0-9._-]{1,32}$/.test(value)))
        safeM.input = [...m.input];
      if (typeof m.baseUrl === "string") {
        if (parseHttpsAuthority(m.baseUrl) !== expectedAuthority) continue;
        safeM.baseUrl = m.baseUrl;
      }
      safeModels.push(safeM);
    }
    if (safeModels.length > 0) sanitized.models = safeModels;
  }
  if (rawConfig.modelOverrides && typeof rawConfig.modelOverrides === "object" && !Array.isArray(rawConfig.modelOverrides)) {
    const safeOverrides = {};
    for (const [modelKey, override] of Object.entries(rawConfig.modelOverrides)) {
      if (!isPiModelId(modelKey) || !override || typeof override !== "object") continue;
      const safeO = {};
      if (Number.isInteger(override.maxTokens) && override.maxTokens > 0) safeO.maxTokens = override.maxTokens;
      if (Number.isInteger(override.contextWindow) && override.contextWindow > 0) safeO.contextWindow = override.contextWindow;
      if (Object.keys(safeO).length > 0)
        Object.defineProperty(safeOverrides, modelKey, { value: safeO, enumerable: true, configurable: true });
    }
    if (Object.keys(safeOverrides).length > 0) sanitized.modelOverrides = safeOverrides;
  }
  return Object.keys(sanitized).length > 0 ? sanitized : null;
}

export function createGenericPiProviderDescriptor(id, options = {}) {
  if (!isValidPiProviderId(id)) throw new TypeError(`Invalid Pi provider ID: ${id}`);
  const authority = options.authority ?? (options.baseUrl ? parseHttpsAuthority(options.baseUrl) : null);
  if (!authority || typeof authority !== "string" || !authority.includes(":")) {
    throw new TypeError(`Pi generic provider requires an HTTPS authority or valid baseUrl`);
  }
  const safeId = id.toLowerCase();
  const label = typeof options.label === "string" && options.label.trim()
    ? options.label.trim()
    : (id.charAt(0).toUpperCase() + id.slice(1));
  const outputTokens = Number.isInteger(options.outputTokens) && options.outputTokens > 0
    ? options.outputTokens
    : 131072;
  const prefix = options.prefix ?? `pi-generic-${safeId}`;
  const sanitizedConfig = options.modelConfig ? sanitizeModelConfig(options.modelConfig, authority) : null;
  const descriptor = freeze({
    id,
    providerId: id,
    label,
    roleId: `${prefix}-api-key-readonly-contributor`,
    worktreeRoleId: `${prefix}-worktree-contributor`,
    socketName: `pi-${safeId}.sock`,
    authority,
    outputTokens,
    billingMode: options.billingMode ?? "flat-plan",
    billingSource: options.billingSource ?? null,
    billingUrl: options.billingUrl ?? null,
    modelConfig: sanitizedConfig,
    generic: true,
  });
  if (options.home) {
    scopedGenericRegistry.set(`${options.home}\0${id}`, descriptor);
  } else {
    explicitRegistry.set(id, descriptor);
  }
  return descriptor;
}

const explicitRegistry = new Map();
const scopedGenericRegistry = new Map();

export function registerGenericPiProvider(descriptor, options = {}) {
  if (!descriptor || !isValidPiProviderId(descriptor.id)) throw new TypeError("Invalid generic provider descriptor");
  if (options.home) {
    scopedGenericRegistry.set(`${options.home}\0${descriptor.id}`, descriptor);
  } else {
    explicitRegistry.set(descriptor.id, descriptor);
  }
  return descriptor;
}

async function readSafeJson(file, maxBytes, { privateOnly = false } = {}) {
  if (typeof file !== "string" || !path.isAbsolute(file)) return null;
  try {
    const before = await lstat(file);
    if (!before.isFile() || before.isSymbolicLink() || before.size < 1 || before.size > maxBytes) return null;
    if (typeof process.getuid === "function" && before.uid !== process.getuid()) return null;
    const forbiddenMode = privateOnly ? 0o077 : 0o022;
    if ((before.mode & forbiddenMode) !== 0) return null;
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
          (typeof process.getuid === "function" && opened.uid !== before.uid) ||
          opened.mode !== before.mode || opened.size > maxBytes) {
        return null;
      }
      const buf = Buffer.alloc(maxBytes + 1);
      const { bytesRead } = await handle.read(buf, 0, maxBytes + 1, 0);
      if (bytesRead > maxBytes) return null;
      const raw = buf.toString("utf8", 0, bytesRead);
      return JSON.parse(raw);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function readSafeJsonSync(file, maxBytes, { privateOnly = false } = {}) {
  if (typeof file !== "string" || !path.isAbsolute(file)) return null;
  try {
    const before = lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.size < 1 || before.size > maxBytes) return null;
    if (typeof process.getuid === "function" && before.uid !== process.getuid()) return null;
    const forbiddenMode = privateOnly ? 0o077 : 0o022;
    if ((before.mode & forbiddenMode) !== 0) return null;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
          (typeof process.getuid === "function" && opened.uid !== before.uid) ||
          opened.mode !== before.mode || opened.size > maxBytes) {
        return null;
      }
      const buf = Buffer.alloc(maxBytes + 1);
      const bytesRead = readSync(fd, buf, 0, maxBytes + 1, 0);
      if (bytesRead > maxBytes) return null;
      const raw = buf.toString("utf8", 0, bytesRead);
      return JSON.parse(raw);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

const MAX_KEY_BYTES = 64 * 1024;

function storeProviderAuthority(storeData, providerId) {
  if (!storeData || typeof storeData !== "object" || Array.isArray(storeData)) return null;
  const entry = storeData[providerId];
  if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
      !Array.isArray(entry.models) || entry.models.length === 0 || entry.models.length > 512) return null;
  let authority = null;
  for (const model of entry.models) {
    if (!model || typeof model !== "object" || Array.isArray(model)) return null;
    if (model.provider !== undefined && model.provider !== providerId) return null;
    if (typeof model.baseUrl !== "string") continue;
    const parsed = parseHttpsAuthority(model.baseUrl);
    if (!parsed) return null;
    if (authority === null) authority = parsed;
    else if (parsed !== authority) return null;
  }
  return authority;
}

export function resolveApiKeyMaterial(rawKey, env = process.env) {
  if (typeof rawKey !== "string") return null;
  const trimmed = rawKey.trim();
  if (trimmed.length === 0 || trimmed.startsWith("!") || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return null; // Never execute command-backed keys, empty keys, or control characters
  }
  const envMatch = trimmed.match(/^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/);
  if (envMatch) {
    const varName = envMatch[1] || envMatch[2];
    const val = env?.[varName];
    if (typeof val !== "string" || val.length === 0 || Buffer.byteLength(val, "utf8") > MAX_KEY_BYTES ||
        val.startsWith("!") || /[\x00-\x1f\x7f]/.test(val)) {
      return null; // Missing, empty, overlong, or unsafe environment variable
    }
    return val;
  }
  if (trimmed.includes("$")) return null; // Unrecognized/malformed $ syntax
  if (Buffer.byteLength(trimmed, "utf8") > MAX_KEY_BYTES) return null; // Enforce 64 KiB limit on literals
  return trimmed;
}

function buildDiscoveredProviders(home, authData, modelsData, env = process.env, storeData = null) {
  const discovered = [];
  const knownProviders = new Map(PI_API_KEY_PROVIDERS.map(p => [p.id, p]));
  const configuredProviders = modelsData?.providers;

  // Potential providers come from auth.json and/or models.json
  const candidateIds = new Set([
    ...(authData && typeof authData === "object" && !Array.isArray(authData) ? Object.keys(authData) : []),
    ...(configuredProviders && typeof configuredProviders === "object" && !Array.isArray(configuredProviders) ? Object.keys(configuredProviders) : []),
  ]);

  for (const providerId of candidateIds) {
    if (!isValidPiProviderId(providerId)) continue;
    const cred = authData?.[providerId];
    const providerConfig = configuredProviders?.[providerId];

    // Check credentials: must be valid literal/env api_key in auth.json, or valid literal/env apiKey in models.json
    let hasValidCred = false;
    if (cred && typeof cred === "object" && !Array.isArray(cred)) {
      if (cred.type === "api_key" && typeof cred.key === "string") {
        const resolved = resolveApiKeyMaterial(cred.key, env);
        if (resolved) hasValidCred = true;
      }
    } else if (providerConfig && typeof providerConfig.apiKey === "string") {
      const resolved = resolveApiKeyMaterial(providerConfig.apiKey, env);
      if (resolved) hasValidCred = true;
    }
    if (!hasValidCred) continue;

    const staticProvider = knownProviders.get(providerId);

    // If static provider: check for endpoint override in models.json
    if (staticProvider) {
      const configuredBaseUrl = providerConfig?.baseUrl;
      if (providerConfig) {
        const overrideAuthority = configuredBaseUrl !== undefined ? parseHttpsAuthority(configuredBaseUrl) : staticProvider.authority;
        if (!overrideAuthority) continue; // Insecure / invalid override fails closed
        const modelConfig = sanitizeModelConfig(providerConfig, overrideAuthority);
        const overridden = freeze({
          ...staticProvider,
          authority: overrideAuthority,
          modelConfig,
        });
        discovered.push(overridden);
        scopedGenericRegistry.set(`${home}\0${providerId}`, overridden);
      } else {
        discovered.push(staticProvider);
      }
      continue;
    }

    // Generic provider: HTTPS baseUrl in models.json when present; otherwise
    // fall back to the authority Pi cached in models-store.json for a
    // built-in provider that needs no models.json override.
    let authority = null;
    let baseUrl = null;
    if (providerConfig?.baseUrl !== undefined) {
      baseUrl = providerConfig.baseUrl;
      authority = parseHttpsAuthority(baseUrl);
      if (!authority) continue;
    } else {
      authority = storeProviderAuthority(storeData, providerId);
      if (!authority) continue;
      // No models.json baseUrl: use the store authority without a baseUrl.
      baseUrl = null;
    }

    const descriptor = createGenericPiProviderDescriptor(providerId, {
      home,
      ...(baseUrl !== null ? { baseUrl } : { authority }),
      authority,
      modelConfig: providerConfig,
    });
    discovered.push(descriptor);
  }

  return freeze(discovered);
}

export async function discoverInstalledPiProviders(homeOrOptions = os.homedir(), options = {}) {
  const home = typeof homeOrOptions === "string" ? homeOrOptions : (homeOrOptions?.home ?? os.homedir());
  const env = (typeof homeOrOptions === "object" && homeOrOptions !== null && homeOrOptions.env) ? homeOrOptions.env : (options?.env ?? process.env);
  if (typeof home !== "string" || !path.isAbsolute(home)) return [];
  const agentDir = path.join(home, ".pi/agent");
  const authFile = path.join(agentDir, "auth.json");
  const modelsFile = path.join(agentDir, "models.json");
  const storeFile = path.join(agentDir, "models-store.json");

  const authData = await readSafeJson(authFile, MAX_AUTH_BYTES, { privateOnly: true });
  const modelsData = await readSafeJson(modelsFile, MAX_MODELS_BYTES, { privateOnly: false });
  const storeData = await readSafeJson(storeFile, MAX_STORE_BYTES, { privateOnly: false });

  return buildDiscoveredProviders(home, authData, modelsData, env, storeData);
}

export function discoverInstalledPiProvidersSync(homeOrOptions = os.homedir(), options = {}) {
  const home = typeof homeOrOptions === "string" ? homeOrOptions : (homeOrOptions?.home ?? os.homedir());
  const env = (typeof homeOrOptions === "object" && homeOrOptions !== null && homeOrOptions.env) ? homeOrOptions.env : (options?.env ?? process.env);
  if (typeof home !== "string" || !path.isAbsolute(home)) return [];
  const agentDir = path.join(home, ".pi/agent");
  const authFile = path.join(agentDir, "auth.json");
  const modelsFile = path.join(agentDir, "models.json");
  const storeFile = path.join(agentDir, "models-store.json");

  const authData = readSafeJsonSync(authFile, MAX_AUTH_BYTES, { privateOnly: true });
  const modelsData = readSafeJsonSync(modelsFile, MAX_MODELS_BYTES, { privateOnly: false });
  const storeData = readSafeJsonSync(storeFile, MAX_STORE_BYTES, { privateOnly: false });

  return buildDiscoveredProviders(home, authData, modelsData, env, storeData);
}

export function resolvePiProvider(id, options = {}) {
  if (!isValidPiProviderId(id)) return null;
  if (options.role && options.role.id === id) return options.role;

  const home = options.home ?? os.homedir();
  const scopedKey = typeof home === "string" && path.isAbsolute(home) ? `${home}\0${id}` : null;

  // Explicit authority / baseUrl override passed directly in options
  if (options.authority || options.baseUrl) {
    const desc = createGenericPiProviderDescriptor(id, { ...options, home });
    return desc;
  }

  // If explicitly registered in explicitRegistry (e.g. for standalone tests without home)
  if (!options.home && explicitRegistry.has(id)) {
    return explicitRegistry.get(id);
  }

  // Reconcile with home's active configuration if home is specified
  if (scopedKey) {
    try {
      const discovered = discoverInstalledPiProvidersSync(home, options);
      const found = discovered.find(p => p.id === id);
      if (found) return found;
      // If not found in discovered, and it was a scoped generic provider, it's removed!
      scopedGenericRegistry.delete(scopedKey);
    } catch {}
  }

  // If it's a known static provider without an override in this home
  const staticProvider = PI_API_KEY_PROVIDERS.find(p => p.id === id);
  if (staticProvider) return staticProvider;

  // Fallback to explicitRegistry if present
  if (explicitRegistry.has(id)) {
    return explicitRegistry.get(id);
  }

  return null;
}

export const piApiKeyProvider = (id, options = {}) => resolvePiProvider(id, options);

export const piReadProbeOutputTokens = providerId => ['kimi-coding', 'minimax', 'qwen-token-plan'].includes(providerId) ? 4096 : 128;
