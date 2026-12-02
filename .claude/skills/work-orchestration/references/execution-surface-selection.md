# Execution Surface Selection

## Execution Surface Selection

- **Lane ID:** `execution-surface-selection`
- **Type:** decision gate
- **Use:** one authorized phase can run through multiple terminals, tasks,
browsers, runtimes, hosts, wrappers, or provider surfaces.
- **Skip:** the user selected an available exact surface or only one eligible
surface exists.
- **Owner:** the parent; the chosen specialist owns execution after selection.
- **Does not own:** runtime-specific UI coordinates, launch syntax, model
identity, terminal latch mechanics, or specialist procedure.
- **Allowed effects:** read-only capability and state inventory; creating a new
surface only when current authority and the owning workflow allow it.
- **Inputs:** explicit user choice; exact artifact/result needed; current session
state; persistence, visibility, isolation, interactivity, and cancellation
needs; live capability evidence; cost and external-effect ceiling.
- **Exit:** one surface is selected with evidence and ownership, or the phase is
blocked because no eligible surface satisfies the contract.
- **Output:** selected surface identity, rationale, preserved state, owner,
terminal proof, and fallback prohibition.
- **Re-enter:** the surface becomes unavailable, loses state, would change model
or host identity, or cannot produce the required artifact.

Resolve [task identity before delegation](../SKILL.md#task-identity-before-delegation)
before comparing execution surfaces. Child tasks are native Codex task threads;
outside a substantial review, internal subagents require an explicit user request
to use subagents. For a substantial review, the lead may use a small team for
distinct evidence when the active runtime permits it and the benefit merits the
token cost. Visibility, cost, speed, isolation, or a missing native tool cannot
justify replacing the requested object with a different agent session.

Preserve an admitted user-selected session, model, host, browser, or terminal.
Do not silently replace it with a newly created or more convenient surface.
Normal capability inventory comes before a special probe; a named load-bearing
capability that remains unknown routes to the capability check.

Use integrated or visible surfaces when the user must observe or take over;
isolated background execution when determinism and non-interference matter;
and persistent sessions only when work must outlive the current controller.
Selection never enlarges authority or converts a dispatch receipt into result
evidence.


A capability failure before dispatch and an ambiguous effect after dispatch are
different states. Do not choose another route while the earlier effect may
already have occurred. For uncertain task creation, freeze further mutations
and use [execution recovery](bounded-execution-recovery.md#execution-recovery-and-tool-failures)
for read-only reconciliation. A fork, replacement, or alternate create route
adds a new effect; it does not repair a failed response.
