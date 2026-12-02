# State, Fallback, And Concurrency

## State Transition Review

- **Contract ID:** `state-transition-review`
- **Type:** lens
- **Use:** persisted state, immutable artifacts, caches, updates, migrations of
  local formats, retries, rollback, or cleanup change.
- **Inputs:** state machine, durable reads and writes, identities, compatibility,
  readback, rollback, and terminal claims.
- **Owner:** current reviewing agent.
- **Does not own:** database-specific migration policy or live mutation.
- **Effect:** trace every transition through success, partial effect,
  interruption, retry, and recovery.
- **Exit:** legal states, compatibility, restoration, and terminal proof are
  complete.
- **Re-entry:** a new state or persistence boundary appears.
- **Output:** state findings and transition map.
- **Tripwire:** attempted, queued, or partially written state is not completion.

Check duplicate identity, partial initialization, interrupted writes, stale
state, version skew, immutable artifact boundaries, atomic replacement, cleanup
authority, and whether rollback restores a usable prior state.

## Fallback Failure Review

- **Contract ID:** `fallback-failure-review`
- **Type:** lens
- **Use:** catch, fallback, degraded mode, retry, default, or best-effort paths.
- **Inputs:** primary path, caught failures, fallback semantics, diagnostics,
  caller-visible result, and cleanup.
- **Owner:** current reviewing agent.
- **Does not own:** accepting a fallback that silently changes the contract.
- **Effect:** compare primary and fallback semantics and failure visibility.
- **Exit:** failure remains distinguishable from success and authority is
  preserved.
- **Re-entry:** state-transition or diagnostics when effects are ambiguous.
- **Output:** fallback findings or disposition.
- **Tripwire:** catching an error cannot convert unknown or partial state into
  clean success.

## State Concurrency Review

- **Contract ID:** `state-concurrency-review`
- **Type:** lens
- **Use:** multiple tasks, threads, processes, timers, windows, or shared caches
  can touch the same state.
- **Inputs:** shared objects, lock or lease scope, acquisition and release,
  cancellation, crash behavior, timeouts, and read-after-write rules.
- **Owner:** current reviewing agent.
- **Does not own:** treating low observed contention as a safety proof.
- **Effect:** identify races, stale reads, ownership gaps, and orphaned effects.
- **Exit:** synchronization and terminal-state behavior cover every interleaving
  relevant to the contract.
- **Re-entry:** process-job or resource-lifecycle review when work survives.
- **Output:** concurrency findings and residual proof gaps.
- **Tripwire:** caller timeout does not prove child termination.
