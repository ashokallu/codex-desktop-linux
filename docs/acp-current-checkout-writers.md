# ACP current-checkout writers

An assigned folder can be a Git checkout or a plain directory. The host checks
that the path is canonical and accessible in the selected mode. It binds the
session to that folder and keeps follow-ups on the same target.

Confined read/write access to a Git checkout requires a committed HEAD and
a writer proof for the selected route. The host reserves the target while
a writer is active. Git metadata stays read-only, including the common Git
directory of a linked worktree. Other programs on the desktop can still
change the folder.

Choose an isolated copy if the original working directory must stay untouched.
Trusted full-host access uses the desktop user's normal permissions, including
permission to change Git metadata. See [assigned folders](acp-assigned-folder-workspace.md)
and [workspace access modes](acp-access-and-sandbox.md).
