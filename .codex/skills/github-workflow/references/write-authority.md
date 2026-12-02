# Write Authority

## GitHub Write

- **Contract ID:** `github-write`
- **Type:** lane
- **Use:** One exact GitHub object mutation has current object-specific
  authority and is ready to execute once.
- **Inputs:** Current target/auth, explicit head applicability, current head
  when applicable, exact mutation kind/object/content, authority source,
  audience/visibility,
  triggered effects, idempotency, and correction or rollback path.
- **Owner:** `github-workflow`
- **Does not own:** Git push, content authoring, inferred thread resolution,
  credential entry, deployment success, or post-write verification.
- **Effect:** `mutate-exact-object`
- **Exit:** `write-receipt`
- **Re-entry:** Re-enter `github-target-auth` after target, auth, or head drift;
  re-enter `github-write` only after changed authority/content or reconciled
  operation state.
- **Output:** One typed mutation receipt or an exact authority, input, effect,
  idempotency, or recovery blocker.
- **Tripwire:** Each mutation requires exact current authority.

Before a GitHub write, bind exact object, intended mutation, audience,
visibility, head applicability and current head when applicable, authority
source, expected side effects, and rollback or correction path. Prepare
portable content before making the call.

Different writes require separate authority: comment, review submission,
thread reply, thread resolution, metadata edit, workflow dispatch, repository
creation, visibility change, and merge are not interchangeable. Do not infer
authority from a read request or a prior write to another object.

Stop when target, content, authority, or triggered side effects differ from the
accepted request. Apply provider-specific idempotency when available.
Treat an omitted commit-state classification after an ambiguous, failed, or
interrupted write as a possible commit and reconcile the exact object before
any retry. Only direct evidence that no write reached the provider permits
shared execution recovery.
Classify each write's direct and predictable critical-state effect as `none`
or `critical-shared`; an unknown class blocks the write, and a
critical-shared effect re-enters the acceptance-envelope gate before mutation.
