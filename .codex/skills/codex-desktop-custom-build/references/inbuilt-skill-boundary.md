# Inbuilt Skill Boundary

The packaged `desktop-task-coordination` skill and this personal skill have
different owners.

## Packaged Skill Owns

- Live capability-map construction.
- Native task operations.
- Exact task-owned terminal mechanics.
- Shared headed-UI lease and visible-task identity.
- Runtime-native Codex UI navigation: exact task/window checkpoints, fresh
  semantic element discovery, task-bound secondary-surface verification,
  unique semantic return, and fail-closed cleanup. It does not own Electron
  patch or build mechanics.
- Specialized capability and automation composition.
- Capability-versus-authority and fresh-task rules.
- Parent-pull orchestration: record task IDs/hosts/cursors, wait on bounded
  groups, join simultaneous completions, and omit unsolicited child callbacks.
  The native plane must expose or rehydrate a durable public parent-owned child
  relation; instruction-only memory is not sufficient.
- Coordination-mode selection from the dependency graph: synchronous joins for
  dependent work, asynchronous joins for genuinely orthogonal work, and hybrid
  fan-out/fan-in before integration. The packaged skill owns the mechanics;
  this build skill must not copy them.
- Dispatch-to-join closeout: a dependent parent action consumes the exact
  terminal non-empty child result before ending or claiming an outcome.
  Explicit asynchronous work retains the public relation and reports
  `final unread`, `outcome unknown`, and the later join checkpoint.
- Every create or cross-task send opens an unresolved parent-owned join
  obligation. A dependent follow-up cannot substitute for reading the prior
  result, and a child-owned structured question is never mirrored by the
  parent.
- Peer handshake topology: one join owner per directed delivery, no default
  all-to-all introduction mesh, no reciprocal synchronous waits, and no claim
  that a shared destination turn proves per-message acknowledgement.
- Bounded task-history use: prefer one to three recent turns, never guess above
  the current ten-turn bound without a live higher schema, preserve one cursor
  per task to `hasMore=false`, and keep multi-task projections independently
  attributed and budgeted.
- Observer-aware task metrics: a counted coordinator cannot prove global zero
  while active. Use an exact baseline/owned-delta/return topology or a
  separately authorized non-counted public observer.
- Asynchronous-create identity: a `client-new-thread:*` receipt is a setup
  handle, not a task ID or child relation. Resolve it once through the public
  product plane; unchanged inventory polling, callbacks, sidebar inference,
  private storage, and duplicate workers are not fallbacks.
- The fixed-inventory compatibility boundary: an old task without complete
  native create/read/wait may use only the complete source-bound
  Create/Continue/Read/Wait plane plus separately advertised explicit
  Unarchive and acknowledgement-only Recovery operations. The route is
  target-free, exactly-once, and fail-closed on ambiguous delivery.

It remains agnostic of:

- repository workflows and provider-specific harness policy;
- repository/package paths and build history;
- updater, rollback, optional feature selection, and package cleanup;
- Linux PTY, `/proc`, ydotool, or uinput implementation; and
- feature-specific smoke prompts.

Skill presence proves that its contract can load. It does not prove any
capability plane is live in the current task. The live task schema is
authoritative for operation availability, limits, and result shape. Packaged
coordination guidance describes stable planning semantics, not a versioned
runtime capability verdict.

Current product boundary: native parents must be able to rediscover their own
created children after a turn boundary, compaction, or app restart. A lost
relationship is a product/integration defect; never compensate with callbacks,
private task storage, sidebar inference, adoption, or a duplicate task.

Ending a parent turn does not imply automatic wakeup when a child changes.
Future parent turns rehydrate the public relation and resume bounded polling.
Scheduled wakeup is a separate, user-authorized automation capability, not a
property of task coordination.

The parent must receive a stable child ID, host, first-turn identity, and cursor
before parent-pull is operational. A worker cannot repair a missing parent
relation by waiting on itself or by sending the parent a result. The parent
seeds the first wait as soon as the stable mapping materializes.

For the old-task quartet, `dispatch_unknown` is terminal. Preserve the uncertain
reservation and route to secret-safe diagnosis; do not retry, clear, rebind,
create a replacement, use Computer Use, or ask the user to create another task
after the ambiguous attempt.

Unarchive and Recovery never become hidden retries. Unarchive requires explicit
user scope and exact lifecycle readback. Recovery accepts only acknowledgement
of the unknown outcome, sends no prompt, and may reconcile only the same durable
audit. A `recovery_unsafe` result requires its closed secret-safe reason and one
concrete change to that predicate before another Recovery.

The [knowledge ownership map](knowledge-ownership-map.md) records the durable
personal-versus-packaged boundary without freezing one package version. A
packaged skill change requires a named observable agent decision, deterministic
source validation, a version bump, package byte parity, and later fresh-task
installed proof; package presence alone is not acceptance.

## Personal Skill Owns

- The local repository, branch, upstream, feature, build, package, install,
  acceptance, recovery, rollback, and cleanup lifecycle.
- Electron navigation diagnosis and implementation evidence: generated entry
  paths, renderer/main/window/WebContents/frame topology, secret-safe traces,
  faithful labs, patch/materialization gates, and generated/installed affected
  acceptance.
- The integration-level smoke registry for enabled features.
- Acceptance-specific source/coordinator/probe roles, complete feature-probe
  prompts, joined result packets, procedural-failure quarantine, and the rule
  that acceptance executors do not edit instructions or runtime source during
  the live run.
- Feature-specific acceptance topology, including tray baseline `B`, exact
  owned `B + 1` delta and return to `B`, plus separate absolute-zero proof when
  a non-counted observer exists.
- Versioned build evidence and acceptance verdicts for whether the packaged
  coordination contract works in a particular build.
- Loading narrower skills when a lane genuinely needs their mechanics.

For fresh-task acceptance:

- load `desktop-task-coordination` when present and use only capability planes
  it proves complete;
- load any repository-owned provider adapter only when the current repository
  explicitly selects it and supplies its authority and readiness contract;
- keep provider invocation, admission, authentication, spend, and process
  policy in that repository adapter; and
- load `chronicle-skysight` before Chronicle lifecycle calls.

Do not copy those skills' procedures here. When a capability is absent, use the
owning workflow's documented fallback or stop with the exact missing operation.
