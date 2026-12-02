# Analysis Routing

## Review Analysis Routing

- **Contract ID:** `review-analysis-routing`
- **Type:** phase
- **Use:** after bootstrap admits a stable target.
- **Inputs:** bootstrap record, ordered inventory, diff, requested outcome, and
  selected depth.
- **Owner:** current reviewing agent.
- **Does not own:** unauthorized tests or live probes, fixes, or Git operations.
- **Effect:** reconstruct behavior and select evidence-triggered lenses.
- **Exit:** every selected lens is answered with evidence or `Pending
  Verification`, followed by independent residual analysis.
- **Re-entry:** target, inventory, or material risk changes.
- **Output:** behavior map, selected-lens ledger, and finding candidates.
- **Tripwire:** an early blocker never makes other selected probes optional.

Start from entry points and changed mechanisms, not file order. Trace callers,
consumers, configuration, tests, generated ownership, failure paths, cleanup,
documentation, and the next consumer. Select the smallest complete lens set.

## Impact Cone

- **Contract ID:** `impact-cone`
- **Type:** companion
- **Use:** a changed mechanism crosses file, process, package, or public
  boundaries.
- **Inputs:** changed symbols, callers, consumers, persisted state, artifacts,
  configuration, and operator-facing surfaces.
- **Owner:** current reviewing agent.
- **Does not own:** broad repository exploration without a reachability link.
- **Effect:** expand review only to reachable consequences.
- **Exit:** relevant upstream and downstream boundaries are accounted for.
- **Re-entry:** a new consumer or side effect appears.
- **Output:** bounded impact map.
- **Tripwire:** changed-file inventory is a starting point, not the behavior
  boundary.

## Behavior Contract Map

- **Contract ID:** `behavior-contract-map`
- **Type:** companion
- **Use:** every substantive review.
- **Inputs:** requested outcome, accepted plan when supplied, current behavior,
  changed mechanisms, tests, and public/operator contracts.
- **Owner:** current reviewing agent.
- **Does not own:** binding teammate work to the current agent's private plan.
- **Effect:** map each required behavior to evidence and each changed mechanism
  back to intent or an explicit deviation.
- **Exit:** both mapping directions are complete.
- **Re-entry:** scope or intent changes.
- **Output:** private bidirectional contract map.
- **Tripwire:** filename presence cannot prove preservation or deletion.

For accepted-plan execution, conformance is exact. For teammate-authored work,
use the shared request and repository contract unless their accepted plan is
part of the supplied target evidence.

## Selected Probe Completion

- **Contract ID:** `selected-probe-completion`
- **Type:** gate
- **Use:** before closeout.
- **Inputs:** selected-lens ledger and current evidence.
- **Owner:** current reviewing agent.
- **Does not own:** selecting irrelevant lenses to simulate thoroughness.
- **Effect:** ensure every triggered probe reached an evidence-backed result.
- **Exit:** no selected probe is unanswered.
- **Re-entry:** the corresponding lens or evidence classification.
- **Output:** completed lens ledger.
- **Tripwire:** one severe finding does not stop discovery of independent root
  causes.

## Residual Analysis

- **Contract ID:** `residual-analysis`
- **Type:** gate
- **Use:** after primary lens analysis and before closeout.
- **Inputs:** full target diff, selected-lens results, prior comments when
  supplied, linked changes, and current behavior map.
- **Owner:** current reviewing agent.
- **Does not own:** replaying stale comments as findings.
- **Effect:** independently reconstruct changed boundaries and challenge missed
  consequences, linked reachability, fixes, and prior concerns.
- **Exit:** residual candidates are admitted, deduplicated by proved root cause,
  or explicitly dismissed.
- **Re-entry:** analysis routing if a new material surface appears.
- **Output:** residual-pass record.
- **Tripwire:** prior review and author explanation are evidence leads, not the
  reviewer's search boundary.

Run at least one pass that does not follow the author's narrative. For a
follow-up fix, test whether the original behavior is corrected and whether the
fix creates a new reachable consequence. Reassess linked changes only when the
active flow can reach them.

Before reporting a material finding, seek counter-evidence such as a higher-level
guard, unreachable path, existing test, or behavior already present at the base.
Record meaningful counter-evidence and revise or drop unsupported findings. This
self-check does not establish independent review.
