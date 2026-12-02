# Intent And Plan Conformance

## Intent Analysis

- **Contract ID:** `intent-analysis`
- **Type:** lens
- **Use:** every substantive behavior-changing review.
- **Inputs:** user request, accepted constraints, non-goals, current behavior,
  diff, and claimed proof.
- **Owner:** current reviewing agent.
- **Does not own:** replacing explicit intent with reviewer preference.
- **Effect:** translate intent into observable invariants and acceptance
  conditions.
- **Exit:** every requirement and non-goal maps to evidence or a precise gap.
- **Re-entry:** requested outcome or verified premise changes.
- **Output:** intent map and eligible finding candidates.
- **Tripwire:** fluent implementation cannot compensate for missing requested
  behavior.

Check omissions, unintended effects, unsupported deletions, compatibility, and
whether the artifact produced can be accepted by its next consumer. Separate a
change that is wrong from proof the author did not provide.

## Plan Conformance Review

- **Contract ID:** `plan-conformance-review`
- **Type:** lens
- **Use:** an accepted multi-step plan is part of the review target.
- **Inputs:** exact accepted plan, final diff, generated artifacts, and explicit
  deviations.
- **Owner:** current reviewing agent.
- **Does not own:** applying the current agent's private plan to teammate-owned
  work.
- **Effect:** reconstruct conformance in both directions.
- **Exit:** each plan step maps to implementation evidence and every changed
  mechanism maps to a step or approved deviation.
- **Re-entry:** plan version, target, or scope changes.
- **Output:** conformance record and actionable mismatches.
- **Tripwire:** matching filenames or task checkboxes is not semantic
  conformance.

Verify preservation and deletion obligations through behavior and references,
not mere file presence. Treat an unapproved material deviation as a finding even
when the resulting mechanism appears locally reasonable.
