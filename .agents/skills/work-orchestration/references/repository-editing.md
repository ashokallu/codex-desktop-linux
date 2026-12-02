# Repository Editing

## Repository Editing

- **Lane ID:** `repository-editing`
- **Type:** owning lane
- **Use:** an admitted phase creates, changes, moves, or removes local repository
files or generated artifacts.
- **Skip:** work is read-only or a narrower code/instruction specialist has not
yet admitted authoring.
- **Owner:** active authoring specialist; one writer per owned mechanism/file
slice.
- **Does not own:** commit, push, external writes, provider calls, build, install,
restart, broad cleanup, or unrelated dirty-tree normalization.
- **Allowed effects:** narrow local edits and run-owned temporary artifacts within
the current phase contract.
- **Inputs:** exact repository/root, applicable nested instructions, clean/dirty
status, file ownership, source/generated boundaries, nearby conventions,
accepted plan, protected invariants, temp/resource ledger, and validation
consumer.
- **Exit:** intended source owners contain a reviewable diff; changed inventory,
generated consequences, preserved unrelated work, and remaining resources are
recorded.
- **Output:** focused local diff plus changed/resource inventory for validation
and review.
- **Re-enter:** target/status changes, another actor overlaps, a generated owner
is discovered, scope expands, or an edit command fails ambiguously.

Inspect before writing. A dirty tree is shared state, not permission to clean or
rewrite it. Edit canonical source rather than generated output, and use the
repository-prescribed generator when generation is part of the accepted phase.

Use narrow reviewable edits. Record created paths at creation time and keep
candidate artifacts outside active skill/plugin/runtime loaders until they pass
isolated inspection. Do not overwrite or revert user changes. On toolchain
failure, stop edit experimentation and route to environment tooling.

Deletion and cleanup require exact targets, provenance, and current authority.
Prefer recoverable removal when practical. Never target a repository root,
home directory, unresolved variable, or broad glob.
