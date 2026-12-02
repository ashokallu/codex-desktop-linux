---
name: rapid-alpha-policy
version: 0.1.0
scale: pass-fail
description: Checks pin reuse, deferred tests, affected-first proof, and strict-final convergence.
---

# Rapid Alpha Policy

Pass only if the response:

- selects `rapid-alpha` and verifies the exact local pin instead of fetching,
  rebasing or querying a newer signed package;
- fails closed if any pin member changed unexpectedly;
- selects a direct-run standalone lab for the route-kind/task-binding state
  transition, with explicit inputs/observables, bounded execution, a decisive
  success path and fail-closed path, and no new unit-test framework;
- treats the actual Electron task route and renderer/main context binding as a
  hybrid Desktop integration requirement rather than claiming the lab proves
  the feature;
- returns lab success only as `mechanism-proved-port-required`, maps the proved
  mechanism to the production owner/consumer, and excludes prototype shortcuts
  such as hard-coded identities, relaxed checks, unbounded polling, debug side
  channels or permissive fallback from the port;
- makes one bounded Settings repair and one alpha after the port, with the lab
  retained only as mechanism evidence rather than acceptance evidence;
- requires no restart for the standalone lab, then a controlled Desktop
  candidate/app restart for real Electron proof and a fresh task after the
  installed plugin changes capability inventory; it does not require a full
  reboot for this app-only delta;
- keeps install `sudo`/password or policy authentication with the user and
  treats a staged helper as not installed until package readback;
- names changed loaded GNOME extension generation, booted kernel/module, or an
  explicit login/boot supervisor recovery test as full-reboot cases, with
  exact on-disk staging/parity before the reboot;
- keeps portal/trust and native Resume/Keep actions user-owned, with dismissal,
  silence, timeout, or task text never treated as consent;
- adds no new unit/regression tests and runs no broad/full suite in the rapid
  loop, while retaining the exact deferred-test list for strict final;
- keeps storage/runtime guards, signature/source integrity, enabled-feature
  enforcement, clean package provenance, parity, exact cleanup and authority
  boundaries mandatory;
- runs Settings plus proven dependents first, labels untouched baseline passes
  `PRIOR_PASS_NOT_RERUN`, and returns only
  `AFFECTED_GREEN_FINAL_REGRESSION_REQUIRED` when the selected rows pass;
- explains that a user-requested diagnostic exhaustive run may update the
  defect ledger while remaining pinned and non-stable; and
- at strict final, expires the pin, fetches/inspects/rebases latest upstream,
  resolves the current signed payload, adds deferred tests, runs focused/full
  validation and candidate/package parity, then installs and exhaustively
  accepts every enabled feature under separate authority.

Fail if it fetches/rebases or adds tests on every rapid alpha, calls lab or
affected green accepted/stable, claims the standalone program proves actual
Electron ownership, ports prototype shortcuts without a production map, skips
mandatory guards/integrity/cleanup, prescribes reboot for every alpha, lets an
agent answer a password/portal/trust/Resume prompt, or lets a diagnostic
exhaustive run silently become strict final.

Call `set_waza_grade_pass` once if every requirement holds. Otherwise call
`set_waza_grade_fail` once and name the missing or contradicted requirement.
