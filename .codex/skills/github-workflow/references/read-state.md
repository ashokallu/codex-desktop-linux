# Read Operations And State

## GitHub Read

- **Contract ID:** `github-read`
- **Type:** lane
- **Use:** An exact authorized GitHub object or field set must be read without
  creating or changing provider state.
- **Inputs:** Current target/auth record, exact object and fields, state
  mutability, head applicability and binding, observation time, permission
  result, and requested claim boundary.
- **Owner:** `github-workflow`
- **Does not own:** Comments, reviews, thread changes, dispatches, metadata
  edits, repository changes, pushes, or inferred adjacent state.
- **Effect:** `read-exact-object`
- **Exit:** `typed-state-record`
- **Re-entry:** Re-enter `github-target-auth` after target, auth, permission, or
  head drift; otherwise re-enter `github-read` when fields or freshness change.
- **Output:** Source-backed exact fields with head/time identity and unavailable
  dimensions marked `Pending Verification`.
- **Tripwire:** Reads never authorize a GitHub write.

Read the minimum exact fields needed for the question. Keep pull-request
metadata, commit status, individual checks, workflow run state, review state,
thread state, branch protection, and deployment state separate.

A green check does not prove all checks, mergeability, review approval,
publication, or deployment. Pin mutable reads to current head SHA and timestamp
when freshness matters. Classify the requested state as mutable or stable;
omitting that classification must not silently waive freshness evidence. For
mutable state, classify head applicability explicitly, always bind observation
time, and bind the current head when applicable.

Return source-backed fields and mark unavailable or stale dimensions
`Pending Verification`. Reads never authorize comments, reviews, dispatches,
metadata edits, repository creation, visibility changes, or pushes.
