import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { MCODE_REFUSAL_REASONS } from './host-mcode-broker.mjs';

// The managed credential is the trust root for the mcode route: it is read
// from the owner's private store, never from the guest, and the guest only
// ever receives placeholders.
//
// A rotation is the host's own maintenance lane refreshing this access token
// in place. It advances the generation under the same login epoch. Any other
// change - a new epoch, a generation that did not advance, a record that
// fails the privacy checks - is a replaced credential and still stops the
// route.

// The credential refusals of this route, taken from the broker's one bounded
// vocabulary so a new reason cannot be dropped by a consumer that filters on
// its own list.
export const MCODE_CREDENTIAL_REFUSALS = Object.freeze(
  MCODE_REFUSAL_REASONS.filter(reason => reason.startsWith('credential-')));

// The managed record's own failure codes. They stay the owner-facing text; the
// guard maps them onto bounded refusal tokens.
export const MCODE_CREDENTIAL_ERRORS = Object.freeze({
  unavailable: 'MCODE_AUTH_UNAVAILABLE_NO_LOGIN_ATTEMPTED',
  expired: 'MCODE_AUTH_EXPIRED_REFRESH_NEEDED',
  epoch: 'MCODE_AUTH_LOGIN_EPOCH_UNAVAILABLE',
});

// The host's own refresh was measured at a 46-minute cadence. A session may
// idle through several refreshes, so the accepted gap is bounded but
// generous; it catches a corrupted or rewritten generation without ending a
// long live session.
export const MCODE_CREDENTIAL_MAX_GENERATION_GAP = 16;

export async function readMcodeCredential(files) {
  const info = await lstat(files.credential);
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() ||
      info.mode & 0o077 || info.nlink !== 1 || info.size > 256 * 1024 || await realpath(files.credential) !== files.credential) {
    throw new Error('Mcode managed credential file must be private and canonical');
  }
  let record, namespace;
  try {
    const value = JSON.parse(await readFile(files.credential, 'utf8'));
    const rows = Object.values(value.records ?? {});
    if (value.schemaVersion !== 1 || rows.length !== 1) throw Error();
    record = rows[0];
    const ownerNamespace = 'com.minimax.mcode.oauth.prod.en\0' + createHash('sha256')
      .update(files.authHome + '\0mcode-public').digest('base64url');
    if (Object.keys(value.records)[0] !== ownerNamespace || record.schemaVersion !== 1 ||
        record.clientId !== 'mcode-public' || record.audience !== 'agent-backend' ||
        !Array.isArray(record.scopes) || !record.scopes.includes('agent.default') ||
        record.scopes.some(s => typeof s !== 'string') ||
        !Number.isSafeInteger(record.generation) || record.generation < 0) throw Error();
    namespace = 'com.minimax.mcode.oauth.prod.en\0' + createHash('sha256')
      .update('/sandbox-home/data/auth\0' + record.clientId).digest('base64url');
  } catch { throw Object.assign(new Error(MCODE_CREDENTIAL_ERRORS.unavailable),
    { code: MCODE_CREDENTIAL_ERRORS.unavailable }); }
  if (typeof record.accessToken !== 'string' || !record.accessToken || record.accessToken.length > 65536 ||
      /[\x00-\x20\x7f]/.test(record.accessToken) || record.tokenType !== 'Bearer' ||
      !Number.isSafeInteger(record.expiresAtMs) || record.expiresAtMs <= Date.now())
    throw Object.assign(new Error(MCODE_CREDENTIAL_ERRORS.expired), { code: MCODE_CREDENTIAL_ERRORS.expired });
  // A login epoch identifies the account; a generation counts that account's
  // access tokens. A missing epoch cannot prove which account a generation
  // belongs to, so it is refused rather than collapsed to the empty string.
  if (typeof record.loginEpoch !== 'string' || record.loginEpoch.length === 0 || record.loginEpoch.length > 128)
    throw Object.assign(new Error(MCODE_CREDENTIAL_ERRORS.epoch), { code: MCODE_CREDENTIAL_ERRORS.epoch });
  const loginEpoch = record.loginEpoch;
  return { key: record.accessToken, expiresAtMs: record.expiresAtMs, generation: record.generation, loginEpoch, projection: { schemaVersion: 1, records: { [namespace]: {
    schemaVersion: 1, clientId: record.clientId, scopes: record.scopes, audience: record.audience,
    tokenType: 'Bearer', expiresAtMs: record.expiresAtMs, generation: record.generation, loginEpoch: record.loginEpoch,
    accessToken: 'desktop-parent-broker-placeholder', refreshToken: 'desktop-parent-broker-placeholder',
  } } } };
}

export async function readMcodeApiKey(files) { return (await readMcodeCredential(files)).key; }

// Classify a changed credential against the one the session was opened with.
// 'rotate' is the host's own in-place token refresh; anything else is a
// different credential and still stops the route.
export function classifyMcodeCredentialRotation(launch, live) {
  if (!launch || !live || typeof live !== 'object') return 'replace';
  if (typeof launch.loginEpoch !== 'string' || launch.loginEpoch.length === 0 ||
      typeof live.loginEpoch !== 'string' || live.loginEpoch.length === 0 ||
      live.loginEpoch !== launch.loginEpoch) return 'replace';
  if (!Number.isSafeInteger(live.generation) || !Number.isSafeInteger(launch.generation) ||
      live.generation <= launch.generation) return 'replace';
  return 'rotate';
}

// One session's credential. The broker asks it for the current key on every
// request, so the continuity check and the key can never drift apart: a caller
// cannot obtain a key without the same check that decides whether the session
// may keep using it.
export function createMcodeCredentialGuard({ files, launch,
  maxGenerationGap = MCODE_CREDENTIAL_MAX_GENERATION_GAP, onRotation = null,
  readCredential = readMcodeCredential } = {}) {
  if (!files || !launch || typeof launch !== 'object' || typeof launch.key !== 'string' || !launch.key ||
      typeof launch.loginEpoch !== 'string' || launch.loginEpoch.length === 0 || launch.loginEpoch.length > 128 ||
      typeof readCredential !== 'function')
    throw Error('MCODE_CREDENTIAL_GUARD_INVALID');
  const loginEpoch = launch.loginEpoch;
  let currentKey = launch.key;
  let currentGeneration = Number.isSafeInteger(launch.generation) ? launch.generation : null;
  // Admit one read at a time. A concurrent second read must observe the state
  // left by the first; otherwise an older read can return after a newer one
  // has rotated the key and be misclassified as a replacement.
  async function admitOnce() {
    let live;
    try { live = await readCredential(files); }
    catch (error) {
      // The current access token has expired; the CLI may still renew it.
      // Every other read failure stays unreadable.
      return { ok: false, reason: error?.code === MCODE_CREDENTIAL_ERRORS.expired
        ? 'credential-expired' : 'credential-unreadable' };
    }
    // A missing epoch cannot identify the account. The parser already refuses
    // it; keep the guard fail-closed for injected readers too.
    if (typeof live?.loginEpoch !== 'string' || live.loginEpoch.length === 0 ||
        live.loginEpoch !== loginEpoch)
      return { ok: false, reason: 'credential-replaced' };
    if (live.key === currentKey) {
      // The same token under a higher generation is still the host's own
      // refresh. Advance the baseline so a later real rotation is measured
      // from here and cannot trip the generation gap.
      if (Number.isSafeInteger(live.generation) && Number.isSafeInteger(currentGeneration) &&
          live.generation > currentGeneration) {
        if (live.generation - currentGeneration > maxGenerationGap)
          return { ok: false, reason: 'credential-generation-gap' };
        currentGeneration = live.generation;
      }
      return { ok: true, key: currentKey, rotated: false, credential: live };
    }
    if (classifyMcodeCredentialRotation({ generation: currentGeneration, loginEpoch },
        { generation: live.generation, loginEpoch: live.loginEpoch }) !== 'rotate')
      return { ok: false, reason: 'credential-replaced' };
    if (!Number.isSafeInteger(maxGenerationGap) || maxGenerationGap < 1 ||
        !Number.isSafeInteger(currentGeneration) || live.generation - currentGeneration > maxGenerationGap)
      return { ok: false, reason: 'credential-generation-gap' };
    currentKey = live.key;
    currentGeneration = live.generation;
    // The rebind already holds. A failed refresh of the guest's own
    // placeholder metadata must not end the session.
    if (onRotation) { try { await onRotation(live); } catch { /* hygiene only */ } }
    return { ok: true, key: currentKey, rotated: true, credential: live };
  }
  let admissionQueue = Promise.resolve();
  function admit() {
    const next = admissionQueue.then(admitOnce, admitOnce);
    admissionQueue = next.catch(() => {});
    return next;
  }
  return {
    get key() { return currentKey; },
    get generation() { return currentGeneration; },
    admit,
  };
}
