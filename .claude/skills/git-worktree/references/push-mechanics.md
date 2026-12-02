# Push Mechanics And Proof

## Push admission

- **Contract ID:** `push-admission`
- **Type:** gate
- **Use:** Before every push, including a retry or remote history rewrite.
- **Inputs:** Push authority, exact remote/refspec/upstream, fetch freshness,
  authentication, local/remote SHAs, workflow/hooks, predictable effects,
  force/lease state.
- **Owner:** `git-worktree`
- **Does not own:** PR metadata, CI interpretation, deployment approval, or
  remote service operations beyond the Git ref.
- **Effect:** `admit-push`
- **Exit:** `push-admission-record`
- **Re-entry:** Re-enter `push-admission` after fetch, ref drift, auth change,
  workflow change, or failed/ambiguous push.
- **Output:** Exact destination, expected ref transition, effect classification,
  mechanics, lease, and terminal readback.
- **Tripwire:** Commit authority, an upstream name, or a previous fetch never
  implies current push authority or safe remote state.

Resolve the remote URL without exposing credentials and bind one explicit
refspec. Fetch or query current remote state immediately before admission.
Inspect hooks/workflows whose normal success can trigger external effects and
require current authority for those predictable effects. A force operation
requires explicit force authority and `--force-with-lease` against the observed
remote SHA; never use unqualified force.

## Push mechanics

- **Contract ID:** `push-mechanics`
- **Type:** lane
- **Use:** Execute one admitted push to the exact remote/refspec.
- **Inputs:** Push admission record, local SHA, observed remote SHA, auth
  readiness, force/lease mode.
- **Owner:** `git-worktree`
- **Does not own:** GitHub objects, CI results, publication content,
  deployments, install, or runtime.
- **Effect:** `push-ref`
- **Exit:** `remote-ref-readback`
- **Re-entry:** Re-enter `git-recovery` on ambiguous execution and
  `push-admission` on rejection or remote drift.
- **Output:** Push receipt plus queried server ref, tracking relation, and
  local/remote SHA comparison.
- **Tripwire:** Push command success text or a local tracking ref is not
  server-ref proof and never proves CI, PR, deployment, install, or runtime
  state.

Use noninteractive, non-force mechanics unless the admitted record explicitly
selects lease-protected force. Query the exact server ref after the push and
compare it to local HEAD and any tracking ref. Treat rejection, timeout, or an
unexpected ref value as recovery or renewed admission, not success.

## Git closeout

- **Contract ID:** `git-closeout`
- **Type:** companion
- **Use:** Before reporting completion of any Git operation or handing its
  result to another owner.
- **Inputs:** Operation contract, exit proof, repository/ref identity, HEAD,
  status, index, worktrees, local/remote refs, adjacent proof states.
- **Owner:** `git-worktree`
- **Does not own:** Creating missing validation, review, CI, publication,
  install, or runtime evidence.
- **Effect:** `classify-git-completion`
- **Exit:** `git-closeout-record`
- **Re-entry:** Re-enter `git-readiness` or the owning Git gate when exact proof
  is missing, stale, contradictory, or partial.
- **Output:** Atomic completed, failed, partial, ambiguous, not-run, and Pending
  Verification claims with exact evidence.
- **Tripwire:** Local SHA, clean status, remote equality, CI, publication,
  installation, and runtime acceptance are independent claims.

Name what changed, exact proof for that layer, what did not run, and which
adjacent states remain `Pending Verification`. Never upgrade deterministic
policy cases into proof that real Git mutations, provider behavior, or live
runtime behavior occurred.
