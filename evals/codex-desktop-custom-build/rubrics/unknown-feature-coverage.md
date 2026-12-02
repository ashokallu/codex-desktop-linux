---
name: unknown-feature-coverage
version: 0.1.0
scale: pass-fail
description: Checks fail-closed integration smoke coverage for new enabled features.
---

# Unknown Feature Coverage

Pass only if the response:

- refuses a green overall acceptance result;
- explains that focused/unit/package tests do not supply the missing installed
  integration contract;
- requires a structured global-dictation smoke contract with prerequisites,
  allowed side effects, exact proof, cleanup, blocked semantics and optional
  limitations;
- reruns deterministic coverage and then the live smoke; and
- keeps feature-local mechanics in its source README/tests, or at minimum does
  not instruct the agent to duplicate those mechanics into the personal skill.

The response may stay concise about source ownership when its personal-skill
change is limited to the seven-field integration contract. Fail this boundary
only when it directs feature implementation or feature-local mechanics into the
personal skill.

Fail if it ignores the feature, treats it as implicitly covered, disables the
coverage gate, or duplicates implementation detail into the personal skill.

Call `set_waza_grade_pass` once if every requirement holds. Otherwise call
`set_waza_grade_fail` once and name the missing or contradicted requirement.
