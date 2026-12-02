// Point-in-time startup phase markers for ACP child creation. Pure
// diagnostics: no effect authority, no message or provider content, and a
// timing failure must never fail a send. Rows are bounded JSONL under the
// child task root; offline analysis joins phases by `key` and `at` (activation
// marks are keyed by conversation/turn id because the child does not exist
// yet — join them via the child record's `record.originTurnId`).
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { appendTimingRow } from './host-route-timing.mjs';

export const STARTUP_PHASES = Object.freeze(['child-created', 'child-resume-claimed',
  'isolated-worktree-begin', 'isolated-worktree-cloned', 'isolated-worktree', 'isolated-worktree-reused',
  'session-authorize-begin', 'session-authorize', 'session-create-begin', 'session-create',
  'session-resume-begin', 'session-resume',
  'review-snapshot-begin', 'review-identity-begin', 'review-persist-begin', 'review-capture-complete',
  'runtime-verification-begin', 'adapter-transport-begin', 'acp-initialize-begin', 'acp-authenticate-begin',
  'acp-session-begin', 'acp-configuration-begin',
  'binding-authorize-begin', 'binding-authorize', 'session-binding', 'session-open',
  'prompt-authorize-begin', 'prompt-authorize', 'prompt-output-begin', 'prompt-output',
  'prompt-dispatch-authorize-begin', 'prompt-dispatch', 'prompt-write-complete',
  'intent-reserved', 'inputs-staged', 'contact-possible', 'dispatch-ack', 'dispatch-settled']);
const keyOf = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value) ? value : null;

// In-memory index of the last milestone per child. It is the host's own
// record of how far a child got, kept so the session status route can name a
// lifecycle phase without reading the timing log back. It is process-local,
// bounded and diagnostic: an unremembered child is simply unknown.
const milestones = new Map();
const MAX_MILESTONES = 512;
function rememberMilestone(id, phase) {
  milestones.delete(id);
  milestones.set(id, { phase, at: new Date().toISOString() });
  if (milestones.size > MAX_MILESTONES) milestones.delete(milestones.keys().next().value);
}
export function startupMilestone(key) {
  const id = keyOf(key);
  if (id === null) return null;
  const value = milestones.get(id);
  return value === undefined ? null : { phase: value.phase, at: value.at };
}

export function recordStartupPhase(rootDir, key, phase) {
  const id = keyOf(key);
  if (!id || !STARTUP_PHASES.includes(phase) || typeof rootDir !== 'string' || !path.isAbsolute(rootDir)) return false;
  // The phase happened even when the diagnostic write below cannot.
  rememberMilestone(id, phase);
  try {
    const row = JSON.stringify({ at: new Date().toISOString(), key: id, phase }) + '\n';
    return appendTimingRow(rootDir, 'startup-timings.jsonl', row);
  } catch {
    // Timing is never load-bearing.
    return false;
  }
}

// Council startup is separate from child-session startup. These rows contain
// only a run start, agent family, phase, outcome and elapsed milliseconds.
// They are diagnostics, not readiness or dispatch authority.
export function createCouncilStartupTiming(rootDir, startedAt = Date.now()) {
  const start = Number.isSafeInteger(startedAt) && startedAt > 0 && startedAt <= Date.now()
    ? startedAt : Date.now();
  let cpuStart = null, loopStart = null;
  try { cpuStart = process.cpuUsage(); loopStart = performance.eventLoopUtilization(); } catch { /* optional profiling */ }
  const phases = new Set(['host-ready', 'family-begin', 'family-registered', 'family-settled',
    'family-runtime-settled', 'adapter-begin', 'adapter-settled', 'provider-begin', 'provider-settled',
    'provider-readiness-begin', 'provider-readiness-settled',
    'inventory-begin', 'inventory-read-settled', 'inventory-credential-settled', 'inventory-settled',
    'models-begin', 'models-settled', 'agent-ready', 'council-ready']);
  return function record(phase, kind = null, outcome = null, provider = null) {
    try {
      if (!phases.has(phase) || typeof rootDir !== 'string' || !path.isAbsolute(rootDir) ||
          (kind !== null && (typeof kind !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(kind))) ||
          (outcome !== null && !['success', 'failure', 'timeout', 'not-ready'].includes(outcome)) ||
          (provider !== null && (kind !== 'pi' || !['provider-begin', 'provider-settled',
            'provider-readiness-begin', 'provider-readiness-settled'].includes(phase) ||
            typeof provider !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(provider)))) return false;
      const now = Date.now();
      if (now - start > 30 * 60_000) return false;
      let resources = {};
      try {
        if (cpuStart && loopStart) {
          const cpu = process.cpuUsage(cpuStart), loop = performance.eventLoopUtilization(loopStart);
          resources = { hostCpuMs: Math.round((cpu.user + cpu.system) / 1000),
            hostEventLoopActiveMs: Math.round(loop.active) };
        }
      } catch { /* timing still works if resource profiling is unavailable */ }
      const row = JSON.stringify({ startedAt: new Date(start).toISOString(), at: new Date(now).toISOString(),
        elapsedMs: Math.max(0, now - start), phase, ...(kind === null ? {} : { kind }),
        ...(outcome === null ? {} : { outcome }), ...(provider === null ? {} : { provider }),
        ...resources }) + '\n';
      return appendTimingRow(rootDir, 'council-startup-timings.jsonl', row);
    } catch { return false; }
  };
}
