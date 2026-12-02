# Worktree Lifecycle

## Worktree selection

- **Contract ID:** `worktree-selection`
- **Type:** gate
- **Use:** Before reusing or creating a worktree.
- **Inputs:** Registered worktrees, canonical paths, desired branch/ref,
  resolved base, status, active owners.
- **Owner:** `git-worktree`
- **Does not own:** Task assignment or code ownership inside a selected
  worktree.
- **Effect:** `select-worktree`
- **Exit:** `worktree-selection-record`
- **Re-entry:** Re-enter `worktree-selection` when registrations, status, branch
  checkout, or ownership changes.
- **Output:** Clean reusable match, exact collision, or admitted create request.
- **Tripwire:** Never create a duplicate because a matching worktree was found
  by name but not checked for canonical path, status, or active ownership.

Prefer a clean registered worktree matching the resolved branch/ref. Reject an
outside-policy path, dirty match, unregistered lookalike, branch already checked
out elsewhere, or active owner. Use `.controller-worktrees/` unless the user or
repository selects another contained local path.

## Branch/ref boundary

- **Contract ID:** `branch-ref-boundary`
- **Type:** gate
- **Use:** Before creating a branch or changing any existing branch/ref target.
- **Inputs:** Ref existence, old ref, desired commit, resolved base, checkout
  locations, ref-movement authority.
- **Owner:** `git-worktree`
- **Does not own:** PR base/head semantics or hosted branch protection.
- **Effect:** `classify-branch-ref-effect`
- **Exit:** `branch-ref-record`
- **Re-entry:** Re-enter `branch-ref-boundary` when ref values, desired target,
  or authority changes.
- **Output:** New-branch creation, clean existing-ref reuse, or separately
  admitted ref movement with exact old/new proof.
- **Tripwire:** New branch creation and movement of an existing ref are
  different effects; reset-capable `-B` is forbidden without exact ref-movement
  authority.

Classify the ref before choosing mechanics. If the branch exists, prove its
current target. Reuse only when that target is the intended commit. A mismatch
stops unless existing-ref movement is explicitly authorized with bound old/new
values and recovery proof. Also stop when the ref is checked out elsewhere.

## Worktree create

- **Contract ID:** `worktree-create`
- **Type:** lane
- **Use:** After selection and branch/ref admission prove a new worktree is
  needed.
- **Inputs:** Repository, contained path, exact branch/ref, resolved commit,
  creation mode, authority.
- **Owner:** `git-worktree`
- **Does not own:** Edits, commit, push, or later cleanup.
- **Effect:** `create-worktree`
- **Exit:** `registered-worktree-proof`
- **Re-entry:** Re-enter `worktree-selection` on collision, partial creation,
  path mismatch, or registration drift.
- **Output:** Registered canonical path, checked-out ref/HEAD, status, and
  unchanged unrelated refs.
- **Tripwire:** Worktree creation must not silently reset an existing branch,
  borrow another repository, or imply authority for later Git effects.

Use non-resetting mechanics selected by the branch/ref classification. After
creation, read back `git worktree list --porcelain`, canonical path, branch/ref,
HEAD, status, common directory, and relevant old/new refs.

## Worktree cleanup

- **Contract ID:** `worktree-cleanup`
- **Type:** lane
- **Use:** To remove one exact owned worktree after its consumer has accepted
  the result.
- **Inputs:** Cleanup authority, canonical path, registration, status, active
  processes/owners, recoverability, retained refs.
- **Owner:** `git-worktree`
- **Does not own:** Branch deletion or broad repository cleanup.
- **Effect:** `remove-worktree`
- **Exit:** `worktree-removal-proof`
- **Re-entry:** Re-enter `worktree-cleanup` on dirty state, active use, partial
  removal, or registry mismatch.
- **Output:** Exact path removal and registration/prune readback, with refs
  preserved.
- **Tripwire:** Never remove a dirty, active, unowned, unresolved, broad, or
  ambiguous path, and never treat worktree removal as branch deletion authority.

Resolve the literal target and confirm ownership before removal. Protect dirty
or untracked content and active processes. Prune only stale metadata proven to
belong to the exact removed worktree. Preserve all refs unless a later contract
separately authorizes deletion.

## Branch deletion

- **Contract ID:** `branch-deletion`
- **Type:** lane
- **Use:** After worktree removal when the user separately authorizes deletion
  of one exact branch.
- **Inputs:** Exact ref, deletion authority, checkout inventory, reachability or
  recovery anchor, expected target.
- **Owner:** `git-worktree`
- **Does not own:** Worktree removal, remote-branch deletion, or hosted
  retention policy.
- **Effect:** `delete-local-branch`
- **Exit:** `branch-deletion-proof`
- **Re-entry:** Re-enter `branch-ref-boundary` when the ref target, checkout
  inventory, or recovery evidence changes.
- **Output:** Old ref value, deletion receipt, absence readback, and retained
  recovery path.
- **Tripwire:** Removing a worktree never implies deleting its branch; local
  deletion never implies remote deletion.

Refuse deletion while checked out or when the exact ref/expected target differs.
Choose safe or force deletion only from explicit authority and recovery facts.
Read back ref absence without deleting any remote ref.
