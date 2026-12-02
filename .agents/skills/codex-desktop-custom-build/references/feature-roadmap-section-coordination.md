<!-- markdownlint-disable MD013 -->

# Accepted Feature Contract

This reference preserves the accepted scope, rationale, invariants and proof
requirements extracted from the roadmap. Read the [roadmap index](feature-request-roadmap.md),
[implemented register](feature-roadmap-implemented.md) and
[pending register](feature-roadmap-pending.md) for reconciled status.
Dated observations below are historical evidence, not current runtime authority.
The [implementation pipeline](feature-implementation-pipeline.md) owns scheduling.

## FR-8 Next Increment: Section-Aware Coordination

### Problem And Current Evidence

Custom sidebar sections are currently useful presentation, discovery and
lifecycle-organization surfaces. The public task inventory can expose a
section ID, name and exact member item keys, and a coordinator can directly
read or wait on an accessible existing member by exact task and host ID. A
separate lifecycle operation can move one resolved task into a section, and a
project entry can be moved independently.

The current section-creation schema accepts a name but no project ID. Task
creation separately requires a project/environment target and exposes no
section target. Every listed Codex task retains its own project ID, cwd and
host. The public schema therefore does not encode project scoping for section
identity, and section placement does not select a task's execution environment.
The current machine has only one saved project, so actual mixed-project section
membership remains `Pending Verification` rather than an accepted current
behavior claim.

Current schemas also state that deleting a custom section preserves its tasks
and projects. The user-observed `New chat in <section>` and `Archive all chats`
UI paths do not yet prove project-selection, atomic archive, partial-failure or
per-task readback semantics. Keep those observations separate from the accepted
future contract.

Those capabilities do not yet provide either accepted outcome:

1. A child created by a coordinator has a durable native parent relationship,
   but task creation does not atomically inherit or target the coordinator's
   custom section. A later move is a separate mutation that can fail after the
   child already exists.
2. Existing section members remain independent peers. The native
   `get_created_threads` relation is scoped to the parent that created a task
   and cannot adopt them. Section membership alone stores no dispatch turn,
   cursor, unread final, outstanding join or authority to message.

The first gap is placement inheritance for coordinator-first workflows. The
second is explicit durable coordination for thread-first workflows. The third
is identity-preserving relocation and join-safe closeout for section-backed
campaigns. They are related by section identity but are not the same capability
and must be implemented and accepted independently.

The seven-task section audit also proves that group creation must not be a
message protocol. A read-only coordinator successfully synthesized all six
repo roles from exact histories. Earlier peer setup used an all-to-all
introduction and wave-back mesh, which added duplicate work and reciprocal
waits without improving role discovery. FR-8 should persist the authorized
roster and join metadata; it must not auto-introduce members.

For the user rationale, topology selection, synchronous/asynchronous/hybrid
scheduling, explicit six-peer fan-out and deterministic fan-in contract, read
[section-aware coordination](section-aware-coordination.md). That companion is
the canonical workflow explanation; this roadmap retains feature status,
architecture, implementation order and acceptance.

Classify FR-8 as an extension of the native task/section plane and generic
packaged coordination contract. It is not a request to change repository
worktree selection, task permissions, peer inbox semantics, task-history
pagination or legacy compatibility.

### Accepted Capability A: Parent-Section Child Placement

When an authorized coordinator creates a native child, the creation contract
must support one explicit section-placement policy:

```ts
type ChildSectionPlacement =
  | { mode: "inherit_parent_custom_section" }
  | { mode: "explicit"; section_id: string }
  | { mode: "none" };
```

Exact names remain feature-development decisions. The behavior is fixed:

- Snapshot the resolved parent custom section at dispatch. Moving the parent
  later cannot retarget an in-flight child.
- Inherit only a user-created custom section. `Pinned`, default task/chat
  areas, project containers and search/filter projections are not inheritable
  custom sections.
- An explicit valid section selection wins over inheritance. `none` preserves
  current unsectioned behavior.
- Resolve the canonical child task before committing membership. A queued
  `client-new-thread:*` receipt is never a section member or relationship ID.
- Preserve native parent ownership independently of section placement.
  `get_created_threads` remains the relationship authority and section
  inventory remains the presentation-membership authority.
- Resolve project/environment selection independently. Inheritance selects a
  section only; it never changes the child's project, host, saved Local
  checkout, Codex worktree selection, cwd, branch, permissions, model or
  reasoning effort selected by the creation contract.
- A placement failure after successful creation returns the canonical child
  identity and one terminal placement result such as `created_unfiled`. It
  never retries task creation, creates a replacement or hides the child.
- A retry may target only the idempotent membership write for the same exact
  child and section after one named variable changes. Membership is exactly
  once even when acknowledgement is repeated.
- Deletion or loss of the snapshotted section during creation leaves the child
  safely created and related to its parent, reports a concrete terminal
  section error and performs no approximate placement.

Creation/readback should expose enough secret-safe state to distinguish:

```text
canonical child identity
native relationship status
requested placement mode
resolved section identity or none
membership status
terminal placement reason when unfiled
```

### Accepted Capability B: Explicit Section-Backed Peer Group

An existing section may become a coordination anchor only through one explicit
user-authorized operation conceptually named
`create_coordination_group_from_section`. The section itself never grants
authority and the operation never rewrites task ancestry.

The operation must:

- Bind one exact section ID and one exact membership snapshot. Titles and
  current sidebar order are display data, not task identity.
- Record every eligible member's task ID, host ID, kind, project/workspace
  metadata available through the public task plane, and its role as
  `existing_peer`, `native_child` or `coordinator`.
- Keep the coordinator separate from the peer target set by default. Including
  it requires an explicit non-self-targeting purpose and must not create a
  self-wait or self-message route.
- Reject or report unsupported ChatGPT conversations, inaccessible hosts,
  archived-only members and malformed item keys per member. One unsupported
  entry never erases valid siblings or causes title-based substitution.
- Persist a secret-safe group identity, authorized membership version and
  per-member coordination metadata across turn boundaries, compaction and app
  restart. Do not persist prompt or response content merely to rehydrate the
  group.
- Rehydrate through a public group read operation. Section presence, memory,
  copied instructions or a sidebar screenshot is not durable group proof.
- Preserve the native relationship boundary. Existing peers never appear in
  `get_created_threads`; native children continue to appear there whether or
  not they share the section or group.
- Use ordinary exact task operations for reads, waits and authorized sends.
  Creating a group sends no message and starts no task.
- Store or accept a secret-safe member role or label supplied by the user or
  coordinator evidence. Role registration is metadata, not a prompt, model
  turn, acknowledgement or peer handshake.
- Open one explicit parent-owned join obligation for every group-member send.
  Store the exact destination, turn and cursor as `final unread` and
  `outcome unknown` until a public non-empty terminal result is consumed.
- Keep task execution state advisory. Active, idle, waiting and attention
  states may guide scheduling but never lock a mailbox, authorize a send or
  prove that the state will remain unchanged.

Section membership changes never silently expand or shrink coordination
authority. A public refresh must return an exact diff:

```text
added section members not authorized
removed section members with outstanding joins preserved
unchanged authorized members
unavailable or archived members with per-member reasons
```

Adding new peers requires a fresh user-authorized membership version. Removing
a task from the section stops new group sends after reconciliation but does not
discard its unread final, outstanding join or prior delivery evidence. A native
child created later may inherit the section through Capability A while its
parent relationship remains sufficient for coordination; it does not need to
be relabelled as an adopted peer.

### Accepted Capability C: Optional Section Lifecycle

A section may exist before its coordinator, or a standalone coordinator may be
moved into a section after its work expands. Neither order changes task
ancestry. Future child inheritance snapshots only the coordinator's placement
at dispatch; existing children and peers do not move implicitly.

Relocation and closeout operate on explicit identities:

- moving one task affects only that task;
- moving a group requires one exact authorized membership version and returns
  independent member results;
- relocation preserves project/environment identity and every outstanding
  delivery/join;
- closeout freezes membership, stops new group dispatch, drains required
  results, archives exact completed members, archives the coordinator last and
  then deletes the section container separately; and
- a newly added member, unresolved question or uncertain archive result stops
  closeout without silently expanding authority or discarding work.

This accepted future contract does not claim that the current UI `Archive all
chats` action already supplies atomicity or public per-member readback.

### Architecture And Ownership Boundary

Keep five identities independent:

1. **Project/environment identity:** where a task executes, including its
   host, saved checkout or worktree and cwd.
2. **Native relationship:** who created a child and can rehydrate it through
   `get_created_threads`.
3. **Section membership:** where a task or project entry appears in the
   sidebar.
4. **Coordination group:** which independent peers the user explicitly
   authorized this coordinator to address and rehydrate.
5. **Dispatch/join ledger:** which exact task turns or task-owned harness work
   records still require a terminal non-empty result.

No identity may be inferred from another. In particular, a section is neither
a parent relationship nor a broadcast destination, and a coordination group
is not authority to archive, relocate, retitle or otherwise mutate a member.

The native task/section owner supplies atomic or explicitly partial
create-and-place results, idempotent membership and group persistence. The
public protocol supplies secret-safe section/group readback, per-member errors
and rehydration. The Desktop projection shows the section and membership. The
packaged coordination skill explains how to distinguish native children from
section peers only after the operations are live.

FR-8 shares native task schemas and projections with FR-6 and FR-7. Their
implementation work must be serialized or assigned non-overlapping files with
one parent-owned integration order. FR-8 must not use the FR-6 inbox as an
ancestry store or the FR-7 history batch as a group registry.

### Rapid Lab-First Plan

1. Build an isolated section/task registry lab that creates a custom section
   without a project argument, then represents multiple project identities, a
   coordinator in one custom section, a coordinator outside any custom section,
   an explicit destination section and several existing independent peers.
2. Create several children concurrently from the sectioned coordinator. Prove
   canonical relationship materialization and exactly-once section membership,
   then restart and rehydrate both surfaces independently.
3. Exercise parent move, explicit override, `none`, section deletion during
   pending creation, repeated membership acknowledgement and placement failure.
   Prove no duplicate task, approximate section or environment mutation.
4. Create one peer group from at least six existing section members. Prove the
   exact authorized snapshot, coordinator exclusion, unsupported-member
   isolation, public rehydration, role roster, zero messages and zero changes
   to native ancestry.
5. Add and remove section members while the group exists. Prove the public
   membership diff, no silent authority expansion, preserved outstanding joins
   and explicit versioned authorization for any added peer.
6. Exercise explicit one-task relocation, versioned group relocation and
   freeze/join/archive/delete closeout with independent per-member results.
7. Port only the proved create/placement, group-registry and lifecycle
   boundaries into the native task plane. Add generic packaged guidance after
   the public contract is live, then build one affected rapid alpha and add
   focused FR-8 smoke rows.

### Acceptance Criteria

- A coordinator in custom section `S` creates at least three native children.
  Every child resolves once in `get_created_threads` and once in section `S`;
  no child appears in another section.
- The same task creation with `explicit` places the child only in the selected
  custom section, while `none`, an unsectioned parent and a parent in a default
  area preserve unsectioned behavior.
- Moving the parent after dispatch does not retarget the child. Deleting `S`
  during pending creation returns the canonical related child plus a terminal
  unfiled result, with no duplicate or replacement.
- Repeating the exact membership acknowledgement is idempotent. A membership-
  only retry never invokes task creation.
- Child project, host, checkout, permission, model and reasoning settings match
  the selected creation contract regardless of section placement.
- Section creation requires no project argument or project selection. Moving a
  project entry or task entry into the section does not change that project's
  or task's identity, and mixed-project behavior remains unclaimed until the
  lab or current source proves it.
- One explicit group binds at least six existing section peers plus their exact
  host/kind identity. The coordinator is not a target, and unsupported entries
  return independent errors without suppressing valid peers.
- Creating or refreshing that group sends zero introductions, callbacks or
  acknowledgements. The role roster is readable without any member running a
  model turn; direct peer messages start only for concrete authorized work.
- Existing peers remain absent from `get_created_threads`. Native children
  remain present there and do not become adopted peers merely because they
  share the section.
- Restart or compaction rehydrates the same group ID, authorized membership
  version, member identities and outstanding join metadata through a public
  operation without prompt/history persistence or private storage reads.
- Adding a seventh section member does not authorize or message it. A public
  refresh reports it as added-and-unauthorized until the user approves a new
  membership version.
- Removing a peer stops later group sends after reconciliation but preserves
  its existing unread final and outstanding join until the coordinator consumes
  the exact terminal result.
- One authorized send to each selected peer produces distinct task/turn/cursor
  join records. Every required final is drained deterministically; simultaneous
  completions, one per-member failure and one structured user question do not
  overwrite or implicitly answer another member.
- One synchronous six-peer fan-out dispatches concurrently but blocks dependent
  synthesis until every required non-empty result or member-scoped terminal
  error is consumed. One asynchronous run lets the coordinator perform only
  declared orthogonal work before rehydrating and joining the retained results.
- One hybrid group coordinates existing peers and newly created native children
  without merging their roles, ownership or rehydration authorities.
- Section membership never triggers an implicit broadcast. An explicitly
  authorized group fan-out is a bounded set of individually identified
  deliveries and joins; it is not an atomic section-wide side effect.
- Section/group operations never archive or retitle a member, create callbacks,
  adopt unrelated tasks, inspect private task storage, use Computer Use, or
  substitute a title/recent task for an exact ID.
- One closeout freezes the exact membership, drains every required join,
  archives authorized completed members with independent results, archives the
  coordinator last and deletes the section separately. A late member or
  unresolved question remains visible and blocks a false-clean result.
- A busy recipient and a coordinator waiting on another member remain able to
  accept independently correlated FR-6 deliveries. No wait-until-idle lock or
  last-completion-wins projection is permitted.
- Existing native create/read/wait/send, relationship rehydration, archive,
  FR-6 inbox and FR-7 history contracts remain backward compatible. Strict
  final later runs exhaustive enabled-feature regression before any stable
  claim.

### Current Decision And Next Owner

FR-8 is `accepted`. None of the three capabilities is implemented, dispatched,
candidate-ready, packaged, installed or live-accepted. Capability A is the
first implementation slice because it is smaller, preserves native ownership
and directly improves coordinator-first workflows. Capability B follows as a
separate slice for existing peers. Capability C follows the proved identity and
group contracts; success in either earlier slice must not be presented as safe
group relocation or closeout support.

The next owner is
[the feature implementation pipeline](feature-implementation-pipeline.md),
after the shared task projection stabilizes, beginning with Capability A's
isolated section/task registry lab and current native schema/source inspection.
Field names and internal storage are implementation decisions, but
the owner may not change the five-identity separation, no-adoption rule,
explicit membership authority, environment independence, partial-failure
semantics or exact join obligations without returning to this roadmap.
