# Resource Lifecycle

## Resource Lifecycle

- **Lane ID:** `resource-lifecycle`
- **Type:** companion lane
- **Use:** a phase creates a temporary directory, worktree, branch, process,
session, terminal, server, port, artifact, backup, lock, or downloaded input.
- **Skip:** the phase creates no durable or externally observable resource.
- **Owner:** the creator until explicit transfer or proven cleanup.
- **Does not own:** unrelated pre-existing resources or broad environment cleanup.
- **Allowed effects:** create and manage exact resources within the active phase's
authority; cleanup only recorded run-owned targets when cleanup is authorized.
- **Inputs:** exact resource identity, creation evidence, purpose, owner,
dependencies, persistence need, sensitivity, retention rule, cleanup method,
and terminal proof.
- **Exit:** resource is retained with a named owner/reason or cleaned with exact
readback; ambiguous resources remain `Pending Verification`.
- **Output:** lifecycle ledger consumed by status, handoff, recovery, and
closeout.
- **Re-enter:** ownership transfers, a process outlives its controller, the
resource becomes sensitive, or cleanup fails.

Record identity when the resource is created; do not reconstruct it later from
recency, globs, focus, or process-name guesses. A disappeared controller does
not prove its child process ended. Preserve evidence and rollback artifacts
until their consumer no longer needs them and cleanup authority exists.
