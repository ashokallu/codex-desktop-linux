// xAI SuperGrok OAuth is distinct from an API-key route. A stored entry is
// not proof of a fresh access token or a callable confined ACP session.

const MIN_REMAINING_MS = 5 * 60_000;
const MAX_TOKEN_BYTES = 65_536;

export function requireFreshXaiOauthEntry(entry, nowMs = Date.now()) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new TypeError("xAI OAuth inspection requires a valid clock");
  }
  if (entry?.type !== "oauth" || typeof entry.access !== "string" ||
      entry.access.length === 0 || entry.access.includes("\0") ||
      Buffer.byteLength(entry.access) > MAX_TOKEN_BYTES ||
      typeof entry.refresh !== "string" || entry.refresh.length === 0 ||
      entry.refresh.includes("\0") || Buffer.byteLength(entry.refresh) > MAX_TOKEN_BYTES ||
      !Number.isSafeInteger(entry.expires) ||
      entry.expires <= nowMs + MIN_REMAINING_MS) {
    throw new Error("OpenCode xAI OAuth access is absent or expires within five minutes; reconnect or refresh in OpenCode before starting ACP");
  }
  // Do not project the rotating refresh token into an isolated agent. The
  // host must own any later refresh and coordinate it with the original store.
  return Object.freeze({ type: "oauth-access", access: entry.access, expires: entry.expires });
}

export function readFreshXaiOauthAccess(authFile, readPrivateAuthFile, nowMs = Date.now()) {
  if (typeof authFile !== "string" || !authFile.startsWith("/")) {
    throw new TypeError("OpenCode xAI OAuth requires an absolute private auth file");
  }
  if (typeof readPrivateAuthFile !== "function") {
    throw new TypeError("OpenCode xAI OAuth requires the staged private-file reader");
  }
  return requireFreshXaiOauthEntry(readPrivateAuthFile(authFile).auth?.xai, nowMs);
}
