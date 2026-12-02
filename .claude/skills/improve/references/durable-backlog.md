# Durable Backlog

## Improvement Backlog

- **Contract ID:** `improvement-backlog`
- **Type:** lane
- **Use:** Accepted current findings must become independently consumable,
  prioritized work items without authorizing their execution.
- **Inputs:** Improvement intake record, current evidence-backed findings,
  target identity, owners, dependencies, effect classes, acceptance checks,
  and next consumers.
- **Owner:** `improve`
- **Does not own:** Implementing items, assigning unsupported owners, merging
  different authority boundaries, or marking evidence gaps as accepted work.
- **Effect:** `prioritize-items`
- **Exit:** `backlog`
- **Re-entry:** Re-enter `improvement-audit` when a finding, target, dependency,
  or evidence basis is stale or unsupported.
- **Output:** Ordered, independently executable candidate items with explicit
  authority, proof, and handoff boundaries.
- **Tripwire:** Discovery order and a single broad item can conceal prerequisite,
  ownership, authority, or proof boundaries.

Convert accepted audit findings into independently consumable items. Each item
has outcome, evidence, dependencies, scope, non-goals, owner, risk,
reversibility, acceptance checks, and the next consumer.

Order by prerequisite and value, not discovery order. Split items when they
need different authority, owners, repositories, or proof layers. Keep provider,
Git, publication, build, install, and cleanup effects explicit.

A backlog records candidate work; it grants no implementation authority.
