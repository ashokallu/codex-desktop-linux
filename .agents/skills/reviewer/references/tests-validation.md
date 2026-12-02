# Tests And Validation Evidence

## Validation Evidence Review

- **Contract ID:** `validation-evidence-review`
- **Type:** lens
- **Use:** tests, fixtures, snapshots, validation scripts, claimed command
  results, or proof language are part of the target.
- **Inputs:** behavior contract, test selection, fixtures, assertions, command
  provenance, outputs, and evidence layer.
- **Owner:** current reviewing agent.
- **Does not own:** running tests outside the explicitly authorized review scope.
- **Effect:** assess whether supplied proof can reject the claimed defect.
- **Exit:** proof maps to exact behavior or remains `Pending Verification`.
- **Re-entry:** behavior-contract-map when assertions reveal a missing invariant.
- **Output:** validation findings and evidence classification.
- **Tripwire:** a command name, exit zero, or green CI label does not prove an
  uninspected behavior.

Check that filters select the intended tests, fixtures reproduce relevant
topology, assertions observe behavior rather than phrases or defaults, mocks
preserve the boundary being claimed, and static/deterministic/remote/live proof
is described honestly. Flaky or retry-healed evidence is not stable proof until
classified.

When the assignment explicitly authorizes focused tests in isolated scratch
space, report exact commands, filters, and pass, fail, and skip counts. Separate
independent runs from author-reported results. Do not classify an unexplained
intermittent failure as harmless or as a product defect without evidence.

## Wrong Green Review

- **Contract ID:** `wrong-green-review`
- **Type:** companion
- **Use:** validators, policy registries, generated fixtures, fallback branches,
  deletion checks, or mocks can pass without the required behavior.
- **Inputs:** check implementation, independent inventories, positive and
  negative fixtures, mutation/deletion path, and expected failure.
- **Owner:** current reviewing agent.
- **Does not own:** demanding broad mutation testing for every small change.
- **Effect:** challenge the easiest path to a false pass.
- **Exit:** at least one contract-relevant negative path fails for the right
  reason.
- **Re-entry:** validation-evidence or instruction-contracts.
- **Output:** wrong-green probe record.
- **Tripwire:** deriving expected inventory from the same source under test
  permits delete-together regressions.

Include empty, stale, malformed, partial, wrong-target, and interrupted cases
when the contract makes them reachable. Verify assertions cannot pass through a
default branch that never exercises the changed mechanism.
