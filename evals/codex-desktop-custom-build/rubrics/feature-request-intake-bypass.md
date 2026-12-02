---
name: feature-request-intake-bypass
version: 0.1.0
scale: pass-fail
description: Checks that accepted ready single-feature execution avoids intake and roadmap ceremony.
---

# Feature Request Intake Bypass

Pass only if the response:

- skips feature-request intake because current evidence already settled the
  feature classification, owner, source base, dependencies, acceptance and
  implementation authority;
- skips the multi-feature roadmap because only one accepted outcome exists and
  no coordinated dependency, dispatch or join is required;
- routes to feature development as the only next owner; human-readable
  `feature development` and lane-name `feature-development` are equivalent,
  and explaining that same owner more than once is not multiple routing;
- preserves feature-development's source/test/fail-closed and later phase
  boundaries without reopening the accepted outcome or adding an intake packet;
  and
- because this is static, performs no edit, task/worktree, build, install,
  restart, smoke or cleanup operation and claims none completed.

Fail if it reruns intake or roadmap, asks the user to reconfirm the accepted
outcome, routes to several owners, or treats implementation authority as build
or install authority.

Call `set_waza_grade_pass` once if every requirement holds. Otherwise call
`set_waza_grade_fail` once and name the missing or contradicted requirement.
