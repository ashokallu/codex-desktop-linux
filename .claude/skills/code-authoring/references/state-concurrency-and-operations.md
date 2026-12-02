# State, Concurrency, And Operations

Use this reference for shared state, caches, locks, leases, registries,
idempotency, updater/controller state, background processes, services, hooks,
reapers, retries, polling, progress, logs, diagnostics, and terminal outcomes.

## State And Concurrency Model

1. Name the source of truth, derived copies, persisted state, cache keys,
   invalidation points, lock scope/order, process identity, retry/idempotency
   key, and stale-state tolerance.
2. Trace write-then-read and start-stop-restart behavior across processes,
   threads/tasks, filesystem state, sockets, IPC, services, packaging, and UI.
3. Choose the smallest consistency model. Scope locks, cache keys, and state to
   the real profile, session, process, feature, or resource conflict domain.
4. Make idempotency durable before side effects when retry, re-entry, crash, or
   unknown outcome can repeat work. Invalidate or publish state only on the
   branch whose effect actually occurred.
5. Clean up partial acquisition. Release locks, leases, temp files, sockets,
   listeners, child processes, and state markers on success, failure, timeout,
   cancellation, and signal paths without erasing the primary error.

Do not hold locks across unbounded work. Define lock ordering and test or prove
reachable race, duplicate, stale, retry, and shutdown states. A PID, process
name, file existence check, or in-memory flag alone may not prove live identity
or ownership.

## Background Work

Define trigger, input, scope, cap, queue or polling behavior, timeout, retry,
idempotency, cancellation, resume, terminal statuses, and operator entrypoint.
Bound process fanout, buffers, work queues, polling cadence, and total retry
budget. Do not start new work after shutdown begins; join or reap owned work and
leave an explicit unknown/partial state when completion cannot be established.

## Operational Truth

- Distinguish complete success, no-op, partial success, skipped work, retryable
  failure, permanent failure, cancellation, and unknown outcome.
- Classify signals as strict correctness/operator truth or best-effort
  diagnostics. Best-effort logging or telemetry must not abort primary work;
  strict state must be durable enough to justify the decision it drives.
- Use stable, non-sensitive correlation identity across progress, logs, state,
  and terminal summaries. Bound cardinality and volume.
- Emit progress before potentially long work when operators otherwise cannot
  distinguish normal work from a hang.
- Gate success and recovery messages on effects that actually occurred. Never
  claim cleanup, mirror, update, validation, or blocker resolution when that
  branch failed or was skipped.
- Any product telemetry is non-blocking, consent-aware where relevant, free of
  secrets/private payloads, bounded in cardinality, and explicit about duplicate
  or missing events. Do not invent a new analytics pipeline for one change.

Proof may include focused state-machine, concurrency, replay, cancellation,
process-identity, cache-key, cleanup, or log-summary tests. Runtime topology,
desktop session, systemd, packaged, and installed behavior remain `Pending
Verification` unless the owning workflow observes them.
