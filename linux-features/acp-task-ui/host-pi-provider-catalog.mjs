// Informational Pi ACP provider catalog. Discovery is not route admission:
// only independently admitted provider runtimes can dispatch.

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { PI_API_KEY_PROVIDERS, discoverInstalledPiProvidersSync, resolvePiProvider } from "./host-pi-api-key-providers.mjs";
const execFileAsync = promisify(execFile);
// One-day informational lease, matching the admitted Pi routes. A snapshot
// never grants callability; only an independently admitted route dispatches.
const CATALOG_TTL_MS = 24 * 60 * 60_000;
const AUTH_SOURCE = "pi-auth-check-no-refresh";
const STORED_AUTH_TIMEOUT_MS = 5_000;
// A stored-auth check or a confined probe that outlives this window is reported
// as pending. It keeps running, and later callers join it rather than launching
// another check or probe for the same provider.
const DEFAULT_DISCOVERY_DEADLINE_MS = 20_000;
const PENDING_AUTH_REASON = "Pi stored auth check timed out; retry to check again";
const PENDING_DISCOVERY_REASON = "Pi provider model discovery is pending (timed out); it is still running";
const AUTH_FAILED_REASON = "Pi stored credential is not ready for this provider";
const AUTH_UNAVAILABLE_REASON = "Pi stored auth status is unavailable for this provider";
const AUTH_UNCONFIGURED_REASON = "Pi has no configured credential for this provider";
const MAX_INVENTORY_BYTES = 1024 * 1024;
const MAX_LIST_MODELS_BYTES = 2 * 1024 * 1024;
const MAX_LIST_MODELS_LINES = 8192;
const DEFAULT_INVENTORY_TIMEOUT_MS = 5_000;
const INVENTORY_TTL_MS = 5 * 60_000;
const UNKNOWN_INVENTORY_REASON = "Pi provider inventory is unreadable; provider availability is unknown";
const UNSUPPORTED_PROVIDER_REASON = "Configured in Pi, but this ACP dispatch has no supported route for this provider";
const TIMED_OUT = Symbol("pi-catalog-timed-out");
const PROVIDERS = Object.freeze([
  Object.freeze({ id: "xai", label: "xAI", authType: "oauth", authority: "api.x.ai:443",
    reason: "Catalog only; availability requires the independently admitted xAI route." }),
  Object.freeze({ id: "meta", label: "Meta", authType: "oauth", authority: "api.meta.ai:443",
    reason: "Catalog only; availability requires the independently admitted Meta route." }),
  ...PI_API_KEY_PROVIDERS.map(provider => Object.freeze({ id: provider.id, label: provider.label,
    authType: "api_key", authority: provider.authority, reason: "Availability requires its independently admitted confined Pi route." })),
]);
// OpenRouter is hidden by owner policy (unused): it has no catalog entry, no
// registry route, and no refresh. Its admission records stay dormant on disk
// for re-enablement without re-qualification.
const MAX_CATALOG_EFFORTS = 32;

const DISPATCH_PROVIDERS = new Map(PROVIDERS.map((provider) => [provider.id, provider]));
const DISPATCH_ORDER = Object.freeze(PROVIDERS.map((provider) => provider.id));
const GENERIC_PROVIDER_REASON = "Availability requires its independently admitted confined Pi route.";
const inventorySnapshots = new Map();
const inventoryInFlight = new Map();

function providerById(id) { return DISPATCH_PROVIDERS.get(id) ?? null; }

function dispatchProviderFor(id, home = null, env = process.env) {
  const known = DISPATCH_PROVIDERS.get(id);
  if (known) return known;
  if (!isValidDispatchId(id) || typeof home !== "string" || !path.isAbsolute(home)) return null;
  try {
    const resolved = resolvePiProvider(id, { home, env });
    if (!resolved || resolved.id !== id || typeof resolved.authority !== "string") return null;
    return Object.freeze({ id, label: resolved.label, authType: "api_key",
      authority: resolved.authority, reason: GENERIC_PROVIDER_REASON });
  } catch {
    return null;
  }
}

function isValidDispatchId(value) {
  return typeof value === "string" && /^[A-Za-z0-9._~-]{1,64}$/u.test(value);
}

function genericProvidersById(home, env = process.env) {
  const map = new Map();
  if (typeof home !== "string" || !path.isAbsolute(home)) return map;
  try {
    for (const provider of discoverInstalledPiProvidersSync(home, { env })) {
      if (!DISPATCH_PROVIDERS.has(provider.id)) map.set(provider.id, provider);
    }
  } catch { /* discovery must not break the picker */ }
  return map;
}

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function providerId(value) {
  return typeof value === "string" && /^[A-Za-z0-9._~-]{1,64}$/u.test(value) ? value : null;
}

function providerLabel(value, fallback) {
  for (const candidate of [value?.name, value?.label, value?.title]) {
    if (typeof candidate === "string" && candidate.trim() && candidate.length <= 128)
      return candidate.trim();
  }
  return fallback;
}

// Bounded, no-follow reads. Only provider identity and labels leave this
// helper; credential and model configuration values are never returned.
function readBoundedJson(file, maxBytes = MAX_INVENTORY_BYTES) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size < 0 || info.size > maxBytes)
      return { ok: false };
    if (info.size === 0) return { ok: true, value: {} };
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const count = readSync(fd, bytes, offset, info.size - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== info.size) return { ok: false };
    return { ok: true, value: JSON.parse(bytes.toString("utf8")) };
  } catch (error) {
    return error?.code === "ENOENT" ? { ok: true, value: null } : { ok: false };
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
  }
}

function providerRecords(value, source) {
  if (value === undefined) return new Map();
  if (!plainObject(value)) return null;
  const records = new Map();
  for (const [id, record] of Object.entries(value)) {
    const safeId = providerId(id);
    if (safeId === null || !plainObject(record)) continue;
    // Pi can retain model metadata after a provider is removed. An override
    // alone does not configure a route; auth and Pi's own discovery still apply.
    if (source === "models" && Object.hasOwn(record, "modelOverrides") &&
        Object.keys(record).every(key => ["modelOverrides", "name", "label", "title"].includes(key))) continue;
    records.set(safeId, { id: safeId, label: providerLabel(record, safeId), source });
  }
  return records;
}

function fileSignature(file) {
  try {
    const info = lstatSync(file);
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  } catch (error) { return error?.code === "ENOENT" ? "missing" : "unreadable"; }
}

// auth.json and models.json are configuration. models-store.json is only a
// refresh cache, so a provider removed from both configuration files stays
// removed even if its old advertised models are still cached on disk.
export function readPiProviderFileInventory({ home = os.homedir() } = {}) {
  if (typeof home !== "string" || !path.isAbsolute(home))
    return { ok: false, reason: UNKNOWN_INVENTORY_REASON, providers: new Map(), signature: "unreadable" };
  const agentDir = path.join(home, ".pi/agent");
  const authFile = path.join(agentDir, "auth.json");
  const modelFile = path.join(agentDir, "models.json");
  const statSignature = `${fileSignature(authFile)}|${fileSignature(modelFile)}`;
  const auth = readBoundedJson(authFile);
  const models = readBoundedJson(modelFile);
  let authProviders = new Map();
  let modelProviders = new Map();
  let issue = false;
  if (!auth.ok) issue = true;
  else if (auth.value !== null) {
    authProviders = providerRecords(auth.value, "auth");
    if (authProviders === null) { authProviders = new Map(); issue = true; }
  }
  if (!models.ok) issue = true;
  else if (models.value !== null) {
    if (!plainObject(models.value)) issue = true;
    else {
      modelProviders = providerRecords(models.value?.providers, "models");
      if (modelProviders === null) { modelProviders = new Map(); issue = true; }
    }
  }
  const providers = new Map(modelProviders);
  for (const provider of authProviders.values())
    if (!providers.has(provider.id)) providers.set(provider.id, provider);
  const signature = `${statSignature}|${JSON.stringify([...providers.keys()].sort())}`;
  return { ok: !issue, reason: issue ? UNKNOWN_INVENTORY_REASON : null, providers, signature };
}

// `pi --list-models` is Pi's own available-provider discovery. It includes
// providers authenticated from the environment as well as models.json
// providers without needing any Desktop-owned provider or env-var table.
export function parsePiListModelsOutput(stdout) {
  if (typeof stdout !== "string" || stdout.length > MAX_LIST_MODELS_BYTES) return null;
  const lines = stdout.split(/\r?\n/u);
  if (lines.length > MAX_LIST_MODELS_LINES) return null;
  const providers = new Map();
  let header = false;
  let noModels = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!header && /^provider\s+model\b/u.test(trimmed)) { header = true; continue; }
    if (/^No models(?:\s|$)/u.test(trimmed)) { noModels = true; continue; }
    const columns = trimmed.split(/\s{2,}/u);
    if (columns.length < 6) continue;
    const [id, model, context, maxOut, thinking, images] = columns;
    const safeId = providerId(id);
    if (safeId === null || !model || model.length > 256 || /[\x00-\x1f\x7f]/u.test(model) ||
        !/^[0-9]+(?:\.[0-9]+)?[KMG]?$/u.test(context) ||
        !/^[0-9]+(?:\.[0-9]+)?[KMG]?$/u.test(maxOut) ||
        !/^(?:yes|no)$/u.test(thinking) || !/^(?:yes|no)$/u.test(images)) continue;
    if (!providers.has(safeId))
      providers.set(safeId, { id: safeId, label: safeId, models: [], source: "pi-list-models" });
    const provider = providers.get(safeId);
    if (!provider.models.includes(model)) provider.models.push(model);
  }
  return header || noModels ? [...providers.values()] : null;
}

function mergeProviderInventory(fileInventory, availableProviders) {
  const providers = new Map();
  for (const provider of fileInventory.providers.values())
    providers.set(provider.id, { ...provider, models: [], available: false });
  for (const provider of availableProviders) {
    const existing = providers.get(provider.id);
    providers.set(provider.id, { ...(existing ?? provider), ...provider,
      label: existing?.label && existing.label !== existing.id ? existing.label : provider.label,
      available: true });
  }
  return providers;
}

function dynamicInventoryFor(home, fileInventory, inventory) {
  if (inventory) return inventory;
  const cached = inventorySnapshots.get(home);
  if (!cached || cached.fileSignature !== fileInventory.signature ||
      Date.now() - cached.observedAt > INVENTORY_TTL_MS) return null;
  return cached.inventory;
}

export function clearPiProviderInventory() { inventorySnapshots.clear(); }

// Async caller integration point. The host can refresh this after a Pi login
// without blocking the first readiness paint; a successful snapshot is cached
// with the exact auth.json/models.json signatures it was observed against.
export async function discoverPiProviderInventory({ cliPath, home = os.homedir(),
  env = process.env, timeoutMs = DEFAULT_INVENTORY_TIMEOUT_MS, force = false,
  execFileImpl = execFileAsync } = {}) {
  if (typeof cliPath !== "string" || !path.isAbsolute(cliPath) ||
      typeof home !== "string" || !path.isAbsolute(home) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || typeof execFileImpl !== "function")
    return { ok: false, reason: "Pi provider discovery requires an absolute Pi CLI and home", state: "unavailable" };
  const key = `${home}\0${cliPath}`;
  if (inventoryInFlight.has(key)) return inventoryInFlight.get(key);
  const work = (async () => {
    const fileInventory = readPiProviderFileInventory({ home });
    const cached = inventorySnapshots.get(home);
    if (force !== true && cached?.cliPath === cliPath && cached.fileSignature === fileInventory.signature &&
        Date.now() >= cached.observedAt && Date.now() - cached.observedAt <= INVENTORY_TTL_MS)
      return cached.inventory;
    let stdout;
    try {
      ({ stdout } = await execFileImpl(cliPath,
        ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files",
          "--no-mcp", "--list-models"], {
          timeout: timeoutMs, maxBuffer: MAX_LIST_MODELS_BYTES,
          env: { ...(plainObject(env) ? env : process.env), HOME: home,
            PI_CODING_AGENT_DIR: path.join(home, ".pi/agent"),
            PATH: (plainObject(env) ? env : process.env).PATH ?? "/usr/bin:/bin",
            NO_COLOR: "1", PI_OFFLINE: "1", PI_TELEMETRY: "0" },
        }));
    } catch (error) {
      const timedOut = error?.killed === true && error?.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      if (timedOut) return { ok: false, reason: "Pi provider discovery timed out", state: "pending" };
      if (typeof error?.stdout !== "string" || error.stdout.length > MAX_LIST_MODELS_BYTES)
        return { ok: false, reason: "Pi provider discovery failed", state: "unavailable" };
      stdout = error.stdout;
    }
    const availableProviders = parsePiListModelsOutput(stdout);
    if (availableProviders === null)
      return { ok: false, reason: "Pi provider discovery output is invalid", state: "unavailable" };
    const providers = mergeProviderInventory(fileInventory, availableProviders);
    const inventory = { ok: true, source: "pi-list-models", observedAt: new Date().toISOString(),
      providers: [...providers.values()], inventoryIssue: fileInventory.ok ? null : fileInventory.reason };
    inventorySnapshots.set(home, { inventory, fileSignature: fileInventory.signature,
      observedAt: Date.now(), cliPath });
    return inventory;
  })().finally(() => { inventoryInFlight.delete(key); });
  inventoryInFlight.set(key, work);
  return work;
}

function optionFor(id, provider, overrideReason = null, genericMap = new Map()) {
  const known = DISPATCH_PROVIDERS.get(id) ?? genericMap.get(id);
  if (known) {
    const label = known.label ?? providerLabel(provider, id);
    const reason = known.reason ?? GENERIC_PROVIDER_REASON;
    return { id, label, eligible: false,
      reason: overrideReason ?? reason };
  }
  const count = Array.isArray(provider?.models) ? provider.models.length : 0;
  const advertised = count > 0 ? ` Pi advertises ${count} model${count === 1 ? "" : "s"}.` : "";
  return { id, label: providerLabel(provider, id), eligible: false,
    reason: `${UNSUPPORTED_PROVIDER_REASON}.${advertised}` };
}

function providerOptionsFrom(providers, overrideReasons = new Map(), genericMap = new Map()) {
  const known = DISPATCH_ORDER.filter((id) => providers.has(id) && DISPATCH_PROVIDERS.has(id))
    .map((id) => optionFor(id, providers.get(id), overrideReasons.get(id) ?? null, genericMap));
  const genericKnown = [...providers.keys()].filter((id) => !DISPATCH_PROVIDERS.has(id) && genericMap.has(id)).sort()
    .map((id) => optionFor(id, providers.get(id), overrideReasons.get(id) ?? null, genericMap));
  const unknown = [...providers.keys()].filter((id) => !DISPATCH_PROVIDERS.has(id) && !genericMap.has(id)).sort()
    .map((id) => optionFor(id, providers.get(id), overrideReasons.get(id) ?? null, genericMap));
  return [...known, ...genericKnown, ...unknown];
}

// Dynamic inventory is never reduced to a fixed supported-provider list:
// unknown configured providers stay visible with an explicit non-callable
// reason. An explicit provider list is useful only to a caller that already
// owns an inventory. Otherwise Pi's local configuration is read, and a fresh
// async `discoverPiProviderInventory` snapshot supplies environment/custom
// providers that are not in the configuration files.
export function piProviderOptions({ home = os.homedir(), env = process.env,
  configuredProviderIds, inventory = null } = {}) {
  if (configuredProviderIds !== undefined) {
    const providers = new Map();
    for (const id of new Set(configuredProviderIds)) {
      const safeId = providerId(id);
      if (safeId !== null) providers.set(safeId, { id: safeId, label: safeId, models: [] });
    }
    const genericMap = genericProvidersById(home, env);
    return providerOptionsFrom(providers, new Map(), genericMap);
  }
  const fileInventory = readPiProviderFileInventory({ home });
  const dynamic = dynamicInventoryFor(home, fileInventory, inventory);
  const providers = new Map();
  const overrideReasons = new Map();
  for (const provider of fileInventory.providers.values())
    providers.set(provider.id, { ...provider, models: [], available: false });
  if (dynamic?.ok) {
    for (const provider of dynamic.providers) {
      const existing = providers.get(provider.id);
      providers.set(provider.id, { ...(existing ?? provider), ...provider,
        label: existing?.label && existing.label !== existing.id ? existing.label : provider.label });
    }
  }
  if (!fileInventory.ok) {
    const issue = dynamic?.inventoryIssue ?? UNKNOWN_INVENTORY_REASON;
    for (const id of DISPATCH_ORDER) {
      if (!providers.has(id)) {
        providers.set(id, { id, label: DISPATCH_PROVIDERS.get(id).label, models: [] });
        overrideReasons.set(id, issue);
      }
    }
  }
  const genericMap = genericProvidersById(home, env);
  return providerOptionsFrom(providers, overrideReasons, genericMap);
}

export function readPiConfiguredProviderIds({ home = os.homedir(), env = process.env } = {}) {
  const fileInventory = readPiProviderFileInventory({ home });
  const dynamic = dynamicInventoryFor(home, fileInventory, null);
  if (!fileInventory.ok && !dynamic?.ok && fileInventory.providers.size === 0) return null;
  const ids = new Set(fileInventory.providers.keys());
  if (dynamic?.ok) for (const provider of dynamic.providers) ids.add(provider.id);
  const order = new Map([...DISPATCH_ORDER, ...[...ids].filter((id) => !DISPATCH_PROVIDERS.has(id)).sort()]
    .map((id, index) => [id, index]));
  return Object.freeze([...ids].sort((a, b) => order.get(a) - order.get(b)));
}

function fresh(observedAt) {
  const age = Date.now() - Date.parse(observedAt);
  return Number.isFinite(age) && age >= -5_000 && age <= CATALOG_TTL_MS;
}

// Local copy of the readiness deadline, so the catalog module stays independent
// of the route runtime. A held operation answers pending for its own caller only.
async function settleWithin(deadlineMs, work) {
  let timer = null;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), deadlineMs); });
  try {
    return await Promise.race([
      Promise.resolve().then(work).then((value) => ({ value }), (error) => ({ error })),
      deadline,
    ]);
  } finally { clearTimeout(timer); }
}

// Pi's --no-refresh check reads stored auth status without refreshing OAuth or
// emitting credential material. Never add --credentials here. Outcomes: ready;
// auth-failed (Pi reported a stored credential that is not ready); unconfigured
// (Pi reported no stored credential for a provider removed from local setup);
// pending (the check outlived its timeout); unavailable (anything else).
function storedAuthResult(provider, stdout) {
  const unavailable = { providerId: provider.id, ready: false, authType: null,
    source: AUTH_SOURCE, state: "unavailable" };
  let status;
  try { status = JSON.parse(stdout); }
  catch { return unavailable; }
  // Copy only fixed, non-secret fields. Unexpected output fails closed.
  if (status === null || typeof status !== "object" || Array.isArray(status) ||
      status.provider !== provider.id || typeof status.status !== "string") return unavailable;
  const keys = Object.keys(status).sort().join(",");
  if (keys === "authType,provider,status" && status.authType === provider.authType) {
    if (status.status === "ready") {
      return { providerId: provider.id, ready: true, authType: provider.authType,
        source: AUTH_SOURCE, state: "ready" };
    }
    // Older Pi versions could report a shaped non-ready status without a
    // reason. It is an observed credential refusal, never an absent provider.
    return { providerId: provider.id, ready: false, authType: null,
      source: AUTH_SOURCE, state: "auth-failed" };
  }
  // Current Pi reports an unconfigured provider as not_ready plus a fixed
  // reason and no authType. Only the reason code is classified; its text is
  // never copied into the result.
  if (keys === "provider,reason,status" && status.status === "not_ready" &&
      status.reason === "credentials_not_configured")
    return { providerId: provider.id, ready: false, authType: null,
      source: AUTH_SOURCE, state: "unconfigured" };
  return unavailable;
}

export function createPiStoredAuthChecker({ cliPath, home, env = process.env,
  timeoutMs = STORED_AUTH_TIMEOUT_MS } = {}) {
  if (typeof cliPath !== "string" || !path.isAbsolute(cliPath) ||
      typeof home !== "string" || !path.isAbsolute(home) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new TypeError("Pi stored-auth check requires absolute CLI and home paths");
  }
  return async ({ providerId } = {}) => {
    const provider = dispatchProviderFor(providerId, home, env);
    if (!provider) return { providerId, ready: false, authType: null, source: AUTH_SOURCE, state: "unavailable" };
    let stdout;
    try {
      const childEnv = plainObject(env) ? env : process.env;
      ({ stdout } = await execFileAsync(cliPath,
        ["auth", "check", "--provider", provider.id, "--json", "--no-refresh"], {
          timeout: timeoutMs, maxBuffer: 1_024,
          env: { ...childEnv, HOME: home,
            PI_CODING_AGENT_DIR: path.join(home, ".pi/agent"),
            PATH: childEnv.PATH ?? "/usr/bin:/bin",
            NO_COLOR: "1", PI_OFFLINE: "1", PI_TELEMETRY: "0" },
        }));
    } catch (error) {
      // Pi exits 1 for not_ready and 2 for invalid while still printing the exact
      // JSON result. Only a killed child is a timed-out check; a completed check
      // is read from stdout even when its exit status is nonzero.
      const timedOut = error?.killed === true && error?.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      if (!timedOut && error?.killed !== true && error?.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" &&
          typeof error?.stdout === "string") return storedAuthResult(provider, error.stdout);
      return { providerId, ready: false, authType: null, source: AUTH_SOURCE,
        state: timedOut ? "pending" : "unavailable" };
    }
    return storedAuthResult(provider, stdout);
  };
}

function boundedModelOptions(value, providerId) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 512) return null;
  const models = new Set();
  const result = [];
  for (const model of value) {
    if (typeof model?.id !== "string" || !model.id.startsWith(`${providerId}/`) ||
        model.id.length <= providerId.length + 1 ||
        model.id.length > 256 || !/^[A-Za-z0-9._~:/-]+$/.test(model.id) ||
        model.id.split("/").some((part) => !part || part === "." || part === "..") ||
        models.has(model.id) || typeof model.label !== "string" ||
        !model.label.trim() || model.label.length > 256 ||
        !Array.isArray(model.effortOptions) || model.effortOptions.length === 0 ||
        model.effortOptions.length > MAX_CATALOG_EFFORTS) return null;
    const efforts = new Set();
    const effortOptions = [];
    for (const effort of model.effortOptions) {
      if (typeof effort?.id !== "string" || !/^[\x21-\x7e]{1,64}$/.test(effort.id) || efforts.has(effort.id) ||
          typeof effort.label !== "string" || !effort.label.trim() || effort.label.length > 256)
        return null;
      efforts.add(effort.id);
      effortOptions.push({ id: effort.id, label: effort.label });
    }
    models.add(model.id);
    result.push({ id: model.id, label: model.label, effortOptions });
  }
  return result.length ? result : null;
}

export function createPiProviderCatalog({ checkStoredAuth, probeProviderModelOptions,
  readinessDeadlineMs = DEFAULT_DISCOVERY_DEADLINE_MS, configuredProviderIds, home, env = process.env } = {}) {
  if (typeof checkStoredAuth !== "function" || typeof probeProviderModelOptions !== "function" ||
      !Number.isSafeInteger(readinessDeadlineMs) || readinessDeadlineMs < 1)
    throw new TypeError("Pi catalog requires stored-auth and confined ACP probe functions");
  const snapshots = new Map();
  // One stored-auth check and one confined probe per provider at a time.
  const inFlight = new Map();
  // A provider Pi reports as unconfigured is not an unavailable route; hide it
  // from the informational picker until a later check reports a credential.
  const unconfigured = new Set();

  function providerOptions() {
    return piProviderOptions({ configuredProviderIds, ...(home !== undefined ? { home, env } : {}) })
      .filter((provider) => !unconfigured.has(provider.id));
  }

  function catalogProviderFor(providerId) {
    return dispatchProviderFor(providerId, home, env);
  }

  function providerCatalog(providerId) {
    const snapshot = snapshots.get(providerId);
    if (!snapshot || !fresh(snapshot.modelDiscovery.observedAt)) {
      snapshots.delete(providerId);
      return null;
    }
    return structuredClone(snapshot);
  }

  // Runs one provider's checks to completion and never throws.
  async function refreshProvider(provider) {
    const providerId = provider.id;
    let auth;
    try { auth = await checkStoredAuth({ providerId }); }
    catch { return { refreshed: false, reason: "Pi stored auth status check failed", state: "unavailable" }; }
    if (auth?.state === "pending") return { refreshed: false, reason: PENDING_AUTH_REASON, state: "pending" };
    if (auth?.state === "unconfigured") {
      unconfigured.add(providerId);
      snapshots.delete(providerId);
      return { refreshed: false, reason: AUTH_UNCONFIGURED_REASON, state: "unconfigured" };
    }
    unconfigured.delete(providerId);
    if (auth?.state === "auth-failed") return { refreshed: false, reason: AUTH_FAILED_REASON, state: "auth-failed" };
    if (auth?.providerId !== providerId || auth?.ready !== true ||
        auth?.authType !== provider.authType ||
        auth?.source !== AUTH_SOURCE)
      return { refreshed: false, reason: AUTH_UNAVAILABLE_REASON, state: "unavailable" };
    let observed;
    try { observed = await probeProviderModelOptions({ providerId }); }
    catch { return { refreshed: false, reason: "Pi confined ACP provider probe failed", state: "unavailable" }; }
    const modelOptions = boundedModelOptions(observed?.modelOptions, providerId);
    if (observed?.providerId !== providerId || !modelOptions ||
        observed?.modelDiscovery?.source !== "acp-session-config" ||
        !fresh(observed.modelDiscovery.observedAt) ||
        observed?.runtimeIdentityVerified !== true ||
        observed?.confinementVerified !== true ||
        observed?.acpConfigEchoVerified !== true ||
        observed?.cleanupComplete !== true ||
        observed?.providerEgress?.connectAuthority !== provider.authority ||
        observed?.providerEgress?.acceptedConnections !== 0 ||
        observed?.providerEgress?.rejectedAuthorities !== 0 ||
        observed?.providerEgress?.closed !== true ||
        observed?.providerEgress?.socketRemoved !== true ||
        observed?.promptCount !== 0) {
      return { refreshed: false, reason: "Pi ACP did not return a fresh, provider-free confined catalog", state: "unavailable" };
    }
    const snapshot = { providerId, eligible: false, reason: provider.reason, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: observed.modelDiscovery.observedAt },
      catalogRevision: createHash("sha256").update(JSON.stringify({ providerId, modelOptions })).digest("hex") };
    snapshots.set(providerId, snapshot);
    return { refreshed: true, ...structuredClone(snapshot) };
  }

  async function discoverProviderModelOptions({ providerId } = {}) {
    const provider = catalogProviderFor(providerId);
    if (!provider) return { refreshed: false, state: "unsupported",
      reason: `${UNSUPPORTED_PROVIDER_REASON}; its models are not dispatchable here` };
    // A failed refresh invalidates nothing by itself: the previous snapshot keeps
    // serving (still lease-gated at read time) until a fresh probe succeeds. It
    // never grants callability either way.
    if (!inFlight.has(providerId)) {
      const work = refreshProvider(provider).finally(() => { inFlight.delete(providerId); });
      inFlight.set(providerId, work);
    }
    const current = inFlight.get(providerId);
    const outcome = await settleWithin(readinessDeadlineMs, () => current);
    if (outcome === TIMED_OUT) return { refreshed: false, reason: PENDING_DISCOVERY_REASON, state: "pending" };
    return "error" in outcome
      ? { refreshed: false, reason: "Pi provider model discovery failed", state: "unavailable" }
      : outcome.value;
  }

  return Object.freeze({ providerOptions, providerCatalog, discoverProviderModelOptions });
}
