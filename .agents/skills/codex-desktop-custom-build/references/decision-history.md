# Decision History

This reference preserves user-approved semantic choices that outlive one build.
It does not preserve package chronology, defect evidence, or implementation
mechanics. Live Git, installed build-info, current schemas, smoke contracts, and
the acceptance ledger remain authoritative.

## Product And Portfolio Decisions

Named harnesses in this reference are approved Desktop acceptance fixtures or
optional adapters only. Their invocation, admission, authentication, spend,
and process policies remain owned by the consuming repository's adapter.

- Keep optional Linux features disabled by default in tracked manifests. Store
  the selected local portfolio in gitignored `linux-features/features.json`.
- Keep the packaged `desktop-task-coordination` skill capability-only and
  package-agnostic. Repository paths, provider names, build policy, updater state,
  and package history stay outside it.
- Enable thread references only with the real native task plane and safety
  contract, never by exposing UI alone.
- Keep Chronicle under the upstream `computer-history` plugin owner. Passive
  status and doctor operations never start continuous capture.
- Preserve Linux active-task count, background unread indicators, completion
  audio, and question/approval attention as distinct product signals with
  separate proof.
- Enable `remote-control-ui` and `remote-mobile-control` together in the local
  portfolio for the next strict-final Ubuntu build. Keep the feature
  experimental: UI visibility never proves backend state or account rollout,
  pairing and authorization remain user-owned, one exact app-server owns the
  local Remote runtime, and later installed acceptance must report the actual
  key-storage backend plus exact revocation and cleanup behavior.
- Make FR-10 the current Wave 0 foundation before parallel backlog execution.
  First prove one shared provider-neutral ACP v1 lifecycle/control core without
  a provider, then separately admit one adapter, then prove two disjoint
  one-writer worktrees with exact result joins, cancellation, reaping, and
  parent-owned review/integration. ACP support, registry presence, or a
  capability advertisement never grants authority or provider admission.
  Existing wrappers remain the rollback path, and the selected Desktop surface
  must reuse the same core after the CLI/repository consumer is proved.
- Select FR-10 Phase D as a disabled-by-default Desktop ACP client with the
  exact admitted OpenCode identity first. The task must show agent selection,
  attributable user-to-agent and Codex-to-agent messages, status, cancellation,
  and a reviewable result; Settings controls eligibility, not authority.
  Represent each ACP session as an ACP child session of the current task,
  with a distinct stable identity, parent link, task-like read/wait/send/
  interrupt/result operations, and visible conversation. Never reuse an
  ordinary Codex thread ID or turn a reopen into a duplicate ACP session.
  Writable tasks offer an explicit isolated-worktree or direct current-branch
  choice. Direct branch means the task's existing checkout and named branch,
  not another worktree; it needs a separate admission, clean pinned start,
  exclusive writer, collision stop, and preserved changes for review. Neither
  mode silently falls back to the other or auto-commits, merges, pushes, resets,
  or deletes changes. Implement read-only task conversation first, admitted
  worktree writing second, and separately admitted direct-branch writing third.
- Accept the full phased FR-3 headed-harness outcome. `FR-3 Phase A` is the
  first slice inside the headed-harness lane after FR-10's Wave 0 parallel-work
  gate; Phase B owns task-owned
  session identity, renderer-continuity input safety, same-shell return, and
  resume continuity; Phase C owns optional semantic adapters; Phase D owns
  terminal-local work orchestration. Grok, AGY, Claude Code, Codex CLI, and
  future harnesses remain fixtures or optional adapters, not core dependencies.
  Headed and headless harness workflows remain complementary.

## Build And Acceptance Decisions

- Use two explicit policies. Rapid alpha pins source/upstream/features, favors
  a small faithful lab, defers broad tests, and runs affected-first acceptance.
  Strict final refreshes upstream, adds deferred tests, runs full validation,
  builds from clean committed source, and requires exhaustive installed
  acceptance.
- A lab can prove or reject a mechanism cheaply but never replaces generated,
  package, installed, or Desktop-integration proof.
- Commit source before packaging so provenance can report `dirty=false`.
- Require one fresh installed smoke row for every enabled feature. Focused
  tests, package parity, and registry coverage cannot replace live acceptance.
- Clean generated artifacts only after installation and acceptance, retaining
  installed state and the required rollback. Cleanup requires separate
  authority and exact ownership evidence.
- Declare app restart, logout/reboot, sudo/password, portal, trust, and native
  Resume/Keep prerequisites before the operation. Never silently close a
  healthy app or bypass the Chromium sandbox.

## Coordination Decisions

- Legacy is a capability-selected route, not a task type. A complete native
  plane always wins; the compatibility route requires an incomplete native
  plane plus its complete advertised source-bound contract.
- Preserve parent-pull with zero unsolicited callbacks. Public child identity,
  host, first-turn identity, and cursor must resolve and rehydrate; instruction-
  only memory is not a relationship.
- Dispatch and join are separate states. Every create or cross-task send opens
  an unresolved join. Dependent work waits for and consumes the exact terminal
  non-empty result; asynchronous work reports `final unread`, `outcome unknown`,
  and the later join checkpoint.
- Child structured questions are authoritative. Parents record the child and
  cursor, wait, and never mirror the question, choose a default, or answer for
  the user.
- A queued `client-new-thread:*` receipt is not a task ID. Resolve it once
  through the public plane; no inventory loop, self-wait, callback, adoption,
  sidebar inference, private storage, or duplicate worker substitutes.
- Preserve exactly-once uncertainty quarantine. `dispatch_unknown` never
  becomes retry, replacement, UI typing, manual task creation, or private-
  storage inspection.
- Keep Unarchive and Recovery explicit and separate. Recovery acknowledges an
  unknown outcome, sends no prompt, and requires a closed secret-safe reason
  plus one changed predicate before another attempt.

## UI, Terminal, And Recovery Decisions

- Use Computer Use only for genuine headed UI. Task-owned terminals use exact
  IDs and native operations; manual terminals remain observational unless
  explicitly selected.
- Preserve the Linux uinput scroll path and require movement on a known-
  scrollable surface. Backend health alone is not viewport proof.
- Only native Resume authorizes a fresh lease after takeover. Keep control
  preserves the pause; restart reconciliation never fabricates consent.
- Accept native UI navigation only through a screenshot-free semantic round
  trip: exact source, fresh elements, source-bound destination, unique semantic
  return, restored source, released lease, and no state mutation.
- Treat Settings as an asynchronous two-stage Electron boundary. Fresh trees
  and bounded destination/restoration checkpoints are allowed; pathname, focus,
  accessibility visibility, or timing alone never proves task binding.
- Test AppShots programmatically through protected composer and dynamic attach
  controls. Action acknowledgement without lifecycle and thumbnail is a
  semantic no-op; acceptance includes preview, exact close, unsent removal,
  source restoration, and zero residual state.
- Long-initializing alternate-screen TUIs may use one harness-declared
  activation seed, positive readiness, one bounded deep read, graceful same-
  shell exit, isolation, and exact cleanup. Agents never answer login, trust,
  approval, password, or credential prompts.
- Treat raw rollout history, projected SQLite history, and rendered UI as
  separate layers. Projection repair uses offline copies, exact-once activation,
  rollback, and explicit cleanup authority; it is never task orchestration or a
  routine read fallback.
- Admit Cursor CLI (2026-09-17) as a read-only ACP route on the bar the other
  admitted routes actually meet, with one compensating control unique to it:
  a record-declared exact `approvedAuthorities` set repaired only by review,
  because its inference host is dispatched by the backend at runtime. The
  owner file is never mounted; each lease projects the access token with a
  placeholder refresh token. `ask` mode is a least-privilege preference, not
  a read-only guarantee; containment is the empty read-only namespace and the
  CONNECT/SNI proxy. No usage telemetry exists, so `paidPlanSpendAccepted` is
  an explicit owner statement, `false` on the observed free plan.
- Admit Google Antigravity's official native ACP server 1.1.1 (2026-09-17) as
  a read-only route on the relay topology: every HTTP stack in the pinned
  server rejects a Unix-socket proxy, so the in-namespace supervisor relays a
  fixed loopback port into the per-lease host CONNECT proxy, and the
  direct-dial peer-identity gates are retired rather than opened. Google OAuth
  is an owner terminal action, never a Desktop button; the credential lives
  only in a private mode-0700 home. The vendor's `default` mode is the second
  read-only layer: every edit or command asks permission and the host denies
  it, observed live. The owner accepted uncapped, unattributed spend on a
  Google AI Pro plan. The `agy-peercred/` native sources stay as retired
  direct-dial history and are not part of the route.

## Evidence Rule

Search Git history or accepted task reports when diagnosis needs old package
names, hashes, task IDs, cursors, or repair chronology. Do not copy that
archaeology back into this file unless it changes a durable user decision.
