# Readiness And Topology

## Git intake

- **Contract ID:** `git-intake`
- **Type:** gate
- **Use:** At the start of any Git inspection or requested mutation.
- **Inputs:** User outcome, repository candidate, requested effects, proof
  target.
- **Owner:** `git-worktree`
- **Does not own:** Tests, GitHub objects, publication content, builds, or
  runtime acceptance.
- **Effect:** `classify-git-operation`
- **Exit:** `git-operation-contract`
- **Re-entry:** Re-enter `git-intake` when target, requested effect, authority,
  or proof changes.
- **Output:** Exact operation class and the immediate next contract.
- **Tripwire:** A branch, worktree, commit, rewrite, push, cleanup, or
  completion request must not inherit authority from an adjacent phase.

Separate inspection, worktree creation, branch creation, existing-ref movement,
staging, commit, rewrite, push, worktree removal, branch deletion, and closeout.
Bind only the current effect. Route tests to `code-authoring`, GitHub objects to
`github-workflow`, and build/install/restart/live checks to
`codex-desktop-custom-build`.

## Git readiness

- **Contract ID:** `git-readiness`
- **Type:** gate
- **Use:** Immediately before any Git mutation and again after material waiting.
- **Inputs:** Repository root, common directory, branch or unborn state, HEAD,
  status, worktrees, remotes, upstream, hooks, signing mode, active operation,
  required tools.
- **Owner:** `git-worktree`
- **Does not own:** Product validation or remote service behavior beyond Git
  refs.
- **Effect:** `inspect-git-topology`
- **Exit:** `readiness-record`
- **Re-entry:** Re-enter `git-readiness` on drift, tool failure, hook mutation,
  or ambiguous output.
- **Output:** Fresh target identity, collision inventory, readiness gaps, and
  allowed immediate write.
- **Tripwire:** Branch names, remembered SHAs, old status, or a previous
  worktree list are not current target proof.

Resolve the repository with `--show-toplevel` and its object relationship with
`--git-common-dir`. Record branch/ref, HEAD, porcelain status, registered
worktrees, remotes, upstream, hooks, signing configuration, relevant tools, and
merge/rebase/cherry-pick/revert state. Resolve candidate bases to commits. Stop
on drift, unexpected dirty overlap, an active owner, or a normal-success effect
outside authority.

## Independent boundaries

- **Contract ID:** `independent-boundaries`
- **Type:** gate
- **Use:** When creating, copying, validating, or publishing an independent
  repository.
- **Inputs:** Git directory, common directory, object directory, alternates,
  config, remotes, refs.
- **Owner:** `git-worktree`
- **Does not own:** Hosting-provider repository creation or visibility policy.
- **Effect:** `verify-object-isolation`
- **Exit:** `topology-proof`
- **Re-entry:** Re-enter `git-readiness` when any object, config, remote, or ref
  relationship changes.
- **Output:** Proof of independent object storage and explicit publication
  topology.
- **Tripwire:** A copied working tree is not independent while it borrows
  objects, config, Git directories, or publication remotes.

An independent repository must own its Git directory, object store, config,
refs, and intended remotes. Reject linked-worktree common directories,
`objects/info/alternates`, environment-supplied object directories, borrowed Git
directories, or silently inherited publication remotes. A fetch-only public
upstream and separate private publication remote are valid only when explicit.
