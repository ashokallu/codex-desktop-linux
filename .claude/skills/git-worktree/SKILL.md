---
name: git-worktree
description: Inspect Git topology and perform explicitly authorized branch, worktree, staging, commit, history, push, recovery, or cleanup operations with atomic readback.
---

# Git And Worktree

Use this skill for Git repository state, branches and refs, worktrees, staging,
commits, history rewrites, pushes, recovery, cleanup, and Git-specific readback.
Do not use it for test selection, GitHub objects, PR content, CI, builds,
installation, restart, or live runtime acceptance.

Treat each effect as its own authority and evidence state. Inspection does not
authorize mutation; worktree creation does not authorize branch-ref movement;
editing does not authorize staging or commit; commit does not authorize rewrite
or push; worktree removal does not authorize branch deletion. Select only the
immediate next contract:

- [Git intake](references/readiness-topology.md#git-intake)
- [Git readiness](references/readiness-topology.md#git-readiness)
- [Isolation boundaries](references/readiness-topology.md#independent-boundaries)
- [Worktree selection](references/worktree-lifecycle.md#worktree-selection)
- [Branch/ref boundary](references/worktree-lifecycle.md#branchref-boundary)
- [Worktree create](references/worktree-lifecycle.md#worktree-create)
- [Worktree cleanup](references/worktree-lifecycle.md#worktree-cleanup)
- [Branch deletion](references/worktree-lifecycle.md#branch-deletion)
- [Staging boundary](references/commit-mechanics.md#staging-boundary)
- [Commit admission](references/commit-mechanics.md#commit-admission)
- [Signing readiness](references/commit-mechanics.md#signing-readiness)
- [Commit mechanics](references/commit-mechanics.md#commit-mechanics)
- [Rewrite admission](references/history-and-recovery.md#rewrite-admission)
- [History rewrite](references/history-and-recovery.md#history-rewrite)
- [Git recovery](references/history-and-recovery.md#git-recovery)
- [Push admission](references/push-mechanics.md#push-admission)
- [Push mechanics](references/push-mechanics.md#push-mechanics)
- [Git closeout](references/push-mechanics.md#git-closeout)

Before a mutation, bind the repository, common directory, branch/ref, old HEAD,
worktree path, status, active operation, upstream, remote/refspec when relevant,
allowed effect, and terminal proof. Recheck mutable identity immediately before
the write. Stop on target drift, unexplained dirty content, ambiguous state, an
active owner, or a predictable effect outside current authority.

Reuse a clean matching worktree. New branch creation and moving an existing ref
are different operations; never use a reset-capable form such as `-B` unless
exact ref movement is separately authorized and old/new ref values are bound.
An independent repository owns its object store, config, and remotes and uses no
alternates or borrowed Git directory.

Stage exact intended paths, preserve hooks and signing configuration, and make
an ordinary new commit for an ordinary commit request. A hook or formatter that
changes bytes invalidates the staged review and affected checks. A signing
failure is a readiness/recovery event, not authority to disable signing. Retry
only after a named input or state changes.

History rewrite requires its own exact range, recovery anchor, old/new ref
proof, and preserved commit-boundary intent. Push requires its own current
remote/refspec/upstream, fetch/auth readiness, triggered-effect classification,
and server-ref readback; force requires explicit authority and a current lease.

Report local SHA, index/worktree state, refs, remote equality, CI, publication,
install, and runtime acceptance atomically. One layer never proves another.
Use shared [privacy](../work-orchestration/references/privacy-and-secrets.md),
[recovery](../work-orchestration/references/bounded-execution-recovery.md), and
[completion](../work-orchestration/references/atomic-completion-claims.md)
contracts for sensitive evidence, ambiguous writes, and completion claims.
