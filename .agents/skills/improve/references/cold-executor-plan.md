# Cold-Executor Plan

## Improvement Plan

- **Contract ID:** `improvement-plan`
- **Type:** lane
- **Use:** A current accepted improvement needs an implementation-ready plan
  for an executor with no conversation history.
- **Inputs:** Improvement intake record, current target identity, accepted
  evidence and premises, invariants, non-goals, exact steps and owners,
  dependencies, effect ceilings, proof, recovery, invalidation, and consumer.
- **Owner:** `improve`
- **Does not own:** Hiding unresolved choices, granting execution authority,
  editing source, or assuming the executor can recover missing context.
- **Effect:** `write-cold-plan`
- **Exit:** `execution-plan`
- **Re-entry:** Re-enter `improvement-audit` when the evidence basis, objective,
  target identity, or accepted premises change.
- **Output:** A self-contained plan whose steps, effects, proof, recovery, and
  handoff can be executed without conversational inference.
- **Tripwire:** A fluent summary that depends on conversation history is not a
  cold-executor plan.

Write for an executor with no conversation history. Include whole problem,
current target identity, accepted premises, invariants, non-goals, exact steps,
owners, effect ceilings, proof, recovery, invalidation conditions, and final
claim boundary.

Map every step to files or mechanisms and to the artifact the next step
consumes. Name unresolved choices and `Pending Verification` instead of asking
the executor to infer them.

The plan remains read-only. Execution re-enters work orchestration, current
source verification, any required acceptance gate, and code authoring.
