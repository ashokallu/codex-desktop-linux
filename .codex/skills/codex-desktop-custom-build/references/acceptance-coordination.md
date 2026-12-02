# Acceptance Coordination Contract

```text
Type: companion coordination contract
Use when: incremental, exhaustive, or diagnostic custom-Desktop acceptance
          dispatches a coordinator, worker, or feature probe
Owns: role topology, prompt completeness, dispatch ledgers, parent-pull joins,
      question ownership, procedural-failure quarantine, and coordinator closeout
Does not own: feature smoke mechanics, diagnosis, implementation, build, install,
              lifecycle authority, or generic native/legacy tool semantics
Allowed side effects: none by itself; the calling acceptance lane supplies the
                      exact task, terminal, UI, automation, and cleanup authority
Outputs: one role ledger, one dispatch/join ledger, and a joined acceptance packet
```

Read the packaged `desktop-task-coordination` skill before using task tools. Its
native-task reference owns operation mechanics and live route selection. This
contract owns the custom-build acceptance topology and how its evidence is
consumed. Do not duplicate or weaken either owner.

## Roles And Identity

Keep these roles distinct:

- **source manager:** the user's long-lived build task and final integration
  owner;
- **compatibility coordinator:** the one persistent source-bound bridge used
  only when the source lacks a complete native plane and exposes the complete
  legacy quartet;
- **acceptance coordinator:** exactly one fresh task for one installed
  package/runtime/capability identity; and
- **feature probe:** a bounded child owned by the acceptance coordinator for a
  single feature transition or safe producer. A probe is never another
  coordinator.

One acceptance coordinator may create several feature probes over its lifetime.
That is expected when different feature contracts require separate background
transitions, structured questions, unread state, or cleanup identities. It is
not authority to create duplicate probes for one unresolved operation.

Create coordinators and feature probes sequentially under the packaged
[native creation contract](../../../../plugins/openai-bundled/plugins/computer-use/skills/desktop-task-coordination/references/native-tasks.md#sequential-creation-and-uncertain-outcomes).
Resolve and read back one child's canonical identity before creating the next;
independent execution may overlap afterwards. An exception or missing identity
after dispatch freezes all further task mutations in that dispatch sequence.
Failed readback does not prove failed creation. Preserve the uncertain attempt,
report the coordination failure, and use bounded public read-only reconciliation.
Never retry, fork, replace, rename, cancel, or archive to work around it. The
instruction below to rerun an invalid acceptance row applies only after the
original effect is settled and the owning workflow permits resumption; an
explicit owner stop remains binding.

Before dispatch, record each role's title, task ID or queued handle, host,
project, checkout, first-turn ID, cursor, parent, package/runtime identity, and
archive policy. Resolve queued handles through the public parent relation before
using them. Reuse the coordinator while those fields remain valid. Before
replacement, name the invalidated field and prove the earlier coordinator is
settled or quarantined.

## Coordinator Intake

The coordinator's first prompt must be self-contained. Require it to load the
current personal skill and these exact acceptance owners:

- the selected incremental or post-install lane;
- this coordination contract;
- the enabled-feature smoke registry;
- live-test prerequisites; and
- the current defect-ledger checkpoint.

It must bind the package, source, upstream, enabled IDs, build mode, accepted
test scope, project/checkout prerequisite, side-effect ceiling, user-present or
user-away constraint, cleanup authority, and final output shape. It must emit a
row plan before mutations. A title, prior package result, parent commentary, or
generic “run the smoke tests” instruction is not this intake.

The acceptance coordinator is an executor, not an author. During a live run it
must not edit skills, ledgers, source, tests, package files, or build artifacts;
build, install, restart, rebase, commit, push, or clean; or silently repair a
failed contract. It reports the row and stops the dependent chain. Diagnosis and
instruction repair occur in their owning lanes after the active acceptance
phase is closed or explicitly suspended.

## Feature-Probe Prompt

Every feature-probe prompt must state:

1. package, coordinator, feature ID, ledger-row ID, and exact probe role;
2. the complete accepted operation, proof, blocker, cleanup, and verdict
   predicates copied from the current owning contract;
3. the exact side-effect and user-input boundary;
4. stable identities and cursors the result must return;
5. `parent-pull only`, `no callback`, and `result only in this task`;
6. no file edit, build, install, restart, private-state inspection, duplicate
   task, substitute UI path, or lifecycle action outside the row; and
7. the one terminal result schema the coordinator will join.

Never split one required procedure across corrective prompts merely because the
first prompt omitted a known prerequisite. A feature-specific owner may declare
a seed, quiet gate, transient startup state, manual action, or safe producer;
include it before dispatch. Prompt receipt and commentary prove only progress.

## Dispatch Ledger And Join Obligation

Every native create, legacy dispatch, or cross-task send opens an unresolved
join obligation. Record:

```text
role:
task_id / host_id:
turn_id / cursor:
dispatch_state:
final_unread: true
outcome: unknown
attention_owner: child
later_join_checkpoint:
cleanup_owner:
```

Seed a bounded wait as soon as the canonical identity and cursor materialize.
Use the current operation's cursor domain and drain every changed cursor. The
source pulls the compatibility coordinator; that coordinator pulls the
acceptance coordinator or worker it owns; the acceptance coordinator pulls its
feature probes. No child sends an unsolicited callback.

Synchronous, asynchronous, and hybrid work all preserve this ledger:

- **synchronous:** join the exact terminal non-empty result before the next
  dependent action;
- **asynchronous:** continue only genuinely orthogonal work and report
  `final unread`, `outcome unknown`, and the exact later join checkpoint; and
- **hybrid:** fan out only independent probes, then drain every required result
  before integration, cleanup that depends on it, or a package verdict.

Do not send a dependent follow-up to a task whose preceding turn has not been
joined. A new prompt is not a read operation and cannot recover a missing
result. When a coordinator itself remains active, the source must keep the
parent action open or explicitly record the asynchronous join state; it must
not hand off a verdict as though the coordinator had finished.

## Read And Attention Discipline

A same-turn non-empty final returned by a public wait is consumable result
evidence. Do not race it with an immediate weaker read. A terminal status with
an empty result is not a verdict. Preserve the identity and cursor and use the
packaged task contract's bounded projection path. If the public contract ends
without a readable final, record a coordination defect; do not recover through
screenshots, UI text, private files, callbacks, duplicate prompts, or a
replacement task.

When a child presents a native structured question or approval, that child is
the sole interaction owner. The parent records the attention state and waits.
It must not open its own `request_user_input`, repeat the question in chat, pick
a default, or answer for the user. Provide navigation help at most once only
when public evidence proves the product did not surface the child prompt, and
label it as navigation help rather than a second question.

## Correct Procedural Failure Before Product Failure

Classify a non-green observation before updating a product row:

- **product failure:** the complete accepted procedure ran against the bound
  build and its required observable failed;
- **procedural test failure:** the prompt, prerequisite, caller identity,
  composer state, readiness gate, safe producer, or evidence predicate was
  incomplete or stale;
- **coordination failure:** dispatch, relationship, projection, join, or
  cleanup evidence is missing; or
- **optional environment limitation:** the contract explicitly permits that
  environment-dependent surface to remain unavailable.

A procedural failure does not become a feature `CURRENT_FAIL`. Quarantine that
attempt, preserve the same coordinator and owned resource identities when safe,
name one concrete changed variable, and rerun only the invalid row. Examples
that must not be rediscovered:

- a long-starting TUI is not failed until its declared activation/readiness
  procedure completes; transient sign-in progress is not a stable credential
  gate;
- AppShots requires the exact caller-bound empty composer before activation;
  a wrong caller or existing user draft invalidates the test, not the feature;
- literal picker labels are functional predicates owned by the current smoke
  contract, not immutable historical strings; and
- active-task count uses observed baseline `B`, one owned `B + 1`, and return
  to the same `B`; a counted coordinator cannot require absolute zero.

Do not repair instructions while acceptance is active. Close or suspend the
acceptance phase, update the canonical owner, validate it, then resume the same
coordinator/resource with the named changed variable when the runtime identity
still permits reuse.

## Closeout

The coordinator's final packet contains one readable row per selected feature:

```text
feature -> operation -> stable IDs/cursors -> exact evidence -> cleanup -> verdict
```

Also include package/runtime binding, coordinator/probe topology, every
dispatch/join state, optional environment limitations, unresolved attention,
and final residual resources. A final package verdict requires every mandated
row to be joined. No source manager may claim or relay a dependent verdict until
it consumes that packet's non-empty final result.

Archive or close only resources explicitly owned by the run and only after
their result has been joined. Prove the lifecycle readback required by the
packaged task/terminal contract. Preserve the acceptance coordinator when its
title says `DO NOT ARCHIVE` or it is the reusable strict-final coordinator.
