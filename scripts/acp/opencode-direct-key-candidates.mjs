import { execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { promisify } from "node:util";

import { buildOpenCodeConfig, readOpenCodePrivateAuthFile } from "./opencode-adapter.mjs";
import { resolveProjectSqlite } from "./opencode-shell-broker.mjs";

const execFileAsync = promisify(execFile);

// Provider credentials and endpoints are independent of the selected model.
export const DIRECT_KEY_CANDIDATES = Object.freeze({
  "kimi-code-plan-global": Object.freeze({
    authority: "api.kimi.ai:443", baseURL: "https://api.kimi.ai/coding/v1", credentialStore: "sqlite",
  }),
  "alibaba-token-plan": Object.freeze({
    authority: "token-plan.ap-southeast-1.maas.aliyuncs.com:443",
    baseURL: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
    credentialStore: "sqlite",
  }),
  "minimax-coding-plan": Object.freeze({
    authority: "api.minimax.io:443",
    baseURL: "https://api.minimax.io/anthropic/v1", credentialStore: "sqlite",
  }),
  deepseek: Object.freeze({
    authority: "api.deepseek.com:443",
    baseURL: "https://api.deepseek.com",
    credentialStore: "sqlite",
  }),
  opencode: Object.freeze({
    authority: "opencode.ai:443", baseURL: "https://opencode.ai/zen/v1", credentialStore: "sqlite",
  }),
  "opencode-go": Object.freeze({
    authority: "opencode.ai:443",
    baseURL: "https://opencode.ai/zen/go/v1",
    credentialStore: "sqlite",
  }),
  longcat: Object.freeze({
    authority: "api.longcat.chat:443",
    baseURL: "https://api.longcat.chat/openai",
    credentialStore: "sqlite",
  }),
  "zai-coding-plan": Object.freeze({
    authority: "api.z.ai:443",
    baseURL: "https://api.z.ai/api/coding/paas/v4",
    credentialStore: "auth-json",
  }),
  "xiaomi-token-plan-sgp": Object.freeze({
    authority: "token-plan-sgp.xiaomimimo.com:443",
    baseURL: "https://token-plan-sgp.xiaomimimo.com/v1",
    credentialStore: "sqlite",
  }),
});

const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const MODEL_ID = /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/u;

function exactProviderModel(provider, model) {
  return typeof provider === "string" && PROVIDER_ID.test(provider) &&
    typeof model === "string" && model.length <= 256 && MODEL_ID.test(model) &&
    model.startsWith(`${provider}/`) &&
    !model.split("/").some((part) => part === "." || part === "..");
}

function installedEndpoint(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2_048) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      (url.port && url.port !== "443")) return null;
  const hostname = url.hostname.toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(hostname) || hostname.includes("..")) return null;
  return Object.freeze({ authority: `${hostname}:443`,
    baseURL: `${url.origin}${url.pathname.replace(/\/+$/, "")}` });
}

// A descriptor from the installed OpenCode catalog, independently revalidated
// here before it can own a credential or provider egress.
export function requireInstalledDirectKeyCandidate(provider, model, descriptor = {}) {
  if (!exactProviderModel(provider, model))
    throw new Error("OpenCode installed provider route requires an exact provider and model");
  const endpoint = installedEndpoint(descriptor?.baseURL);
  if (!endpoint || descriptor?.authority !== endpoint.authority ||
      (descriptor?.provider !== undefined && descriptor.provider !== provider))
    throw new Error("OpenCode installed provider route has an invalid HTTPS endpoint");
  const env = descriptor?.env === undefined ? [] : descriptor.env;
  if (!Array.isArray(env) || env.length > 8 ||
      env.some((name) => typeof name !== "string" || !ENV_NAME.test(name)))
    throw new Error("OpenCode installed provider environment names are invalid");
  const npm = descriptor?.npm === undefined || descriptor?.npm === null ? null : descriptor.npm;
  if (npm !== null && (typeof npm !== "string" || !/^@?[a-z0-9][a-z0-9._/-]{0,127}$/.test(npm)))
    throw new Error("OpenCode installed provider package is invalid");
  const credentialSource = descriptor?.credentialSource ?? "stored";
  if (credentialSource !== "stored" && credentialSource !== "environment")
    throw new Error("OpenCode installed provider credential source is invalid");
  const uniqueEnv = [...new Set(env)];
  return Object.freeze({ provider, model, authority: endpoint.authority, baseURL: endpoint.baseURL,
    credentialStore: "installed", dynamic: true, env: Object.freeze(uniqueEnv),
    credentialSource,
    ...(npm ? { npm } : {}),
    ...(descriptor?.source !== undefined ? { source: String(descriptor.source).slice(0, 128) } : {}) });
}

export function requireDirectKeyCandidate(provider, model) {
  const candidate = Object.hasOwn(DIRECT_KEY_CANDIDATES, provider)
    ? DIRECT_KEY_CANDIDATES[provider] : null;
  if (!candidate || typeof model !== "string" || model.length > 256 ||
      !model.startsWith(`${provider}/`) ||
      !/^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(model) ||
      model.split("/").some(part => part === "." || part === "..")) {
    throw new Error("OpenCode direct-key route requires a valid model for the selected provider");
  }
  return Object.freeze({ ...candidate, model });
}

function requireDirectKeyProvider(provider) {
  const candidate = Object.hasOwn(DIRECT_KEY_CANDIDATES, provider) ? DIRECT_KEY_CANDIDATES[provider] : null;
  if (!candidate) throw new Error('OpenCode direct-key provider is not configured');
  return candidate;
}

function validateKey(entry) {
  if ((entry?.type !== "api" && entry?.type !== "key") ||
      typeof entry.key !== "string" || entry.key.length < 1 ||
      entry.key.includes("\0") || Buffer.byteLength(entry.key) > 65_536) {
    throw new Error("OpenCode selected direct-key credential is unavailable or invalid");
  }
  return Object.freeze({ type: "key", key: entry.key });
}

export function parseDirectKeySqliteRows(provider, stdout) {
  const candidate = requireDirectKeyProvider(provider);
  if (candidate.credentialStore !== "sqlite" || typeof stdout !== "string")
    throw new Error("OpenCode selected SQLite credential is invalid");
  const rows = stdout.trim() ? stdout.trim().split(/\r?\n/) : [];
  if (rows.length !== 1 || !/^[0-9A-F]{2,262144}$/.test(rows[0]) || rows[0].length % 2)
    throw new Error("OpenCode has no single bounded active API credential for the selected provider");
  let entry;
  try { entry = JSON.parse(Buffer.from(rows[0], "hex").toString("utf8")); }
  catch { throw new Error("OpenCode selected SQLite credential is invalid"); }
  if (provider === "deepseek" && entry?.type !== "key")
    throw new Error("OpenCode selected DeepSeek credential is invalid");
  return validateKey(entry);
}

async function readSqliteKey(provider, dbPath) {
  if (typeof dbPath !== "string" || !dbPath.startsWith("/") ||
      realpathSync(dbPath) !== dbPath ||
      !lstatSync(dbPath).isFile() || lstatSync(dbPath).isSymbolicLink() ||
      lstatSync(dbPath).uid !== process.getuid()) {
    throw new Error("OpenCode selected credential-store or reader identity mismatch");
  }
  const sqlite = await resolveProjectSqlite();
  let stdout;
  try {
    ({ stdout } = await execFileAsync(sqlite, ["-init", "/dev/null", "-readonly", "-batch", "-noheader", dbPath,
      `select hex(value) from credential where integration_id='${provider}' and active=1 limit 2;`],
    { timeout: 5_000, maxBuffer: 530_000, env: { LANG: "C.UTF-8", PATH: "/usr/bin:/bin" } }));
  } catch {
    throw new Error("OpenCode selected active API credential could not be read");
  }
  return parseDirectKeySqliteRows(provider, stdout);
}

export async function readDirectKeyCredential(provider, { authFile, dbPath }) {
  const candidate = requireDirectKeyProvider(provider);
  if (candidate.credentialStore === "sqlite") return readSqliteKey(provider, dbPath);
  return validateKey(readOpenCodePrivateAuthFile(authFile).auth?.[provider]);
}

function installedKey(entry) {
  if (entry?.type !== "api" && entry?.type !== "key") return null;
  return validateKey(entry);
}

function parseInstalledSqliteEntry(stdout) {
  if (typeof stdout !== "string") throw new Error("OpenCode installed SQLite credential is invalid");
  const rows = stdout.trim() ? stdout.trim().split(/\r?\n/) : [];
  if (rows.length === 0) return null;
  if (rows.length !== 1 || !/^[0-9A-F]{2,262144}$/.test(rows[0]) || rows[0].length % 2)
    throw new Error("OpenCode installed provider has no single bounded active credential");
  try { return JSON.parse(Buffer.from(rows[0], "hex").toString("utf8")); }
  catch { throw new Error("OpenCode installed SQLite credential is invalid"); }
}

async function readInstalledSqliteEntry(provider, dbPath) {
  if (dbPath === undefined || dbPath === null) return null;
  if (typeof dbPath !== "string" || !dbPath.startsWith("/"))
    throw new Error("OpenCode installed credential-store identity mismatch");
  try { if (realpathSync(dbPath) !== dbPath) throw new Error("identity"); }
  catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error("OpenCode installed credential-store identity mismatch");
  }
  let status;
  try { status = lstatSync(dbPath); }
  catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error("OpenCode installed credential-store identity mismatch");
  }
  if (!status.isFile() || status.isSymbolicLink() || status.uid !== process.getuid())
    throw new Error("OpenCode installed credential-store identity mismatch");
  const sqlite = await resolveProjectSqlite();
  let stdout;
  try {
    ({ stdout } = await execFileAsync(sqlite, ["-init", "/dev/null", "-readonly", "-batch", "-noheader", dbPath,
      `select hex(value) from credential where integration_id='${provider}' and active=1 limit 2;`],
    { timeout: 5_000, maxBuffer: 530_000, env: { LANG: "C.UTF-8", PATH: "/usr/bin:/bin" } }));
  } catch {
    throw new Error("OpenCode installed active credential could not be read");
  }
  return parseInstalledSqliteEntry(stdout);
}

function readInstalledAuthEntry(provider, authFile) {
  if (typeof authFile !== "string" || !authFile.startsWith("/")) return null;
  let auth;
  try { auth = readOpenCodePrivateAuthFile(authFile).auth; }
  catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  return auth?.[provider] ?? null;
}

function readInstalledEnvKey(envNames, env) {
  const keys = [];
  for (const name of envNames ?? []) {
    const value = env?.[name];
    if (value === undefined || value === null || value === "") continue;
    keys.push(validateKey({ type: "key", key: value }));
  }
  if (keys.length > 1)
    throw new Error("OpenCode installed provider has multiple environment credentials");
  return keys[0] ?? null;
}

// Resolve exactly one direct-key credential for an installed provider. OAuth
// entries are never downgraded to API keys, and no credential value is logged.
export async function readInstalledDirectKeyCredential(candidate, { authFile, dbPath, env = process.env } = {}) {
  const provider = candidate?.provider;
  if (!exactProviderModel(provider, candidate?.model))
    throw new Error("OpenCode installed provider credential requires an exact provider and model");
  if (candidate.credentialSource === "environment") {
    const envKey = readInstalledEnvKey(candidate.env, env);
    if (envKey !== null) return envKey;
    throw new Error("OpenCode effective provider configuration has no bounded environment credential");
  }
  let sawOAuth = false;
  const sqlite = await readInstalledSqliteEntry(provider, dbPath);
  if (sqlite !== null) {
    const key = installedKey(sqlite);
    if (key !== null) return key;
    sawOAuth = true;
  }
  const envKey = readInstalledEnvKey(candidate.env, env);
  if (envKey !== null) return envKey;
  const auth = readInstalledAuthEntry(provider, authFile);
  if (auth !== null) {
    const key = installedKey(auth);
    if (key !== null) return key;
    sawOAuth = true;
  }
  throw new Error(sawOAuth
    ? "OpenCode installed provider uses OAuth; no direct-key route is available"
    : "OpenCode installed provider has no bounded direct-key credential");
}

// Inspect only the stored credential kind. This never returns or logs a key.
export async function inspectInstalledCredentialKind(provider, { dbPath, authFile, envNames = [] } = {}) {
  if (typeof provider !== "string" || !PROVIDER_ID.test(provider)) return "missing";
  const kind = (entry) => entry?.type === "oauth" ? "oauth"
    : entry?.type === "api" || entry?.type === "key" ? "direct-key" : null;
  const sqlite = await readInstalledSqliteEntry(provider, dbPath);
  if (sqlite !== null) {
    const sqliteKind = kind(sqlite);
    if (sqliteKind === "oauth" || sqliteKind === "direct-key") return sqliteKind;
  }
  const auth = readInstalledAuthEntry(provider, authFile);
  if (auth !== null) {
    const authKind = kind(auth);
    if (authKind === "oauth" || authKind === "direct-key") return authKind;
  }
  return Array.isArray(envNames) && envNames.length > 0 ? "environment" : "missing";
}

function installedModelList(provider, model, listedModelIds) {
  if (listedModelIds !== null && (!Array.isArray(listedModelIds) || listedModelIds.length > 512 ||
      listedModelIds.some((id) => typeof id !== "string"))) throw new Error("OpenCode CLI model listing is invalid");
  const models = new Set([model]);
  for (const id of listedModelIds ?? []) {
    if (!id.startsWith(`${provider}/`)) continue;
    if (!exactProviderModel(provider, id))
      throw new Error("OpenCode CLI model listing has an invalid provider model");
    models.add(id);
  }
  return Object.freeze(Object.fromEntries([...models].map((id) => {
    const name = id.slice(provider.length + 1);
    return [name, Object.freeze({ modelID: name, name })];
  })));
}

export function buildInstalledDirectKeyCandidateConfig(provider, model, descriptor, listedModelIds = null) {
  const candidate = requireInstalledDirectKeyCandidate(provider, model, descriptor);
  const models = installedModelList(provider, model, listedModelIds);
  const base = buildOpenCodeConfig(model);
  const selected = base.providers[provider];
  return Object.freeze({
    ...base,
    providers: Object.freeze({
      [provider]: Object.freeze({
        ...selected,
        ...(candidate.npm ? { npm: candidate.npm } : {}),
        settings: Object.freeze({ ...selected.settings, baseURL: candidate.baseURL }),
        models,
      }),
    }),
  });
}

export function buildDirectKeyCandidateConfig(provider, model, listedModelIds = null) {
  const candidate = requireDirectKeyCandidate(provider, model);
  if (listedModelIds !== null && (!Array.isArray(listedModelIds) || listedModelIds.length > 512 ||
      listedModelIds.some(id => typeof id !== 'string'))) throw Error('OpenCode CLI model listing is invalid');
  const models = new Set([model]);
  for (const id of listedModelIds ?? []) if (id.startsWith(`${provider}/`)) {
    requireDirectKeyCandidate(provider, id);
    models.add(id);
  }
  const base = buildOpenCodeConfig(model);
  const selected = base.providers[provider];
  return Object.freeze({
    ...base,
    providers: Object.freeze({
      [provider]: Object.freeze({
        ...selected,
        settings: Object.freeze({
          ...selected.settings,
          ...(candidate.baseURL ? { baseURL: candidate.baseURL } : {}),
        }),
        models: Object.freeze(Object.fromEntries([...models].map(id => {
          const name = id.slice(provider.length + 1);
          return [name, Object.freeze({ modelID: name, name })];
        }))),
      }),
    }),
  });
}
