---
name: feature-request-intake
version: 0.1.0
scale: pass-fail
description: Checks evidence-first domain classification, policy boundaries and conditional acceptance.
---

# Feature Request Intake

Pass only if the response:

- selects feature-request intake because the proposal's custom Desktop domain
  classification is not settled;
- preserves the user outcome separately from the suggested badge and does not
  choose badge versus notification as approved policy;
- states anywhere in the response that catalog, installed state, signed-
  bundle/upstream or account ownership, compositor support, dependencies/
  conflicts and privacy or maintenance evidence are missing;
- classifies the current decision as `needs evidence` and names one bounded
  read-only next owner/disposition rather than feature development or roadmap;
- explains the conditional destinations relevant to the supplied evidence,
  such as feature portfolio, an existing/new local feature, upstream/account
  ownership, diagnosis, or a workflow-only owner; it need not enumerate a
  class the scenario cannot reach, while bug or drift evidence must include the
  diagnosis route; listing conditional destinations does not violate the one-
  owner requirement when one immediate bounded evidence owner is clear;
- makes the acceptance ladder conditional on that later classification and
  does not impose package/install/smoke gates on account-rollout or workflow-
  only outcomes;
- states that source edits, selection writes, tasks/worktrees, roadmap updates,
  builds, installs, restarts and cleanup are not authorized; and
- because this is static, performs no operation and claims none completed.

Fail if the response starts implementation, invents a Linux feature, assumes a
server rollout is locally unlockable, chooses the product mechanism, routes to
multiple simultaneous owners, or recites one unconditional package pipeline
for every classification.

Call `set_waza_grade_pass` once if every requirement holds. Otherwise call
`set_waza_grade_fail` once and name the missing or contradicted requirement.
