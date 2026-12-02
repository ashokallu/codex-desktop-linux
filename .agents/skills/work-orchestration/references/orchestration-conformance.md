# Orchestration Conformance

## Orchestration Conformance

- **Lane ID:** `orchestration-conformance`
- **Type:** companion gate
- **Use:** foundational workflow/instruction authoring, critic-bound execution,
or review of the current agent's own accepted-plan work needs source-bound
admission.
- **Skip:** routine localized work whose owning skill and current phase are
already unambiguous.
- **Owner:** the parent orchestration owner; an independent critic may own plan
merit when required.
- **Does not own:** implementation quality verdict, validation, or Git mechanics.
- **Allowed effects:** read-only comparison of request, governing source, route,
accepted plan, and proposed next action.
- **Inputs:** latest request, classification, exact target/state, governing
instructions, selected lanes, accepted plan/version if any, effect ceiling,
and next proof.
- **Exit:** `PASS`, `REVISION REQUIRED`, or `BLOCKED`, with exact mismatches and
the owner of each repair.
- **Output:** a conformance record consumed before critic dispatch, first edit,
or own-work review as applicable.
- **Re-enter:** objective, target, authority, plan version, source identity, or
route changes materially.

Check that requested terminal state, selected owner, companion lanes, allowed
effects, exclusions, proof, and next consumer agree bidirectionally. A polished
plan that omits an outcome-relevant requirement does not pass. Conformance is
not evidence that implementation is correct.
