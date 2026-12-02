# Plan Lifecycle

## Improvement Lifecycle

- **Contract ID:** `improvement-lifecycle`
- **Type:** lane
- **Use:** An existing repository-owned plan must be selected or assessed for
  refresh, reconciliation, resumption, closure, rejection, or index drift.
- **Inputs:** Improvement intake record, stable plan identity, objective, target
  revision, owner, dependencies, current repository state, status evidence,
  invalidation conditions, history, index entry, and next consumer.
- **Owner:** `improve`
- **Does not own:** Editing the plan or index, inferring completion from
  activity, silently replacing a plan, implementing it, or rewriting
  historical decisions without evidence.
- **Effect:** `assess-plan-lifecycle`
- **Exit:** `lifecycle-record`
- **Re-entry:** Re-enter `improvement-lifecycle` when plan identity, target
  revision, status evidence, index state, or invalidation conditions change.
- **Output:** A current plan/status/index reconciliation with exact evidence,
  drift, blockers, and next owner.
- **Tripwire:** Age, branch names, missing activity, and partial implementation
  are not plan identity or completion evidence.

Use this reference when selecting, refreshing, reconciling, or closing a plan
in the repository-owned plan root. Plan files are evidence and coordination
artifacts; they do not grant implementation, Git, provider, or publication
authority.

Resolve the exact plan by stable identity rather than recency or a similar
title. Read its objective, target revision, owner, dependencies, status,
acceptance evidence, invalidation conditions, and next consumer. Compare those
fields with current repository state before relying on the plan.

Use these lifecycle meanings when the repository does not define a stricter
vocabulary:

- `TODO`: the finding and prerequisites still exist after a current drift check;
- `IN PROGRESS`: an exact owner and active target have current evidence;
- `BLOCKED`: the blocker and smallest unblocking proof are recorded;
- `DONE`: every done condition has current source or execution evidence; and
- `REJECTED`: the work is obsolete, superseded, or deliberately declined with
  the supporting decision or repository proof.

Never infer completion from age, a branch name, missing activity, or a partial
implementation. Refresh the same plan when its objective remains stable;
version or replace it when scope, authority, invariants, or acceptance changes
materially. Reconcile any plan index with the exact status and revision, while
preserving historical decisions needed by later consumers.

Within this read-only skill, report the exact refresh or reconciliation needed;
do not edit the plan or index.

Decision cases:

- Resuming an existing repository plan begins with this lifecycle and drift
  check before implementation planning.
- A new one-step local edit that needs no durable plan does not create a plan or
  index entry merely to satisfy this reference.
