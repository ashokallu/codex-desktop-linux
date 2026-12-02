# Cross-Harness Prompt Templates

Use these shapes when a handoff needs a stable contract. Fill only relevant
fields and keep secrets, private history, unrelated source, and parent
conclusions out of the packet.

## Direct Task

```text
Objective:
Exact target and source identity:
Provider, model, role, and session:
Allowed context and privacy class:
Allowed and forbidden effects:
Owned paths or read-only scope:
Deadline, attempt, and cost or usage ceiling:
Required artifact and terminal states:
Evidence the parent must independently verify:
```

## Independent Council Member

```text
Decision question:
User outcome and acceptance criteria:
Immutable evidence packet:
Constraints and non-goals:
Assigned provider, model, reasoning effort, and session:
For writes, user-supplied source branch and fresh `tmp/worktrees/` path:
Analyze independently; do not infer other members' answers.
Return: recommendation, strongest evidence, failure scenarios, rejected
alternatives, confidence, and Pending Verification.
```

## Comparison Round

```text
Compare the attached completed candidate artifacts.
For each: adopt, reject, or revise with source-backed reasons.
Name ideas worth stealing, minority objections that remain material, and the
smallest combined result.
```

## Muse Guardrail

```text
Use the exact requested Muse model and session. Work only within the admitted
role and target. Do not browse ambient history, credentials, or unrelated
files. Do not commit, publish, install, restart, or mutate external systems.
Return requested and observed identities, non-empty output, tool or file
activity, usage, terminal state, and unresolved Pending Verification.
```
