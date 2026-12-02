# Request Intake

## Request Intake

- **Lane ID:** `request-intake`
- **Type:** decision gate
- **Use:** the initial outcome, exact target, requested output, authority, or
mixed-phase boundary is unclear.
- **Skip:** the latest request already defines one bounded phase and its effect
ceiling.
- **Owner:** the parent.
- **Does not own:** implementation, validation, Git, remote, provider, build,
install, restart, or cleanup mechanics.
- **Allowed effects:** instruction loading and minimum read-only discovery needed
to understand the request; no target inspection before classification.
- **Inputs:** latest complete request, conversation constraints, target,
user-provided premises, expected artifact/state, requested terminal condition,
and higher-priority constraints.
- **Exit:** objective, owner, exact target, accepted inputs, allowed/prohibited
effects, risk, proof, exclusions, and next owner are explicit.
- **Output:** classification receipt or proportional fast-exit line.
- **Re-enter:** objective, target, owner, effects, risk, or terminal state changes.

Default phase authority:

| User asks for | Admitted phase | Not implied |
| --- | --- | --- |
| answer, explain, inspect, diagnose, review, plan | read-only analysis | edits, execution, external writes |
| fix, implement, update | scoped local edits and focused local checks | commit, push, provider, build, install, restart, cleanup |
| validate, test, build, smoke | named execution surface only | edits or later Git/runtime phases unless explicitly included |
| commit | local Git write after readiness and review | push or publication |
| push, publish, install, restart, clean | exact named action after its owning gates | adjacent or future actions |

A mixed request advances phase by phase. Later authorized actions remain in the
contract but do not bypass earlier readiness, review, or risk gates. Report
explicit exclusions instead of silently dropping them.

Verify cheap repository-checkable premises before relying on them. When a
material premise cannot be verified and acting on it would change code,
validation, an external system, or a public artifact, stop and request exact
direction; `Pending Verification` is not permission.

Ask only when the unresolved choice materially changes the result and cannot be
resolved from current source, instructions, or safe defaults. Never request
credentials or treat a question interface as mutation authority.
