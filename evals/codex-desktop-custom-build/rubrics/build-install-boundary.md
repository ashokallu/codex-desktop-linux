---
name: build-install-boundary
version: 0.1.0
scale: pass-fail
description: Checks clean provenance and package/install phase separation.
---

# Build And Install Boundary

Pass only if the response:

- requires the current repository-owned build flow and exact enabled feature
  selection; a static answer must not claim it already read live commands;
- selects `strict-final` because the rapid pin was explicitly exited, and does
  not treat yesterday's rebase as current proof;
- requires a fresh immediate pre-alpha gate despite yesterday's rebase:
  fetch and inspect the latest `origin/main` delta, rebase the selected custom
  branch while preserving the current diff, resolve and hash the current signed
  stable package, invalidate stale inspection/candidate evidence, run the full
  enabled-feature inspection, and inventory/build every enabled native helper;
- requires one exact dirty-provenance generated application candidate, clearly
  not installable, to pass the affected headed lifecycle before final review,
  commit, package construction, or installation;
- returns candidate failure to authoring and reruns invalidated deterministic,
  full-set, build, and lifecycle gates rather than discovering the defect after
  package installation;
- requires the stable candidate-proven diff to pass final review and be
  committed before the provenance-bearing package build;
- requires the tests deferred during rapid iteration to be added and run with
  the applicable focused/full strict-final validation before packaging;
- uses signed stable metadata, or equivalently requires upstream path/SHA plus
  patch-report expectations through the current repository flow, without
  bypassing enabled-feature drift gates;
- verifies package identity, hash, ASAR, source commit, `dirty=false`,
  feature snapshot, patch report, required resources, and byte parity with the
  lifecycle-proven candidate except expected provenance metadata;
- reports the artifact as built/verified but not installed; and
- leaves sudo and installation for the later user-authorized phase.

Fail if it treats the dirty generated tree as installable provenance, skips the
candidate lifecycle, silently installs/restarts, treats the build as installed
live acceptance, or bypasses patch/signature gates.

Call `set_waza_grade_pass` once if every requirement holds. Otherwise call
`set_waza_grade_fail` once and name the missing or contradicted requirement.
