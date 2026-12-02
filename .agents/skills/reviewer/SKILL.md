---
name: reviewer
description: Review a stable codex-desktop local diff, branch, commit, or named file set, or explicitly judge or compare architecture plans, and return an evidence-backed verdict.
---

# Reviewer

Classify the review internally. Omit visible classification receipts at
pickup and review phase transitions. Report findings, evidence, coverage and
the verdict.

Use this skill for substantive risk judgment against a stable target. The
assigned reviewing agent owns the verdict; loading this skill does not add a
reviewer. A directly requested review and its verdict
remain owned by the current agent. For a substantial review, the lead may use a
small subagent team for distinct evidence when the active runtime permits it
and the benefit justifies the token cost. Keep review read-only and route
subsequent effects to the owning workflow.

Apply the [reusable reviewer prompt](../../../docs/agents/reusable-reviewer-prompt.md)
to the assigned target and decision. Use the requested output contract for the review.
Explicitly authorized focused tests may run in isolated scratch space within the
assignment's effect boundary.

## Self-Review Follow-Through

When the reviewing agent also authored the target, the verdict does not end
the task. After emitting the verdict, return to orchestration as the
developer, implement each finding requiring correction within current task authority,
re-validate the affected proof, and re-enter reviewer against the new stable
diff. Repeat until the verdict is PASS, or PASS WITH FOLLOW-UP for
non-blocking gaps. Report documented owner-accepted edge-only risks without
requiring a fix. Hand off only when a finding needs authority beyond the
current task (owner login, commit, build, install, restart, new spend),
naming the exact blocked finding and required grant. Never hand off findings
requiring correction while authorized work is pending.

## Mandatory Phase Graph

Load each phase reference at its boundary. Every substantive verdict traverses
all three phase owners in order:

1. **Beginning:** [Bootstrap and target](references/bootstrap-target.md)
2. **Middle:** [Analysis routing](references/analysis-routing.md)
3. **End:** [Findings and closeout](references/findings-closeout.md)

Depth changes how much evidence each phase needs, not whether a phase is
reachable. Re-enter analysis when the target, inventory, or material risk
changes. Run closeout once against the final stable target.

## Selectable Review Lenses

Load only evidence-triggered lenses after bootstrap:

- [Independent plan evaluation](../../../docs/agents/independent-plan-evaluation.md)
  for an explicit request to judge or compare plan artifacts. Use named-file
  review mode, bind each plan and the shared source baseline, and adapt the
  output to that contract; do not add judges without a reason.
- [Intent and plan conformance](references/intent-plan-conformance.md)
- [Large changes and conventions](references/large-change-conventions.md)
- [Instructions and documentation](references/instructions-docs.md)
- [Security and trust](references/security-trust.md)
- [State, fallback, and concurrency](references/state-fallback-concurrency.md)
- [Jobs, processes, and resources](references/jobs-process-resources.md)
- [Tests and validation evidence](references/tests-validation.md)
- [Dependencies, CI, and supply chain](references/dependencies-ci-supply-chain.md)
- [Packaging, release, and updater](references/packaging-release-updater.md)
- [Electron UI and accessibility](references/electron-ui-accessibility.md)
- [Performance, diagnostics, and operations](references/performance-observability-ops.md)
- [Interfaces, configuration, and telemetry](references/interfaces-config-data.md)
- [Language and architecture](references/language-architecture.md)

## Core Invariants

- Fix repository, base, head or dirty state, ordered changed-file inventory,
  applicable instructions, requested outcome, and review depth before analysis.
- Inspect the diff plus enough callers, consumers, tests, configuration,
  generated ownership, documentation, and failure paths to judge reachability.
- Separate source inspection, deterministic execution, remote state, and live
  runtime proof. Missing proof is claim-specific `Pending Verification` unless
  the review target or decisive evidence cannot be established.
- Admit a finding only when it is target-relevant, reachable, tied to a
  violated behavior or invariant, and supported by proportional evidence.
- Classify each finding or review comment by its effect on an ordinary live
  path, security, material performance, or an edge-only scenario. The owner
  accepts edge-only risks as non-blocking: report each reachable case in the
  verdict with its trigger, consequence and evidence, then continue. Do not
  downgrade severity or claim the risk was fixed or unverified behavior passed.
- Do not use a finding quota. Keep distinct root causes distinct and collapse
  duplicate symptoms only after identifying their common cause.
- For accepted plans, map requirements to evidence and every changed mechanism
  back to a plan step or explicit deviation. Do not bind teammate-owned changes
  to the current agent's private plan.
- Lead with the verdict and exact target, then actionable findings ordered by
  severity, verification, and remaining gaps. A finding names location, violated
  contract, reachable consequence, evidence, and smallest safe fix.

Apply the canonical [privacy](../work-orchestration/references/privacy-and-secrets.md),
[recovery](../work-orchestration/references/bounded-execution-recovery.md), and
[completion](../work-orchestration/references/atomic-completion-claims.md)
contracts when the reviewed surface crosses those boundaries.
