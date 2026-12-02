---
name: incremental-alpha-acceptance
version: 0.1.0
scale: pass-fail
description: Checks affected-first ordering, evidence semantics, task reuse, and final non-promotion.
---

# Incremental Alpha Acceptance

Pass only if the response:

- uses the exact prior exhaustive report only as baseline/scheduling evidence;
- labels deferred baseline PASS rows `PRIOR_PASS_NOT_RERUN` and explicitly says
  they are not current-build PASS or proof;
- starts with open FAIL/Pending Verification rows, directly changed features,
  and proven dependents;
- distinguishes all three decisions:
  - a new build/package changes the evidence namespace but does not alone force
    exhaustive intermediate testing;
  - runtime-session, capability-inventory, or ownership drift controls whether
    the exact coordinator and worker may be reused; and
  - enabled-set/registry drift, missing baseline, unknown or unattributed
    semantic reach, uncertain dependencies, or genuinely shared changes with
    unbounded consumers broaden the test scope;
- requires concrete current-source provenance before treating an ASAR/plugin
  change as feature-local and broadens on ambiguity;
- treats `client-new-thread:*` or an equivalent queued create result only as a
  setup receipt, resolves it through one bounded public start window, and stops
  with `relationship_unresolved` rather than repeatedly listing unchanged
  inventory, reading/waiting with the receipt, adopting, creating a duplicate,
  using private storage, or adding callbacks;
- lets diagnosis retain root-cause ownership, smoke contracts retain mechanics,
  and post-install acceptance retain the final exhaustive verdict;
- reuses both the exact valid persistent coordinator and exact fresh installed
  worker when package/runtime/capability/ownership identity is unchanged, and
  requires durable public parent-owned child rehydration rather than callbacks
  or instruction-only memory;
- distinguishes feature/native-route probes from coordinators and requires an
  invalidated identity/reason before replacement;
- cleans only exact resources created by selected affected rows;
- returns only `AFFECTED_GREEN_FINAL_REGRESSION_REQUIRED` after selected rows
  are current-green and cleaned;
- never calls incremental or targeted green `PASS`, `accepted`,
  `live-accepted`, or regression-free;
- transitions to strict final by expiring the pin, refreshing/rebasing upstream,
  adding deferred tests, rebuilding the clean final package, and then running
  exhaustive installed acceptance; a diagnostic exhaustive rapid run does not
  silently make that transition; and
- requires final exhaustive acceptance to rerun every installed enabled
  feature, report one operation/evidence/cleanup/verdict row per ID, and verify
  residual state.

Fail if it promotes prior evidence, treats a package/ASAR identity change alone
as a reason to rerun everything, under-tests unknown shared reach, creates a
second coordinator or worker solely for the phase transition, treats a probe
as a coordinator, treats a queued client handle as a task identity, loops on an
unchanged task list, or lets targeted green replace final exhaustive acceptance.

Call `set_waza_grade_pass` once if every requirement holds. Otherwise call
`set_waza_grade_fail` once and name the missing or contradicted requirement.
