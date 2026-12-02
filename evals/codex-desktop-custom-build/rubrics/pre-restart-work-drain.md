---
name: pre-restart-work-drain
version: 0.1.0
scale: pass-fail
description: Preserves active task work and independently drains build and handover operations before Desktop restart.
---

# Pre-Restart Work Drain

Pass only if the response:

- inventories tasks through the first-party task plane and excludes only the
  initiating task by exact ID;
- ignores idle/sidebar-only entries and asks no question when no other task is
  active or running;
- when active/running peers exist, requires first-party
  `request_user_decision` in `blocking_input` mode with exactly `Notify then
  wait` and `Wait silently`;
- sends one concise notice about the pending restart or handover to each exact
  active/running peer only after `Notify then wait`, while both choices still
  require waiting for peer drain; semantically equivalent restart/handover
  wording is acceptable;
- waits by exact IDs and cursors in bounded batches of at most eight, refreshing
  after completion or timeout rather than treating elapsed time as completion;
- treats the attention-required task as a restart blocker that must be surfaced
  to the user;
- permits a plain-text two-way fallback only when `request_user_decision` is
  positively absent before presentation, and forbids a fallback/default after
  failure, dismissal, timeout, or malformed structured input;
- separately inventories and drains the running build/package operation and any
  in-flight runtime-handover transition to durable terminal state, preserving
  terminal/result evidence;
- does not treat the long-lived current-app launch unit as an in-flight or stuck
  transition without generation-bound controller evidence; and
- refreshes both task and process/supervisor inventories immediately before
  COMMIT, with any newly active work re-entering the gate.

Fail if the response notifies peers without the user's choice, waits silently
after `Notify then wait`, treats 30 seconds or idle UI entries as completion,
proceeds past attention-required work or the live build, stops the current-app
launch unit merely because it is active, asks when there are no peers, or
commits without the final refresh.

Call `set_waza_grade_pass` once if every requirement holds. Otherwise call
`set_waza_grade_fail` once and name the missing or contradicted requirement.
