# Jobs, Processes, And Resources

## Process Job Review

- **Contract ID:** `process-job-review`
- **Type:** lens
- **Use:** updater, controller, helper, subprocess, scheduler, worker, or
  background operation changes.
- **Inputs:** admission, exact target, identity, lifecycle, signals, timeouts,
  cancellation, retry, partial effects, exit codes, and artifacts.
- **Owner:** current reviewing agent.
- **Does not own:** executing or terminating the process.
- **Effect:** trace the full parent/child lifecycle and terminal reporting.
- **Exit:** each owned process and effect reaches a truthful terminal state or
  an explicit recovery path.
- **Re-entry:** state-concurrency when ownership overlaps.
- **Output:** process findings and lifecycle map.
- **Tripwire:** controller disappearance, dispatch receipt, or silence is not
  child completion.

Check signal propagation, detached descendants, process groups, PID reuse,
timeouts that leave work running, idempotency, duplicate starts, exit-code
preservation, resumability, and cleanup after success, failure, and cancellation.

## Resource Lifecycle Review

- **Contract ID:** `resource-lifecycle-review`
- **Type:** lens
- **Use:** listeners, timers, streams, windows, file handles, temporary paths,
  mounts, sockets, artifacts, or registrations are created.
- **Inputs:** creation site, durable identity, owner, success/failure/cancel
  paths, and cleanup authority.
- **Owner:** current reviewing agent.
- **Does not own:** cleanup outside the reviewed contract.
- **Effect:** prove one owner releases or deliberately transfers each resource.
- **Exit:** no reachable leak, premature release, double cleanup, or orphaned
  artifact remains.
- **Re-entry:** process-job or state-transition when cleanup has effects.
- **Output:** resource findings or ownership disposition.
- **Tripwire:** garbage collection or process exit is not a substitute for an
  explicit lifecycle where the contract requires one.
