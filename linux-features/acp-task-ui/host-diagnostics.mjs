// Host-owned, read-only diagnostics for ACP sessions.
//
// An ACP agent confined to a read-only project mount cannot answer "why was
// that send slow" from its checkout alone, and a harness with its own PID
// namespace cannot see the host at all. This service gives an authorized
// session a small, structured set of live host facts without giving it a shell.
//
// The boundary is the shape of the module, not a promise in a prompt:
//
//   * There is no generic reader. Every operation is a named collector with a
//     fixed, validated filter set; an unknown operation or filter is refused.
//   * It reads only `/proc` and a fixed set of counters. It never writes,
//     starts a child process, signals or opens a socket, so "read-only" is
//     not a policy the caller could talk its way past.
//   * Grants come from the host. A caller supplies a session id and an
//     operation; the task, the permitted categories and the expiry come from
//     the recorded grant, never from request text.
//   * Process rows carry identity and resource use only. Environment, raw
//     arguments and memory contents are never read, so they cannot leak.
//   * Every result says where it came from, when, and what it could not
//     collect. An unavailable metric is never reported as zero.
//
// The host service enables worker isolation for production collectors, so it
// can enforce its response deadline when synchronous filesystem I/O stalls. A
// timed-out worker remains counted until its exit has actually been observed.

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

export const HOST_DIAGNOSTICS_SCHEMA = 1;

export const DIAGNOSTIC_OPERATIONS = Object.freeze([
  'host-resource-summary', 'process-inventory', 'lifecycle-timing', 'diagnostic-events', 'network-health',
]);

// `ok` and `partial` carry data. The rest are refusals or failures and are
// distinguishable so an agent cannot read a denial as an empty result.
export const DIAGNOSTIC_STATUSES = Object.freeze([
  'ok', 'partial', 'denied', 'unavailable', 'stale', 'timeout', 'revoked',
]);

export const DIAGNOSTIC_LIMITS = Object.freeze({
  maxProcesses: 256,
  maxPidFilter: 64,
  maxEvents: 200,
  maxBytes: 64 * 1024,
  maxConcurrency: 2,
  sourceDeadlineMs: 750,
  totalDeadlineMs: 2_000,
  maxAccessRows: 256,
  maxCommChars: 64,
});

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const FILTERS = Object.freeze({
  'host-resource-summary': Object.freeze([]),
  'process-inventory': Object.freeze(['pids', 'limit']),
  'lifecycle-timing': Object.freeze(['key', 'detail']),
  'diagnostic-events': Object.freeze(['component', 'sinceMs', 'limit']),
  'network-health': Object.freeze([]),
});
const TIMING_DETAIL = Object.freeze(['summary', 'stages']);
const EVENT_COMPONENTS = Object.freeze(['dispatch', 'startup', 'grant', 'session']);
// A strict field allowlist. The previous version copied any field whose value
// happened to look like an identifier, which let a one-word `message` and a
// secret-shaped value under an arbitrary key through. Only these names survive,
// whatever their value looks like.
const EVENT_FIELDS = Object.freeze(['at', 'component', 'outcome', 'kind', 'phase', 'reason', 'code',
  'sessionId', 'childId', 'taskId', 'intentId', 'jobId', 'turnId']);
// The real grant-log producer writes `type`, `conversationId` and `threadId`,
// not `component`/`taskId`. A scope check that only looks for `taskId` never
// fires on a real row, so the producer's own names are the ones that count.
// Every type the grant-log producer actually emits. A refusal is the evidence an
// investigator most often needs, so it must not be missing from a filtered
// request just because it was not listed.
const EVENT_PRODUCER_TYPES = Object.freeze({
  'grant-prepare': 'grant', 'grant-commit': 'grant', 'grant-abort': 'grant',
  'grant-revoke': 'grant', 'grant-refused': 'grant',
  'dispatch': 'dispatch', 'dispatch-ack': 'dispatch', 'dispatch-settled': 'dispatch',
  'dispatch-refused': 'dispatch',
  'startup': 'startup', 'session': 'session',
});
// A bounded tail read limits bytes and parsing work, but a synchronous read on
// slow storage is not time-bounded by this limit.
const MAX_DIAGNOSTIC_FILE_BYTES = 512 * 1024;
const WORKER_PROTOCOL = 'acp-host-diagnostics-collector-v1';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isId = (value) => typeof value === 'string' && ID.test(value);

function sanitizeText(value, limit = DIAGNOSTIC_LIMITS.maxCommChars) {
  if (typeof value !== 'string') return null;
  // Control characters would let a process name rewrite a terminal or a log.
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim();
  return cleaned ? cleaned.slice(0, limit) : null;
}

function parseProcStat(source) {
  const close = source.lastIndexOf(')');
  if (close < 0) return null;
  const open = source.indexOf('(');
  if (open < 0 || open > close) return null;
  const fields = source.slice(close + 2).trim().split(/\s+/u);
  if (fields.length < 22) return null;
  const values = {
    state: fields[0],
    parentPid: Number(fields[1]),
    startTicks: Number(fields[19]),
    userTicks: Number(fields[11]),
    systemTicks: Number(fields[12]),
    residentPages: Number(fields[21]),
  };
  for (const [key, value] of Object.entries(values).filter(([key]) => key !== 'state')) {
    if (!Number.isSafeInteger(value) || value < 0) return null;
  }
  if (!/^[A-Za-z]$/u.test(values.state)) return null;
  return { ...values, comm: sanitizeText(source.slice(open + 1, close)) };
}

// Read at most the last `limit` bytes. A partial leading line is dropped by the
// JSON parse in the caller, which is the intended behaviour.
function readTail(file, limit) {
  // A FIFO with no writer would otherwise block the host event loop before its
  // deadline can run. Never follow a log's final symlink or read a device.
  // Pre-checking the entry also avoids opening an already-present device; the
  // identity comparison below detects a replacement between lookup and open.
  const entry = fs.lstatSync(file, { bigint: true });
  if (!entry.isFile()) throw new Error('diagnostic log is not a regular file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || entry.dev !== before.dev || entry.ino !== before.ino ||
        before.size < 0n || before.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('diagnostic log is not a bounded regular file');
    }
    const size = Number(before.size);
    const length = Math.min(limit, size);
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const count = fs.readSync(fd, buffer, offset, length - offset, size - length + offset);
      if (count === 0) throw new Error('diagnostic log changed during read');
      offset += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    const named = fs.lstatSync(file, { bigint: true });
    if (!named.isFile() || named.dev !== before.dev || named.ino !== before.ino ||
        after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
      throw new Error('diagnostic log changed during read');
    }
    // `omitted` is the difference between "no matching rows" and "no matching
    // rows in the part we read". Reporting the second as the first would let an
    // investigator read omitted evidence as absence.
    return { text: buffer.toString('utf8'), omittedBytes: size - length };
  } finally { fs.closeSync(fd); }
}

function readProcessRow(procRoot, pid, pageSize) {
  const directory = path.join(procRoot, String(pid));
  try {
    const source = fs.readFileSync(path.join(directory, 'stat'), 'utf8');
    const parsed = parseProcStat(source);
    const open = source.indexOf('(');
    if (!parsed || open < 0 || Number(source.slice(0, open).trim()) !== pid) {
      return { state: 'unknown-unreadable', row: null };
    }
    let uid = null;
    try { uid = fs.statSync(directory).uid; } catch { uid = null; }
    return { state: 'observed', row: {
      pid,
      parentPid: parsed.parentPid,
      startTicks: parsed.startTicks,
      state: parsed.state,
      zombie: parsed.state === 'Z',
      comm: parsed.comm,
      uid,
      residentBytes: parsed.residentPages * pageSize,
      cpuTicks: parsed.userTicks + parsed.systemTicks,
    } };
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ESRCH') {
      // A missing stat file is not enough if the PID directory still exists
      // or has already been reused. Even an absent directory only describes
      // this proc view; it does not prove the process exited.
      try { fs.statSync(directory); }
      catch (directoryError) {
        if (directoryError?.code === 'ENOENT' || directoryError?.code === 'ESRCH') {
          return { state: 'unknown-not-observed', row: null };
        }
      }
    }
    return { state: 'unknown-unreadable', row: null };
  }
}

function readMeminfo(procRoot) {
  const text = fs.readFileSync(path.join(procRoot, 'meminfo'), 'utf8');
  const values = {};
  for (const line of text.split('\n')) {
    const match = /^(\w+):\s+(\d+)\s*kB$/u.exec(line);
    if (match) values[match[1]] = Number(match[2]) * 1024;
  }
  return values;
}

function readLoadavg(procRoot) {
  const [one, five, fifteen] = fs.readFileSync(path.join(procRoot, 'loadavg'), 'utf8').trim().split(/\s+/u);
  const parsed = [one, five, fifteen].map(Number);
  return parsed.every((value) => Number.isFinite(value)) ? { one: parsed[0], five: parsed[1], fifteen: parsed[2] } : null;
}

function readCpuTotals(procRoot) {
  const line = fs.readFileSync(path.join(procRoot, 'stat'), 'utf8').split('\n').find((row) => row.startsWith('cpu '));
  if (!line) return null;
  const fields = line.trim().split(/\s+/u).slice(1).map(Number);
  if (fields.length < 4 || fields.some((value) => !Number.isSafeInteger(value))) return null;
  const idle = fields[3] + (fields[4] ?? 0);
  const total = fields.reduce((sum, value) => sum + value, 0);
  return { busyTicks: total - idle, totalTicks: total };
}

// A metric that cannot be read is reported as unavailable with its reason. It
// is never coerced to zero, because zero is a measurement.
async function metric(collect) {
  try {
    // Await both synchronous results and promises. The deadline can interrupt
    // an asynchronous source; synchronous stalls require worker isolation.
    const value = await collect();
    return value == null ? { ok: false, reason: 'unavailable' } : { ok: true, value };
  } catch (error) {
    return { ok: false, reason: error?.code === 'EACCES' ? 'permission-denied' : 'unavailable' };
  }
}

// Each asynchronous metric gets its own deadline. Production filesystem
// collectors are synchronous and rely on the enclosing worker's deadline.
async function withinDeadline(promise, deadlineMs, onTimeout, signal) {
  let timer, abort;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => { resolve({ ok: false, reason: 'timeout' }); onTimeout(); }, deadlineMs);
  });
  const cancelled = new Promise((resolve) => {
    abort = () => resolve({ ok: false, reason: 'cancelled' });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([promise, timeout, cancelled]); }
  finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
}

export function validateFilters(operation, filters) {
  const allowed = FILTERS[operation];
  if (!allowed) return { ok: false, reason: 'unknown-operation' };
  if (filters === undefined || filters === null) return { ok: true, value: {} };
  if (!isObject(filters)) return { ok: false, reason: 'malformed-filters' };
  for (const key of Object.keys(filters)) {
    if (!allowed.includes(key)) return { ok: false, reason: `unknown-filter:${key}` };
  }
  const value = {};
  if (filters.pids !== undefined) {
    if (!Array.isArray(filters.pids) || filters.pids.length > DIAGNOSTIC_LIMITS.maxPidFilter ||
        filters.pids.some((pid) => !Number.isSafeInteger(pid) || pid < 1)) {
      return { ok: false, reason: 'malformed-filters:pids' };
    }
    value.pids = [...new Set(filters.pids)].sort((a, b) => a - b);
  }
  if (filters.limit !== undefined) {
    if (!Number.isSafeInteger(filters.limit) || filters.limit < 1) return { ok: false, reason: 'malformed-filters:limit' };
    value.limit = Math.min(filters.limit, DIAGNOSTIC_LIMITS.maxProcesses);
  }
  if (filters.key !== undefined) {
    if (!isId(filters.key)) return { ok: false, reason: 'malformed-filters:key' };
    value.key = filters.key;
  }
  if (filters.detail !== undefined) {
    if (!TIMING_DETAIL.includes(filters.detail)) return { ok: false, reason: 'malformed-filters:detail' };
    value.detail = filters.detail;
  }
  if (filters.component !== undefined) {
    if (!EVENT_COMPONENTS.includes(filters.component)) return { ok: false, reason: 'malformed-filters:component' };
    value.component = filters.component;
  }
  if (filters.sinceMs !== undefined) {
    if (!Number.isSafeInteger(filters.sinceMs) || filters.sinceMs < 0 || filters.sinceMs > 7 * 24 * 60 * 60 * 1000) {
      return { ok: false, reason: 'malformed-filters:sinceMs' };
    }
    value.sinceMs = filters.sinceMs;
  }
  return { ok: true, value };
}

// The service. `grants` is host state, not request state: a caller can only
// name a session id, and everything else is looked up.
export function createHostDiagnostics({
  rootDir,
  procRoot = '/proc',
  pageSize = 4096,
  now = () => Date.now(),
  scope = 'host',
  sources = {},
  maxBytes = DIAGNOSTIC_LIMITS.maxBytes,
  isolateCollectors = false,
} = {}) {
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir)) throw new TypeError('rootDir must be absolute');
  if (!['host', 'sandbox'].includes(scope)) throw new TypeError('scope must be host or sandbox');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 512 || maxBytes > DIAGNOSTIC_LIMITS.maxBytes) {
    throw new TypeError('maxBytes must be within the diagnostic output budget');
  }
  if (typeof isolateCollectors !== 'boolean' || !isObject(sources) ||
      (isolateCollectors && Object.keys(sources).length)) {
    throw new TypeError('isolated collectors cannot use injected sources');
  }
  const grants = new Map();
  const access = [];
  // A request retains its slot until every source it started has settled, even
  // after the response times out or is revoked. An uncooperative asynchronous
  // source is not made finished by racing it against a timer.
  const inFlight = new Map();
  const counters = { requests: 0, denied: 0, revoked: 0, timeouts: 0, truncated: 0 };

  function releaseWhenSettled(entry) {
    if (entry.responseFinished && entry.pending === 0) inFlight.delete(entry.token);
  }

  function trackWork(entry, promise) {
    entry.pending += 1;
    Promise.resolve(promise).then(() => {
      entry.pending -= 1; releaseWhenSettled(entry);
    }, () => {
      entry.pending -= 1; releaseWhenSettled(entry);
    });
    return promise;
  }

  function cancelSession(sessionId, generation = null) {
    for (const entry of [...inFlight.values()]) {
      if (entry.sessionId === sessionId && (generation === null || entry.grant === generation)) {
        entry.controller.abort();
      }
    }
  }

  function grant({ sessionId, childId, taskId, categories, expiresAt } = {}) {
    if (!isId(sessionId) || !isId(childId) || !isId(taskId)) throw new TypeError('grant identifiers are malformed');
    if (!Array.isArray(categories) || !categories.length ||
        categories.some((entry) => !DIAGNOSTIC_OPERATIONS.includes(entry))) {
      throw new TypeError('grant categories must name known operations');
    }
    if (!Number.isSafeInteger(expiresAt)) throw new TypeError('grant expiry is malformed');
    const previous = grants.get(sessionId);
    grants.set(sessionId, Object.freeze({ sessionId, childId, taskId,
      categories: Object.freeze([...new Set(categories)]), expiresAt }));
    if (previous) cancelSession(sessionId, previous);
    return true;
  }

  function revoke(sessionId) {
    const removed = grants.delete(sessionId);
    cancelSession(sessionId);
    return removed;
  }

  function recordAccess(row) {
    access.push(row);
    if (access.length > DIAGNOSTIC_LIMITS.maxAccessRows) access.shift();
  }

  function refusal(operation, status, reason, extra = {}) {
    return { schema: HOST_DIAGNOSTICS_SCHEMA, operation, status, reason, scope,
      collectedAt: new Date(now()).toISOString(), data: null, unavailable: [{ metric: operation, reason }],
      truncated: false, ...extra };
  }

  // Resource metrics. Every field is optional and independently reported.
  async function collectResourceSummary(deadlineMs, signal, entry) {
    const metrics = {
      memory: () => {
        const info = readMeminfo(procRoot);
        if (info.MemTotal == null) throw new Error('no MemTotal');
        return { totalBytes: info.MemTotal, availableBytes: info.MemAvailable ?? null,
          swapTotalBytes: info.SwapTotal ?? null, swapFreeBytes: info.SwapFree ?? null };
      },
      load: () => readLoadavg(procRoot),
      cpu: () => readCpuTotals(procRoot),
      filesystem: () => {
        const stat = fs.statfsSync(rootDir);
        return { totalBytes: stat.blocks * stat.bsize, freeBytes: stat.bavail * stat.bsize,
          mount: 'run-directory' };
      },
    };
    const data = {};
    const unavailable = [];
    // `sources` overrides a collector so a test can make one slow or failing
    // without a real host. Production leaves it empty.
    const collectors = { ...metrics, ...sources };
    for (const [name, collect] of Object.entries(collectors)) {
      if (signal.aborted) break;
      const sourceController = new AbortController();
      const abortSource = () => sourceController.abort();
      signal.addEventListener('abort', abortSource, { once: true });
      let outcome;
      try {
        if (signal.aborted) { abortSource(); break; }
        const work = trackWork(entry, metric(() => collect(sourceController.signal)));
        outcome = await withinDeadline(work, deadlineMs, abortSource, signal);
      } finally { signal.removeEventListener('abort', abortSource); }
      if (signal.aborted) break;
      if (outcome.ok) data[name] = outcome.value;
      else unavailable.push({ metric: name, reason: outcome.reason });
    }
    return { data, unavailable };
  }

  function collectProcesses(filters, expected) {
    const limit = Math.min(filters.limit ?? DIAGNOSTIC_LIMITS.maxProcesses, DIAGNOSTIC_LIMITS.maxProcesses);
    const wanted = filters.pids ?? null;
    const rows = [];
    const observations = new Map();
    let unreadable = 0;
    const observe = pid => {
      const observed = readProcessRow(procRoot, pid, pageSize);
      observations.set(pid, observed.state);
      if (observed.state === 'unknown-unreadable') unreadable += 1;
      return observed.row;
    };
    let scanned = 0;
    let truncated = false;
    if (wanted) {
      for (const pid of wanted) {
        const row = observe(pid);
        if (row) rows.push(row);
      }
    } else {
      for (const name of fs.readdirSync(procRoot)) {
        if (!/^\d+$/u.test(name)) continue;
        scanned += 1;
        const row = observe(Number(name));
        if (!row) continue;
        if (rows.length >= limit) { truncated = true; break; }
        rows.push(row);
      }
    }
    rows.sort((a, b) => a.pid - b.pid);
    const data = { processes: rows, scanned, limit };
    if (expected !== undefined) {
      data.expected = reconcileExpected(rows, expected, { complete: !truncated, observations });
      // Matching these values is a point-in-time comparison, not a durable
      // boot-bound identity or proof that the process scope is complete.
      data.expectedIdentityEvidence = { fields: ['pid', 'startTicks'], bootBound: false, completeScope: false };
    }
    const unavailable = unreadable ? [{ metric: 'process-inventory', reason: 'unreadable-processes' }] : [];
    if (data.expected?.some(item => ['unknown-not-observed', 'unknown-truncated'].includes(item.state))) {
      unavailable.push({ metric: 'process-inventory', reason: 'expected-not-observed' });
    }
    return { data, truncated, unavailable };
  }

  // A caller that expected a process at an identity gets an explicit verdict
  // instead of an absent row it might read as "gone".
  function reconcileExpected(rows, expected, { complete = true, observations = new Map() } = {}) {
    if (!Array.isArray(expected)) return [];
    // The expected list is caller-supplied, so it is bounded like any filter.
    expected = expected.slice(0, DIAGNOSTIC_LIMITS.maxPidFilter);
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    return expected.map((entry) => {
      if (!isObject(entry) || !Number.isSafeInteger(entry.pid) || entry.pid < 1) {
        return { pid: null, state: 'unknown-invalid' };
      }
      const row = byPid.get(entry.pid);
      if (!row) {
        const observation = observations.get(entry.pid);
        if (observation === 'unknown-not-observed' || observation === 'unknown-unreadable') {
          return { pid: entry.pid, state: observation };
        }
        // Neither a filter nor a truncated page proves an omitted PID is gone.
        return { pid: entry.pid, state: complete ? 'unknown-not-observed' : 'unknown-truncated' };
      }
      if (Number.isSafeInteger(entry.startTicks) && entry.startTicks !== row.startTicks) {
        return { pid: entry.pid, state: 'reused', expectedStartTicks: entry.startTicks, observedStartTicks: row.startTicks };
      }
      return { pid: entry.pid, state: 'matched' };
    });
  }

  function collectTiming(filters, grant) {
    const file = path.join(rootDir, 'startup-timings.jsonl');
    let read;
    try { read = readTail(file, MAX_DIAGNOSTIC_FILE_BYTES); }
    catch (error) {
      return { data: null, truncated: false,
        unavailable: [{ metric: 'lifecycle-timing', reason: error?.code === 'ENOENT' ? 'no-records' : 'unavailable' }] };
    }
    const rows = [];
    let startupHistoryTruncated = false;
    for (const line of read.text.split('\n')) {
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.event === 'timing-history-truncated') startupHistoryTruncated = true;
      if (!isObject(row) || typeof row.at !== 'string' || !isId(row.key) || typeof row.phase !== 'string') continue;
      // Timing rows are keyed by child. Scope to the granted child; never return
      // another child's stages.
      if (row.key !== grant.childId) continue;
      if (filters.key && row.key !== filters.key) continue;
      if (!Number.isFinite(Date.parse(row.at))) continue;
      rows.push({ at: row.at, key: row.key, phase: row.phase });
    }
    const limited = rows.slice(-DIAGNOSTIC_LIMITS.maxEvents);
    const startedAtMs = limited.length ? Date.parse(limited[0].at) : null;
    const observedAt = limited.length ? limited[limited.length - 1].at : null;
    const stages = limited.map((row) => ({ ...row,
      elapsedMs: Math.max(0, Date.parse(row.at) - startedAtMs) }));
    const summary = stages.length ? {
      key: grant.childId,
      phase: stages[stages.length - 1].phase,
      startedAt: stages[0].at,
      observedAt,
      elapsedMs: stages[stages.length - 1].elapsedMs,
    } : null;
    // Join the private route trace only after its child-binding row proves it
    // belongs to this granted child. Pre-child grant and routing rows then
    // become visible without exposing another child's timing or any payload.
    let routeStages = [], routeTruncated = false, routeTimingStatus = 'not-found';
    if (filters.detail !== 'summary') {
      try {
        const routeRead = readTail(path.join(rootDir, 'route-timings.jsonl'), MAX_DIAGNOSTIC_FILE_BYTES);
        const parsed = [];
        for (const line of routeRead.text.split('\n')) {
          try { const row = JSON.parse(line); if (isObject(row)) parsed.push(row); } catch {}
        }
        const childRef = createHash('sha256').update(grant.childId).digest('hex');
        const attemptId = value => typeof value === 'string' && /^at_[a-f0-9]{32}$/.test(value);
        const attempts = new Set(parsed.filter(row => row.stage === 'attempt-child-bound' &&
          row.childRef === childRef && attemptId(row.attemptId)).map(row => row.attemptId));
        const allowed = new Set(['attempt-grant-check', 'attempt-routing', 'attempt-host-admission',
          'attempt-after-child', 'attempt-child-bound', 'attempt-finished', 'adapter-phase',
          'admission', 'admission-child-read', 'admission-readiness',
          'admission-readiness-reused', 'admission-intent', 'admission-target',
          'admission-route-health', 'admission-lane', 'follow-up-binding', 'queue-persist',
          'prompt-delivery', 'prompt-write']);
        const phaseAllowed = new Set(['pre-protocol', 'review-snapshot', 'review-identity', 'review-persistence',
          'runtime-verification', 'transport-launch',
          'protocol-initialize', 'protocol-authentication', 'session-open', 'model-configuration']);
        const matching = parsed.filter(row => row.route === 'send' && allowed.has(row.stage) &&
          (row.stage === 'adapter-phase' && row.childRef === childRef ||
            attempts.has(row.attemptId) && (row.childRef == null || row.childRef === childRef)) &&
          typeof row.at === 'string' && Number.isFinite(Date.parse(row.at)) &&
          Number.isSafeInteger(row.elapsedMs) && row.elapsedMs >= 0);
        routeStages = matching.slice(-100).map(row => ({ at: row.at, stage: row.stage,
          elapsedMs: row.elapsedMs, ...(attemptId(row.attemptId) ? { attemptId: row.attemptId } : {}),
          ...(typeof row.agentKind === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(row.agentKind)
            ? { agentKind: row.agentKind } : {}),
          ...(phaseAllowed.has(row.adapterPhase) ? { adapterPhase: row.adapterPhase } : {}),
          ...(Number.isSafeInteger(row.hostCpuMs) && row.hostCpuMs >= 0 ? { hostCpuMs: row.hostCpuMs } : {}),
          ...(Number.isSafeInteger(row.hostEventLoopActiveMs) && row.hostEventLoopActiveMs >= 0
            ? { hostEventLoopActiveMs: row.hostEventLoopActiveMs } : {}) }));
        routeTruncated = routeRead.omittedBytes > 0 || matching.length > routeStages.length ||
          parsed.some(row => row.event === 'timing-history-truncated');
        if (routeStages.length) routeTimingStatus = 'available';
      } catch (error) {
        if (error?.code !== 'ENOENT') routeTimingStatus = 'unavailable';
      }
    }
    return {
      data: {
        ...(summary ?? { key: grant.childId, phase: null, startedAt: null, observedAt: null, elapsedMs: null }),
        // Preserve the existing diagnostics response for callers that expect
        // stages. A compact summary can be requested explicitly.
        ...(filters.detail === 'summary' ? {} : { stages, routeTimingStatus,
          ...(routeStages.length ? { routeStages } : {}) }),
      },
      truncated: read.omittedBytes > 0 || startupHistoryTruncated || rows.length > limited.length || routeTruncated,
      unavailable: [],
    };
  }

  function collectEvents(filters, grant) {
    const file = path.join(rootDir, 'grant-diagnostics.jsonl');
    let read;
    try { read = readTail(file, MAX_DIAGNOSTIC_FILE_BYTES); }
    catch (error) {
      return { data: null, truncated: false,
        unavailable: [{ metric: 'diagnostic-events', reason: error?.code === 'ENOENT' ? 'no-records' : 'unavailable' }] };
    }
    const since = filters.sinceMs == null ? null : now() - filters.sinceMs;
    const limit = Math.min(filters.limit ?? DIAGNOSTIC_LIMITS.maxEvents, DIAGNOSTIC_LIMITS.maxEvents);
    const rows = [];
    let unscoped = 0;
    let contradictory = 0;
    for (const line of read.text.split('\n')) {
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!isObject(row)) continue;
      // Scope BEFORE sanitisation, on the producer's own identity fields. A row
      // whose task cannot be established is not this caller's evidence, so it is
      // dropped rather than projected.
      //
      // `grantIdentity` requires `conversationId === threadId`, so a row that
      // carries only `threadId` - which real revocations and dispatch refusals
      // do - still names this task exactly. Dropping those would hide the
      // evidence an investigator most needs.
      const conversation = typeof row.conversationId === 'string' ? row.conversationId : null;
      const thread = typeof row.threadId === 'string' ? row.threadId : null;
      // A row that names two different tasks is not evidence for either. The
      // producer contract says the two fields agree; a row where they do not is
      // a contradiction, and picking one of them would leak the other task's
      // identifier into this grant's output.
      if (conversation !== null && thread !== null && conversation !== thread) {
        contradictory += 1;
        continue;
      }
      const scopeId = conversation ?? thread;
      if (scopeId === null) { unscoped += 1; continue; }
      if (scopeId !== grant.taskId) continue;
      // A strict allowlist, not a value-shape filter: a field is kept because of
      // its name, so a secret-shaped value under an unknown key cannot survive.
      const typed = {};
      // The row's own child must agree with the grant when it names one. A
      // mismatched child is another task's child, not this one's evidence.
      if (typeof row.childId === 'string' && row.childId !== grant.childId) continue;
      for (const [key, value] of Object.entries(row)) {
        if (!EVENT_FIELDS.includes(key)) continue;
        if (typeof value === 'string' && isId(value)) typed[key] = value;
        else if (typeof value === 'number' && Number.isFinite(value)) typed[key] = value;
        else if (typeof value === 'boolean') typed[key] = value;
      }
      // Map the producer's `type` onto the component vocabulary so a component
      // filter matches real rows instead of silently returning nothing.
      const producerComponent = typeof row.type === 'string' ? EVENT_PRODUCER_TYPES[row.type] ?? null : null;
      if (typed.component === undefined && producerComponent !== null) typed.component = producerComponent;
      if (typed.childId !== undefined && typed.childId !== grant.childId) continue;
      if (filters.component && typed.component !== filters.component) continue;
      if (since != null) {
        const at = Date.parse(typed.at ?? '');
        if (!Number.isFinite(at) || at < since) continue;
      }
      rows.push(typed);
    }
    const limited = rows.slice(-limit);
    return { data: { events: limited, component: filters.component ?? null, unscopedRows: unscoped },
      truncated: read.omittedBytes > 0 || rows.length > limited.length, unavailable: [] };
  }

  function collectNetwork() {
    const result = { data: {}, unavailable: [] };
    try {
      const text = fs.readFileSync(path.join(procRoot, 'net/dev'), 'utf8');
      const counters = {};
      for (const line of text.split('\n').slice(2)) {
        const match = /^\s*(\w+):\s*(.*)$/u.exec(line);
        if (!match) continue;
        const fields = match[2].trim().split(/\s+/u).map(Number);
        if (fields.length < 9 || fields.some((value) => !Number.isSafeInteger(value))) continue;
        counters[match[1]] = { receivedBytes: fields[0], sentBytes: fields[8] };
      }
      result.data.interfaces = counters;
    } catch (error) {
      result.unavailable.push({ metric: 'network', reason: error?.code === 'EACCES' ? 'permission-denied' : 'unavailable' });
    }
    return { ...result, truncated: false };
  }

  function boundBytes(payload) {
    const text = JSON.stringify(payload);
    if (Buffer.byteLength(text) <= maxBytes) return { payload, truncated: false };
    // A dropped payload is not a successful read. The status moves with the
    // data, so a consumer that checks only `status` cannot mistake an empty
    // result for a complete one.
    return { payload: { ...payload, status: payload.status === 'ok' ? 'partial' : payload.status,
      data: null,
      unavailable: [...(payload.unavailable ?? []), { metric: 'result', reason: 'output-limit' }] }, truncated: true };
  }

  async function request({ sessionId, operation, filters, expected, signal } = {}) {
    counters.requests += 1;
    const started = now();
    const record = (status, reason) => {
      recordAccess({ at: new Date(now()).toISOString(), sessionId: isId(sessionId) ? sessionId : null,
        operation: isId(operation) ? operation : null, status, reason: reason ?? null });
    };
    if (!isId(sessionId) || !isId(operation)) {
      record('denied', 'malformed-request');
      counters.denied += 1;
      return refusal(isId(operation) ? operation : null, 'denied', 'malformed-request');
    }
    // Drop expired grants so a long-lived host cannot accumulate them, but read
    // this caller's entry first: an expired grant stays distinguishable from a
    // missing one, which is the difference between "renew" and "ask the owner".
    const current = grants.get(sessionId);
    for (const [key, entry] of [...grants]) {
      if (now() >= entry.expiresAt && grants.get(key) === entry) revoke(key);
    }
    if (!current) {
      record('denied', 'no-grant');
      counters.denied += 1;
      return refusal(operation, 'denied', 'no-grant');
    }
    if (now() >= current.expiresAt) {
      record('denied', 'grant-expired');
      counters.denied += 1;
      return refusal(operation, 'stale', 'grant-expired');
    }
    if (!current.categories.includes(operation)) {
      record('denied', 'category-not-granted');
      counters.denied += 1;
      return refusal(operation, 'denied', 'category-not-granted', { taskId: current.taskId });
    }
    if (inFlight.size >= DIAGNOSTIC_LIMITS.maxConcurrency) {
      record('denied', 'concurrency-limit');
      counters.denied += 1;
      return refusal(operation, 'denied', 'concurrency-limit', { taskId: current.taskId });
    }
    if (signal?.aborted) {
      record('revoked', 'cancelled-before-collection');
      counters.revoked += 1;
      return refusal(operation, 'revoked', 'cancelled-before-collection', { taskId: current.taskId });
    }
    if (signal != null && (typeof signal.aborted !== 'boolean' ||
        typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
      throw new TypeError('signal must be an AbortSignal');
    }
    const validated = validateFilters(operation, filters);
    if (!validated.ok) {
      record('denied', validated.reason);
      counters.denied += 1;
      return refusal(operation, 'denied', validated.reason, { taskId: current.taskId });
    }
    let exactExpected;
    if (expected !== undefined) {
      const captured = [];
      let valid = operation === 'process-inventory' && Array.isArray(expected) &&
        expected.length <= DIAGNOSTIC_LIMITS.maxPidFilter;
      if (valid) for (const item of expected) {
        if (!isObject(item)) { valid = false; break; }
        const { pid, startTicks } = item;
        if (!Number.isSafeInteger(pid) || pid < 1 || !Number.isSafeInteger(startTicks) || startTicks < 0) {
          valid = false;
          break;
        }
        captured.push({ pid, startTicks });
      }
      if (!valid) {
        record('denied', 'malformed-expected');
        counters.denied += 1;
        return refusal(operation, 'denied', 'malformed-expected', { taskId: current.taskId });
      }
      exactExpected = captured;
    }

    const controller = new AbortController();
    const entry = { token: Symbol(operation), sessionId, grant: current, controller,
      pending: 0, responseFinished: false };
    inFlight.set(entry.token, entry);
    const forwardAbort = () => controller.abort();
    try {
      signal?.addEventListener('abort', forwardAbort, { once: true });
      if (signal?.aborted) forwardAbort();
      // The per-metric deadlines bound each source; this bounds the whole
      // collection. A synchronous collector cannot be preempted, but an
      // asynchronous one that never settles no longer holds the response open.
      const cancelled = Symbol('cancelled');
      let onAbort;
      const cancellation = new Promise((resolve) => {
        onAbort = () => resolve(cancelled);
        controller.signal.addEventListener('abort', onAbort, { once: true });
        if (controller.signal.aborted) onAbort();
      });
      let collected;
      const work = trackWork(entry, (async () => {
        if (controller.signal.aborted) return cancelled;
        if (isolateCollectors) return collectInWorker({ rootDir, procRoot, pageSize, scope, maxBytes,
          sampledAt: now(), childId: current.childId, taskId: current.taskId, operation,
          filters: validated.value, expected: exactExpected }, controller.signal);
        if (operation === 'host-resource-summary') return collectResourceSummary(
          DIAGNOSTIC_LIMITS.sourceDeadlineMs, controller.signal, entry);
        if (operation === 'process-inventory') {
          return collectProcesses(validated.value, exactExpected);
        }
        if (operation === 'lifecycle-timing') return collectTiming(validated.value, current);
        if (operation === 'diagnostic-events') return collectEvents(validated.value, current);
        return collectNetwork();
      })());
      let totalTimer, timedOut = false;
      const totalDeadline = new Promise((resolve) => {
        totalTimer = setTimeout(() => {
          timedOut = true;
          resolve(null);
          controller.abort();
        }, DIAGNOSTIC_LIMITS.totalDeadlineMs);
        totalTimer.unref?.();
      });
      try {
        collected = await Promise.race([work, totalDeadline, cancellation]);
      } finally {
        clearTimeout(totalTimer);
        controller.signal.removeEventListener('abort', onAbort);
      }
      if (collected === null || timedOut) {
        counters.timeouts += 1;
        collected = { data: null, unavailable: [{ metric: operation, reason: 'timeout' }], truncated: false };
      }

      // The response must be bound to the exact grant that authorised it. A
      // revoke-and-regrant for the same session id would otherwise satisfy a
      // mere `has()` check, and an expiry during collection would go unnoticed.
      // Identity comparison against the captured object is unforgeable within
      // this process, so a replaced grant cannot release the old response.
      const after = grants.get(sessionId);
      const stillCurrent = after === current;
      const stillUnexpired = now() < current.expiresAt;
      const stillAuthorized = stillCurrent && Array.isArray(after.categories) &&
        after.categories.includes(operation);
      if (!stillCurrent || !stillUnexpired || !stillAuthorized || (controller.signal.aborted && !timedOut)) {
        const reason = !stillCurrent ? 'grant-replaced-during-collection'
          : !stillUnexpired ? 'grant-expired-during-collection'
            : !stillAuthorized ? 'category-revoked-during-collection' : 'cancelled-during-collection';
        record('revoked', reason);
        counters.revoked += 1;
        return refusal(operation, 'revoked', reason, { taskId: current.taskId });
      }
      if (collected.unavailable.some((entry) => entry.reason === 'timeout')) counters.timeouts += 1;
      const status = collected.unavailable.length === 0 ? 'ok' : 'partial';
      const envelope = {
        schema: HOST_DIAGNOSTICS_SCHEMA,
        operation,
        status,
        scope,
        taskId: current.taskId,
        childId: current.childId,
        collectedAt: new Date(now()).toISOString(),
        freshness: 'live',
        latencyMs: Math.max(0, now() - started),
        filters: validated.value,
        data: collected.data,
        unavailable: collected.unavailable,
        truncated: collected.truncated,
      };
      const bounded = boundBytes(envelope);
      if (bounded.truncated) counters.truncated += 1;
      const result = { ...bounded.payload, truncated: collected.truncated || bounded.truncated };
      record(result.status, null);
      return result;
    } finally {
      try { signal?.removeEventListener('abort', forwardAbort); }
      finally { entry.responseFinished = true; releaseWhenSettled(entry); }
    }
  }

  return Object.freeze({
    grant,
    revoke,
    request,
    pendingCollections: () => inFlight.size,
    accessLog: () => access.map((row) => ({ ...row })),
    counters: () => ({ ...counters }),
    grantFor: (sessionId) => grants.get(sessionId) ?? null,
  });
}

// A worker is not considered finished merely because the response timed out or
// terminate() was requested. In particular, a thread blocked in kernel I/O may
// take time to exit; the outer service retains its concurrency slot until then.
function collectInWorker(input, signal) {
  const unavailable = () => ({ data: null, truncated: false,
    unavailable: [{ metric: input.operation, reason: 'unavailable' }] });
  if (signal.aborted) return Promise.resolve(unavailable());
  return new Promise((resolve) => {
    let worker;
    try {
      worker = new Worker(new URL(import.meta.url), { workerData: { protocol: WORKER_PROTOCOL, input },
        env: {}, execArgv: [] });
    } catch { resolve(unavailable()); return; }
    let reply = null, invalid = false;
    const abort = () => {
      try { worker.terminate().catch(() => {}); } catch { /* exit remains unconfirmed */ }
    };
    signal.addEventListener('abort', abort, { once: true });
    worker.on('message', value => {
      if (reply !== null || !isObject(value) || !Array.isArray(value.unavailable) ||
          typeof value.truncated !== 'boolean' || !Object.hasOwn(value, 'data')) {
        invalid = true; return;
      }
      reply = value;
    });
    worker.on('error', () => { invalid = true; });
    worker.on('exit', code => {
      signal.removeEventListener('abort', abort);
      resolve(code === 0 && !invalid && reply !== null ? reply : unavailable());
    });
    if (signal.aborted) abort();
  });
}

// Only this module's worker entry point executes a collection without spawning
// another worker. Its grant is a local copy of the parent's already-validated
// task and child; the parent rechecks the real owner grant before returning it.
if (!isMainThread && workerData?.protocol === WORKER_PROTOCOL) {
  const input = workerData.input;
  try {
    const workerDiagnostics = createHostDiagnostics({ rootDir: input.rootDir, procRoot: input.procRoot,
      pageSize: input.pageSize, scope: input.scope, maxBytes: input.maxBytes, now: () => input.sampledAt });
    workerDiagnostics.grant({ sessionId: 'collector', childId: input.childId, taskId: input.taskId,
      categories: [input.operation], expiresAt: input.sampledAt + 60_000 });
    const result = await workerDiagnostics.request({ sessionId: 'collector', operation: input.operation,
      filters: input.filters, expected: input.expected });
    parentPort.postMessage({ data: result.data, unavailable: result.unavailable, truncated: result.truncated });
  } catch {
    parentPort.postMessage({ data: null, truncated: false,
      unavailable: [{ metric: input?.operation ?? 'collector', reason: 'unavailable' }] });
  } finally { parentPort.close(); }
}
