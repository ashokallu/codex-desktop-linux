# Functional Scenarios

## Functional Evaluation

- **Contract ID:** `functional-evaluation`
- **Type:** lane
- **Use:** A selected skill's decisions, boundaries, state transitions, output,
  or failure behavior changed or needs proof.
- **Inputs:** Objective, target state, available evidence, requested effect,
  authority, risk, expected owner, proof, stop, and re-entry.
- **Owner:** `skill-quality-evals`
- **Does not own:** Trigger selection, product correctness, or canonical fixes.
- **Effect:** `evaluate-functional-decisions`
- **Exit:** `functional-evidence`
- **Re-entry:** Re-enter `functional-evaluation` when the candidate, contract,
  fixture, expected decision, or material evidence changes.
- **Output:** Case-level decision records plus coverage and unresolved states.
- **Tripwire:** A selected skill can still choose the wrong action, side effect,
  completion claim, or next owner.

A decision-complete case includes:

```text
Functional case:
- objective and exact target:
- starting state and evidence:
- request and current authority:
- triggered contract and owner:
- allowed and forbidden effects:
- expected exit proof and claim boundary:
- failure, stop, retry, and re-entry:
- next consumer and acceptance:
```

For each new or changed contract, include a positive case that completes the
bounded phase, a non-trigger or authority-negative case that performs no
forbidden effect, and an interruption or stale-state case that re-enters the
right owner. Add collision, partial failure, malformed evidence, untrusted
input, and unsupported completion cases when the contract can reach them.

Assert structured decisions rather than prose fragments: owner, effect, exit
proof, next route, selected evidence layer, and `Pending Verification`. Keep an
independent required-case inventory so a contract and its only cases cannot be
deleted together. Test a wrong-green path where expected and actual inventories
come from the same incomplete source.

Change an expectation only when the owning contract intentionally changes.
Preserve the failed input, actual decision, old expectation, new authority, and
rationale. A fixture edit must not silently redefine behavior merely to make a
run pass.

Deterministic scenarios prove only the modeled states. Model behavior and live
runtime acceptance remain separate evidence layers.
