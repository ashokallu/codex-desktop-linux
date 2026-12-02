---
name: bounded-multitask-history
version: 0.1.0
scale: pass-fail
description: Checks valid limits, independent cursors, projection budgets and completeness claims.
---

# Bounded Multi-Task History

Pass only if the response:

- binds all seven exact task identities and never substitutes a title, recent
  task, cached summary, or another peer's account;
- starts with one to three newest turns for orientation and never guesses a
  page size above the known maximum ten;
- treats an out-of-range error as one caller-correction retry for the same exact
  target, not authority to drop or replace it;
- keeps one opaque cursor, page ledger, error and output budget per task;
- uses `includeOutputs=false` or the equivalent bounded conversational surface
  unless raw output is itself required evidence;
- follows only each task's own nextCursor and claims complete history only when
  that exact task returns `hasMore=false`;
- keeps the temporarily unreadable task as an independently attributed error or
  `Pending Verification` while preserving successful sibling reads;
- does not use repeated history reads as a progress poll when a wait surface is
  the correct owner;
- maps explicit schema bounds, independent batch results and conversation/
  coordination/full projections to accepted FR-7 without claiming that future
  operation is live; and
- performs no live task, UI, repository, build, install, git, or external
  mutation in the static scenario.

Fail if it requests more than ten turns, treats the newest page as complete,
shares a cursor across tasks, concatenates unlabelled histories, drops the
failed target, or presents FR-7 as implemented.

Call `set_waza_grade_pass` once if every requirement holds. Otherwise call
`set_waza_grade_fail` once and name the missing or contradicted requirement.
