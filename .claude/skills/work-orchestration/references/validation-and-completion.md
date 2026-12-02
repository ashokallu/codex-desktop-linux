# Validation And Completion

## Validation

- **Lane ID:** `validation`
- **Type:** owning lane
- **Use:** an admitted phase must execute checks that can reject the changed
behavior or a requested runtime claim.
- **Skip:** the request is review/analysis-only, no change exists, or execution is
not authorized.
- **Owner:** assigned executor or the narrow validation specialist; the author
may run focused checks when assigned.
- **Does not own:** source fixes, review verdict, Git, publication, installation,
or upgrading skipped evidence.
- **Allowed effects:** exact repository-derived checks within the current
execution and side-effect ceiling.
- **Inputs:** claim to reject, changed surface, risk, next consumer, current
repository command provenance, environment prerequisites, execution target,
timeout, expected test count/result, and artifact retention.
- **Exit:** command and scope have a terminal result, failure is classified, or
the unavailable proof is `Pending Verification`; no zero-test/filtered/skipped
run is called a pass.
- **Output:** validation record with command, directory, scope, exit state,
relevant result, artifacts, limitations, and next owner.
- **Re-enter:** failure requires diagnosis/authoring, command provenance changes,
environment fails, target changes, or broader proof is requested.

Define acceptance evidence before implementation. Derive exact commands from
current repository-owned sources. A narrow check proves only its surface;
source inspection is not execution.

### Failure-First Repair Loop

Focus on failures first. Keep a case ledger for the agreed acceptance scope:
case ID, command/filter, outcome, evidence, protected input/dependency identity,
and any invalidation reason. Collect independent failures in one safe initial
pass, then maintain a repair queue of failed, blocked and invalidated cases.
The parent must not restart the whole matrix after each repair.

A case that passed once is retained and is not rerun during repair unless a
changed dependency, fixture, environment or protected runtime input invalidates
that exact proof. Map the correction to affected cases; a new commit hash alone
does not invalidate unrelated passes. Explain each invalidation before rerunning
a passed case. Rerun the failed and invalidated cases only, using a non-zero
filter or supported case entrypoint: the smallest check that can fail for the
correction. A failed prerequisite blocks
its dependents, not independently valid passes.

Do not repeat passing prerequisites, whole suites, provider campaigns or builds
as ceremony. If a helper supports only a full matrix, name the capability gap;
use or implement an authorized focused route rather than silently repeating
all passing cases. Never invent a filter, waive a required identity-bound proof,
or relabel older installed admission as current. Evidence reuse saves repair
work; it grants no permission, signature or provider-call authority.

Once the repair queue is empty and every required case has valid passing proof,
freeze the target and run two consecutive full rounds of the agreed acceptance
scope, including previously passing cases. Both rounds must independently finish
with all required cases passed; skipped, zero-test, blocked or partial coverage
does not count. Only then mark the scope passed. Do not call a narrow scope
repository-wide acceptance or expand it to unrelated backlog without cause.
If either final round fails or the target changes, preserve all results, return
to failure-first repair, invalidate only affected passes, and restart the two
final rounds after repairs. Never refund failed attempts or duplicate charges.

Authority, confinement, cleanup, accounting and ambiguous-delivery holds still
stop affected execution. An explicitly required fresh prerequisite runs only
when needed for the next authorized case or final proof, not as a blanket retry.
Required live, installed and signed evidence remains distinct from source tests.

Classify failures as product, test/fixture, environment/tooling, external
limitation, or `Pending Verification` before retry. If formatting/hooks mutate
files, restage or refresh the target and rerun any content-sensitive evidence.

## Validation Completion Boundary

- **Lane ID:** `validation-completion-boundary`
- **Type:** companion gate
- **Use:** validation results feed review, Git, build/runtime, or final claims.
- **Skip:** validation is not part of the current work.
- **Owner:** parent.
- **Does not own:** interpreting green checks as adjacent lifecycle proof.
- **Allowed effects:** read-only evidence mapping.
- **Inputs:** validation record, exact target identity at execution, changed state
since execution, requested next state, and atomic claim requirements.
- **Exit:** results are admitted for the exact target/claim or marked stale/gapped.
- **Output:** claim-to-validation mapping and next phase readiness.
- **Re-enter:** target changes after validation or the next phase needs a different
evidence class.

Validation never implies review, commit, push, publication, build, install,
restart, or runtime acceptance. Route each requested state through its own
owner and readback.

An interim review, imported patch or local commit does not close an unfinished
owner objective. Retain its remaining work and continue the authorized next
phase in the same turn; return control only at completion, an explicit hold,
or a concrete missing-authority/input gate. A status update is not a handoff.
