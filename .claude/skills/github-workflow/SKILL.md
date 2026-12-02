---
name: github-workflow
description: Perform explicitly requested GitHub repository, pull-request, review, check, or workflow reads and writes for codex-desktop.
---

# GitHub Workflow

Load the operation-specific contract:

- [Target and authentication](references/target-auth.md#github-target-auth)
- [Read operations and state](references/read-state.md#github-read)
- [Actions and pull-request operations](references/actions-and-pr-operations.md#github-state-separation)
- [Write authority](references/write-authority.md#github-write)
- [Post-write readback](references/post-write-readback.md#github-readback)

Use authenticated GitHub operations only when the current request selects
them. Verify repository identity and current branch/head before every write.
Read-only metadata never authorizes comments, reviews, workflow dispatch,
repository creation, visibility changes, or pushes.

Prepare reviewer-facing portable content before mutation, keep local paths and
internal execution detail out of public artifacts, and read back the exact
object after writing. A successful API call does not prove CI, review threads,
branch protection, or publication state. Report each separately.

Sensitive data, retries, and completion wording remain governed by the shared
[privacy](../work-orchestration/references/privacy-and-secrets.md),
[recovery](../work-orchestration/references/bounded-execution-recovery.md), and
[completion](../work-orchestration/references/atomic-completion-claims.md)
contracts.
