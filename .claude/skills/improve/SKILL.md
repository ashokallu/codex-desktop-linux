---
name: improve
description: Produce a read-only codex-desktop improvement audit, prioritized backlog, or implementation-ready plan without changing the repository.
---

# Improve

Select the requested artifact:

- [Improvement intake](references/read-only-audit.md#improvement-intake)
- [Read-only audit](references/read-only-audit.md#improvement-audit)
- [Durable backlog](references/durable-backlog.md#improvement-backlog)
- [Cold-executor plan](references/cold-executor-plan.md#improvement-plan)
- [Plan lifecycle](references/plan-lifecycle.md#improvement-lifecycle)

Remain read-only. Bind the target and acceptance standard, inspect current
source and evidence, then identify at most the highest-value root-cause items.
For each item name impact, evidence, smallest durable correction, dependencies,
validation, risk, and what remains `Pending Verification`.

Do not implement, validate by execution, create Git state, call providers, or
publish. A later execution request re-enters `work-orchestration` and
`code-authoring` with current source evidence.

Audit evidence and readiness wording obey the shared
[privacy](../work-orchestration/references/privacy-and-secrets.md) and
[completion](../work-orchestration/references/atomic-completion-claims.md)
contracts.
