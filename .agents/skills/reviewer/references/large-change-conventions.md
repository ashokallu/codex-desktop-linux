# Large Changes And Conventions

## Large Change Analysis

- **Contract ID:** `large-change-analysis`
- **Type:** lens
- **Use:** broad, generated, mechanical, cross-language, or foundational diffs.
- **Inputs:** inventory, generator or transformation rule, sampled outputs,
  ownership boundaries, and behavior map.
- **Owner:** current reviewing agent.
- **Does not own:** exhaustive file-by-file recital when a proven mechanical rule
  is sufficient.
- **Effect:** partition by risk and verify the transformation plus exceptions.
- **Exit:** every risk slice and outlier has representative evidence.
- **Re-entry:** an exception disproves the sampling rule.
- **Output:** risk-slice map and candidates.
- **Tripwire:** repeated-looking output does not prove a common generator.

Review authority and trust boundaries, entry points, shared state, cancellation,
fallbacks, public interfaces, generated ownership, tests, and documentation
before sampling repetition. Compare candidate artifacts with current consumers,
not with an imagined end state.

## Convention Fit

- **Contract ID:** `convention-fit`
- **Type:** lens
- **Use:** broad/refactor/generated work, or a bounded probe finds a same-class
  target convention.
- **Inputs:** nearest owner, same-class implementations, current instructions,
  and proposed mechanism.
- **Owner:** current reviewing agent.
- **Does not own:** declaring an external or generic convention authoritative.
- **Effect:** determine whether an established target standard applies.
- **Exit:** standard is followed, divergence is justified, or a material
  consequence becomes a finding.
- **Re-entry:** a closer owner or stronger repository contract appears.
- **Output:** convention disposition.
- **Tripwire:** stylistic difference alone is not a finding.

Search owner-first and bound the search. A convention is authoritative only when
same-class target evidence and current ownership support it. Prefer one
root-cause finding over repeated stylistic symptoms.

## Anti-Gaming

- **Contract ID:** `anti-gaming`
- **Type:** companion
- **Use:** generated changes, validators, tests, policy tables, or broad AI-aided
  work.
- **Inputs:** implementation mechanism, assertions, fixtures, negative cases,
  and deletion behavior.
- **Owner:** current reviewing agent.
- **Does not own:** assuming AI authorship or demanding defects.
- **Effect:** test whether checks can pass while required behavior is absent.
- **Exit:** wrong-green and delete-together paths are rejected or evidenced.
- **Re-entry:** tests-validation when a proof weakness appears.
- **Output:** adversarial probe record.
- **Tripwire:** phrase matching, self-derived inventories, and shared deletion of
  policy plus validator are not independent proof.
