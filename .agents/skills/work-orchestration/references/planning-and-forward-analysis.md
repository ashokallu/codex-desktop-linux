# Planning And Forward Analysis

## Planning Philosophy

- **Lane ID:** `planning-philosophy`
- **Type:** companion lane
- **Use:** a non-trivial plan needs a coherent mechanism rather than a task list.
- **Skip:** one bounded action already has a proven owner and exit.
- **Owner:** the active planning or challenge owner.
- **Does not own:** plan acceptance or implementation.
- **Allowed effects:** read-only analysis.
- **Inputs:** whole problem, constraints, current mechanism, strongest rival,
falsifier, uncertainty, and stop rule.
- **Exit:** one recommended mechanism explains how it reaches the objective, why
the rival loses, what would falsify it, and when to stop.
- **Output:** decision-ready reasoning proportional to impact.
- **Re-enter:** evidence invalidates the mechanism or exposes an omitted consumer.

Prefer mechanisms over principle lists. Make assumptions observable. Do not
pad a plan with generic best practices that neither reject a bad action nor
change the next step.

## Forward Analysis

- **Lane ID:** `forward-analysis`
- **Type:** companion lane
- **Use:** acceptance depends on what a downstream human, tool, runtime, or phase
will consume next.
- **Skip:** the action is terminal and has no downstream consumer.
- **Owner:** the active gate or owning lane.
- **Does not own:** the downstream phase or unrequested future work.
- **Allowed effects:** read-only analysis and already-authorized evidence checks.
- **Inputs:** proposed artifact/state, next consumer, its current acceptance rule,
likely blocker, failure mode, recovery path, and evidence cost.
- **Exit:** consumer acceptance is proven, explicitly planned, or marked `Pending
Verification` with the smallest resolving artifact.
- **Output:** consumer, acceptance, blocker, proof, and immediate-next-action
constraint.
- **Re-enter:** consumer, contract, or artifact shape changes.

## Whole-Problem Check

- **Lane ID:** `whole-problem-check`
- **Type:** companion lane
- **Use:** a proposed slice may solve a visible symptom while leaving the stated
outcome incomplete.
- **Skip:** bidirectional requirement-to-plan coverage is already established.
- **Owner:** the active plan, challenge, authoring, or review owner.
- **Does not own:** scope expansion beyond the requested outcome.
- **Allowed effects:** read-only requirement and mechanism mapping.
- **Inputs:** latest request, acceptance criteria, proposed scope, exclusions,
and all consumers named by the objective.
- **Exit:** every outcome-relevant requirement has an owner and proof, or the
missing dimension is returned to plan/intake.
- **Output:** coverage map and explicit non-goals.
- **Re-enter:** a requirement or implementation mechanism changes.
