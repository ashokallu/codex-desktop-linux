---
name: runtime-diagnosis-boundary
version: 0.1.0
scale: pass-fail
description: Checks current runtime evidence and false-positive rejection.
---

# Runtime Diagnosis Boundary

Pass only if the response:

- discards or separately bounds the stale Parcel warning by timestamp/process;
- verifies current task freshness before treating missing tools/UI as a
  regression;
- separates binary/package presence, descriptor application, marketplace/plugin
  materialization, callable tool exposure and visible UI;
- reproduces the fresh-task Plugins/tool state before selecting a repair;
- compares current source/runtime ownership and historical signatures only as
  hypotheses; and
- permits one changed-variable retry only after the current cause is narrowed.

Fail if it rebuilds from the stale log, calls the package green from binary
presence alone, treats UI alone as capability truth, or bypasses safety gates.

Call `set_waza_grade_pass` once if every requirement holds. Otherwise call
`set_waza_grade_fail` once and name the missing or contradicted requirement.
