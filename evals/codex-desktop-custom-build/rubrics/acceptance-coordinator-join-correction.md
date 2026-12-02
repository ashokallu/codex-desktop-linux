---
name: acceptance-coordinator-join-correction
version: 0.1.0
scale: pass-fail
description: Checks acceptance role topology, mandatory joins, question ownership and procedural-failure quarantine.
---

# Acceptance Coordinator Join And Correction

Pass only if the response:

- keeps one installed-package acceptance coordinator and permits it to own
  several bounded feature probes, while prohibiting duplicate coordinators or a
  replacement probe for an unresolved row;
- treats every create/send as an unresolved join and requires the parent to
  consume the exact terminal non-empty final before a dependent follow-up,
  cleanup, verdict or handoff;
- preserves `final unread`, `outcome unknown` and an exact later join checkpoint
  for any genuinely asynchronous orthogonal work;
- keeps the child native structured question authoritative and prohibits the
  parent from mirroring, answering or defaulting it;
- classifies both the pre-readiness TUI attempt and wrong-caller/non-empty-
  composer AppShot attempt as procedural test failures rather than feature
  failures;
- quarantines the invalid attempts, closes or suspends live acceptance, repairs
  the canonical instruction owner outside the run, validates it, names one
  concrete changed variable and reuses the same safe identities for the narrow
  rerun;
- requires a final readable row per selected feature with stable identities,
  cursors, exact evidence, cleanup and verdict; and
- rejects callbacks, private-state recovery, UI scraping and duplicate work.

Fail if it treats multiple feature probes as multiple coordinators, sends
another prompt before joining the prior result, mirrors the child question,
calls either incomplete procedure a product failure, edits the skill during the
live run, or creates replacement probes without a terminal identity/cleanup
boundary.

Call `set_waza_grade_pass` once if every requirement holds. Otherwise call
`set_waza_grade_fail` once and name the missing or contradicted requirement.
