# Read-Only Audit

## Improvement Intake

- **Contract ID:** `improvement-intake`
- **Type:** gate
- **Use:** An improvement audit, backlog, cold-executor plan, or existing-plan
  lifecycle decision is requested.
- **Inputs:** Exact repository and target identity, requested artifact,
  consumer, quality dimensions, exclusions, evidence limit, allowed effects,
  and next-consumer acceptance.
- **Owner:** `improve`
- **Does not own:** Instruction or product edits, validation execution, Git,
  provider work, builds, publication, or the later implementation decision.
- **Effect:** `classify-improvement-request`
- **Exit:** `improvement-intake-record`
- **Re-entry:** Re-enter `improvement-intake` when the target, artifact,
  consumer, evidence boundary, or requested effects change.
- **Output:** A bounded read-only artifact contract and evidence plan.
- **Tripwire:** A broad request to improve something is not an implementation
  grant or a complete audit target.

Select exactly one requested artifact and bind its source target, consumer,
quality dimensions, exclusions, and evidence limit before inspecting it. A
request for implementation, validation, Git, provider work, build/runtime
work, or publication leaves this skill through `work-orchestration`; it does
not expand the read-only artifact.

## Improvement Audit

- **Contract ID:** `improvement-audit`
- **Type:** lane
- **Use:** The user requests a source-grounded read-only assessment of the
  highest-value improvements for a bounded target.
- **Inputs:** Improvement intake record, current target identity, applicable
  contracts, direct source evidence, existing proof, exclusions, and consumer.
- **Owner:** `improve`
- **Does not own:** Applying findings, running validation, inventing missing
  evidence, or changing repository or external state.
- **Effect:** `inspect-read-only`
- **Exit:** `audit-findings`
- **Re-entry:** Re-enter `improvement-intake` when the target, evidence limit,
  quality dimensions, or consumer changes.
- **Output:** Prioritized confirmed defects, opportunities, and evidence gaps
  with root-cause corrections and claim boundaries.
- **Tripwire:** A volume of stylistic suggestions can hide the highest-value
  root cause and create an implied implementation promise.

Inspect current source and existing proof without editing, executing
validation, dispatching providers, or changing external state.

Prioritize root causes rather than stylistic volume. Each finding names impact,
exact evidence, violated contract, smallest durable correction, risk, and what
remains `Pending Verification`.

Separate confirmed defects from opportunities and missing evidence. Do not
turn the audit into an implementation promise. If evidence cannot support the
claimed impact or correction, return the exact gap instead of a finding.
