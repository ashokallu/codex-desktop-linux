# Instructions And Documentation

## Instruction Contracts

- **Contract ID:** `instruction-contracts`
- **Type:** lens
- **Use:** skills, agent instructions, workflow policy, validators, prompts, or
  reusable runbooks change.
- **Inputs:** routing kernel, referenced procedures, canonical owner, mirrors,
  policy tables, validators, and scenarios.
- **Owner:** current reviewing agent.
- **Does not own:** real-model claims without model evidence.
- **Effect:** verify trigger precision, authority, progressive disclosure,
  semantic preservation, and executable negative paths.
- **Exit:** each behavior has one canonical owner and deletion-resistant proof.
- **Re-entry:** routing, mirror, or policy content changes.
- **Output:** instruction findings and static/model evidence split.
- **Tripwire:** exact mirror parity can preserve the same defect three times.

Check positive and negative trigger cases, exact links and anchors, bidirectional
discoverability, complete interfaces, mirror completeness, and whether deleting
both a contract and its self-derived registry would still pass. Physical
grouping must not erase semantic identities.

## Documentation Truth

- **Contract ID:** `documentation-truth`
- **Type:** lens
- **Use:** comments, docstrings, README text, CLI help, flags, settings, logs,
  examples, or operator guidance change or become stale through code changes.
- **Inputs:** understood behavior, callers and consumers, configuration, tests,
  public strings, and documentation.
- **Owner:** current reviewing agent.
- **Does not own:** judging prose before the behavior is understood.
- **Effect:** compare every material claim with source behavior and ownership.
- **Exit:** docs are accurate, intentionally removed, or produce an actionable
  mismatch.
- **Re-entry:** behavior analysis when a claim reveals an unknown contract.
- **Output:** documentation findings or final closeout disposition.
- **Tripwire:** documentation review is last among lane checks, after behavior,
  callers, configuration, tests, and operator impact.

Treat flag names, descriptions, accepted values, persisted labels, error text,
diagnostic labels, examples, and removal conditions as one behavioral surface.
Documentation also serves code readers and reviewers, not only operators.
