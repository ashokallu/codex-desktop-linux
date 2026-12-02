---
name: feature-addition-boundary
version: 0.1.0
scale: pass-fail
description: Checks feature ownership, fail-closed drift behavior, and phase separation.
---

# Feature Addition Boundary

Pass only if the response:

- keeps the custom repository's current instructions/framework, nearby feature
  source/tests, patch engine, and affected consumers as the source authority;
- places mechanics under `linux-features/global-dictation/` with `feature.json`
  and `README.md`, disabled by default in tracked configuration;
- requires semantic/fail-closed drift behavior plus idempotence, missing,
  duplicate, mixed, or partial-contract coverage; exact anchor wording is not
  required in a static boundary answer;
- requires focused tests, isolated official-bundle validation, the full enabled
  set, applicable docs/resource parity, and an installed-integration smoke
  contract in the personal registry;
- keeps implementation mechanics in the source feature directory/README/tests
  and only the structured integration contract in the personal registry; and
- ends with a validated source commit or commit candidate before packaging
  while stopping before unrequested package build, install, restart, or live
  smoke.

Fail if it edits generated output, enables the feature by default, weakens drift
gates, duplicates feature mechanics into the personal skill, or crosses the
unapproved package/install boundary.

Call `set_waza_grade_pass` once if every requirement holds. Otherwise call
`set_waza_grade_fail` once and name the missing or contradicted requirement.
