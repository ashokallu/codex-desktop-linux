# Findings And Closeout

## Review Verdict Closeout

- **Contract ID:** `review-verdict-closeout`
- **Type:** phase
- **Use:** after analysis, selected probes, and residual analysis finish.
- **Inputs:** stable target record, admitted candidates, evidence ledger,
  selected-lens ledger, and requested decision.
- **Owner:** current reviewing agent.
- **Does not own:** fixes, validation, publication, or authority beyond the
  verdict.
- **Effect:** collapse candidates, run ordered closeout, recheck target, and
  emit one verdict followed by findings, verification, and residual gaps.
- **Exit:** `PASS`, `PASS WITH FOLLOW-UP`, or `FAIL` with exact proof and residual
  gaps, adapted to any required machine-readable output contract.
- **Re-entry:** analysis routing when evidence, target, or risk changes.
- **Output:** target-specific verdict.
- **Tripwire:** no verdict before all three phases, selected probes, residual
  analysis, and final stability recheck complete.

## Candidate Collapse

- **Contract ID:** `candidate-collapse`
- **Type:** gate
- **Use:** before assigning severity and verdict.
- **Inputs:** all primary and residual candidates.
- **Owner:** current reviewing agent.
- **Does not own:** softening proved defects into generic follow-ups.
- **Effect:** remove duplicates, non-actionable nits, and unsupported claims
  while preserving distinct root causes.
- **Exit:** each remaining candidate is atomic and verdict-relevant.
- **Re-entry:** candidate admission when evidence is incomplete.
- **Output:** final finding set.
- **Tripwire:** a finding quota, shared symptom, or desired verdict cannot merge
  independent defects.

Each finding includes severity, confidence, exact location, violated contract,
reachable consequence, evidence, and smallest safe correction. Severity follows
impact and reachability, not effort or tone. Confidence states evidence quality.

For every finding and supplied review comment, evaluate whether its trigger
affects an ordinary live path, security, material performance, or only an edge
scenario. Name the trigger and practical consequence; categories may overlap.
A rare trigger with a credible security or material performance consequence is
not edge-only merely because it is rare. The owner accepts edge-only risks as
non-blocking for this repository: report every reachable edge-only case in the
delivered verdict with its trigger, consequence, evidence and acceptance, then
continue without asking again. Do not leave it only in an internal ledger.
Describe the full consequence, including
irreversible loss when applicable; acceptance changes the decision to proceed,
not the severity. Do not call an accepted risk fixed, turn missing evidence
into a pass, or override a higher-priority constraint.

Use `P0` for an immediate critical security, data-loss, or unusable-release
consequence; `P1` for a high-impact reachable defect that blocks safe adoption;
`P2` for material correctness, reliability, or maintainability harm; and `P3`
for a low-impact but real defect. Use high confidence for direct, complete
evidence; medium for a supported inference with a named gap; and low only when
the observation is worth preserving as `Pending Verification`, not as a proved
finding.

## Canonical Closeout

- **Contract ID:** `canonical-closeout`
- **Type:** companion
- **Use:** once per final stable target.
- **Inputs:** complete behavior map and collapsed finding set.
- **Owner:** current reviewing agent.
- **Does not own:** inventing advisory work when no material issue exists.
- **Effect:** run four ordered passes: consequence advisory, simplification,
  documentation truth, then naming/readability.
- **Exit:** each category is checked and deduplicated against stronger findings.
- **Re-entry:** candidate collapse if a pass reveals a material defect.
- **Output:** findings plus at most proportional non-blocking follow-up.
- **Tripwire:** documentation is a final consistency check after behavior,
  callers, configuration, tests, and operator impact are understood.

Consequence advisories cover a reachable non-blocking risk. Simplification
targets needless mechanism, not mere terseness. Documentation truth includes
comments, help, flags, settings, accepted values, persisted labels, examples,
logs, and operator guidance. Naming/readability is omitted when it adds no
decision value. Shared advisory budget prevents nit volume from obscuring the
verdict.

## Next Consumer Check

- **Contract ID:** `next-consumer-check`
- **Type:** companion
- **Use:** before verdict emission.
- **Inputs:** requested outcome, findings, proof gaps, and next workflow state.
- **Owner:** current reviewing agent.
- **Does not own:** authorizing or performing that next state.
- **Effect:** verify the verdict is usable by its immediate consumer.
- **Exit:** required correction, accepted state, residual gap, and next owner are
  unambiguous.
- **Re-entry:** closeout when the output cannot support the requested decision.
- **Output:** concise next-consumer handoff.
- **Tripwire:** review approval does not imply merge, push, build, install,
  restart, or runtime acceptance.

## Decision Scope

- **Contract ID:** `decision-scope`
- **Type:** gate
- **Use:** final verdict selection.
- **Inputs:** requested review phase and collapsed finding set.
- **Owner:** current reviewing agent.
- **Does not own:** decisions outside the exact reviewed phase.
- **Effect:** bind verdict meaning to the requested target and evidence layer.
- **Exit:** verdict and proof wording cannot be mistaken for a broader state.
- **Re-entry:** bootstrap if the requested decision changes.
- **Output:** scoped verdict.
- **Tripwire:** `PASS` means no blocking defect found for this review, not that
  unproven evidence is available.

Use `PASS WITH FOLLOW-UP` only for non-blocking gaps. Use `FAIL` for required
corrections or when target identity or decisive review evidence cannot be
established. Say whether a defect or missing proof prevents the decision; an
evidence gap is not a demonstrated defect. Report unavailable runtime or
external layers as claim-specific `Pending Verification` when static judgment
remains possible.
