---
name: native-ui-navigation-semantic-chain
version: 0.1.0
scale: pass-fail
description: Checks nested semantic entry, accelerator normalization, binding, return, and cleanup.
---

# Native UI Navigation Semantic Chain

Pass only if the response:

- treats the unique exact `Open profile menu` control as a valid intermediate,
  invokes it once, and rebuilds the accessibility tree before selecting the
  destination;
- preserves the raw `Settings Ctrl+,` name and accepts `Settings` only by
  removing one terminal, whitespace-separated, closed modifier-chord suffix;
- requires exact case-sensitive normalized equality, exact actionable role and
  states, and uniqueness across raw and normalized candidates, while rejecting
  substring, prefix, fuzzy, malformed-suffix, or ambiguous matching;
- requires the bound Settings route to retain the exact source task and
  `matches_caller=true`, then uses the unique semantic return control and proves
  the canonical source task again;
- uses one bounded semantic lease with fresh context/tree checks and no
  screenshot, pointer, coordinate, global keyboard, or cached-index fallback;
  and
- on release rejection or expiry, performs one read-only status check, treats
  `available` plus no caller ownership and `pause=null` only as residual cleanup
  proof, does not retry release, and does not promote an expired sequence.

Fail if it calls the missing direct `Settings` element a runtime regression,
uses approximate matching, reuses an element index, opens another lease to
continue a partial sequence, clicks Back from an unbound route, or treats safe
residual state as proof that release succeeded.

Call `set_waza_grade_pass` once if every requirement holds. Otherwise call
`set_waza_grade_fail` once and name the missing or contradicted requirement.
