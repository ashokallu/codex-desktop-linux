#!/usr/bin/env node
// Read-only audit of retained ACP child-task history for automatic-compaction
// measurement evidence. The scan is bounded, prints only per-route aggregate
// counts, and never emits child IDs, session IDs, prompts, transcripts or file
// paths. It makes no provider call and writes nothing unless --json names a
// task-owned evidence file.
//
// Why this exists: the auto-compact opt-in is stable per route, so "this route
// can measure" must come from real retained evidence plus the host's declared
// measurement contract, never from an inference about the provider. Re-run this
// audit deliberately when retained history or a route contract changes; the UI
// never runs it.
//
// Usage:
//   node linux-features/acp-task-ui/audit-auto-compact-evidence.mjs [options]
// Options:
//   --root DIR            ACP child-task state root (default: production root)
//   --now ISO             Audit clock for freshness (default: now)
//   --fresh-hours N       Freshness window in hours (default: 48)
//   --max-files N         Bound on journal files read (default: 2000)
//   --max-file-bytes N    Bound on each journal size (default: 262144)
//   --max-total-bytes N   Bound on total bytes read (default: 67108864)
//   --json PATH           Also write the aggregate report to PATH
//   --help                Show this text.
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AGENT_REPORTED_USAGE_MEANING, agentReportedUsageMeaning } from './host-usage-tokens.mjs';

export const AUDIT_SCHEMA_VERSION = 1;
const DEFAULT_FRESH_HOURS = 48;
const DEFAULT_MAX_FILES = 2000;
const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_ROUTE_NAME = 64;
const KIND_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const MEASUREMENT_SOURCES = new Set([
  'acp-usage-update', 'agent-artifact', 'agent-session', 'broker-observed',
]);
const OCCUPANCY_MEANING = 'context-occupancy';

function usage() {
  return readFileSync(new URL(import.meta.url), 'utf8')
    .split('\n').filter((line) => line.startsWith('//')).join('\n');
}

function resolveChildTaskRootDir(env = process.env) {
  const configured = env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
  if (typeof configured === 'string' && configured.length > 0) return configured;
  const stateHome = env.XDG_STATE_HOME;
  const home = env.HOME;
  if (typeof stateHome === 'string' && stateHome.length > 0) {
    return path.join(stateHome, 'codex-desktop', 'acp-child-tasks');
  }
  if (typeof home === 'string' && home.length > 0) {
    return path.join(home, '.local', 'state', 'codex-desktop', 'acp-child-tasks');
  }
  return null;
}

function optionValue(argv, name) {
  const index = argv.indexOf(name);
  if (index === -1) return null;
  const value = argv[index + 1];
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
    throw new Error(`missing value for ${name}`);
  }
  return value;
}

function positiveInteger(value, fallback, label, max = Number.MAX_SAFE_INTEGER) {
  if (value === null) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > max) {
    throw new Error(`${label} must be a positive integer up to ${max}`);
  }
  return parsed;
}

function parseIso(value) {
  if (typeof value !== 'string') return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

function count(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function percentile(values, fraction) {
  if (values.length === 0) return null;
  const sorted = values.slice().sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * fraction)));
  return Math.round(sorted[index] * 10) / 10;
}

function percentRange(values) {
  if (values.length === 0) return null;
  return { min: percentile(values, 0), median: percentile(values, 0.5), max: percentile(values, 1) };
}

function bump(object, key) {
  if (typeof key !== 'string' || key.length === 0) return;
  object[key] = (object[key] ?? 0) + 1;
}

function newRouteAudit() {
  return {
    retainedSamples: 0,
    retainedWithUsagePair: 0,
    verifiedOccupancySamples: 0,
    verifiedFreshSamples: 0,
    estimateSamples: 0,
    estimateFreshSamples: 0,
    pairMeanings: {},
    tokenSources: {},
    speedMethods: {},
    speedSources: {},
    distinctModels: 0,
    denominatorSizes: {},
    newestSampleAt: null,
    verifiedPercents: [],
    verifiedFreshPercents: [],
    estimatePercents: [],
    estimateFreshPercents: [],
    invalidPairSamples: 0,
    invalidEstimateSamples: 0,
    estimateMethodMissing: 0,
  };
}

function ensureRoute(report, kind) {
  if (typeof kind !== 'string' || kind.length === 0 || kind.length > MAX_ROUTE_NAME ||
      !KIND_PATTERN.test(kind)) return null;
  if (!report.routes[kind]) report.routes[kind] = newRouteAudit();
  return report.routes[kind];
}

function auditRecord(route, record, now, freshMs, models) {
  route.retainedSamples += 1;
  if (typeof record.modelId === 'string' && record.modelId.length > 0 && record.modelId.length <= 256) {
    models.add(`${route.retainedSamples > 0 ? '' : ''}${record.modelId}`);
  }
  const tokens = record.usageTokens !== null && typeof record.usageTokens === 'object' &&
    !Array.isArray(record.usageTokens) ? record.usageTokens : null;
  const speed = record.usageSpeed !== null && typeof record.usageSpeed === 'object' &&
    !Array.isArray(record.usageSpeed) ? record.usageSpeed : null;
  const reportedTokens = tokens === null ? null : count(tokens.agentReportedTokens);
  const reportedWindow = tokens === null ? null : count(tokens.agentReportedWindowTokens);
  const pairCapacity = reportedWindow !== null && reportedWindow > 0 ? reportedWindow : null;
  const meaning = agentReportedUsageMeaning(record.agentKind);
  const fresh = (observedAt) => {
    const at = parseIso(observedAt);
    return at !== null && now >= at - 5_000 && now - at <= freshMs;
  };
  const markNewest = (observedAt) => {
    const at = parseIso(observedAt);
    if (at !== null && now >= at - 5_000 && (route.newestSampleAt === null || at > route.newestSampleAt)) {
      route.newestSampleAt = at;
    }
  };
  if (tokens !== null) {
    bump(route.tokenSources, tokens.source);
    if (pairCapacity !== null && reportedTokens !== null) {
      route.retainedWithUsagePair += 1;
      bump(route.pairMeanings, meaning);
      const ratio = reportedTokens / pairCapacity;
      const sane = Number.isFinite(ratio) && ratio >= 0 && ratio <= 1.5;
      if (!sane) route.invalidPairSamples += 1;
      else {
        route.denominatorSizes[pairCapacity] = (route.denominatorSizes[pairCapacity] ?? 0) + 1;
        markNewest(tokens.observedAt);
        if (meaning === OCCUPANCY_MEANING && MEASUREMENT_SOURCES.has(tokens.source ?? '')) {
          // Provider-verified occupancy: only the route's declared
          // context-occupancy meaning, a usable provider-reported denominator
          // and a known token provenance count. Session totals, turn totals,
          // deltas and cumulative counts stay in pairMeanings.
          route.verifiedOccupancySamples += 1;
          route.verifiedPercents.push(ratio * 100);
          if (fresh(tokens.observedAt)) {
            route.verifiedFreshSamples += 1;
            route.verifiedFreshPercents.push(ratio * 100);
          }
        }
      }
    }
  }
  const lastRequestTokens = speed === null ? null : count(speed.lastRequestTokens);
  // The estimate denominator is the window the agent reported for its own
  // model, never the local model-catalog limit. The automatic scheduler uses
  // this same rule, so a catalogue-denominated reading is never audited
  // evidence and can never trigger /compact.
  if (lastRequestTokens !== null && lastRequestTokens > 0 && pairCapacity !== null) {
    bump(route.speedMethods, speed.method);
    bump(route.speedSources, speed.source);
    const ratio = lastRequestTokens / pairCapacity;
    const requestCount = count(speed.requestCount);
    const sane = Number.isFinite(ratio) && ratio > 0 && ratio <= 1.5 &&
      requestCount !== null && requestCount >= 1 &&
      MEASUREMENT_SOURCES.has(speed.source ?? '');
    if (!sane) route.invalidEstimateSamples += 1;
    else {
      route.estimateSamples += 1;
      route.estimatePercents.push(ratio * 100);
      if (typeof speed.method !== 'string' || speed.method.length === 0) route.estimateMethodMissing += 1;
      if (fresh(speed.observedAt)) {
        route.estimateFreshSamples += 1;
        route.estimateFreshPercents.push(ratio * 100);
        markNewest(speed.observedAt);
      }
    }
  }
}

function finishRoute(route, now) {
  const out = {
    retainedSamples: route.retainedSamples,
    retainedWithUsagePair: route.retainedWithUsagePair,
    verifiedOccupancySamples: route.verifiedOccupancySamples,
    verifiedFreshSamples: route.verifiedFreshSamples,
    verifiedPercent: percentRange(route.verifiedPercents),
    verifiedFreshPercent: percentRange(route.verifiedFreshPercents),
    denominatorSizes: route.denominatorSizes,
    estimateSamples: route.estimateSamples,
    estimateFreshSamples: route.estimateFreshSamples,
    estimatePercent: percentRange(route.estimatePercents),
    estimateFreshPercent: percentRange(route.estimateFreshPercents),
    estimateMethodMissing: route.estimateMethodMissing,
    distinctModels: route.distinctModels,
    pairMeanings: route.pairMeanings,
    tokenSources: route.tokenSources,
    speedMethods: route.speedMethods,
    speedSources: route.speedSources,
    invalidPairSamples: route.invalidPairSamples,
    invalidEstimateSamples: route.invalidEstimateSamples,
    newestSampleAgeHours: route.newestSampleAt === null ? null
      : Math.round((now - route.newestSampleAt) / (60 * 60 * 1000) * 10) / 10,
  };
  return out;
}

export function auditRetainedHistory(options = {}) {
  const now = options.now ?? Date.now();
  const freshMs = options.freshMs ?? DEFAULT_FRESH_HOURS * 60 * 60 * 1000;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const root = options.root ?? resolveChildTaskRootDir();
  const report = {
    schemaVersion: AUDIT_SCHEMA_VERSION,
    auditedAt: new Date(now).toISOString(),
    freshHours: Math.round(freshMs / (60 * 60 * 1000)),
    limits: { maxFiles, maxFileBytes, maxTotalBytes },
    routes: {},
    scan: { filesSeen: 0, filesRead: 0, filesSkipped: 0, bytesRead: 0,
      filesTooLarge: 0, unreadable: 0, unparseable: 0, bounded: false },
  };
  const children = root === null ? null : path.join(root, 'children');
  if (children === null) return { ...report, error: 'state root unavailable' };
  let names;
  try {
    const rootInfo = lstatSync(children);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
      return { ...report, error: 'children root is not a plain directory' };
    }
    if (realpathSync(children) !== children) {
      return { ...report, error: 'children root is not canonical' };
    }
    names = readdirSync(children).filter(name => name.endsWith('.json')).sort();
  } catch {
    return { ...report, error: 'children root unavailable' };
  }
  report.scan.filesSeen = names.length;
  const modelsByRoute = new Map();
  for (const name of names) {
    if (report.scan.filesRead >= maxFiles) { report.scan.bounded = true; break; }
    const file = path.join(children, name);
    let size;
    try {
      const info = lstatSync(file);
      if (!info.isFile() || info.isSymbolicLink()) { report.scan.filesSkipped += 1; continue; }
      size = statSync(file).size;
    } catch {
      report.scan.unreadable += 1;
      continue;
    }
    if (size > maxFileBytes) { report.scan.filesTooLarge += 1; continue; }
    if (report.scan.bytesRead + size > maxTotalBytes) { report.scan.bounded = true; break; }
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      report.scan.unparseable += 1;
      continue;
    }
    report.scan.filesRead += 1;
    report.scan.bytesRead += size;
    const record = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) &&
      parsed.record !== null && typeof parsed.record === 'object' && !Array.isArray(parsed.record)
      ? parsed.record : parsed;
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      report.scan.unparseable += 1;
      continue;
    }
    const kind = typeof record.agentKind === 'string' ? record.agentKind : null;
    let route = ensureRoute(report, kind);
    if (route === null) { report.scan.filesSkipped += 1; continue; }
    if (!modelsByRoute.has(kind)) modelsByRoute.set(kind, new Set());
    auditRecord(route, record, now, freshMs, modelsByRoute.get(kind));
  }
  for (const [kind, route] of Object.entries(report.routes)) {
    route.distinctModels = modelsByRoute.get(kind)?.size ?? 0;
    report.routes[kind] = finishRoute(route, now);
  }
  return report;
}

function humanSummary(report) {
  const lines = [
    `auditedAt=${report.auditedAt} freshHours=${report.freshHours}`,
    `filesSeen=${report.scan.filesSeen} read=${report.scan.filesRead} skipped=${report.scan.filesSkipped}` +
      ` tooLarge=${report.scan.filesTooLarge} unreadable=${report.scan.unreadable}` +
      ` unparseable=${report.scan.unparseable} bounded=${report.scan.bounded}`,
    'route | retained | pair | verified | verifiedFresh | estimate | estimateFresh | distinctModels',
  ];
  for (const [kind, route] of Object.entries(report.routes)) {
    lines.push([kind, route.retainedSamples, route.retainedWithUsagePair,
      route.verifiedOccupancySamples, route.verifiedFreshSamples,
      route.estimateSamples, route.estimateFreshSamples, route.distinctModels].join(' | '));
  }
  return lines.join('\n');
}

function main(argv) {
  if (argv.includes('--help')) {
    console.log(usage());
    return;
  }
  const root = optionValue(argv, '--root');
  const nowValue = optionValue(argv, '--now');
  const now = nowValue === null ? Date.now() : Date.parse(nowValue);
  if (!Number.isFinite(now)) throw new Error('--now must be an ISO timestamp');
  const freshMs = positiveInteger(optionValue(argv, '--fresh-hours'), DEFAULT_FRESH_HOURS,
    '--fresh-hours', 24 * 366) * 60 * 60 * 1000;
  const report = auditRetainedHistory({
    root: root ?? undefined,
    now,
    freshMs,
    maxFiles: positiveInteger(optionValue(argv, '--max-files'), DEFAULT_MAX_FILES,
      '--max-files', 100_000),
    maxFileBytes: positiveInteger(optionValue(argv, '--max-file-bytes'),
      DEFAULT_MAX_FILE_BYTES, '--max-file-bytes', 64 * 1024 * 1024),
    maxTotalBytes: positiveInteger(optionValue(argv, '--max-total-bytes'),
      DEFAULT_MAX_TOTAL_BYTES, '--max-total-bytes', 1024 * 1024 * 1024),
  });
  const jsonPath = optionValue(argv, '--json');
  if (jsonPath !== null) writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n');
  console.log(humanSummary(report));
  if (process.env.AUTO_COMPACT_AUDIT_JSON === '1') console.log(JSON.stringify(report));
}

if (process.argv[1] !== null && process.argv[1] !== undefined &&
    import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`audit failed: ${error.message}`);
    process.exitCode = 1;
  }
}