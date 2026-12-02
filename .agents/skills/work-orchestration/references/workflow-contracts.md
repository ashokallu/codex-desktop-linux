# Workflow Contracts

## Phase Contract

- **Lane ID:** `phase-contract`
- **Type:** companion schema
- **Use:** a substantive phase needs a stable machine- or human-readable boundary.
- **Skip:** fast exit.
- **Owner:** the parent.
- **Does not own:** phase mechanics.
- **Allowed effects:** none beyond recording already decided scope.
- **Inputs:** objective, target, owner, effects, inputs, invariants, proof, failure,
recovery, next consumer, and re-entry.
- **Exit:** every material field is populated or routed back to its owning gate.
- **Output:** phase contract.
- **Re-enter:** any material field changes.

## Result Contract

- **Lane ID:** `result-contract`
- **Type:** companion schema
- **Use:** a command, worker, reviewer, provider, or external operation returns.
- **Skip:** no result is consumed.
- **Owner:** the producer for evidence; parent for disposition.
- **Does not own:** upgrading partial output into terminal proof.
- **Allowed effects:** none.
- **Inputs:** exact identity, terminal state, output, evidence type, artifacts,
limitations, partial effects, cleanup, and recommended next owner.
- **Exit:** readable non-empty terminal result or explicit transport gap.
- **Output:** result record.
- **Re-enter:** state or result identity is ambiguous.

## Dispatch Contract

- **Lane ID:** `dispatch-contract`
- **Type:** companion schema
- **Use:** bounded work is delegated.
- **Skip:** parent-only execution.
- **Owner:** parent for assignment; worker for the slice.
- **Does not own:** task completion.
- **Allowed effects:** those explicitly assigned to the slice.
- **Inputs:** question/outcome, exact scope, ownership, exclusions, inputs,
authority, proof, output schema, stop rule, and join identity.
- **Exit:** accepted dispatch identity or explicit dispatch failure.
- **Output:** dispatch record, not completion evidence.
- **Re-enter:** worker needs input, scope changes, or target collides.

## Wait Contract

- **Lane ID:** `wait-contract`
- **Type:** companion schema
- **Use:** completion depends on an operation outside the current turn.
- **Skip:** synchronous bounded work.
- **Owner:** the operation owner.
- **Does not own:** blind polling or implied completion.
- **Allowed effects:** bounded observation and already-authorized cancellation.
- **Inputs:** exact identity, current cursor/state, terminal states, interval,
deadline, attention states, cancellation, and result readback.
- **Exit:** terminal result, attention request, timeout with live state, or
`Pending Verification`.
- **Output:** wait record and next observation rule.
- **Re-enter:** cursor changes, attention is required, or deadline passes.

## Scope Delta Contract

- **Lane ID:** `scope-delta-contract`
- **Type:** companion schema
- **Use:** evidence or user input changes a phase after work begins.
- **Skip:** only implementation detail inside the existing contract changes.
- **Owner:** parent.
- **Does not own:** silently expanding authority.
- **Allowed effects:** none until classified.
- **Inputs:** old/new objective, target, owner, effects, risk, proof, and reason.
- **Exit:** delta is narrower detail, required correction, optional improvement,
or objective/authority change with the appropriate route.
- **Output:** scope-delta record.
- **Re-enter:** another material delta occurs.

## Handoff Contract

- **Lane ID:** `handoff-contract`
- **Type:** companion schema
- **Use:** work transfers across agent, task, phase, or session.
- **Skip:** same owner continues with full current context.
- **Owner:** outgoing owner until acceptance or terminal transfer.
- **Does not own:** declaring the receiving work complete.
- **Allowed effects:** package existing state; send only when the selected surface
and authority allow it.
- **Inputs:** objective, target, state, decisions, evidence, changed inventory,
gaps, prohibitions, resource ledger, and single resume point.
- **Exit:** consumer can act without guessing or exact transfer blocker is known.
- **Output:** handoff record.
- **Re-enter:** state changes before consumption.
