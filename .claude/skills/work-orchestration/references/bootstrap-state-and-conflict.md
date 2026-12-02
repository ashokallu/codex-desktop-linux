# Bootstrap, State, And Conflict

## Session Bootstrap

- **Lane ID:** `session-bootstrap`
- **Type:** decision gate
- **Use:** repository work is starting or governing instruction order is
uncertain.
- **Skip:** the current phase already has freshly read governing instructions and
an unchanged target.
- **Owner:** the current parent agent.
- **Does not own:** target implementation or validation.
- **Allowed effects:** read-only instruction and repository discovery.
- **Inputs:** current directory, repository root, applicable instruction files,
requested target, and selected workflow.
- **Exit:** governing sources are read in precedence order and the first
meaningful action is classified; missing required instructions fail closed.
- **Output:** a bootstrap record sufficient to select the next gate or owner.
- **Re-enter:** repository, subtree, runtime identity, or governing source changes.

On first entry, read the repository entry instructions themselves and resolve
nested instructions against the exact target. Unattributed summaries and copied text
are leads, not authority. Retain a task-bound instruction ledger with
canonical paths, SHA-256 hashes, applicable sections and mandatory constraints.
On continuation, an unchanged hash permits reuse only when those constraints
remain adequately retained for the next action. Hash equality alone cannot
replace lost instructions. Reload missing, changed or incomplete active sections
before acting; compaction alone does not require a full-tree reload.

## Context Recovery

- **Lane ID:** `context-recovery`
- **Type:** decision gate
- **Use:** continuation depends on compacted conversation, a handoff, a suspended
task, or incomplete prior evidence.
- **Skip:** the active objective, authority, state, and resume point are present
and current.
- **Owner:** the parent resuming the phase.
- **Does not own:** re-deciding an already accepted objective or treating old
notes as current mutable state.
- **Allowed effects:** read-only recovery of the exact task's history, checkpoint,
plan, and evidence.
- **Inputs:** stable task identity, latest user request, accepted plan/version,
prior phase state, evidence locations, and unfinished obligations.
- **Exit:** a cold executor could state the objective, authority ceiling, exact
target, completed evidence, unresolved items, and next action without guessing.
- **Output:** recovered phase contract plus items that require live refresh.
- **Re-enter:** recovered sources disagree, a required artifact is unavailable,
or a tangent interrupts unfinished work again.

Recover only the exact task's state. Do not select checkpoints by recency or
similar title, and do not replay already completed effects.

## State Synchronization

- **Lane ID:** `state-synchronization`
- **Type:** decision gate
- **Use:** the next action or claim depends on mutable repository, process,
runtime, task, or external state.
- **Skip:** the relevant fact is immutable and already proven for this phase.
- **Owner:** the parent or the specialist that owns the target surface.
- **Does not own:** mutation, repair, or conflict adjudication beyond collecting
current evidence.
- **Allowed effects:** minimum read-only queries needed for the pending decision.
- **Inputs:** exact identity, previous observation and time, freshness need,
authoritative read surface, and claim that depends on it.
- **Exit:** current state is observed with identity and timestamp, or the claim is
marked `Pending Verification`.
- **Output:** a freshness record tied to the next action.
- **Re-enter:** any actor may have changed the surface or a phase transition makes
the observation stale.

Refresh immediately before a state-dependent write or proof claim. A branch
name, task receipt, cached page, or disappeared process is not a current-state
readback.

## Conflict Resolution

- **Lane ID:** `conflict-resolution`
- **Type:** decision gate
- **Use:** current authoritative sources still disagree after synchronization.
- **Skip:** evidence is merely missing, untrusted, stale, or from different
layers that can coexist.
- **Owner:** the parent, with the narrow target specialist supplying facts.
- **Does not own:** silently choosing the convenient source or mutating state to
make evidence agree.
- **Allowed effects:** read-only comparison and provenance analysis.
- **Inputs:** conflicting claims, source authorities, timestamps, identities,
layer boundaries, and consequence of each resolution.
- **Exit:** one source is shown authoritative for the exact claim; the conflict
is explained as non-conflicting layers; or the material dependency remains
`Pending Verification` and work stops at that boundary.
- **Output:** a conflict record with ruling, evidence, confidence, and downstream
impact.
- **Re-enter:** new evidence changes authority, freshness, identity, or impact.

For a worked case involving stale evidence and concurrent ownership, use
[the collaborative lane workflow example](../../../../docs/agents/collaborative-lane-workflow-example.md).
It illustrates this lane and does not replace the conflict record above.

## Frequently Confused Boundaries

| First | Second | Difference |
| --- | --- | --- |
| request intake | scope change | initial ambiguity versus a material delta after work began |
| context recovery | state synchronization | reconstruct prior objective/authority versus refresh known mutable facts |
| source handling | conflict resolution | bound authority/untrusted input versus adjudicate current authoritative disagreement |
| idea challenge | plan acceptance | test a direction versus bind an exact plan version |
| plan acceptance | acceptance envelope | accept an implementation plan versus authorize a qualifying action effect |
| environment tooling | diagnosis | failure before product behavior versus product behavior root cause |
| delegation | parallel coordination | decide whether/how to use a worker versus prevent collisions among active actors |
| status | handoff | read-only account for the user versus actionable transfer to another owner |
| suspension | abort | preserve unfinished work for later versus stop or reverse it |
| source handling | web research | establish evidence authority versus collect current external evidence |
| validation | review | execute checks versus issue an independent judgment |
| reviewer handoff | review coordination | prepare one neutral packet versus own dispatch, observation, and result join |
| review | completion claim | decide findings versus constrain final wording to collected proof |
