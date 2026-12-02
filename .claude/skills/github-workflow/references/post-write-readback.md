# Post-Write Readback

## GitHub Readback

- **Contract ID:** `github-readback`
- **Type:** lane
- **Use:** An attempted GitHub mutation needs exact-object reconciliation or
  post-write verification before success or retry can be claimed.
- **Inputs:** Target/auth record, mutation receipt or ambiguous-attempt record,
  exact object identity, expected content/state/actor, explicit head
  applicability and binding, time binding, and idempotency evidence.
- **Owner:** `github-workflow`
- **Does not own:** Repeating a write, adjacent CI/review/deployment claims, Git
  push, or converting missing read permission into success.
- **Effect:** `read-back-write`
- **Exit:** `object-readback`
- **Re-entry:** Re-enter `github-target-auth` after target, auth, or head drift;
  re-enter `github-readback` after ambiguous or permission-limited readback,
  and `github-write` only after state is reconciled.
- **Output:** Exact object identity/content/state/actor/head/time evidence or a
  non-authorizing `Pending Verification` record.
- **Tripwire:** Readback proves only the exact changed object.

After an authorized write, query the exact created or changed object and verify
identity, content or state, actor, head binding, and timestamp. If the write
response is ambiguous, inventory state before retrying.
If readback fails, is interrupted, or loses authority, preserve
`Pending Verification`; do not retry the write.
Classify head applicability explicitly. Verify head binding when applicable;
for a headless operation such as repository creation or repository visibility,
verify the exact changed repository identity instead.

Readback proves only that object. Re-enter read-state for checks, workflows,
reviews, threads, branch protection, publication, or deployment instead of
collapsing them into a single success claim.

Until reconciliation succeeds, do not claim success or repeat a potentially
non-idempotent write without state evidence.
