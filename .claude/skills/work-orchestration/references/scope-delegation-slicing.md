# Scope, Delegation, And Slicing

## Scope Change Control

- **Lane ID:** `scope-change-control`
- **Type:** decision gate
- **Use:** evidence, failure, user input, or discovered work changes a phase after
it begins.
- **Skip:** only implementation detail changes inside the accepted objective,
target, authority, risk, and proof.
- **Owner:** parent.
- **Does not own:** silently broadening scope or dropping accepted requirements.
- **Allowed effects:** pause new effects and classify the delta.
- **Inputs:** previous/current objective, target, owner, effects, risk, proof,
reason, and downstream impact.
- **Exit:** classify as narrower detail, necessary correctness expansion,
optional improvement, or objective/authority change; route accordingly.
- **Output:** scope-delta record and updated/invalidated phase contract.
- **Re-enter:** another material delta occurs.

Narrower detail may continue after the receipt updates. A necessary correction
stays only when it is required for the accepted outcome and fits authority.
Optional improvement is deferred. A new target, effect class, outcome, or
irreversible action returns to intake and any acceptance gate.

## Delegation And Join

- **Lane ID:** `delegation-and-join`
- **Type:** decision and coordination lane
- **Use:** work has independent units, an external wait, a required independent
gate, or integration.
- **Skip:** no delegation route is active and direct current-agent work is admitted;
tiny size or sequential dependency does not bypass an explicitly required role.
- **Owner:** parent for decomposition, authority, and join; worker for its bounded
unit.
- **Does not own:** duplicated discovery, overlapping writes, independent scope
expansion, or replacing parent judgment.
- **Allowed effects:** only those explicitly assigned in each dispatch contract.
- **Inputs:** unit objective, exact file/responsibility ownership, dependencies,
inputs, exclusions, effects, proof, output shape, stop rule, task identity, and
join criteria.
- **Exit:** decision is `parallelize`, `sequence`, or `parent-only`; delegated
units end in readable non-empty terminal results or exact blockers.
- **Output:** dispatches plus joined evidence and parent disposition.
- **Re-enter:** worker requests input, target changes, evidence conflicts, result
transport fails, or units collide.

Apply [task identity before delegation](../SKILL.md#task-identity-before-delegation)
before choosing a worker surface. Where the packaged ACP Client Orchestration
skill applies, its current-turn routing check precedes the subagent guidance
below. Follow its native fallback when the routing check permits it.
Child tasks and child threads use the native Codex task plane. Otherwise,
outside a substantial review, internal subagents require an
explicit user request to use subagents; neither this lane nor a generic
parallel-work instruction supplies that request. For a substantial review,
the lead may use a small team for distinct evidence when the active runtime
permits it and the benefit merits the token cost. Missing native task tools
never authorize substitution.

Keep agent assignments direct: state the task, relevant inputs and revision,
desired output, and necessary constraints. Omit other agents, worktrees,
process history, and the coordinator's conclusions unless the task depends
on them. Ask for independent observations without suggesting an outcome.

Decide before parent-heavy discovery. Consult relevant sessions, accepted
decisions, artifacts and verification first; reuse valid findings and revalidate
changed assumptions. Default to one executor for the current assignment. Add
helpers only for separable work or justified independent review, within ceilings.
Larger fan-out needs an approved task-specific budget or user approval. Only the
orchestrator expands delegation; workers do not recursively spawn councils.
Each dispatch must enable a decision, execution or necessary verification, with
bounded scope, stop conditions and completion evidence. A dispatch receipt or activity state is not completion. Do not redo a worker's bounded inventory merely for comfort;
inspect only what parent integration needs.

For an authorized queue of independent ready work, refill a freed prompt slot
as soon as its exact prompt reaches a terminal state; do not wait for the whole
batch. Count active prompts and unconfirmed dispatches against the owner's cap;
a completed prompt in an idle session does not occupy an active-prompt slot.
Include earlier-role sessions when their prompt or dispatch may still be active;
a failed session status alone does not prove that its request stopped.
Join each result before dependent work, and recheck the grant, prerequisites,
ownership and write boundaries before refilling. Required dependency or review
barriers and unresolved writer effects hold the affected work. Never cancel or
replay a session merely to create capacity.

## Parallel Work Coordination

- **Lane ID:** `parallel-work-coordination`
- **Type:** event gate
- **Use:** multiple actors may touch the same mutable repository, branch, files,
runtime, UI, task, terminal, port, or external object.
- **Skip:** only one actor exists or all units are provably immutable/read-only.
- **Owner:** parent coordinator.
- **Does not own:** assuming separate prompts or tasks create isolation.
- **Allowed effects:** read-only collision inventory and explicitly coordinated
work.
- **Inputs:** actor identities, exclusive ownership, mutable surfaces, ordering,
communication, handoff points, and collision stop rule.
- **Exit:** distinct deliverables have a clear integration point and surfaces
are isolated, serialized or assigned one writer; otherwise parallel work stops.
- **Output:** coordination map and join order.
- **Re-enter:** actor, target, or mutable state changes.

## Work Slicing

- **Lane ID:** `work-slicing`
- **Type:** planning lane
- **Use:** broad work can become reviewable outcome slices with stable contracts.
- **Skip:** splitting adds dependency overhead or hides one coupled mechanism.
- **Owner:** parent.
- **Does not own:** assigning the same file/mechanism to competing writers.
- **Allowed effects:** read-only decomposition.
- **Inputs:** whole objective, requirement graph, ownership boundaries,
dependencies, proof, risk, and integration consumer.
- **Exit:** every slice has one outcome, owner, inputs, exclusions, effects,
proof, next consumer and join; or a coupled assignment stays with one executor.
Demand is set before real capacity, including review/integration cost;
a shortfall never silently shrinks required coverage. Preserve writer safety.
- **Output:** ordered/parallel slice map.
- **Re-enter:** a dependency or shared mechanism invalidates independence.

## Multi-Repository Boundaries

- **Lane ID:** `multi-repository-boundaries`
- **Type:** decision gate
- **Use:** one outcome spans more than one repository or packaging boundary.
- **Skip:** all owned artifacts live under one repository contract.
- **Owner:** parent for cross-repository contract; one writer per repository.
- **Does not own:** importing policy, paths, or assumptions from one product into
another.
- **Allowed effects:** read-only boundary mapping until repository-local phases
are separately admitted.
- **Inputs:** repositories, source/canonical owners, dependency direction,
version/compatibility contract, allowed effects, proof, and integration order.
- **Exit:** each repository has an independent owner and acceptance proof plus an
explicit cross-boundary join.
- **Output:** multi-repository contract.
- **Re-enter:** ownership, source-of-truth, version, or dependency changes.
