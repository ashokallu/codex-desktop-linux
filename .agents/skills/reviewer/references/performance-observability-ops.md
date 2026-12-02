# Performance, Diagnostics, And Operations

## Performance Resource Review

- **Contract ID:** `performance-resource-review`
- **Type:** lens
- **Use:** latency, CPU, memory, allocation, I/O, bundle, polling, cache, render,
  IPC, startup, build, or package-size behavior may change.
- **Inputs:** changed hot path, workload shape, baseline, comparable measurement,
  resource ownership, and fallback.
- **Owner:** current reviewing agent.
- **Does not own:** accepting performance language without comparable evidence.
- **Effect:** trace cost and retention across realistic target paths.
- **Exit:** source-level risk is characterized and claimed improvements map
  to measurements or `Pending Verification`.
- **Re-entry:** resource lifecycle, state concurrency, or diagnostics.
- **Output:** performance findings and benchmark gaps.
- **Tripwire:** fewer lines, cached state, or local timing alone does not prove
  a performance improvement.

Check unbounded polling, repaint or IPC loops, blocking interactive work, large
retained payloads, cache invalidation, startup multiplication, repeated archive
or checksum work, and workarounds without measured scope or removal conditions.

## Diagnostics Operations Review

- **Contract ID:** `diagnostics-operations-review`
- **Type:** lens
- **Use:** logs, diagnostics, status panels, help, run summaries, recovery steps,
  alerts, or troubleshooting guidance change.
- **Inputs:** actual state machine, emitted data, redaction, failure classes,
  operator action, and recovery evidence.
- **Owner:** current reviewing agent.
- **Does not own:** production monitoring systems or live host inspection.
- **Effect:** verify operator-visible truth and bounded recovery.
- **Exit:** success, degraded, failure, and unknown states are distinguishable
  without exposing private data.
- **Re-entry:** documentation truth, security, or state-transition review.
- **Output:** diagnostics/operations findings.
- **Tripwire:** a reassuring message cannot substitute for terminal readback.
