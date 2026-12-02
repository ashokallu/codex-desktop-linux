# Bounded Execution Recovery

## Execution Recovery And Tool Failures

- **Lane ID:** `execution-recovery-and-tool-failures`
- **Type:** event gate and owning recovery lane
- **Use:** a command, tool, write, cancellation, timeout, or transport failure
may have left partial or ambiguous state.
- **Skip:** the operation has an exact terminal result and no partial effects.
- **Owner:** the operation owner until state is reconciled.
- **Does not own:** continuing downstream work, guessing failed/complete,
bypassing safeguards, or broad cleanup.
- **Allowed effects:** stop new effects; read-only process/artifact/remote
inventory; exact cancellation or idempotent recovery already covered by current
authority.
- **Inputs:** exact operation identity, target, owner, command/request, start time,
deadline, attempt count, controller state, possible effects, idempotency key,
cancellation, rollback, and terminal readback.
- **Exit:** `completed`, `failed`, `cancelled`, `partially applied`, or `Pending
Verification` with exact evidence and remaining obligations.
- **Output:** recovery record, safe resume/abort point, resource ledger updates,
and changed-variable rule for any retry.
- **Re-enter:** inventory reveals another effect, cancellation is ambiguous, or a
retry/rollback is proposed.

Before a fallible long operation, define the deadline, attempt ceiling,
cancellation path, possible partial effects, and terminal proof. Prefer
foreground execution unless persistence is required.

Unknown native task creation follows the separate stop-and-reconcile contract
below.

## Independent Diagnostic Cases

For a broad diagnosis, test matrix or qualification request, prefer one bounded
pass across all independently safe cases, then fix the collected issues
together. A known case failure is not automatically a campaign-wide safety
failure. Do not choose a one-error-per-round workflow merely because a test
failed, require repeated small-budget approvals within an already authorized
ceiling, retry unchanged cases, or hand the work back with operations in flight.
Keep expensive rebuilds behind the completed source-validation/review phase.

After the initial collection, use
[failure-first validation](validation-and-completion.md#validation): retain valid
passes, repair and rerun only failed or specifically invalidated cases, then run
two complete final acceptance rounds. Independent collection is not permission
to repeat the whole passing matrix after every correction.

Define case independence, prerequisites, budgets, failure codes and continuation
proof before dispatch. A failed prerequisite blocks only its dependent cases;
it does not prevent another independently admitted case. Never create a
replacement or same-case retry to manufacture coverage. Stop dependent effects
for missing authority, identity or confinement, ambiguous delivery, incomplete
cleanup/accounting, poisoned evidence, source drift or exhausted bounds.

Before continuing, settle the exact case's pending operations, verify its
owned-process/credential/provider cleanup and preserved source/targets, and
reconcile accounting. Preserve each original terminal, failure and charge.
Record passed, failed and not-attempted/blocked cases with the reason; a stopped
pass is not complete coverage. Any required qualification failure still blocks
admission. Collecting errors never authorizes unsafe writes or signs failure
as success.

The parent owns collection, consolidated correction, validation, independent
review and the next authorized phase through completion. Report the complete
known failure set and remaining proof once; do not demand another owner action
for an unchanged decision already covered by current authority. New effects or
out-of-scope causes still require their own explicit decision.

On interruption, determine whether the exact process or external operation is
still active before retrying. Reuse a required idempotency identity. An
ambiguous irreversible or external effect is an authority/evidence hold, not a
reason to try again.


A failed response is not proof of a failed operation. For task creation, a
transport or response-handler exception may follow a committed creation effect.
Stop all further task mutations in that dispatch sequence, including remaining
planned children. Do not retry, fork, replace, rename, send a prompt, cancel,
archive, or switch routes while the outcome is unknown. The general allowance
above for authorized cancellation or idempotent recovery does not permit these
mutations when task identity or creation outcome remains ambiguous.

Use the packaged
[sequential creation and uncertain outcomes contract](../../../../plugins/openai-bundled/plugins/computer-use/skills/desktop-task-coordination/references/native-tasks.md#sequential-creation-and-uncertain-outcomes)
for bounded public, read-only relationship reconciliation. A missing list entry
or failed reconciliation is not proof of non-creation. Preserve the unknown
attempt and report the exact gap instead of manufacturing a replacement.
An explicit owner stop-on-ambiguity instruction remains binding after
reconciliation; evidence of a resolved effect is not permission to resume.
