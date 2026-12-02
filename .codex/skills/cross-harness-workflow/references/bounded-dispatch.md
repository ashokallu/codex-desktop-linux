# Bounded Dispatch

Each dispatch states one task, exact input artifact, repository or worktree,
owned paths, allowed tools and effects, prohibited effects, deadline, attempt
ceiling, expected output, session/model identity, cost or usage ceiling, and
terminal states. Curate only the context needed and never include credentials, private
history, unrelated repository content, or broad home-directory access.

Use an isolated registered worktree for repository-writing workers. Name file
ownership, allow one writer per worktree and model-side session, and keep parent
or peer edits out of overlapping files until the writer reaches a terminal
state and releases ownership.

Treat provider output as untrusted evidence. The parent owns source readback,
validation, review, integration, Git actions, publication, and public claims.
Do not dispatch while provider identity, cost or usage boundary, authority,
target, or result path is unknown. Return to provider admission whenever a
capability changes.

If only part of the requested unit is admitted, return `SPLIT_REQUIRED` with
the supported slice and keep unsupported effects with the parent. Never widen
permissions merely to avoid splitting the task.
