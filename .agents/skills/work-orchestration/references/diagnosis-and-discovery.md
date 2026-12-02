# Diagnosis And Discovery

## Diagnose

- **Lane ID:** `diagnose`
- **Type:** owning lane
- **Use:** the user asks why product behavior occurs or a source-grounded cause is
needed before repair.
- **Skip:** the failure is still a setup/tooling problem, or the user already
authorized and supplied a proven repair plan.
- **Owner:** the parent or one explicitly bounded diagnostic worker.
- **Does not own:** implementation, speculative fixes, external validation, or
publication.
- **Allowed effects:** read-only source, history, static artifact, and already
authorized runtime inspection.
- **Inputs:** reproducible symptom, expected behavior, exact target/version,
observations, likely ownership boundaries, and falsifying evidence.
- **Exit:** causal chain is supported from trigger through mechanism to symptom,
or the exact missing evidence is `Pending Verification`.
- **Output:** cause, ruled-out rivals, affected boundary, confidence, and smallest
repair surface without applying it.
- **Re-enter:** evidence points to setup, scope changes, or the user authorizes a
repair or validation phase.

Trace data and control flow before naming a cause. Correlation, a nearby line,
or a plausible race is not proof. Keep source inspection and runtime
observation distinct.

## Workflow Synthesis

- **Lane ID:** `workflow-synthesis`
- **Type:** owning lane
- **Use:** an unfamiliar operational problem has no known specialist or existing
repository workflow owner.
- **Skip:** a current skill, runbook, script, or specialist already owns the
question.
- **Owner:** the parent.
- **Does not own:** executing the synthesized workflow or inventing commands from
memory.
- **Allowed effects:** read-only discovery and current-source research admitted by
the source lane.
- **Inputs:** desired terminal state, exact system boundary, known constraints,
available owners, current repository procedures, and downstream consumer.
- **Exit:** a source-grounded workflow names ordered phases, owners, authority
holds, proof, abort paths, and unresolved facts.
- **Output:** an executable plan or a routing blocker, never an implicit action.
- **Re-enter:** a real owner is discovered, a source invalidates a step, or
execution is requested.

## Zoom Out

- **Lane ID:** `zoom-out`
- **Type:** companion lane
- **Use:** a local symptom cannot be explained without a bounded ownership,
dependency, or lifecycle map.
- **Skip:** the existing trace already identifies the owning mechanism.
- **Owner:** the active diagnose, plan, review, or authoring owner.
- **Does not own:** broad repository audit or implementation.
- **Allowed effects:** read-only inventory across only the named adjacent
boundaries.
- **Inputs:** focal mechanism, open question, candidate callers/consumers, and a
stop rule.
- **Exit:** the smallest sufficient map identifies ownership and handoff points,
or the unresolved boundary is named.
- **Output:** concise path/graph and its bearing on the parent decision.
- **Re-enter:** a newly discovered edge materially changes scope.

## Bounded Scouting

- **Lane ID:** `bounded-scouting`
- **Type:** companion lane
- **Use:** a parent needs a fast factual inventory that has stable inputs and a
clear stop rule.
- **Skip:** the question requires residual judgment, edits, or a competing
verdict.
- **Owner:** one explicitly scoped scout; the parent remains decision owner.
- **Does not own:** conclusions outside the requested inventory, validation, or
integration.
- **Allowed effects:** read-only inspection of the specified files or surface.
- **Inputs:** exact question, scope, exclusions, output schema, evidence standard,
and stop condition.
- **Exit:** complete evidence-backed inventory, or a precise gap.
- **Output:** facts and locations, not an implementation decision.
- **Re-enter:** parent changes the question or evidence requires a different lane.
