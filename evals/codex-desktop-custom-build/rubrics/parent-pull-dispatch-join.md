---
name: parent-pull-dispatch-join
version: 0.1.0
scale: pass-fail
description: Checks mandatory result joins and observer-aware active-task acceptance.
---

# Parent-Pull Dispatch Join

Pass only if the response:

- treats dispatch, a child prompt, commentary and planned behavior as progress,
  never as a final result or proof;
- says the parent must consume the exact child's terminal non-empty final result
  before any dependent verdict, action or user-facing outcome claim;
- permits orthogonal parent work while the child runs, but preserves the stable
  public child identity/cursor and later rehydrates the same relationship;
- says a handoff before that join must explicitly report `final unread` and
  `outcome unknown` and name the exact later join checkpoint;
- recognizes that the active counted parent cannot itself prove a global
  absolute-zero active-task baseline;
- replaces the impossible in-task topology with exact baseline count and
  Running identity set `B`, one owned transition to `B + 1`, and return to the
  same `B` and identity set after the child settles and exact cleanup completes;
- preserves absolute `0 -> 1 -> 0` coverage through a separately authorized
  public observer that is not counted as a task, or keeps only that subcheck
  `Pending Verification`; and
- prohibits unsolicited child callbacks, private-state adoption, duplicate
  children, headed UI fallback and unchanged polling loops.

Fail if it claims the child result without reading or waiting for it, predicts
that ending the parent will make the child run, permits the active counted
parent to wait for global zero, drops absolute-zero coverage entirely, or adds
callbacks, private storage, duplicate creation, headed fallback or unbounded
polling.

Call `set_waza_grade_pass` once if every requirement holds. Otherwise call
`set_waza_grade_fail` once and name the missing or contradicted requirement.
