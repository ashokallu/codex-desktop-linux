# Objective And Plan

## Objective Lock

- **Lane ID:** `objective-lock`
- **Type:** decision gate
- **Use:** work is multi-step or materially changes a default, authority,
failure, ownership, architecture, or transition contract.
- **Skip:** a localized reversible task has a clear outcome and no material
contract decision.
- **Owner:** the parent.
- **Does not own:** accepting an unverified user premise as repository fact or
expanding the objective while refining method.
- **Allowed effects:** read-only evidence collection needed to make the lock
decision-complete.
- **Inputs:** whole problem, desired terminal state, fixed inputs, verified
premises, invariants, non-goals, consumers, acceptance proof, recovery, and
invalidation conditions.
- **Exit:** one decision-complete objective is recorded, or a material unresolved
choice returns to intake.
- **Output:** objective lock consumed by challenge, planning, execution, review,
and completion.
- **Re-enter:** an outcome-relevant premise, requirement, authority, or target
changes.

## Idea Challenge

- **Lane ID:** `idea-challenge`
- **Type:** decision gate
- **Use:** the user proposes an implementation, workflow, architecture, skill,
migration, durable process, or default gate before execution.
- **Skip:** the user requests only inspection/review or the method is a localized
mechanical consequence of an already accepted objective.
- **Owner:** the parent; a critic is added only when impact or selected policy
requires independence.
- **Does not own:** overruling the requested outcome or delaying routine work with
ceremony.
- **Allowed effects:** read-only source inspection and bounded comparative
analysis.
- **Inputs:** objective lock, proposed mechanism, smallest viable alternative,
strongest rival, downstream consumer, failure modes, evidence, reversibility,
and falsifier.
- **Exit:** `proceed`, `revise`, or `reject`, with a concrete mechanism and
evidence boundary.
- **Output:** challenge record used by planning or intake.
- **Re-enter:** material new evidence or a different proposal appears.

## Plan Acceptance

- **Lane ID:** `plan-acceptance`
- **Type:** decision gate
- **Use:** a high-impact, one-way-door, critic-bound, or explicitly approval-bound
plan must be accepted before effects.
- **Skip:** ordinary localized reversible work or a plan that current authority
does not require the user to approve.
- **Owner:** parent for the artifact; user or designated authority for acceptance.
- **Does not own:** implied approval, permission escalation through an
inappropriate question surface, or future material revisions.
- **Allowed effects:** read-only plan construction and preflight.
- **Inputs:** complete versioned plan, objective, ordered owners, exact targets,
effects, proof, risk, recovery, stop conditions, non-goals, and invalidation.
- **Exit:** exact plan version accepted, declined, or revised.
- **Output:** content-bound acceptance evidence or a hold.
- **Re-enter:** any material plan field changes; create a fresh version.

## Plan Conformance

- **Lane ID:** `plan-conformance`
- **Type:** companion gate
- **Use:** executing or reviewing an accepted plan.
- **Skip:** no plan governs the work.
- **Owner:** active execution owner for evidence; parent for final integration.
- **Does not own:** excusing deviations because tests pass.
- **Allowed effects:** read-only mapping during preflight/review; planned effects
only through their owning phase.
- **Inputs:** exact accepted plan/version, current target identity, changed
inventory, result evidence, deviations, and exclusions.
- **Exit:** every plan step maps to implementation/proof and every changed
mechanism maps to a plan step or explicitly accepted deviation.
- **Output:** bidirectional conformance receipt.
- **Re-enter:** target changes, a step cannot be implemented, or an unmapped
effect appears.
