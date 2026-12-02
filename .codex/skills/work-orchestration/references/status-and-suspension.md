# Status And Suspension

## Status And Continuity

- **Lane ID:** `status-and-continuity`
- **Type:** owning read-only lane
- **Use:** the user asks what is happening, what completed, what is blocked, or
what remains.
- **Skip:** the request changes the objective or asks for a mutation.
- **Owner:** the parent.
- **Does not own:** performing the next action merely to improve the status.
- **Allowed effects:** bounded read-only refresh of exact active obligations.
- **Inputs:** requested status dimension, current phase, active task/process
identities, latest evidence cursors, completed proof, blockers, and next owner.
- **Exit:** truthful current state is reported with evidence type and uncertainty.
- **Output:** completed, active, blocked, failed, cancelled, `Pending
Verification`, and immediate resume point as distinct states.
- **Re-enter:** user asks to resume/change work or mutable evidence goes stale.

Activity, dispatch, queued work, or partial output is not completion. Do not
wake or mutate another task just to answer status unless the user asked to
continue it.

## Task Suspension Checkpoint

- **Lane ID:** `task-suspension`
- **Type:** owning continuity lane
- **Use:** a tangent would interrupt unfinished high-context work whose state
cannot be safely retained in the active conversation.
- **Skip:** the current phase is at a stable terminal milestone, the tangent is
part of the same objective, or no durable checkpoint write is authorized.
- **Owner:** the current task owner; at most one active checkpoint per stable task
identity.
- **Does not own:** switching objectives without recording the rationale, storing
secrets, or choosing a checkpoint by recency.
- **Allowed effects:** write or update the exact task-owned secret-safe checkpoint
within existing local authority.
- **Inputs:** raw latest request, governing constraints, accepted plan/version,
exact target/state, evidence provenance, completed work, active obligations,
non-goals, acceptance criteria, and single resume instruction.
- **Exit:** a cold executor can resume without repeating effects or guessing.
- **Output:** checkpoint identity and preserved resume point; user-facing status
mentions the pause without exposing private details.
- **Re-enter:** another tangent occurs, state changes before suspension, or work
resumes and requires a live refresh.

Push back when switching now would strand expensive evidence or an explicitly
scheduled next step. If the user confirms the tangent belongs here, record why
before proceeding.
