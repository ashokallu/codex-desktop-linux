# ACP assigned workspace folders

An owner can enter an existing folder or Git worktree in the ACP control panel
for a selected model and effort. The folder is used in place. The host does not
clone, reset, stash, or delete its contents. Follow-ups and eligible resumes
remain bound to the same folder identity.

For sandboxed access, read-only mounts the folder at `/workspace`. Read/write
uses the current-checkout writer route for adapters that implement it; Git
metadata stays read-only. Linked worktrees also project their common Git
directory read-only so Git history can be read; that common directory contains
the repository's shared metadata, not just the selected worktree's metadata.
Ordinary read-only project sessions do not receive this additional mount.
With trusted full-host access,
the folder is the starting workspace and the process retains the desktop user's
normal access, including the ability to modify Git metadata.

The host checks that the selected path is an existing canonical directory, that
the desktop user can access it in the chosen mode, and that its identity still
matches at launch. Git workspaces are inspected through the isolated Git
runner; unsafe Git configuration and unsupported layouts are refused with a
reason. Writable Git folders need a committed HEAD and a valid writer proof;
plain directories use a folder identity proof. A writer in this host reserves
the folder while it is active, and a competing writer is refused. These checks
do not prevent external programs from changing the folder.

The selected folder is part of the owner grant and child record; model tool
arguments cannot substitute another folder. Removing the selection returns the
tuple to the default workspace.

Provider-free tests cover validation, dirty folders, linked Git worktree mounts,
read-only access, writable access, simultaneous writer starts, and resume.
Those tests do not establish installed-app or live-provider behavior. A sandbox
network restriction is a separate option and is currently advertised only for
routes that implement it.
