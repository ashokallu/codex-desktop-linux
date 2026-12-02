# Commit Mechanics

## Staging boundary

- **Contract ID:** `staging-boundary`
- **Type:** gate
- **Use:** Before changing the index and again after hooks or formatters change
  bytes.
- **Inputs:** Exact intended paths, full status, unstaged diff, staged diff,
  ignored/generated inventory, ownership.
- **Owner:** `git-worktree`
- **Does not own:** Deciding product correctness or expanding edit scope.
- **Effect:** `admit-staging`
- **Exit:** `staging-record`
- **Re-entry:** Re-enter `staging-boundary` after any file, index, ownership, or
  generated-output change.
- **Output:** Explicit path set, exclusions, index mutation plan, and
  unexplained-dirty verdict.
- **Tripwire:** Pathspec convenience, generated output, or a dirty tree must not
  pull unrelated or unexplained content into the index.

Inventory the complete worktree and index. Attribute every changed path to the
request, user, generator, or another owner. Stage exact paths only. Inspect the
index rather than assuming the pathspec did what was intended.

Publish a fresh Git-phase classification receipt before staging after validation.
The validation receipt covers neither index mutation nor the local commit.

## Commit admission

- **Contract ID:** `commit-admission`
- **Type:** gate
- **Use:** Before an ordinary commit after the intended staged tree is stable.
- **Inputs:** Commit authority, repository/ref, staged inventory, validation
  evidence, review verdict, message provenance, hook/signing readiness.
- **Owner:** `git-worktree`
- **Does not own:** Validation selection, review verdict, history rewrite, or
  push.
- **Effect:** `admit-ordinary-commit`
- **Exit:** `commit-admission-record`
- **Re-entry:** Re-enter `staging-boundary` when bytes/index change; re-enter
  `git-readiness` when topology changes.
- **Output:** Exact staged tree, commit mode, message source, readiness
  evidence, and permitted immediate commit.
- **Tripwire:** A plain commit request means one ordinary new commit; it never
  implies amend, rebase, reset, hook bypass, signing bypass, or push.

Require the current agent's selected validation and review evidence before
admission. Preserve repository hooks. Bind the message to user text or the
actual diff. Stop for unexplained staging content or missing proof.

## Signing readiness

- **Contract ID:** `signing-readiness`
- **Type:** gate
- **Use:** Before commit when signing is configured or requested, and after any
  signing failure.
- **Inputs:** Effective signing configuration, key/program/agent availability,
  non-secret probe, failure output.
- **Owner:** `git-worktree`
- **Does not own:** Key creation, secret recovery, or changing security policy.
- **Effect:** `verify-signing-readiness`
- **Exit:** `signing-readiness-record`
- **Re-entry:** Re-enter `signing-readiness` only after a named configuration,
  tool, agent, key, or environment input changes.
- **Output:** Effective signing mode, tool readiness, sanitized gap, and retry
  boundary.
- **Tripwire:** A signing failure is not permission to disable signing, add
  `--no-gpg-sign`, change configuration, or bypass hooks.

Inspect effective local/global configuration without printing secrets. Confirm
the configured program and non-secret agent/key availability. On failure,
inventory commit/index/ref state, keep signing enabled, classify the changed
variable required for one retry, and stop if that variable cannot be repaired
within current authority.

## Commit mechanics

- **Contract ID:** `commit-mechanics`
- **Type:** lane
- **Use:** Execute one admitted ordinary commit.
- **Inputs:** Admission record, stable index, exact message, hooks, signing
  mode, old HEAD.
- **Owner:** `git-worktree`
- **Does not own:** Amend/rebase/reset, push, publication, installation, or
  runtime acceptance.
- **Effect:** `create-commit`
- **Exit:** `local-sha-readback`
- **Re-entry:** Re-enter `staging-boundary` on hook/formatter mutation; re-enter
  `git-recovery` on failed or ambiguous execution.
- **Output:** New local SHA, parent relation, committed tree, status, index
  state, hook result, and signing state.
- **Tripwire:** Success text alone is not commit proof, and a failed commit must
  not be retried until exact ref/index/worktree state is known.

Run one noninteractive ordinary commit with hooks and configured signing intact.
If hooks change bytes, do not reuse stale review/validation evidence. After the
command, read back HEAD, parent, committed paths/tree, status, and the index.
