// Exact-route health, cooldowns and deterministic selection.
//
// The owner's ranking is configuration. Health is observation. This module
// keeps them apart: a route's rank never changes because of an outcome, and an
// outcome never silently reorders the roster. What health can do is make a
// specific exact tuple temporarily ineligible, with a reason and an expiry the
// owner can read.
//
// The unit of evidence is the exact tuple — harness, provider, model, effort,
// runtime digest, effective access mode and host-supplied target ID — not the
// harness. The target ID is observation data, not proof of target authority.
// One model failing says nothing about a
// sibling model, and a runtime change says nothing about the previous runtime's
// record. That is why a new runtime digest starts from `unknown` rather than
// inheriting an earlier green result.

import { ACCESS_MODES } from './host-trusted-host-access.mjs';
import { constants as FS, promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { createChildJournal, digest, publishFile, readFileBounded, safeDirectory, syncDirectory,
  withJournalLock } from './child-task-journal.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { intentKey, SETTLEMENT_ROUTE_FIELDS } from './host-send-intent.mjs';
import { declaredFieldDigests, requestDigest, readVersionedRecord } from './host-release-contracts.mjs';

export const ROUTE_HEALTH_SCHEMA = 2;

export const FAILURE_CLASSES = Object.freeze([
  "grant", "admission", "auth", "quota", "provider-refusal", "host-timeout",
  "transport-loss", "cancellation", "ambiguous-contact", "integrity", "writer-unreconciled",
]);

export const HEALTH_STATES = Object.freeze(["unknown", "healthy", "degraded", "cooling-down"]);

// A cooldown is a bounded pause, not a demotion. Two consecutive failures are
// the smallest sample that is not a single blip, even if their classes differ.
export const COOLDOWN_POLICY = Object.freeze({
  consecutiveFailures: 2,
  baseMs: 60_000,
  maxMs: 15 * 60_000,
  // A success clears the streak; a different failure class restarts the count.
  resetOnSuccess: true,
});

const HASH = /^[a-f0-9]{64}$/u;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/u;
// Provider and model IDs can be scoped (for example provider/model). They are
// identifiers here, not filesystem paths.
const SCOPED_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@+\/-]{0,127}$/u;
const MAX_OBSERVATIONS = 32;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isId = (value) => typeof value === "string" && ID.test(value);
const isScopedId = (value) => typeof value === "string" && SCOPED_ID.test(value);

// The owner's pause decision is a fact, not an inference. A decision that is
// missing, null, not an object, or carries a non-boolean flag is an unknown
// owner state: it is not a pause, and it is not a release either. Only an
// explicit boolean decides, so an unreadable decision withholds the route and
// says so instead of being read as "nothing is paused".
const PAUSE_DECISION_UNAVAILABLE = "pause-decision-unavailable";

function pauseDecisionState(pauseDecision) {
  if (!isObject(pauseDecision) || typeof pauseDecision.paused !== "boolean") {
    return { available: false, paused: null, reason: null };
  }
  return { available: true, paused: pauseDecision.paused, reason: pauseDecision.reason ?? null };
}

function pauseRefusalReasons(pause) {
  if (!pause.available) return [PAUSE_DECISION_UNAVAILABLE];
  return pause.paused ? [`paused:${pause.reason ?? "owner-paused"}`] : [];
}

function eligibilityRefusalReasons({ runtimeReady, granted, capacity }) {
  const reasons = [];
  if (runtimeReady !== true) reasons.push("runtime-not-ready");
  if (granted !== true) reasons.push("grant-missing");
  if (!Number.isSafeInteger(capacity) || capacity < 1) reasons.push("capacity-unknown");
  return reasons;
}

export function routeKey({ agentKind, provider, modelId, effortId, runtimeDigest, accessMode, targetId } = {}) {
  if (![agentKind, effortId].every(isId) || ![provider, modelId].every(isScopedId)) {
    throw new TypeError("route key needs exact harness, provider, model and effort");
  }
  if (typeof runtimeDigest !== "string" || !HASH.test(runtimeDigest)) {
    throw new TypeError("route key needs an exact runtime digest");
  }
  if (!ACCESS_MODES.includes(accessMode) || !isId(targetId)) {
    throw new TypeError("route key needs an effective access mode and target identity");
  }
  // A versioned JSON tuple preserves the full digest and cannot confuse a
  // slash in one component with a boundary between two components.
  return JSON.stringify(["route-health-v2", agentKind, provider, modelId, effortId, runtimeDigest, accessMode, targetId]);
}

// A host-resolved, canonical target path becomes an opaque route identity.
export function routeTargetId(target) {
  if (typeof target !== 'string' || !path.isAbsolute(target) || path.normalize(target) !== target) {
    throw new TypeError('route target needs a canonical absolute path');
  }
  return `checkout-${digest(target).slice(0, 32)}`;
}

function emptyRoute() {
  return { attempts: 0, completions: 0, followUps: 0, failures: 0, streak: 0,
    lastOutcome: null, lastFailureClass: null, lastOutcomeAt: null,
    cooldownUntil: null, cooldownClass: null,
    totalRecoveryMs: 0, recoverySamples: 0, observations: [] };
}

// Bounded, in-memory observation. There is deliberately no separate metrics
// service: the requirement only justifies one if a measurement demands it.
export function createRouteHealthStore({ now = () => Date.now(), maxRoutes = 512 } = {}) {
  const routes = new Map();
  function entry(key) {
    if (!routes.has(key)) {
      if (routes.size >= maxRoutes) {
        // Evict the least recently observed route, never an active cooldown.
        const candidate = [...routes.entries()]
          .filter(([, value]) => value.cooldownUntil === null || value.cooldownUntil <= now())
          .sort((left, right) => (left[1].lastOutcomeAt ?? 0) - (right[1].lastOutcomeAt ?? 0))[0];
        if (candidate) routes.delete(candidate[0]);
        else throw new Error("route health store is full of active cooldowns");
      }
      routes.set(key, emptyRoute());
    }
    return routes.get(key);
  }

  // `outcome` is what the host observed, not what the provider claimed.
  function record({ key, outcome, failureClass = null, recoveryMs = null, followUp = false } = {}) {
    if (typeof key !== "string" || key.length === 0) throw new TypeError("route health needs a key");
    if (!["completed", "failed", "cancelled"].includes(outcome)) {
      throw new TypeError("route outcome must be completed, failed or cancelled");
    }
    if (outcome === "failed" && !FAILURE_CLASSES.includes(failureClass)) {
      throw new TypeError("a failed route needs a known failure class");
    }
    const route = entry(key);
    const at = now();
    route.attempts += 1;
    route.lastOutcomeAt = at;
    if (outcome === "completed") {
      route.completions += 1;
      if (followUp) route.followUps += 1;
      route.streak = 0;
      route.sameClassStreak = 0;
      route.lastOutcome = "completed";
      // The failure class stays as history. A recovery is not amnesia, but the
      // route is working now, so the state follows the last outcome.
      // A success ends a cooldown that had not expired yet: the route is
      // demonstrably working, so holding it would be a stale verdict.
      route.cooldownUntil = null;
      route.cooldownClass = null;
      if (Number.isSafeInteger(recoveryMs) && recoveryMs >= 0) {
        route.totalRecoveryMs += recoveryMs;
        route.recoverySamples += 1;
      }
    } else if (outcome === "failed") {
      route.failures += 1;
      // Consecutive failures cool the route down regardless of class. Counting
      // only same-class runs let a route that alternated between two failure
      // classes never cool at all.
      route.streak += 1;
      route.sameClassStreak = route.lastFailureClass === failureClass ? (route.sameClassStreak ?? 0) + 1 : 1;
      route.lastFailureClass = failureClass;
      route.lastOutcome = "failed";
      if (route.streak >= COOLDOWN_POLICY.consecutiveFailures) {
        const exponent = route.streak - COOLDOWN_POLICY.consecutiveFailures;
        const duration = Math.min(COOLDOWN_POLICY.maxMs, COOLDOWN_POLICY.baseMs * (2 ** exponent));
        route.cooldownUntil = at + duration;
        route.cooldownClass = failureClass;
      }
    }
    route.observations.push({ at, outcome, failureClass: outcome === "failed" ? failureClass : null,
      followUp: followUp === true });
    if (route.observations.length > MAX_OBSERVATIONS) route.observations.shift();
    return snapshot(key);
  }

  function snapshot(key) {
    const route = routes.get(key) ?? null;
    if (!route) {
      return { key, state: "unknown", provisional: true, attempts: 0, completions: 0, failures: 0,
        streak: 0, lastFailureClass: null, lastOutcome: null, cooldownUntil: null, cooldownClass: null,
        cooling: false, averageRecoveryMs: null, followUps: 0 };
    }
    const at = now();
    const cooling = route.cooldownUntil !== null && route.cooldownUntil > at;
    // An expired cooldown leaves the route `degraded` rather than `healthy`: the
    // failures happened, and the state should not pretend they did not.
    const state = cooling ? "cooling-down"
      : route.lastOutcome === "failed" ? "degraded"
      : route.lastOutcome === "completed" ? "healthy"
      : "unknown";
    return {
      key,
      state,
      // One attempt is not a verdict. `provisional` says how much to trust it.
      provisional: route.attempts < 2,
      attempts: route.attempts,
      completions: route.completions,
      followUps: route.followUps,
      failures: route.failures,
      streak: route.streak,
      lastFailureClass: route.lastFailureClass,
      lastOutcome: route.lastOutcome,
      cooldownUntil: cooling ? route.cooldownUntil : null,
      cooldownClass: cooling ? route.cooldownClass : null,
      cooling,
      averageRecoveryMs: route.recoverySamples === 0 ? null
        : Math.round(route.totalRecoveryMs / route.recoverySamples),
    };
  }

  // A runtime change is a different route. The old key's evidence stays for
  // history; it is not inherited by the new digest.
  function forget(key) {
    return routes.delete(key);
  }

  return Object.freeze({ record, snapshot, forget, keys: () => [...routes.keys()] });
}

// This component takes a host-owned private directory. It does not choose a
// per-user authority root or establish dispatch authority; production wiring
// must supply one canonical root and recheck current grants and admissions.
// The checksum detects corruption, not hostile same-UID modification.
// `record()` remains the bounded caller-keyed path used by focused unit tests.
// `recordSettlement()` is the production path: it accepts only a host-owned
// parent task and intent id, then reconstructs and cross-checks the route from
// the intent, immutable child binding and exact settled journal frame. Its
// durable settlement ledger keeps replay and order identity independent of the
// 32-entry display/history window.
const DURABLE_SCHEMA = 2;
const DURABLE_SCHEMA_V1 = 1;
const DURABLE_MAX_ROUTES = 512;
const DURABLE_MAX_BYTES = 4 * 1024 * 1024;
const DURABLE_MAX_PENDING = 32;
const DURABLE_MAX_SETTLEMENTS = 4096;
const DURABLE_MAX_SEND_INTENT_BYTES = 512 * 1024;
const DURABLE_MAX_JOURNAL_PAGES = 8;
const DURABLE_COUNT_MAX = 1_000_000_000;
const BOOT_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const OPERATION_ID = /^op_[a-f0-9]{32}$/u;
const SETTLEMENT_NAMESPACE = 'route-health-settlement-v2';
const SETTLEMENT_SUCCESS_STATUSES = Object.freeze(['running', 'succeeded', 'cancelled']);
const SETTLEMENT_REQUEST_ROUTE_FIELDS = Object.freeze(['agentKind', 'modelId', 'effortId', 'targetMode']);
const durableError = message => new Error(`route health ${message}`);
const safeCount = value => Number.isSafeInteger(value) && value >= 0 && value <= DURABLE_COUNT_MAX;
const safeTick = value => Number.isSafeInteger(value) && value >= 0 &&
  value <= Number.MAX_SAFE_INTEGER - COOLDOWN_POLICY.maxMs;
const safeSequence = value => Number.isSafeInteger(value) && value >= 1 && value <= DURABLE_COUNT_MAX;

function validRouteKey(key) {
  if (typeof key !== 'string' || key.length > 1024) return false;
  try {
    const [version, agentKind, provider, modelId, effortId, runtimeDigest, accessMode, targetId, ...rest] = JSON.parse(key);
    return version === 'route-health-v2' && rest.length === 0 &&
      routeKey({ agentKind, provider, modelId, effortId, runtimeDigest, accessMode, targetId }) === key;
  } catch { return false; }
}

function validSettlementRoute(value) {
  if (!isObject(value)) return false;
  const keys = Object.keys(value).sort();
  if (keys.length !== SETTLEMENT_ROUTE_FIELDS.length ||
      keys.some((key, index) => key !== SETTLEMENT_ROUTE_FIELDS[index])) return false;
  try { routeKey(value); return true; } catch { return false; }
}

async function kernelText(file) {
  const handle = await fs.open(file, FS.O_RDONLY | FS.O_NOFOLLOW);
  try {
    const bytes = Buffer.alloc(257);
    let read = 0;
    while (read < bytes.length) {
      const result = await handle.read(bytes, read, bytes.length - read, null);
      if (!result.bytesRead) break;
      read += result.bytesRead;
    }
    if (read > 256) throw durableError('clock unavailable');
    return bytes.subarray(0, read).toString('utf8').trim();
  } finally { await handle.close(); }
}

async function kernelClock() {
  const bootId = await kernelText('/proc/sys/kernel/random/boot_id');
  const uptime = (await kernelText('/proc/uptime')).split(' ')[0];
  if (!/^\d{1,12}(?:\.\d{1,3})?$/u.test(uptime)) throw durableError('clock unavailable');
  return { bootId, monotonicMs: Math.floor(Number(uptime) * 1000), wallMs: Date.now() };
}

function checkedClock(value) {
  if (!isObject(value) || typeof value.bootId !== 'string' || !BOOT_ID.test(value.bootId) ||
      !safeTick(value.monotonicMs) || !Number.isSafeInteger(value.wallMs) || value.wallMs < 0 ||
      value.wallMs > 8_640_000_000_000_000 - COOLDOWN_POLICY.maxMs) throw durableError('clock unavailable');
  return value;
}

function validObservation(event) {
  return isObject(event) && isId(event.id) &&
    (event.seq === undefined || event.seq === null || safeSequence(event.seq)) &&
    typeof event.bootId === 'string' && BOOT_ID.test(event.bootId) && safeTick(event.at) &&
    ['completed', 'failed', 'cancelled'].includes(event.outcome) &&
    (event.outcome === 'failed' ? FAILURE_CLASSES.includes(event.failureClass) : event.failureClass === null) &&
    typeof event.followUp === 'boolean' &&
    (event.recoveryMs === null || Number.isSafeInteger(event.recoveryMs) && event.recoveryMs >= 0 && event.recoveryMs <= 604_800_000);
}

function validSettlement(row) {
  return isObject(row) && OPERATION_ID.test(row.operationId ?? '') &&
    HASH.test(row.settlementDigest ?? '') && HASH.test(row.keyDigest ?? '') &&
    HASH.test(row.routeDigest ?? '') && safeSequence(row.sequence) &&
    Number.isSafeInteger(row.journalSeq) && row.journalSeq >= 1 &&
    HASH.test(row.journalHash ?? '') && HASH.test(row.evidenceId ?? '') &&
    ['completed', 'failed', 'cancelled'].includes(row.outcome) &&
    (row.outcome === 'failed' ? FAILURE_CLASSES.includes(row.failureClass) : row.failureClass === null) &&
    (row.recoveryMs === null || Number.isSafeInteger(row.recoveryMs) && row.recoveryMs >= 0 && row.recoveryMs <= 604_800_000) &&
    typeof row.followUp === 'boolean' && typeof row.bootId === 'string' && BOOT_ID.test(row.bootId) &&
    safeTick(row.at);
}

function validDurableRoute(row) {
  if (!isObject(row) || !validRouteKey(row.key) || !BOOT_ID.test(row.bootId ?? '') || !safeTick(row.updatedTick) ||
      !['attempts', 'completions', 'followUps', 'failures', 'streak'].every(field => safeCount(row[field])) ||
      row.completions > row.attempts || row.failures > row.attempts || row.followUps > row.completions ||
      typeof row.countsSaturated !== 'boolean' ||
      ![null, 'completed', 'failed'].includes(row.lastOutcome) ||
      !(row.lastFailureClass === null || FAILURE_CLASSES.includes(row.lastFailureClass)) ||
      !(row.cooldownTick === null || safeTick(row.cooldownTick) && row.cooldownTick <= row.updatedTick + COOLDOWN_POLICY.maxMs) ||
      !(row.cooldownClass === null || FAILURE_CLASSES.includes(row.cooldownClass)) ||
      (row.cooldownTick === null) !== (row.cooldownClass === null) ||
      !Array.isArray(row.recent) || row.recent.length > MAX_OBSERVATIONS ||
      row.recent.some(event => !validObservation(event) || event.bootId === row.bootId && event.at > row.updatedTick)) return false;
  return new Set(row.recent.map(event => event.id)).size === row.recent.length;
}

function unpackDurable(bytes) {
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { throw durableError('store corrupt'); }
  if (!isObject(value) || !Number.isSafeInteger(value.schema) || value.schema < 1) throw durableError('store corrupt');
  if (value.schema !== DURABLE_SCHEMA && value.schema !== DURABLE_SCHEMA_V1) throw durableError('store version unsupported');
  if (!Array.isArray(value.routes) ||
      value.routes.length > DURABLE_MAX_ROUTES || value.routes.some(row => !validDurableRoute(row)) ||
      new Set(value.routes.map(row => row.key)).size !== value.routes.length || typeof value.checksum !== 'string') {
    throw durableError('store corrupt');
  }
  const settlements = value.schema === DURABLE_SCHEMA_V1 ? [] : value.settlements;
  if (!Array.isArray(settlements) || settlements.length > DURABLE_MAX_SETTLEMENTS ||
      settlements.some(row => !validSettlement(row)) ||
      new Set(settlements.map(row => row.operationId)).size !== settlements.length ||
      new Set(settlements.map(row => row.sequence)).size !== settlements.length) {
    throw durableError('store corrupt');
  }
  const payload = { schema: value.schema, routes: value.routes,
    ...(value.schema === DURABLE_SCHEMA ? { settlements } : {}) };
  const checksum = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  if (value.checksum !== checksum) throw durableError('store corrupt');
  return { routes: value.routes, settlements };
}

async function readDurableFile(file) {
  let handle;
  // Open nonblocking so a substituted FIFO cannot stall the journal before
  // the subsequent file-type check rejects it. This flag has no effect on
  // regular-file reads.
  try { handle = await fs.open(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return { routes: [], settlements: [] }; throw error; }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0 || info.nlink !== 1 ||
        info.size > DURABLE_MAX_BYTES) throw durableError('store corrupt');
    const buffer = Buffer.alloc(info.size + 1);
    let read = 0;
    while (read < buffer.length) {
      const result = await handle.read(buffer, read, buffer.length - read, read);
      if (!result.bytesRead) break;
      read += result.bytesRead;
    }
    if (read !== info.size) throw durableError('store corrupt');
    return unpackDurable(buffer.subarray(0, read));
  } finally { await handle.close(); }
}

async function checkPrivateRoot(rootDir) {
  const info = await fs.lstat(rootDir);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() ||
      (info.mode & 0o077) !== 0 || await fs.realpath(rootDir) !== rootDir) throw durableError('private root invalid');
}

async function checkPendingBound(rootDir) {
  let entries = 0, pending = 0;
  const dir = await fs.opendir(rootDir);
  for await (const entry of dir) {
    entries += 1;
    if (entry.name.startsWith('.pending-')) pending += 1;
    if (entries > 256 || pending >= DURABLE_MAX_PENDING) throw durableError('pending publication limit reached');
  }
}

function durableUnknown(key, holdReason = null) {
  return { key, state: 'unknown', provisional: true, attempts: 0, completions: 0, failures: 0,
    streak: 0, lastFailureClass: null, lastOutcome: null, cooldownUntil: null, cooldownClass: null,
    cooling: holdReason !== null, holdReason, averageRecoveryMs: null,
    recentAverageRecoveryMs: null, recentRecoverySamples: 0, followUps: 0 };
}

function ambiguousClock(row, clock) {
  if (row.bootId === clock.bootId) return clock.monotonicMs < row.updatedTick;
  // After a reboot, an active cooldown recorded on the old boot has no
  // trustworthy elapsed-time proof. Hold it rather than silently clear it.
  return row.cooldownTick !== null && row.cooldownTick > row.updatedTick;
}

function durableSnapshot(row, key, clock) {
  if (!row) return durableUnknown(key);
  if (ambiguousClock(row, clock)) return { ...durableUnknown(key, 'clock-ambiguous'),
    attempts: row.attempts, completions: row.completions, failures: row.failures,
    streak: row.streak, lastFailureClass: row.lastFailureClass, lastOutcome: row.lastOutcome, followUps: row.followUps };
  const cooling = row.bootId === clock.bootId && row.cooldownTick !== null && row.cooldownTick > clock.monotonicMs;
  const recovery = row.recent.filter(event => event.outcome === 'completed' && event.recoveryMs !== null)
    .map(event => event.recoveryMs);
  return { key, state: cooling ? 'cooling-down' : row.lastOutcome === 'failed' ? 'degraded'
    : row.lastOutcome === 'completed' ? 'healthy' : 'unknown',
    provisional: row.attempts < 2, attempts: row.attempts, completions: row.completions,
    followUps: row.followUps, failures: row.failures, streak: row.streak,
    lastFailureClass: row.lastFailureClass, lastOutcome: row.lastOutcome,
    cooldownUntil: cooling ? clock.wallMs + (row.cooldownTick - clock.monotonicMs) : null,
    cooldownClass: cooling ? row.cooldownClass : null, cooling, holdReason: null,
    countsSaturated: row.countsSaturated,
    // Only the last 32 observations survive; do not present their mean as a
    // lifetime average in the in-memory store's similarly named field.
    averageRecoveryMs: null, recentRecoverySamples: recovery.length,
    recentAverageRecoveryMs: recovery.length ? Math.round(recovery.reduce((sum, ms) => sum + ms, 0) / recovery.length) : null };
}

async function readHostSendIntent(rootDir, parentTaskId, intentId) {
  let key;
  try { key = intentKey(parentTaskId, intentId); }
  catch { throw new TypeError('route health settlement needs a valid parent task and intent'); }
  const file = path.join(rootDir, 'send-intents', `${key}.json`);
  let raw;
  try { raw = await readFileBounded(file, DURABLE_MAX_SEND_INTENT_BYTES); }
  catch (error) { if (error.code === 'ENOENT') throw durableError('settlement intent not found'); throw error; }
  let parsed;
  try { parsed = JSON.parse(raw.toString('utf8')); } catch { throw durableError('settlement intent corrupt'); }
  const { integrity, ...record } = parsed;
  if (!isObject(record) || record.namespace !== 'send-intent' || record.intentId !== intentId ||
      record.parentTaskId !== parentTaskId || typeof integrity !== 'string' ||
      digest(JSON.stringify(record)) !== integrity) throw durableError('settlement intent corrupt');
  if (record.schema !== 1) throw durableError('settlement intent version unsupported');
  if (!readVersionedRecord('dispatch-operation', record).ok) throw durableError('settlement intent contract invalid');
  if (!(record.state === 'settled' || record.tombstone === true || record.state === 'expired')) {
    throw durableError('settlement intent is not settled');
  }
  if (record.delivery !== 'response-observed') {
    throw durableError('settlement response was not observed');
  }
  if (!isObject(record.receipt) || !OPERATION_ID.test(record.operationId ?? '') ||
      !isId(record.childId) || !isId(record.promptMessageId) || !HASH.test(record.requestDigest ?? '')) {
    throw durableError('settlement intent identity invalid');
  }
  return record;
}

async function readHostDispatchFrame(rootDir, record, maxJournalPages) {
  const journal = createChildJournal({ rootDir, childId: record.childId });
  let beforeSeq;
  for (let pageNumber = 0; pageNumber < maxJournalPages; pageNumber += 1) {
    const page = await journal.readPage({ beforeSeq });
    for (const frame of [...page.entries].reverse()) {
      const body = frame.body;
      if (body?.kind !== 'dispatch-operation' || body.schema !== 1 ||
          body.intentId !== record.intentId || body.operationId !== record.operationId ||
          frame.childId !== record.childId || body.parentTaskId !== record.parentTaskId ||
          body.promptMessageId !== record.promptMessageId || body.state !== 'settled' ||
          body.delivery !== record.delivery || body.requestDigest !== record.requestDigest ||
          (body.inputsDigest ?? null) !== (record.inputsDigest ?? null) ||
          !HASH.test(body.evidenceId ?? '')) continue;
      return frame;
    }
    if (page.nextBeforeSeq === null) break;
    beforeSeq = page.nextBeforeSeq;
  }
  throw durableError('settlement journal frame not found');
}

function requestRouteBinding(record, child) {
  const fieldDigests = record?.fieldDigests;
  if (!isObject(fieldDigests)) {
    return { ok: false, reason: 'host-request-binding-unavailable', missing: ['fieldDigests'] };
  }
  const missing = SETTLEMENT_REQUEST_ROUTE_FIELDS
    .filter(field => typeof fieldDigests[field] !== 'string' || !HASH.test(fieldDigests[field]))
    .map(field => `fieldDigests.${field}`);
  if (missing.length) return { ok: false, reason: 'host-request-binding-unavailable', missing };
  if (requestDigest(fieldDigests) !== record.requestDigest) {
    return { ok: false, reason: 'host-request-binding-unavailable', missing: ['requestDigest'] };
  }
  const derived = declaredFieldDigests({
    agentKind: child.agentKind,
    modelId: child.modelId,
    effortId: child.effortId,
    targetMode: child.targetMode,
  });
  const fields = SETTLEMENT_REQUEST_ROUTE_FIELDS.filter(field => derived[field] !== fieldDigests[field]);
  if (fields.length) return { ok: false, reason: 'host-request-binding-mismatch', missing: [], fields };
  return { ok: true };
}

function hostRouteTarget(child) {
  if (child?.targetMode === 'read-only' && typeof child.projectRoot === 'string' &&
      path.isAbsolute(child.projectRoot)) return child.projectRoot;
  return child?.target;
}

async function hostSettlementRoute(rootDir, record, frame) {
  const missing = [];
  if (!validSettlementRoute(record.settlementRoute)) missing.push('send-intent.settlementRoute');
  if (!safeSequence(record.settlementSequence)) missing.push('send-intent.settlementSequence');
  if (!validSettlementRoute(frame.body.route)) missing.push('dispatch-operation.route');
  if (!isObject(frame.body.order) || Object.keys(frame.body.order).length !== 1 ||
      !safeSequence(frame.body.order.sequence)) missing.push('dispatch-operation.order');
  if (missing.length) return { ok: false, reason: 'host-settlement-evidence-unavailable', missing };
  if (routeKey(record.settlementRoute) !== routeKey(frame.body.route) ||
      record.settlementSequence !== frame.body.order.sequence) {
    return { ok: false, reason: 'host-settlement-evidence-mismatch', missing: [] };
  }

  let child;
  try { child = (await createChildTaskStore({ rootDir }).read({ childId: record.childId })).child; }
  catch { return { ok: false, reason: 'host-settlement-evidence-unavailable', missing: ['child-record'] }; }
  const provider = child?.binding?.provider;
  const model = child?.binding?.model;
  const runtimeDigest = child?.binding?.runtimeDigest;
  if (child?.childId !== record.childId || child?.parentTaskId !== record.parentTaskId ||
      typeof provider !== 'string' || typeof child?.target !== 'string' ||
      typeof child?.agentKind !== 'string' || typeof child?.modelId !== 'string' ||
      typeof child?.effortId !== 'string' || !ACCESS_MODES.includes(child?.targetMode) ||
      (model != null && model !== child.modelId)) {
    return { ok: false, reason: 'host-settlement-evidence-unavailable', missing: ['child-route'] };
  }
  const binding = requestRouteBinding(record, child);
  if (!binding.ok) return binding;
  if (typeof runtimeDigest !== 'string' || !HASH.test(runtimeDigest)) {
    return { ok: false, reason: 'host-runtime-binding-unavailable', missing: ['child-binding.runtimeDigest'] };
  }
  let targetId;
  try { targetId = routeTargetId(hostRouteTarget(child)); }
  catch { return { ok: false, reason: 'host-settlement-evidence-unavailable', missing: ['child-target'] }; }
  const derived = {
    agentKind: child.agentKind,
    provider,
    modelId: child.modelId,
    effortId: child.effortId,
    runtimeDigest,
    accessMode: child.targetMode,
    targetId,
  };
  if (!validSettlementRoute(derived) ||
      routeKey(derived) !== routeKey(record.settlementRoute) ||
      routeKey(derived) !== routeKey(frame.body.route)) {
    return { ok: false, reason: 'host-settlement-evidence-mismatch', missing: [] };
  }
  return { ok: true, route: derived, sequence: record.settlementSequence };
}

function settlementOutcome(receipt, requestedFailureClass) {
  if (!isObject(receipt) || typeof receipt.ok !== 'boolean') throw durableError('settlement receipt invalid');
  if (receipt.ok === true) {
    if (!isObject(receipt.json) || typeof receipt.json.status !== 'string') {
      return { valid: false, reason: 'settlement-status-invalid' };
    }
    if (!SETTLEMENT_SUCCESS_STATUSES.includes(receipt.json.status)) {
      return { valid: false, reason: 'settlement-status-invalid', receiptStatus: receipt.json.status };
    }
    return { valid: true, outcome: receipt.json.status === 'cancelled' ? 'cancelled' : 'completed',
      failureClass: null };
  }
  if (typeof receipt.error !== 'string') throw durableError('settlement failure receipt invalid');
  const failureClass = requestedFailureClass ?? receipt.failureClass ?? receipt.json?.failureClass ?? null;
  if (!FAILURE_CLASSES.includes(failureClass)) {
    throw new TypeError('a failed host settlement needs a known failure class');
  }
  return { valid: true, outcome: 'failed', failureClass };
}

export function createDurableRouteHealthStore({ rootDir, now = kernelClock, fault = async () => {},
  maxRoutes = DURABLE_MAX_ROUTES } = {}) {
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir) || path.resolve(rootDir) !== rootDir ||
      typeof now !== 'function' || typeof fault !== 'function' || !Number.isSafeInteger(maxRoutes) ||
      maxRoutes < 1 || maxRoutes > DURABLE_MAX_ROUTES) throw new TypeError('route health needs a canonical private root and bounded clock/store');
  const file = path.join(rootDir, 'route-health.json');
  async function locked(operation) {
    await safeDirectory(rootDir);
    await checkPrivateRoot(rootDir);
    return withJournalLock(rootDir, async () => {
      await checkPrivateRoot(rootDir);
      const clock = checkedClock(await now());
      const state = await readDurableFile(file);
      if (state.routes.length > maxRoutes) throw durableError('store route limit exceeded');
      return operation(state, clock);
    });
  }
  async function publishState(state) {
    await checkPendingBound(rootDir);
    const payload = { schema: DURABLE_SCHEMA, routes: state.routes, settlements: state.settlements };
    const checksum = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const bytes = Buffer.from(JSON.stringify({ ...payload, checksum }));
    if (bytes.length > DURABLE_MAX_BYTES) throw durableError('store size limit reached');
    await publishFile(file, bytes, { replace: true, fault });
  }
  function applyDurableOutcome(row, event, clock) {
    row.updatedTick = clock.monotonicMs;
    const increment = field => {
      if (row[field] === DURABLE_COUNT_MAX) row.countsSaturated = true;
      else row[field] += 1;
    };
    increment('attempts');
    if (event.outcome === 'completed') {
      increment('completions');
      if (event.followUp) increment('followUps');
      row.streak = 0; row.lastOutcome = 'completed'; row.cooldownTick = null; row.cooldownClass = null;
    } else if (event.outcome === 'failed') {
      increment('failures'); increment('streak'); row.lastOutcome = 'failed';
      row.lastFailureClass = event.failureClass;
      if (row.streak >= COOLDOWN_POLICY.consecutiveFailures) {
        const duration = Math.min(COOLDOWN_POLICY.maxMs,
          COOLDOWN_POLICY.baseMs * (2 ** Math.min(16, row.streak - COOLDOWN_POLICY.consecutiveFailures)));
        row.cooldownTick = clock.monotonicMs + duration; row.cooldownClass = event.failureClass;
      }
    }
    row.recent.push({ id: event.id, ...(event.seq === undefined ? {} : { seq: event.seq }),
      bootId: clock.bootId, at: clock.monotonicMs, outcome: event.outcome,
      failureClass: event.failureClass ?? null, followUp: event.followUp === true,
      recoveryMs: event.recoveryMs ?? null });
    if (row.recent.length > MAX_OBSERVATIONS) row.recent.shift();
  }
  function ensureRouteRow(state, key, clock) {
    let row = state.routes.find(entry => entry.key === key);
    if (!row) {
      if (state.routes.length >= maxRoutes) {
        const evict = state.routes.findIndex(entry => !ambiguousClock(entry, clock) &&
          (entry.bootId !== clock.bootId || entry.cooldownTick === null ||
            entry.cooldownTick <= clock.monotonicMs));
        if (evict < 0) throw durableError('store full of held cooldowns');
        state.routes.splice(evict, 1);
      }
      row = { key, bootId: clock.bootId, updatedTick: clock.monotonicMs, attempts: 0, completions: 0,
        followUps: 0, failures: 0, streak: 0, countsSaturated: false, lastOutcome: null,
        lastFailureClass: null, cooldownTick: null, cooldownClass: null, recent: [] };
      state.routes.push(row);
    }
    if (ambiguousClock(row, clock)) throw durableError('clock ambiguous');
    if (row.bootId !== clock.bootId) {
      row.bootId = clock.bootId;
      row.cooldownTick = null;
      row.cooldownClass = null;
    }
    return row;
  }
  async function view() {
    // A view is point-in-time evidence. Production must reload and bind it to
    // the current grant, admission and dispatch decision; it is not a lease.
    try {
      return await locked((state, clock) => {
        const routes = new Map(state.routes.map(row => [row.key, row]));
        return Object.freeze({ status: 'ready', settlementCount: state.settlements.length,
          snapshot: key => !validRouteKey(key)
            ? durableUnknown(key, 'invalid-route-key') : durableSnapshot(routes.get(key), key, clock) });
      });
    } catch (error) {
      const reason = error?.message === 'route health store corrupt' ? 'store-corrupt'
        : error?.message === 'route health store version unsupported' ? 'store-version-unsupported' : 'store-unavailable';
      return Object.freeze({ status: 'unavailable', reason, snapshot: key => durableUnknown(key, reason) });
    }
  }
  async function record({ id, key, outcome, failureClass = null, recoveryMs = null, followUp = false } = {}) {
    if (!isId(id) || !validRouteKey(key) || !validObservation({ id, at: 0, bootId: '00000000-0000-0000-0000-000000000000',
      outcome, failureClass, recoveryMs, followUp })) {
      throw new TypeError('route health needs a bounded exact observation');
    }
    return locked(async (state, clock) => {
      const rows = state.routes;
      let row = rows.find(entry => entry.key === key);
      if (row && ambiguousClock(row, clock)) throw durableError('clock ambiguous');
      const previous = row?.recent.find(event => event.id === id);
      if (previous) {
        if (previous.outcome !== outcome || previous.failureClass !== failureClass ||
            previous.recoveryMs !== recoveryMs || previous.followUp !== followUp) throw durableError('observation id conflict');
        // A prior publication may have renamed its file and failed before the
        // directory fsync. Confirm that boundary before acknowledging a retry.
        await syncDirectory(rootDir);
        await fault('retry-directory-synced');
        return durableSnapshot(row, key, clock);
      }
      row = ensureRouteRow(state, key, clock);
      applyDurableOutcome(row, { id, outcome, failureClass, recoveryMs, followUp }, clock);
      // Keep least recently observed routes first for bounded eviction.
      rows.splice(rows.indexOf(row), 1);
      rows.push(row);
      await publishState(state);
      return durableSnapshot(row, key, clock);
    });
  }
  async function recordSettlement({ parentTaskId, intentId, failureClass = null, recoveryMs = null,
    followUp = false, maxJournalPages = DURABLE_MAX_JOURNAL_PAGES, ...unexpected } = {}) {
    if (Object.keys(unexpected).length) {
      throw new TypeError('route health settlement derives its route from host evidence; caller route keys and evidence are not accepted');
    }
    if (!Number.isSafeInteger(maxJournalPages) || maxJournalPages < 1 || maxJournalPages > 32) {
      throw new TypeError('route health settlement needs a bounded journal scan');
    }
    if (failureClass !== null && !FAILURE_CLASSES.includes(failureClass)) {
      throw new TypeError('route health settlement failure class is unknown');
    }
    if (recoveryMs !== null && (!Number.isSafeInteger(recoveryMs) || recoveryMs < 0 || recoveryMs > 604_800_000)) {
      throw new TypeError('route health settlement recovery time is invalid');
    }
    if (typeof followUp !== 'boolean') throw new TypeError('route health settlement follow-up must be boolean');

    await safeDirectory(rootDir);
    await checkPrivateRoot(rootDir);
    const intent = await readHostSendIntent(rootDir, parentTaskId, intentId);
    if (intent.settlementIdentityUnavailable === true) {
      return Object.freeze({ status: 'held', reason: intent.settlementIdentityReason ??
        'settlement-identity-unavailable', parentTaskId, intentId, operationId: intent.operationId });
    }
    const applied = settlementOutcome(intent.receipt, failureClass);
    if (!applied.valid) {
      return Object.freeze({ status: 'held', reason: applied.reason,
        ...(applied.receiptStatus === undefined ? {} : { receiptStatus: applied.receiptStatus }),
        parentTaskId, intentId, operationId: intent.operationId });
    }
    const frame = await readHostDispatchFrame(rootDir, intent, maxJournalPages);
    const evidence = await hostSettlementRoute(rootDir, intent, frame);
    if (!evidence.ok) {
      return Object.freeze({ status: 'held', reason: evidence.reason, missing: evidence.missing,
        ...(evidence.fields ? { fields: evidence.fields } : {}),
        parentTaskId, intentId, operationId: intent.operationId });
    }
    const key = routeKey(evidence.route);
    const settlement = {
      namespace: SETTLEMENT_NAMESPACE,
      parentTaskId,
      intentId,
      operationId: intent.operationId,
      childId: intent.childId,
      promptMessageId: intent.promptMessageId,
      requestDigest: intent.requestDigest,
      inputsDigest: intent.inputsDigest ?? null,
      receiptDigest: digest(JSON.stringify(intent.receipt)),
      journalSeq: frame.seq,
      journalHash: frame.hash,
      evidenceId: frame.body.evidenceId,
      keyDigest: digest(key),
      routeDigest: digest(JSON.stringify(evidence.route)),
      sequence: evidence.sequence,
      outcome: applied.outcome,
      failureClass: applied.failureClass,
      recoveryMs,
      followUp,
    };
    const settlementDigest = digest(JSON.stringify(settlement));

    return locked(async (state, clock) => {
      const row = ensureRouteRow(state, key, clock);
      const existing = state.settlements.find(entry => entry.operationId === intent.operationId);
      if (existing) {
        if (existing.settlementDigest !== settlementDigest || existing.keyDigest !== settlement.keyDigest ||
            existing.routeDigest !== settlement.routeDigest || existing.sequence !== settlement.sequence) {
          throw durableError('settlement conflict');
        }
        await syncDirectory(rootDir);
        await fault('retry-directory-synced');
        return durableSnapshot(row, key, clock);
      }
      const ordered = state.settlements.find(entry => entry.sequence === settlement.sequence);
      if (ordered) {
        return Object.freeze({ status: 'held', reason: 'settlement-order-conflict',
          parentTaskId, intentId, operationId: intent.operationId, sequence: settlement.sequence,
          existingOperationId: ordered.operationId });
      }
      const latest = state.settlements.filter(entry => entry.keyDigest === settlement.keyDigest)
        .reduce((max, entry) => max === null || entry.sequence > max.sequence ? entry : max, null);
      if (latest && settlement.sequence <= latest.sequence) {
        return Object.freeze({ status: 'held', reason: 'stale-settlement',
          parentTaskId, intentId, operationId: intent.operationId, sequence: settlement.sequence,
          latestSequence: latest.sequence, latestOperationId: latest.operationId });
      }
      if (state.settlements.length >= DURABLE_MAX_SETTLEMENTS) throw durableError('settlement ledger full');
      applyDurableOutcome(row, { id: intent.operationId, seq: frame.seq, outcome: applied.outcome,
        failureClass: applied.failureClass, recoveryMs, followUp }, clock);
      state.settlements.push({
        operationId: intent.operationId,
        settlementDigest,
        keyDigest: settlement.keyDigest,
        routeDigest: settlement.routeDigest,
        sequence: settlement.sequence,
        journalSeq: frame.seq,
        journalHash: frame.hash,
        evidenceId: frame.body.evidenceId,
        outcome: applied.outcome,
        failureClass: applied.failureClass,
        recoveryMs,
        followUp,
        bootId: clock.bootId,
        at: clock.monotonicMs,
      });
      state.routes.splice(state.routes.indexOf(row), 1);
      state.routes.push(row);
      await publishState(state);
      return durableSnapshot(row, key, clock);
    });
  }
  return Object.freeze({ record, recordSettlement, view });
}

// The explanation a UI or a log shows. Every field is a separate fact: rank,
// effort, readiness and health are never blended into one "score".
export function explainRoute({ key, rank, effortId, runtimeReady, granted, capacity, health } = {}) {
  const snapshot = health ?? { state: "unknown", provisional: true, attempts: 0, cooling: false,
    cooldownUntil: null, cooldownClass: null, lastFailureClass: null };
  // Unknown capacity is not available capacity. Only a positive integer proves
  // there is room to dispatch.
  const reasons = eligibilityRefusalReasons({ runtimeReady, granted, capacity });
  if (snapshot.cooling) {
    if (snapshot.holdReason) reasons.push(`health-unavailable:${snapshot.holdReason}`);
    else reasons.push(`cooling-down:${snapshot.cooldownClass ?? "unknown"}:until-${new Date(snapshot.cooldownUntil).toISOString()}`);
  }
  if (snapshot.state === "unknown") reasons.push("health-unknown");
  if (snapshot.provisional && snapshot.state !== "unknown") reasons.push("health-provisional");
  return {
    key,
    rank: Number.isSafeInteger(rank) ? rank : null,
    effortId: effortId ?? null,
    runtimeReady: runtimeReady === true,
    granted: granted === true,
    capacity: Number.isSafeInteger(capacity) ? capacity : null,
    health: snapshot.state,
    healthProvisional: snapshot.provisional === true,
    cooldownUntil: snapshot.cooldownUntil,
    lastFailureClass: snapshot.lastFailureClass,
    eligible: runtimeReady === true && granted === true && Number.isSafeInteger(capacity) && capacity >= 1 &&
      snapshot.cooling !== true,
    reasons,
  };
}

// Deterministic selection. Eligibility comes from admission, grant and capacity;
// health only removes a route that is currently cooling. Rank is the owner's
// order, and the tie-break is the route key, so the same inputs always select
// the same route.
export function selectRoute({ candidates = [], health, now = () => Date.now() } = {}) {
  if (!Array.isArray(candidates)) throw new TypeError("selection needs a candidate list");
  const evaluated = [];
  for (const input of candidates) {
    if (!isObject(input)) {
      throw new TypeError("each candidate needs an exact route key");
    }
    // A health callback is supplied by the host. Capture the candidate first
    // so it cannot change the selected tuple after the key check.
    const candidate = { ...input };
    if (isObject(candidate.pauseDecision)) candidate.pauseDecision = Object.freeze({ ...candidate.pauseDecision });
    Object.freeze(candidate);
    if (typeof candidate.key !== "string") throw new TypeError("each candidate needs an exact route key");
    const pause = pauseDecisionState(candidate.pauseDecision);
    let bindingProblem = validRouteKey(candidate.key) ? null : 'route-key-invalid';
    if (bindingProblem === null) {
      try { if (routeKey(candidate) !== candidate.key) bindingProblem = 'route-key-mismatch'; }
      catch { bindingProblem = 'route-tuple-invalid'; }
    }
    if (bindingProblem !== null) {
      evaluated.push({ key: candidate.key, eligible: false,
        reasons: [bindingProblem, ...pauseRefusalReasons(pause), ...eligibilityRefusalReasons(candidate)], candidate });
      continue;
    }
    let snapshot = null;
    if (health != null) {
      try {
        const observed = typeof health.snapshot === 'function' ? health.snapshot(candidate.key) : null;
        if (!isObject(observed)) throw Error('invalid snapshot');
        snapshot = Object.freeze({ ...observed });
        if (snapshot.key !== candidate.key || typeof snapshot.cooling !== 'boolean' ||
            !HEALTH_STATES.includes(snapshot.state) ||
            (snapshot.holdReason != null && (typeof snapshot.holdReason !== 'string' || !snapshot.holdReason)) ||
            (snapshot.state === 'cooling-down' && !snapshot.cooling) ||
            (snapshot.cooling && snapshot.state !== 'cooling-down' && !snapshot.holdReason) ||
            (snapshot.cooling && !snapshot.holdReason &&
              (!Number.isFinite(snapshot.cooldownUntil) || Math.abs(snapshot.cooldownUntil) > 8_640_000_000_000_000)))
          throw Error('invalid snapshot');
      } catch {
        evaluated.push({ key: candidate.key, eligible: false,
          reasons: [...pauseRefusalReasons(pause), 'health-snapshot-unavailable',
            ...eligibilityRefusalReasons(candidate)], candidate });
        continue;
      }
    }
    const explained = explainRoute({ ...candidate, health: snapshot });
    // A paused route is the owner's decision, not an unavailable route. The
    // selector must honour it, or wiring the selector would dispatch work the
    // owner explicitly paused. An unreadable decision is not a pause, but it
    // is not a release either: the owner state is unknown, so the route is
    // withheld and the reason names the unreadable decision rather than
    // claiming the owner paused it.
    evaluated.push({ ...explained,
      eligible: explained.eligible && pause.available && !pause.paused,
      reasons: [...pauseRefusalReasons(pause), ...explained.reasons],
      candidate });
  }
  const eligible = evaluated.filter((entry) => entry.eligible);
  eligible.sort((left, right) => {
    const leftRank = left.rank ?? Number.MAX_SAFE_INTEGER;
    const rightRank = right.rank ?? Number.MAX_SAFE_INTEGER;
    if (leftRank !== rightRank) return leftRank - rightRank;
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  });
  return {
    selected: eligible[0]?.candidate ?? null,
    selectedKey: eligible[0]?.key ?? null,
    // Every skipped route keeps its own reason, so "why not this one" is
    // answerable without guessing.
    skipped: evaluated.filter((entry) => !entry.eligible)
      .map((entry) => ({ key: entry.key, reasons: entry.reasons })),
    considered: evaluated.length,
    at: new Date(now()).toISOString(),
  };
}

// A roster entry is a set of independent facts. Pause, rank, effort, capacity
// and admission each answer a different question, and a UI that blends them
// cannot explain why a route is unavailable. `paused` is the owner's decision;
// it is not a failed admission and not a revocation. An unreadable decision is
// a third thing again: the owner state is unknown, so `paused` is null and the
// route is unavailable without being reported as paused.
export function describeRosterEntry({ key, agentKind, modelId, effortId, rank, runtimeReady, granted,
  capacity, pauseDecision, health } = {}) {
  const pause = pauseDecisionState(pauseDecision);
  const paused = pause.available ? pause.paused : null;
  const explained = explainRoute({ key, rank, effortId, runtimeReady, granted, capacity, health });
  return {
    key,
    agentKind: agentKind ?? null,
    modelId: modelId ?? null,
    effortId: effortId ?? null,
    // Independent facts, never collapsed into one score.
    rank: explained.rank,
    runtimeReady: explained.runtimeReady,
    granted: explained.granted,
    capacity: explained.capacity,
    health: explained.health,
    paused,
    pauseReason: paused === true ? pause.reason : null,
    // A paused route is deliberately unavailable; it is not "failing". An
    // unreadable decision is unavailable for a different reason: nobody has
    // released it.
    eligible: explained.eligible && paused === false,
    reasons: [...pauseRefusalReasons(pause), ...explained.reasons],
  };
}

// A selection may only dispatch the exact tuple the owner asked for. A near
// miss is a refusal, never a silent substitution: swapping the model or effort
// would answer a different question and spend a different budget.
export function assertNoSubstitution({ requested, selected } = {}) {
  if (!isObject(requested) || !isObject(selected)) return { ok: false, reason: "missing-tuple" };
  for (const field of ["agentKind", "provider", "modelId", "effortId", "runtimeDigest", "accessMode", "targetId"]) {
    if (requested[field] === undefined || requested[field] === null) return { ok: false, reason: `requested-${field}-missing` };
    if (selected[field] !== requested[field]) {
      return { ok: false, reason: "tuple-substituted", field,
        requested: requested[field], selected: selected[field] ?? null };
    }
  }
  try { routeKey(requested); } catch { return { ok: false, reason: "invalid-requested-tuple" }; }
  return { ok: true, reason: null };
}
