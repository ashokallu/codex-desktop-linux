# Fixed-Inventory Legacy Task Compatibility

Use this reference only after the root route gate proves the current task lacks
one or more members of the complete native create/get-created/send/read/wait
plane and exposes the complete source-bound legacy quartet. Legacy is a route,
not a task type. A complete native plane always wins.

A native creation error does not unlock legacy fallback. If a prior create or
fork may already have taken effect, stop mutations and follow the
[native uncertain-outcome contract](native-tasks.md#sequential-creation-and-uncertain-outcomes).
Do not bootstrap a coordinator as a replacement for an unresolved native task.

## Closed Plane

The required quartet is:

- `bootstrap_legacy_thread`
- `continue_legacy_thread`
- `read_legacy_thread`
- `wait_legacy_thread`

Source identity is implicit request metadata. These operations accept no task,
host, project, path, service, action, method, or lifecycle target. The bound
coordinator is dedicated to its source. Never write to it concurrently through
another native coordinator.

The parent coordinates by pull. It never instructs the child to send milestones
or a final packet back. If the quartet or source binding is incomplete,
unavailable, or uncertain before dispatch, the user may create a fresh task.
Do not substitute Computer Use, UI typing, private task storage, adoption,
callbacks, or a guessed sidebar target.

## Bootstrap And Binding

Call Bootstrap once with the complete coordinator prompt and an optional useful
title. Interpret its result exactly:

- `disposition=created`, `reached_state=turn_confirmed`, and
  `prompt_dispatched=true` proves the supplied first turn was dispatched.
- `disposition=reused` and `prompt_dispatched=false` proves only that the
  existing durable binding was recovered. The newly supplied prompt was not
  sent. Read and wait on the existing coordinator; use Continue later only
  after the previous exact turn is settled.
- `thread_confirmed` is partial evidence whose original prompt state remains
  unknown. Observe it through Read or Wait; never label the prompt delivered.
- `dispatch_unknown`, capacity exhaustion, missing binding, or malformed output
  is terminal ambiguous delivery. Do not retry, create a replacement, adopt a
  recent task, use headed UI, ask the child to call back, or ask for manual
  replacement after the attempt.
- A `dispatch_failure_stage` is content-free diagnosis only. It never changes
  the terminal decision or authorizes another route.

Legacy Create resolves the authenticated source's project from public app
assignment/workspace metadata and does not require the source task to be
visible. A persistent coordinator whose own native plane is incomplete but
whose legacy quartet is complete may bind one current-generation worker through
its own route. The original parent pulls the coordinator; the coordinator pulls
the worker. Neither layer adopts private state, replaces a binding, or uses
callbacks.

## Continue

After binding, send later commands only through `continue_legacy_thread`. It
accepts only a prompt, requires the coordinator to be verified inactive, fsyncs
its dispatch journal, and confirms only a distinct new turn.

- `disposition=dispatched`, `prompt_dispatched=true`, and an exact turn ID prove
  delivery and open one unresolved join obligation.
- `pending_confirmation` means the newly supplied prompt was not sent. Continue
  observing the returned earlier turn.
- `binding_uncertain` or another uncertain result is terminal for that write and
  must not be retried.

Every confirmed Continue records its exact turn and starts Read or Wait. A
later prompt is forbidden until that turn's terminal non-empty final is joined.

## Recovery And Unarchive

If and only if `recover_legacy_thread` is live, a terminal
`binding_uncertain` continuation has one acknowledgement-only repair. Call
Recovery with `acknowledge_unknown_outcome=true`. It derives the binding,
accepts no prompt or target, decides nothing about whether the old prompt ran,
and performs no lifecycle mutation.

Success requires `outcome_unknown=true`, `prompt_dispatched=false`, and one
durable audit identity. `recovery_commit_unknown` permits only a later
acknowledged Recovery that reconciles the same audit with zero new dispatch.
After success, read the settled coordinator result before deciding whether a
later distinct Continue is appropriate.

A `recovery_unsafe` result must expose one closed content-free `unsafe_reason`.
Do not repeat Recovery until current evidence proves that exact predicate
changed. It never authorizes Continue, replacement, private-state inspection,
or headed UI.

An archived binding is not missing. `bound_thread_archived` proves the exact
child was found before any Continue write. Never auto-unarchive or replace it.
When the user explicitly authorizes that bound coordinator's lifecycle and
`unarchive_legacy_thread` is live, call it once with exactly
`acknowledge_unarchive=true`. It accepts no target or prompt. Success requires
`archived_before=true`, `archived_after=false`, and
`prompt_dispatched=false`. `lifecycle_commit_unknown` is terminal and never
authorizes retry, Recovery, Continue, replacement, private-state adoption, or
headed UI.

## Serialization And Cursor Domains

Never overlap Read, Wait, Continue, Unarchive, Recovery, or Bootstrap calls for
one source. A returned `busy` is terminal for that call and is not authority for
a parallel retry or alternate route.

A long Wait preserves source serialization while yielding its private control
channel between bounded slices. Another authenticated source may progress; do
not imitate that by overlapping calls for one source. One public Wait may
internally absorb at most two isolated `bound_thread_unavailable` read-only
slices with the same cursor. It never retries a write. A returned unavailable
result is terminal for that call and requires a concrete lifecycle/runtime
change before another call.

Read and Wait cursors are opaque and operation-scoped. Pass a Read cursor only
to Read and a Wait cursor only to Wait. Omit the cursor when deliberately
switching operations. `invalid_cursor` is caller correction evidence, not proof
that the child disappeared.

## Settlement

Read or Wait until the exact continued turn settles:

- `failed` and `interrupted` are terminal by exact status;
- `completed` is settled only when the same post-wait/read snapshot contains a
  non-empty final assistant result; and
- commentary, raw `turnCompleted`, idle state, `items=[]`, in-progress, absent,
  unreadable, or mismatched turn state remains unsettled.

Only the exact non-empty final retires the journal and permits another Continue.
Read joins returned persisted turns to the public merged visible-turn selector
by exact turn ID, so recent completed turns with lagging empty persisted items
remain readable. Cursor pages preserve order and never repeat the latest turn.
These operations remain valid while another task or app is visible and never
read private task files.

If a public operation reaches terminal completion without a readable final,
record a coordination defect. Do not recover the verdict through UI scraping,
screenshots, callbacks, duplicate prompts, private storage, or a replacement
task.
