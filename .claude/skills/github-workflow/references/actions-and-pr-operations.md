# Actions And Pull-Request Operations

## GitHub State Separation

- **Contract ID:** `github-state-separation`
- **Type:** gate
- **Use:** A GitHub Actions or pull-request conclusion depends on multiple
  object types whose identities and states must remain separate.
- **Inputs:** Current target/auth record, requested state kinds, exact
  run/job/check/review/comment/thread identities, state mutability, head
  applicability and binding, attempt and observation time, and
  unavailable-field evidence.
- **Owner:** `github-workflow`
- **Does not own:** Write authority, Git push, PR policy, deployment truth, or
  collapsing missing fields into empty state.
- **Effect:** `separate-object-states`
- **Exit:** `typed-state-record`
- **Re-entry:** Re-enter `github-target-auth` after target or head drift;
  otherwise re-enter `github-state-separation` when identities, attempts,
  fields, or observation time change.
- **Output:** Independently identified state records plus exact gaps and the
  owning read or write route for each requested conclusion.
- **Tripwire:** A green check is not every check or mergeability.

Use this reference for GitHub Actions runs, jobs, logs, artifacts, workflow
dispatch, pull-request comments, reviews, inline threads, or check diagnosis.
Resolve the exact repository, pull request or workflow, head SHA, event, run ID,
attempt, and observation time before drawing a current-state conclusion.
Classify each requested state as mutable or stable before deciding whether the
freshness evidence is complete. For mutable state, classify head applicability
explicitly, always bind observation time, and bind the current head when
applicable.

Keep commit statuses, check runs, workflow runs, jobs, steps, logs, artifacts,
review decisions, issue comments, review summaries, inline comments, and thread
resolution state separate. Select runs by current head and expected workflow,
then use the smallest log or artifact segment that explains the relevant state.
An unavailable API field or permission-limited response remains `Pending
Verification`; do not convert it to an empty result.

Workflow dispatch is a distinct write. Before dispatch, bind the workflow file,
ref, inputs, permissions, concurrency behavior, expected external effects,
cost, and terminal proof. A read request, prior push, or access to Actions does
not authorize a dispatch, rerun, cancellation, approval, or artifact deletion.

Treat each PR mutation separately. Commenting, submitting a review, replying to
an inline thread, resolving or unresolving a thread, editing metadata, and
merging require exact current authority. Never infer permission to resolve a
human review thread. After a write, read back that exact object and then refresh
other states only through their owning read path.

Decision cases:

- Diagnosing a failing current-head Actions run or replying to an inline review
  thread loads this reference.
- Reading only a repository description or branch name does not load this
  reference and never grants a GitHub write.
