// Guard for a future owner-triggered AGY personal-OAuth handoff. Neither
// function starts authentication, opens a browser, or stores credentials.

import { timingSafeEqual } from "node:crypto";

const AUTHORITY = "accounts.google.com";
const AUTH_PATH = "/o/oauth2/v2/auth";
const CALLBACK_HOST = "127.0.0.1";

export function validateAgyCallbackPort(port) {
  const value = typeof port === "number" ? String(port) : port;
  if (typeof value !== "string" || !/^[1-9][0-9]{3,4}$/.test(value) ||
      Number(value) < 1024 || Number(value) > 65535) invalid();
  return Number(value);
}

// The exact CONNECT authorities the pinned 1.1.1 server contacts on the
// personal OAuth path, read from its embedded source on 2026-09-17:
// `oauth/credential_manager.py` exchanges and refreshes tokens at
// oauth2.googleapis.com; `ccpa_connection/oauth_manager.py` reads the account
// email from www.googleapis.com; `ccpa_connection/onboard.py` and
// `ccpa_client.py` run loadCodeAssist, onboardUser, fetchAvailableModels, and
// generateContent against cloudcode-pa.googleapis.com for GCP-ToS tiers and
// daily-cloudcode-pa.googleapis.com for consumer tiers. accounts.google.com is
// reached only by the owner's browser on the host, never by the sandbox, so it
// is deliberately absent. Admin controls and telemetry are business-only.
// Suffix and wildcard matches are forbidden: a new host is a review, not an
// append, exactly as the Cursor route records.
export const AGY_PERSONAL_OAUTH_AUTHORITIES = Object.freeze([
  "cloudcode-pa.googleapis.com:443",
  "daily-cloudcode-pa.googleapis.com:443",
  "oauth2.googleapis.com:443",
  "www.googleapis.com:443",
]);

export function collectAgyObservedAuthorities(binding, approved = []) {
  if (binding?.authorizationAuthority !== `${AUTHORITY}:443` ||
      typeof binding.callbackOrigin !== "string" ||
      !Array.isArray(approved) || approved.length < 1 ||
      approved.length > AGY_PERSONAL_OAUTH_AUTHORITIES.length) invalid();
  const authorities = new Set();
  for (const authority of approved) {
    if (typeof authority !== "string" || !AGY_PERSONAL_OAUTH_AUTHORITIES.includes(authority) ||
        authorities.has(authority)) invalid();
    authorities.add(authority);
  }
  return Object.freeze({ callbackOrigin: binding.callbackOrigin,
    authorities: Object.freeze([...authorities].sort()) });
}

function invalid() {
  // Never include a URL, authorization code, state, or token in an error.
  throw new Error("AGY personal OAuth handoff did not match its pinned callback contract");
}

function exactUrl(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 8192 ||
      /[\r\n\t\0]/.test(raw)) invalid();
  let parsed;
  try { parsed = new URL(raw); } catch { invalid(); }
  if (parsed.href !== raw || parsed.username || parsed.password || parsed.hash) invalid();
  return parsed;
}

export function bindAgyPersonalOAuthUrl(rawAuthorizationUrl) {
  const authorization = exactUrl(rawAuthorizationUrl);
  if (authorization.protocol !== "https:" || authorization.hostname !== AUTHORITY ||
      authorization.port || authorization.pathname !== AUTH_PATH) invalid();
  const redirectValues = authorization.searchParams.getAll("redirect_uri");
  const stateValues = authorization.searchParams.getAll("state");
  const responseTypes = authorization.searchParams.getAll("response_type");
  if (redirectValues.length !== 1 || stateValues.length !== 1 ||
      responseTypes.length !== 1 || responseTypes[0] !== "code") invalid();
  const state = stateValues[0];
  // The OAuth library owns the state alphabet; treat it as an opaque value.
  if (state.length < 16 || state.length > 256 || /[\u0000-\u001f\u007f]/.test(state)) invalid();
  const callback = exactUrl(redirectValues[0]);
  if (callback.protocol !== "http:" || callback.hostname !== CALLBACK_HOST ||
      callback.search || callback.hash ||
      callback.pathname !== "/") invalid();
  validateAgyCallbackPort(callback.port);
  return Object.freeze({
    authorizationUrl: rawAuthorizationUrl,
    authorizationAuthority: `${AUTHORITY}:443`,
    callbackOrigin: callback.origin,
    callbackPath: callback.pathname,
    state,
  });
}

export function validateAgyPersonalOAuthCallback(binding, rawCallbackUrl) {
  if (!binding || typeof binding !== "object" ||
      typeof binding.callbackOrigin !== "string" ||
      typeof binding.callbackPath !== "string" ||
      typeof binding.state !== "string") invalid();
  const callback = exactUrl(rawCallbackUrl);
  if (callback.origin !== binding.callbackOrigin ||
      callback.pathname !== binding.callbackPath ||
      callback.hash || callback.username || callback.password) invalid();
  const codes = callback.searchParams.getAll("code");
  const states = callback.searchParams.getAll("state");
  if (codes.length !== 1 || states.length !== 1 ||
      codes[0].length < 4 || codes[0].length > 4096 ||
      /[\u0000-\u001f\u007f]/.test(codes[0]) ||
      states[0].length !== binding.state.length ||
      !timingSafeEqual(Buffer.from(states[0]), Buffer.from(binding.state)) ||
      callback.searchParams.has("error")) invalid();
  // The exact URL may be relayed only to the bound, still-live sandbox
  // instance. Callers must never log or persist this value.
  return rawCallbackUrl;
}
