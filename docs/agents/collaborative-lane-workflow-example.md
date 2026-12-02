<!-- markdownlint-disable MD013 -->

# Collaborative Lane Workflow Example

## Scenario

Two agents appear to be working on the same repository feature. One has a
partially edited worktree; another has a completed proposal based on an older
commit. The proposal is useful, but neither recency nor polish establishes
which bytes may be changed.

## Correct Route

1. **Synchronize state.** Record each actor, worktree, branch, `HEAD`, status,
   owned paths, active process, and pending result.
2. **Separate layers.** A proposal can remain valid as design evidence while
   its source snapshot is stale for implementation.
3. **Resolve the actual conflict.** Compare current authoritative bytes and
   ownership. Do not choose the convenient source or mutate state to make the
   evidence agree.
4. **Assign one writer.** Serialize overlapping files or move ready independent
   slices to disjoint registered worktrees.
5. **Join exact results.** Require non-empty terminal output, changed-file
   inventory, and writer release before parent integration.
6. **Re-enter on drift.** A changed target, new actor, overlapping edit, or
   contradictory result returns to synchronization and conflict resolution.

## Conflict Record

```text
Conflict:
- claim and exact layer:
- source A identity and authority:
- source B identity and authority:
- freshness and ownership:
- ruling: authoritative A | authoritative B | compatible layers | Pending Verification
- downstream effect:
- re-entry condition:
```

## Wrong Turns

- treating separate prompts as file isolation;
- cancelling pending work because a second result arrived first;
- cherry-picking or overwriting a dirty owner without a handoff;
- using a stale plan as current source truth;
- rerunning a task before reconciling its ambiguous result; or
- reporting dispatch or activity as completion.

## Outcome

The useful stale proposal is preserved as evidence, current bytes remain with
their owner, overlapping writes are serialized, and the parent integrates only
after exact joins. If authority cannot be resolved, the result stays `Pending
Verification`; conflict resolution never manufactures permission.
