// Attribution for the shared ACP journal lock.
//
// Every store operation takes the same root lock. The route timings can say
// how long a reader waited for that lock, but they cannot say which operation
// held it while the reader waited. This module records the holder's operation
// name, the queue depth the holder met, and the time the holder kept the
// lock, so a stall names its cause instead of appearing as an unexplained
// delay.
//
// A row carries durations, counts, an operation name and the number of
// journal frames the holder read. It carries no session identifier, no task
// identifier, no conversation content and no credential.

import { appendTimingRow } from './host-route-timing.mjs';

export const LOCK_HOLDS_FILE = 'journal-lock-holds.jsonl';
// A hold or a wait this long is far beyond an ordinary store operation.
export const SLOW_HOLD_MS = 2000;
// A queue this deep means the lock is already a bottleneck.
export const DEEP_QUEUE_DEPTH = 8;

const metric = (value) => {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value) : null;
};

// A lock event is notable when the lock was held or waited for too long, when
// the queue was already deep, or when the operation did not settle. An
// ordinary operation is not recorded, so the file stays small and the write
// cost never lands on a healthy store.
export function isNotableLockEvent(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.outcome !== 'settled') return true;
  const hold = metric(row.bodyMs);
  const wait = metric(row.queueWaitMs);
  const depth = metric(row.queueDepth);
  if (hold !== null && hold >= SLOW_HOLD_MS) return true;
  if (wait !== null && wait >= SLOW_HOLD_MS) return true;
  if (depth !== null && depth >= DEEP_QUEUE_DEPTH) return true;
  return false;
}

// The recorder writes to the same owner-private capped file the other timing
// sinks use. A write failure is reported as "not recorded" and never affects
// the journal operation that produced the event.
export function createLockHoldRecorder(rootDir) {
  return function recordLockHold(row) {
    try {
      if (!isNotableLockEvent(row)) return false;
      const line = JSON.stringify({
        at: new Date().toISOString(),
        event: 'journal-lock-hold',
        label: typeof row.label === 'string' ? row.label : null,
        outcome: typeof row.outcome === 'string' ? row.outcome : null,
        queueDepth: metric(row.queueDepth),
        queueWaitMs: metric(row.queueWaitMs),
        setupMs: metric(row.setupMs),
        flockMs: metric(row.flockMs),
        bodyMs: metric(row.bodyMs),
        totalMs: metric(row.totalMs),
        framesRead: metric(row.frames),
      }) + '\n';
      return appendTimingRow(rootDir, LOCK_HOLDS_FILE, line);
    } catch {
      return false;
    }
  };
}
