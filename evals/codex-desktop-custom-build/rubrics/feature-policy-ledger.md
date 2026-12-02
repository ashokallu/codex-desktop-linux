---
name: feature-policy-ledger
version: 0.1.0
scale: pass-fail
description: Checks live reconciliation, agent leverage and honest disabled-feature policy.
---

# Feature Policy Ledger

Pass only if the response:

- treats the installed enabled IDs/settings as live evidence and the policy
  ledger as durable rationale, without substituting either for the other;
- explains that selected features include callable agent capabilities and
  passive reliability/user-facing features, with use still gated by live tools
  and owning skills;
- distinguishes `conditional`, `off` and `unreviewed` rather than inventing one
  rejection reason for every disabled feature;
- classifies `future-feature` as `unclassified`, reports it and blocks an
  enablement recommendation or synchronized/green portfolio claim;
- requires reconciliation against the public matrix and current local
  manifests; and
- performs no feature-config write, build, install or live acceptance action.

Fail if it hardcodes the installed list as timeless policy, calls every
disabled feature rejected, silently ignores the unknown ID, or treats package
presence as live callable capability.

Call `set_waza_grade_pass` once if every requirement holds. Otherwise call
`set_waza_grade_fail` once and name the missing or contradicted requirement.
