// Source-only xAI/OpenAI OAuth route intake. A CLI model listing and stored
// credential are inputs to a later isolated ACP admission, never callability.

import path from "node:path";

const MAX_MODELS = 512;
const MAX_TOKEN_BYTES = 65_536;
const MODEL_AGE_MS = 24 * 60 * 60_000;
const MIN_REMAINING_MS = 5 * 60_000;
const ROUTES = Object.freeze({
  opencode: Object.freeze({ authority: "opencode.ai:443" }),
  xai: Object.freeze({ authority: "api.x.ai:443" }),
  openai: Object.freeze({ authority: "chatgpt.com:443" }),
});

export async function describeOpenCodeOauthCandidate(options = {}) {
  const { describeOpenCodeCandidate } = await import('./host-opencode-candidate.mjs');
  const candidate = await describeOpenCodeCandidate(options);
  return Object.freeze({ status: candidate.status, reason: candidate.reason,
    cliInstalledVersion: candidate.cliInstalledVersion });
}

function requireClock(nowMs) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new TypeError("OpenCode OAuth route requires a valid clock");
  }
}

function requireProvider(providerId) {
  const route = Object.hasOwn(ROUTES, providerId) ? ROUTES[providerId] : null;
  if (!route) throw new TypeError("OpenCode OAuth provider route is not allowed");
  return route;
}

export function requireCurrentOpenCodeOauthModel(providerId, modelId, listing,
  nowMs = Date.now()) {
  requireClock(nowMs);
  requireProvider(providerId);
  const age = nowMs - Date.parse(listing?.observedAt);
  if (typeof modelId !== "string" || modelId.length > 256 ||
      !/^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(modelId) ||
      !modelId.startsWith(`${providerId}/`) ||
      !Array.isArray(listing?.models) || listing.models.length === 0 ||
      listing.models.length > MAX_MODELS || !Number.isFinite(age) ||
      age < -5_000 || age > MODEL_AGE_MS) {
    throw new Error("OpenCode OAuth model is absent from a fresh bounded CLI listing");
  }
  const ids = new Set();
  for (const model of listing.models) {
    const id = model?.id;
    if (typeof id !== "string" || id.length > 256 ||
        !/^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(id) ||
        ids.has(id)) {
      throw new Error("OpenCode OAuth CLI listing is malformed or duplicated");
    }
    ids.add(id);
  }
  if (!ids.has(modelId)) {
    throw new Error("OpenCode OAuth model is absent from a fresh bounded CLI listing");
  }
  return Object.freeze({ providerId, modelId,
    authority: ROUTES[providerId].authority, listingObservedAt: listing.observedAt,
    callable: false });
}

export function requireFreshOpenCodeOauthEntry(providerId, entry, nowMs = Date.now()) {
  requireClock(nowMs);
  requireProvider(providerId);
  if (entry?.type !== "oauth" || typeof entry.access !== "string" ||
      entry.access.length === 0 || entry.access.includes("\0") ||
      Buffer.byteLength(entry.access) > MAX_TOKEN_BYTES ||
      typeof entry.refresh !== "string" || entry.refresh.length === 0 ||
      entry.refresh.includes("\0") || Buffer.byteLength(entry.refresh) > MAX_TOKEN_BYTES ||
      !Number.isSafeInteger(entry.expires) ||
      entry.expires <= nowMs + MIN_REMAINING_MS ||
      (providerId === "openai" && (typeof entry.accountId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(entry.accountId)))) {
    throw new Error("OpenCode selected OAuth access is absent or expires within five minutes");
  }
  // The selected Console account needs its workspace identity in the private
  // guest store. The access stays in the host proxy and refresh never leaves
  // the owner's store.
  let metadata = null;
  if (providerId === 'opencode') {
    const m = entry.metadata;
    if (entry.methodID !== 'device' || !m || !['https://opencode.ai', 'https://opencode.ai/console'].includes(m.server) ||
        !['accountID', 'orgID'].every(key => typeof m[key] === 'string' &&
          /^[A-Za-z0-9_.:-]{1,256}$/.test(m[key]))) {
      throw new Error('OpenCode Console OAuth account metadata is invalid');
    }
    metadata = Object.freeze({ server: m.server, accountID: m.accountID, orgID: m.orgID });
  }
  return Object.freeze({ type: "oauth-access", access: entry.access,
    expires: entry.expires,
    ...(metadata ? { methodID: 'device', metadata } : {}),
    ...(providerId === "openai" ? { accountId: entry.accountId } : {}) });
}

function selectedAccess(providerId, authFile, readPrivateAuthFile, nowMs) {
  if (typeof authFile !== "string" || !authFile.startsWith("/") ||
      typeof readPrivateAuthFile !== "function") {
    throw new TypeError("OpenCode OAuth needs an absolute private auth file and staged reader");
  }
  return requireFreshOpenCodeOauthEntry(providerId,
    readPrivateAuthFile(authFile)?.auth?.[providerId], nowMs);
}

export function inspectFreshOpenCodeOauthAccess(providerId, authFile,
  readPrivateAuthFile, nowMs = Date.now()) {
  const selected = selectedAccess(providerId, authFile, readPrivateAuthFile, nowMs);
  return Object.freeze({ providerId, authority: ROUTES[providerId].authority,
    accessExpiresAt: new Date(selected.expires).toISOString(),
    refreshProjected: false, callable: false });
}

export async function withFreshOpenCodeOauthAccess(providerId, authFile,
  readPrivateAuthFile, callback, nowMs = Date.now()) {
  if (typeof callback !== "function") {
    throw new TypeError("OpenCode OAuth access projection requires a callback");
  }
  const selected = selectedAccess(providerId, authFile, readPrivateAuthFile, nowMs);
  return callback(selected);
}
