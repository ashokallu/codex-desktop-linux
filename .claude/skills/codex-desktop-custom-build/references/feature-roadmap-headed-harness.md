<!-- markdownlint-disable MD013 -->

# Accepted Feature Contract

This reference preserves the accepted scope, rationale, invariants and proof
requirements extracted from the roadmap. Read the [roadmap index](feature-request-roadmap.md),
[implemented register](feature-roadmap-implemented.md) and
[pending register](feature-roadmap-pending.md) for reconciled status.
Dated observations below are historical evidence, not current runtime authority.
The [implementation pipeline](feature-implementation-pipeline.md) owns scheduling.

## FR-3 Accepted Headed Harness Capability

### Problem And Accepted Outcome

**Product request summary:** let Codex Desktop treat exact task-owned visible
harness terminals as first-class work surfaces while preserving deterministic
rendered truth, safe human/agent coexistence, optional semantic lifecycle,
durable terminal-local work records, and native-like orchestration. The user
must be able to use Grok, AGY, Claude Code, Codex CLI, and future harnesses
visibly and resumably without making any one harness a terminal-core dependency.
The non-normative
[this roadmap's headed-harness requirements](feature-request-roadmap.md#current-roadmap)
preserves the detailed user journeys and rationale; this roadmap remains the
sole requirements and status owner.

The current terminal plane can expose copied output and cursor revisions that
still contain fragments from several historical screen states. Repainting TUIs
use alternate-screen buffers, cursor movement, erase operations, partial
writes, in-place progress updates and cleared lines. A human sees one coherent
current screen; an agent can instead see raw or partially reconstructed VT/ANSI
deltas and falsely conclude that a healthy application is stuck, not ready or
missing its reply.

Grok is the concrete reproducer. Its MCP initialization may repaint from
`0/18` through `18/18`, clear that progress, expose an interactive composer,
enter `Responding`, show `Worked for ...`, and return idle while decorative
model/footer text never survives copied-output projection. The accepted outcome
is therefore a phased generic terminal and harness capability. Agents must not
act as terminal emulators, require decorative Grok text, overwrite manual user
input, adopt unowned terminals, or confuse a terminal-local work record with a
native Codex task or cross-task inbox.

### Architecture Boundary

Keep three layers separate:

1. **Terminal-core normalization:** reuse the visible terminal's canonical
   emulator state when it is publicly available; otherwise maintain one bounded
   screen model inside the existing terminal subsystem by applying the same
   VT/ANSI operations that produce the visible terminal. This layer owns
   alternate-screen identity, dimensions, cursor position/visibility, rendered
   rows, screen revision, quiet duration and running/exited state. It must not
   infer Grok-specific meaning or create a competing byte consumer.
2. **Additive public projection:** extend exact terminal read/wait results with
   a secret-safe rendered snapshot. Preserve existing copied-output cursors and
   operation semantics for backward compatibility; do not create a second
   terminal identity or consume PTY bytes outside the existing terminal owner.
3. **Optional semantic adapters:** a harness owner may map the normalized screen
   to lifecycle states using explicit markers and reason codes. An absent or
   inconclusive adapter returns `unknown`; it never guesses from elapsed time,
   process existence, quiet raw bytes or one decorative string.

Grok remains an acceptance fixture and adapter, not a product dependency of the
generic terminal runtime or packaged coordination skill.

### FR-3 Phase A: Normalized Terminal Truth

Status: `accepted`; this is the first slice inside the headed-harness lane. It is not
implemented or dispatched.

Phase A owns bounded VT/ANSI reconstruction, deterministic rendered snapshots,
screen revisions, quiet waits, process state, isolation, compatibility, and
generic repaint fixtures. It does not infer a harness semantic lifecycle.

The exact names remain feature-development decisions, but the public contract
must carry these semantics additively:

```ts
type RenderedTerminalSnapshot = {
  terminal_id: string;
  screen_revision: number;
  alternate_screen: boolean;
  dimensions: { rows: number; columns: number };
  cursor: { row: number; column: number; visible: boolean };
  rendered_lines: string[];
  truncated: boolean;
  stable_for_ms: number;
  process_state: "running" | "exited";
};
```

`read_thread_terminal` should return one current normalized snapshot in
addition to its existing bounded copied output. `wait_thread_terminal` should
retain its current cursor behavior and may add bounded waits for a later screen
revision or minimum quiet interval. A deterministic replay of the same updates
must return the same rows, cursor, alternate-screen identity, revision,
truncation, and process state.

### FR-3 Phase A Lab And Acceptance

1. Build an isolated bounded replay lab before another Desktop build. Feed
   split VT/ANSI updates through one screen model and cover alternate-screen
   entry/exit, cursor movement, erase/overwrite, partial UTF-8 writes, resize,
   progress replacement, clear, quiet revision, truncation, and process exit.
2. Replay a generic repaint fixture. Do not make semantic Grok readiness part
   of Phase A.
3. After the lab passes, port only the proved screen-model boundary into
   `multi-terminal-tools-linux` and add the additive exact read/wait projection.
4. Run one affected terminal-contract row after a rapid-alpha build; defer the
   exhaustive enabled-feature regression to strict-final convergence.

Phase A acceptance requires deterministic replay, isolated concurrent screen
models, exact ownership, bounded waits, explicit truncation, no competing PTY
reader, unchanged copied-output cursors, and compatibility with all nine native
terminal operations.

### FR-3 Phase B: Task-Owned Sessions And Safe Input Ordering

Status: `accepted`, not implemented or dispatched.

Phase B adds exact task-owned `harness_session_id` and per-request `work_id`
records that survive public rehydration without adopting manual or unowned
terminals. The terminal input projection must support these normative
invariants:

- renderer-originated human input after staging invalidates agent submit;
- agent input and terminal repaint never self-invalidate;
- any renderer attach, detach, or reconnect after staging invalidates submit;
- detached-at-stage makes the human-input guard vacuous only while the renderer
  remains detached;
- continuity other than `continuous` fails closed with an explicit result;
- conflict validation and PTY delivery are atomic inside the terminal owner's
  input-ordering critical section; and
- a wait for later renderer input while detached returns
  `renderer_unavailable` immediately, never a timeout.

One candidate additive projection may expose `renderer_attached`, an opaque or
lifetime-monotone `renderer_epoch`, lifetime-monotone `interaction_revision`
for every successful PTY input delivery, lifetime-monotone
`user_input_revision` only for renderer-originated input, and continuity
`continuous | unknown`. Stage captures attachment, epoch, and user-input
revision. Submit atomically checks epoch and attachment unchanged and, when
attached, user-input revision unchanged. `screen_revision` and
`interaction_revision` are excluded from the stale-human-input guard.

Those field names and storage mechanics are refinable. The behavioral
invariants are not. Before Phase B implementation, inspect the terminal-owner
renderer-to-PTY and stage/submit paths and run a bounded tagged event-ordering
lab. If origin, continuity, or atomic ordering cannot be proved, return to the
roadmap instead of weakening the contract.

Phase B exclusively owns generic safe exit-input delivery, return to the same
exact owned shell, and public resume-identity continuity. Its acceptance proves
those with terminal ownership, input ordering, process/shell identity, and
revision evidence. It does not infer a harness sentinel or semantic lifecycle.

### FR-3 Phase C: Optional Semantic Harness Adapters

Status: `accepted`, not implemented or dispatched.

An optional named adapter may derive the current rendered harness state:

```ts
type TerminalSemanticState =
  | "starting"
  | "integrations_loading"
  | "ready"
  | "responding"
  | "idle"
  | "user_action_required"
  | "exited"
  | "unknown";
```

A semantic result names its adapter and deterministic reason codes. Missing or
inconclusive evidence returns `unknown`; confidence scores, elapsed time,
process existence, quiet bytes, or one decorative string are not acceptance
evidence. Adapter-state waits are additive and bounded. Phase C adds this
semantic projection to terminal read/wait results; it does not change or make
harness-specific the Phase A `RenderedTerminalSnapshot` type.

Phase C acceptance includes:

- a Grok-shaped replay from `starting` through slow MCP loading, ready,
  responding, idle, sentinel, and adapter evidence for semantic `exited`,
  without requiring decorative model/footer text;
- AGY, Claude Code, Codex CLI, and ordinary shell fixtures that keep the core
  generic and surface user-owned prompts as `user_action_required`; and
- adapter isolation, reason-coded transitions, and no semantic state invented
  for an unsupported harness.

The semantic `exited` state describes the adapter-owned interactive
application. Phase A `process_state` describes the terminal host, so the shell
may remain running after the harness exits. Generic exit-input delivery,
same-shell return, and resume-identity continuity remain exclusively in Phase B.

Codex CLI is a first-class headed harness. A visible resumable session may
select a different Codex model or reasoning effort or use CLI-only capability;
the optional adapter cannot make Codex CLI a terminal-core dependency.

### FR-3 Phase D: Task-Owned Harness Work Orchestration

Status: `accepted`, not implemented or dispatched.

`HarnessWorkState` describes one task-owned work request, not the terminal or
TUI lifecycle:

```ts
type HarnessWorkState =
  | "staged"
  | "submitted"
  | "running"
  | "waiting_user"
  | "completed"
  | "interrupted"
  | "exited"
  | "unknown";
```

The work and terminal-semantic axes are orthogonal:

- `staged` and `submitted` impose no semantic state;
- `running` normally correlates with `responding` only when adapter or protocol
  evidence proves it and may coexist with `integrations_loading`, `ready`, or
  `unknown`;
- `waiting_user` requires `user_action_required` evidence tied to the same work;
- `completed` may leave the terminal `ready` or `idle`;
- `interrupted` may leave it `ready`, `idle`, `exited`, or `unknown`, with a
  reason code;
- work `exited` means work ended because the harness application or terminal
  host exited and must reference Phase C or Phase A exit evidence; and
- work `unknown` means the request lifecycle is unproved independently of a
  terminal-semantic `unknown`.

Public semantics cover create/list harness sessions,
dispatch/wait/read/follow-up/interrupt/resume/close, synchronous, asynchronous
and hybrid joins, user/agent reconciliation, and exact cleanup. Parents pull
their exact owned work records. FR-3 creates no native shared task projection
or cross-task inbox.

The existing five identity classes remain independent. Identity five, the
dispatch/join ledger, widens from outstanding native task turns to exact
outstanding task-owned dispatches across native task turns and harness work
records. A harness work record is a terminal-local specialization inside that
ledger, not a sixth project, relationship, section, group, or task-plane
identity. Neither kind of join implies another identity.

### Cross-Phase Safety, Compatibility And Scheduling

- Preserve exact task ownership and `terminal_id` authorization. No task reads,
  waits on, stages to, submits to, or closes another task's terminal.
- Reconstruct inside the existing terminal subsystem. Never duplicate or read a
  PTY master in a way that competes with the visible terminal.
- Bound rendered rows and characters, report truncation, and avoid unbounded
  screen, scrollback, or work-record retention.
- Keep rehydratable work records metadata-only: exact identities, lifecycle and
  semantic states, revisions, timestamps, reason codes, truncation, and cleanup
  state. Do not persist rendered terminal text, dispatched prompts,
  credentials, harness response bodies, or user input in those records.
  Response consumption remains a bounded read of the public live terminal
  projection. Logs and errors remain content-free and secret-safe.
- Preserve all nine current terminal operations and existing callers.
- Never answer login, trust, approval, password, credential, or account prompts
  for the user.
- Keep the public plane useful without screenshots, Computer Use, private
  process discovery, harness storage, or raw session files.
- Exact cleanup closes only owned sessions and removes task-owned work, staged
  input, process, and inventory residue.

The pipeline keeps one FR-3 queue row with internal `FR-3 Phase A -> FR-3
Phase B -> FR-3 Phase C -> FR-3 Phase D` ordering. Only `FR-3 Phase A` is the
first slice within that lane after the applicable FR-10 gate. The pipeline
owns its priority and terminal-blocker exception. A later phase cannot enter
implementation until its predecessor is proved. Any Phase D edit to shared
native task schema or projection surfaces must serialize with FR-6, FR-7, and FR-8 under one
parent-owned integration order.

### Current Decision And Next Owner

All four phases are accepted. `FR-3 Phase A` is the first headed-harness slice and is not
implemented or dispatched. `FR-3 Phase B`, `FR-3 Phase C`, and `FR-3 Phase D`
are `accepted`, not implemented or dispatched. The
[feature implementation pipeline](feature-implementation-pipeline.md) owns
stage progression and cannot mint acceptance.

The Phase A lab may refine field names and mechanics while preserving the
accepted outcome, generic core, exact isolation, secret-safe projection, and
backward compatibility. Phase B may refine mechanics only while preserving its
normative human-input and ordering invariants. A material invariant or
authority change returns to this roadmap.
