# Result Join And Cancellation

A dispatch receipt, activity indicator, partial stream, UI label, or process
exit without readable output is not a joined result. Wait by exact task and
session identity, preserve the provider cursor or artifact path, and consume a
non-empty terminal result before dependent synthesis.

Validate requested versus observed provider, model, session, role, target, and
worktree. For writing tasks, inspect parent-side Git status and changed bytes;
the provider's clean/complete claim is advisory. Prove the session/worktree
writer released before resume, cleanup, or another writer begins.

Cancellation must target the exact task and then prove terminal state, writer
release, and any retained artifact or dirty worktree. On lost transport,
timeout, or ambiguous exit, use the shared
[bounded-execution recovery](../../work-orchestration/references/bounded-execution-recovery.md)
contract before retrying. A new task does not cancel the old one.

Classify the result as complete, needs input, failed, cancelled, unavailable,
or `Pending Verification`. The parent validates all evidence and owns every
integration effect.
