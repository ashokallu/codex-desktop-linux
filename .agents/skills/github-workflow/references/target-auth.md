# Target And Authentication

## GitHub Target Auth

- **Contract ID:** `github-target-auth`
- **Type:** gate
- **Use:** An explicitly requested GitHub operation needs its exact repository,
  object, head applicability, and non-secret authentication state resolved.
- **Inputs:** Requested host/owner/repository/object identity, operation class,
  current local and remote head evidence when applicable, and configured auth
  status without credential contents.
- **Owner:** `github-workflow`
- **Does not own:** Credential entry, Git push, object mutation, Actions
  dispatch, PR policy, or post-write claims.
- **Effect:** `resolve-target`
- **Exit:** `target-auth-record`
- **Re-entry:** Re-enter `github-target-auth` after repository, object, head,
  authentication, permission, or operation drift.
- **Output:** One exact target/auth record or the precise ambiguity,
  authentication, scope, or user-input blocker.
- **Tripwire:** A local remote name or copied URL is not exact target proof.

Resolve the exact host, owner, repository, object type, object ID, and current
head before an operation. Authenticate with the least-capable configured
mechanism and inspect status without printing tokens or credential contents.

Repository access does not imply write authority. A local remote name, browser
page, copied URL, old PR number, or current branch is a lead until exact target
identity is verified.

Stop on ambiguous repository identity, stale head, missing scope, or an auth
flow that needs the user's credential or approval response.
