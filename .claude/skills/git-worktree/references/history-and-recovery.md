# History And Recovery

## Rewrite admission

- **Contract ID:** `rewrite-admission`
- **Type:** gate
- **Use:** Before amend, rebase, reset, commit splitting/squashing, or another
  history-changing operation.
- **Inputs:** Explicit rewrite authority, exact commit/ref range, intended
  boundaries/tree, old HEAD/ref, publication state, recovery anchor,
  collaborators.
- **Owner:** `git-worktree`
- **Does not own:** Content review, remote force authorization, or hosted branch
  policy.
- **Effect:** `admit-history-rewrite`
- **Exit:** `rewrite-admission-record`
- **Re-entry:** Re-enter `rewrite-admission` when range, ref, publication,
  collaborators, or intended tree changes.
- **Output:** Exact rewrite envelope, recovery anchor, old/new expectations, and
  push implications.
- **Tripwire:** Commit authority is not rewrite authority; a clean final tree
  does not prove preserved commit boundaries or safe ref movement.

Resolve the complete rewritten range and every affected ref. Record an immutable
old-HEAD recovery anchor before mutation. Bind whether commit boundaries,
authors, messages, signatures, merges, or only tree state must be preserved.
Published history also requires a separately admitted lease-protected push.

## History rewrite

- **Contract ID:** `history-rewrite`
- **Type:** lane
- **Use:** Execute one admitted local history rewrite.
- **Inputs:** Rewrite admission record, exact mechanics, recovery anchor, clean
  readiness, expected old/new refs.
- **Owner:** `git-worktree`
- **Does not own:** Force-push, PR updates, validation, or reviewer acceptance.
- **Effect:** `rewrite-history`
- **Exit:** `rewrite-readback`
- **Re-entry:** Re-enter `git-recovery` on conflict, failure, interruption, or
  ambiguous output.
- **Output:** Old/new HEAD and refs, reflog/recovery proof, range mapping, tree
  and commit-boundary classification, status.
- **Tripwire:** Never continue, abort, skip, or retry an interrupted rewrite
  before inventorying its exact sequencer and ref state.

Use only the admitted range and mechanics. After completion, prove ref movement,
range mapping, intended tree relation, commit-boundary relation, status, active
operation absence, reflog entry, and recovery-anchor reachability.

## Git recovery

- **Contract ID:** `git-recovery`
- **Type:** event
- **Use:** After a failed, interrupted, timed-out, or ambiguous Git write.
- **Inputs:** Command/operation identity, sanitized output, refs, reflog, index
  stages, status, sequencer markers, locks, worktrees, processes.
- **Owner:** `git-worktree`
- **Does not own:** Automatic abort, reset, cleanup, retry, or bypass authority.
- **Effect:** `inventory-git-recovery-state`
- **Exit:** `git-recovery-record`
- **Re-entry:** Re-enter `git-recovery` until partial state is classified, then
  return to the originating gate only after a relevant variable changes.
- **Output:** Exact completed/partial/failed/ambiguous state, recoverable
  anchors, allowed next action, and remaining authority gap.
- **Tripwire:** Failure output is not proof that nothing changed; retry, abort,
  reset, lock removal, and cleanup are separate effects.

Inspect active operation markers, refs/reflog, index stages, worktree status,
locks, registrations, and live processes before choosing any recovery action.
Retry once only after naming and verifying a changed input. If the write result
cannot be proven, keep it ambiguous and stop rather than manufacturing success.
