# Disk reclamation

The [storage guide](filesystem-storage.md) distinguishes generated build
output from installed files, updater state, project worktrees and user data.
Before removing anything, identify which program owns it and whether that
program is still using it.

Start with rebuildable artifacts you can identify by name, such as obsolete
packages in `dist/`. Keep any artifact needed to investigate a regression
or restore a previous installation. Cargo targets and download caches can
be expensive to recreate.

Before deleting a worktree or clone, check Git status, branches and unique
commits. An ignored directory can still contain the only copy of a change.
Use `git worktree list` to identify registered worktrees. Confirm a file is
generated and untracked before deleting it, and remove only the checked
target once no build or updater transaction owns it.

For installed packages, follow the [uninstall instructions](../README.md#uninstall).
Preserve user profiles, state and credentials while cleaning build output.
