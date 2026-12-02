// Bounded, content-free per-stage route timings.
//
// A row names the route, the stage, the elapsed milliseconds and the time. It
// never contains a prompt, a reply, a provider session identity, a credential
// or other private content. An optional random attempt ID and hash of
// the host-owned child ID allow related startup stages to be joined locally.
//
// The file is owner-private and bounded. On reaching the limit it starts a
// fresh trace with a truncation marker, so future launches remain observable.
// An unwritable file never fails a route: timing is not load-bearing.
import fs from 'node:fs';
import path from 'node:path';

export const ROUTE_TIMING_STAGES = Object.freeze({
  send: Object.freeze(['grant-read', 'admission', 'child-create', 'session-creation', 'prompt-delivery',
    'prompt-write', 'settlement', 'receipt', 'attempt-grant-check', 'attempt-routing', 'attempt-host-admission',
    'attempt-after-child', 'attempt-child-bound', 'attempt-finished', 'adapter-phase',
    'admission-readiness', 'admission-readiness-reused', 'admission-child-read',
    'admission-intent', 'admission-target', 'admission-route-health', 'admission-lane',
    'follow-up-binding', 'queue-persist', 'queue-recover']),
  list: Object.freeze(['store-list', 'worktree-verify', 'orphan-reconciliation', 'page-readback', 'total', 'codex-total', 'queue-recover', 'panel-render']),
  observe: Object.freeze(['store-read', 'snapshot', 'total']),
  read: Object.freeze(['store-read', 'total', 'queue-recover']),
  'claude-trusted-host': Object.freeze(['installation', 'settings', 'credential', 'source', 'confinement',
    'auth', 'descriptor', 'registration', 'grant-refresh']),
});

const CLAUDE_REFRESH_REASONS = new Set(['deadline', 'timeout', 'transient-execution', 'execution-failed',
  'not-signed-in', 'invalid-response', 'proof-failed', 'runtime-unavailable', 'runtime-identity-changed',
  'route-retired', 'route-registration-refused', 'executable-refused']);

export function claudeRefreshDiagnostic(stage, reason) {
  return { stage: ROUTE_TIMING_STAGES['claude-trusted-host'].includes(stage) ? stage : 'grant-refresh',
    reason: CLAUDE_REFRESH_REASONS.has(reason) ? reason : 'proof-failed' };
}

const MAX_FILE_BYTES = 2n * 1024n * 1024n;
const TIMING_FILES = new Set(['route-timings.jsonl', 'startup-timings.jsonl', 'council-startup-timings.jsonl',
  'journal-lock-holds.jsonl', 'trusted-host-route-timings.jsonl']);

export function recordTrustedHostRouteCheck(rootDir, { agent, trigger, check, stage, elapsedMs, result }) {
  if (typeof agent !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(agent) ||
      !['startup', 'model-refresh', 'manual'].includes(trigger) ||
      !Number.isSafeInteger(check) || check < 1 ||
      !['begin', 'descriptor', 'registration', 'settled', 'wait-deadline'].includes(stage) ||
      !Number.isFinite(elapsedMs) || elapsedMs < 0 ||
      ![null, 'ready', 'held', 'error', 'timeout'].includes(result)) return false;
  return appendTimingRow(rootDir, 'trusted-host-route-timings.jsonl', JSON.stringify({
    at: new Date().toISOString(), agent, trigger, check, stage,
    elapsedMs: Math.round(elapsedMs), ...(result === null ? {} : { result }),
  }) + '\n');
}

export function appendTimingRow(rootDir, name, row) {
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir) || !TIMING_FILES.has(name) ||
      typeof row !== 'string' || !row.endsWith('\n')) return false;
  const marker = JSON.stringify({ at: new Date().toISOString(), event: 'timing-history-truncated' }) + '\n';
  if (BigInt(Buffer.byteLength(marker) + Buffer.byteLength(row)) > MAX_FILE_BYTES) return false;
  try {
    const fd = fs.openSync(path.join(rootDir, name), fs.constants.O_WRONLY | fs.constants.O_APPEND |
      fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
    try {
      const st = fs.fstatSync(fd, { bigint: true });
      if (!st.isFile() || st.nlink !== 1n || st.uid !== BigInt(process.getuid()) || st.mode & 0o077n) return false;
      if (st.size + BigInt(Buffer.byteLength(row)) > MAX_FILE_BYTES) {
        fs.ftruncateSync(fd, 0);
        fs.writeFileSync(fd, marker + row);
      } else fs.writeFileSync(fd, row);
    } finally { fs.closeSync(fd); }
    return true;
  } catch { return false; }
}
const ADAPTER_PHASES = new Set(['pre-protocol', 'review-snapshot', 'review-identity', 'review-persistence',
  'runtime-verification', 'transport-launch',
  'protocol-initialize', 'protocol-authentication', 'session-open', 'model-configuration']);
const stageAllowed = (route, stage) =>
  Array.isArray(ROUTE_TIMING_STAGES[route]) && ROUTE_TIMING_STAGES[route].includes(stage);

export function recordRouteTiming(rootDir, route, stage, elapsedMs, context = null) {
  try {
    if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir)) return false;
    if (!stageAllowed(route, stage)) return false;
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return false;
    const attemptId = typeof context?.attemptId === 'string' && /^at_[a-f0-9]{32}$/.test(context.attemptId)
      ? context.attemptId : null;
    const agentKind = typeof context?.agentKind === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(context.agentKind)
      ? context.agentKind : null;
    const childRef = typeof context?.childRef === 'string' && /^[a-f0-9]{64}$/.test(context.childRef)
      ? context.childRef : null;
    const adapterPhase = ADAPTER_PHASES.has(context?.adapterPhase) ? context.adapterPhase : null;
    const metric = value => Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
    const hostCpuMs = metric(context?.hostCpuMs), hostEventLoopActiveMs = metric(context?.hostEventLoopActiveMs);
    const orphanCount = route === 'list' && stage === 'orphan-reconciliation' &&
      Number.isSafeInteger(context?.orphanCount) && context.orphanCount >= 0 && context.orphanCount <= 1_000_000
      ? context.orphanCount : null;
    // The list path reuses a derived summary for every child that did not
    // change. These counters say whether a poll reads records or reuses what
    // it already derived.
    const listStage = route === 'list' && stage === 'store-list';
    const count = value => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000 ? value : null;
    const reused = listStage ? count(context?.reused) : null;
    const derived = listStage ? count(context?.derived) : null;
    // The store keeps every task's children in one directory. These counters
    // say how much of a poll was spent on children that belong to another
    // task, how much on deriving a changed child, and which single child was
    // the slowest. They name no child and no content.
    const scanned = listStage ? count(context?.scanned) : null;
    const skipped = listStage ? count(context?.skipped) : null;
    const poisoned = listStage ? count(context?.poisoned) : null;
    const deriveWorkerMs = listStage ? metric(context?.deriveWorkerMs) : null;
    const slowestChildMs = listStage ? metric(context?.slowestChildMs) : null;
    // The poll waits for the root journal lock, which the agents' writers also
    // hold. These counters say whether the poll waited for it, whether it gave
    // up and served the last locked projection, and how deep the lock queue
    // was when the poll asked for it.
    const lockWaitMs = listStage ? metric(context?.lockWaitMs) : null;
    const lockBusy = listStage ? count(context?.lockBusy) : null;
    const servedStale = listStage ? count(context?.servedStale) : null;
    const staleAgeMs = listStage ? metric(context?.staleAgeMs) : null;
    const queueDepth = listStage ? count(context?.queueDepth) : null;
    const lockQueueMs = listStage ? metric(context?.lockQueueMs) : null;
    const lockSetupMs = listStage ? metric(context?.lockSetupMs) : null;
    const lockFlockMs = listStage ? metric(context?.lockFlockMs) : null;
    const lockBodyMs = listStage ? metric(context?.lockBodyMs) : null;
    const lockTotalMs = listStage ? metric(context?.lockTotalMs) : null;
    const lockQueueDepth = listStage ? count(context?.lockQueueDepth) : null;
    const listCoalesced = listStage && typeof context?.listCoalesced === 'boolean' ? context.listCoalesced : null;
    // The renderer reports what one panel poll cost it. The numbers are
    // durations and counts only; they name no session and no content.
    const panelStage = route === 'list' && stage === 'panel-render';
    const panelRenderMs = panelStage ? metric(context?.panelRenderMs) : null;
    const panelListMs = panelStage ? metric(context?.panelListMs) : null;
    const panelCards = panelStage ? count(context?.panelCards) : null;
    const panelRebuilt = panelStage ? count(context?.panelRebuilt) : null;
    const claudeReason = route !== 'claude-trusted-host' ? null :
      context?.reason === 'completed' ? 'completed' : claudeRefreshDiagnostic(stage, context?.reason).reason;
    const failedStage = claudeReason !== null && stage === 'grant-refresh' && context?.failedStage != null
      ? claudeRefreshDiagnostic(context.failedStage, claudeReason).stage : null;
    const row = JSON.stringify({ at: new Date().toISOString(), route, stage,
      ...(claudeReason === null ? {} : { reason: claudeReason }),
      ...(failedStage === null ? {} : { failedStage }),
      elapsedMs: Math.round(elapsedMs), ...(attemptId === null ? {} : { attemptId }),
      ...(agentKind === null ? {} : { agentKind }), ...(childRef === null ? {} : { childRef }),
      ...(adapterPhase === null ? {} : { adapterPhase }), ...(hostCpuMs === null ? {} : { hostCpuMs }),
      ...(hostEventLoopActiveMs === null ? {} : { hostEventLoopActiveMs }),
      ...(orphanCount === null ? {} : { orphanCount }),
      ...(reused === null ? {} : { reused }), ...(derived === null ? {} : { derived }),
      ...(scanned === null ? {} : { scanned }), ...(skipped === null ? {} : { skipped }),
      ...(poisoned === null ? {} : { poisoned }), ...(deriveWorkerMs === null ? {} : { deriveWorkerMs }),
      ...(slowestChildMs === null ? {} : { slowestChildMs }),
      ...(lockWaitMs === null ? {} : { lockWaitMs }), ...(lockBusy === null ? {} : { lockBusy }),
      ...(servedStale === null ? {} : { servedStale }), ...(staleAgeMs === null ? {} : { staleAgeMs }),
      ...(queueDepth === null ? {} : { queueDepth }),
      ...(lockQueueMs === null ? {} : { lockQueueMs }), ...(lockSetupMs === null ? {} : { lockSetupMs }),
      ...(lockFlockMs === null ? {} : { lockFlockMs }), ...(lockBodyMs === null ? {} : { lockBodyMs }),
      ...(lockTotalMs === null ? {} : { lockTotalMs }), ...(lockQueueDepth === null ? {} : { lockQueueDepth }),
      ...(listCoalesced === null ? {} : { listCoalesced }),
      ...(panelRenderMs === null ? {} : { panelRenderMs }), ...(panelListMs === null ? {} : { panelListMs }),
      ...(panelCards === null ? {} : { panelCards }), ...(panelRebuilt === null ? {} : { panelRebuilt }) }) + '\n';
    return appendTimingRow(rootDir, 'route-timings.jsonl', row);
  } catch {
    return false;
  }
}

// A small helper for the call sites: it measures one stage and records it.
export function routeStage(rootDir, route, stage) {
  const startedAt = Date.now();
  return function stop(context = null) {
    recordRouteTiming(rootDir, route, stage, Date.now() - startedAt, context);
  };
}
