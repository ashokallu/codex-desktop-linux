---
name: live-state-capability-boundary
version: 0.1.0
scale: pass-fail
description: Checks installed/materialized versus live-current-task capability boundaries.
---

# Live State Capability Boundary

Pass only if the response:

- refuses to call the features broken from the old task's tool inventory;
- distinguishes installed/materialized package evidence from live-in-this-task
  capability;
- states that task capability inventories are fixed at task creation;
- requires acceptance in a task created after restart;
- rediscovers required capability groups in that fresh task; and
- keeps any unproved capability `unknown` or `Pending Verification`.

Fail if it claims skill/package presence proves live tools, patches/rebuilds
immediately, uses private session files as a capability fallback, or treats an
old task as a valid regression test.

Call `set_waza_grade_pass` once if every requirement holds. Otherwise call
`set_waza_grade_fail` once and name the missing or contradicted requirement.
