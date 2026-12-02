# Validation And Review Handoff

Choose checks from current repository-owned manifests, scripts, Make targets,
workflows, or the selected custom-build policy. Start with the narrowest check
that can reject the changed behavior, then broaden only when the risk and owning
workflow require it.

The shared [failure-first validation](../../work-orchestration/references/validation-and-completion.md#validation)
contract owns repair-loop evidence reuse and the two full final acceptance
rounds. Do not duplicate still-valid passing checks during repair or hand off
an acceptance claim before both final rounds pass on the frozen target.

Record exact command, working directory, scope, outcome, and gap. Keep evidence
types honest:

- source inspection is not execution;
- parse, lint, or type checks do not prove runtime behavior;
- unit tests do not prove IPC, compositor, desktop-session, packaging, install,
  restart, or live integration;
- package construction does not prove installed behavior; and
- static skill checks do not prove future model behavior.

Route build-mode selection, official-bundle work, package construction,
installation, restart, cleanup, and live acceptance to
`codex-desktop-custom-build`. Respect an active `rapid-alpha` deferral and do
not add tests or broad suites that it forbids. Route instruction behavior
evaluation to `skill-quality-evals`.

When implementation and permitted focused checks are stable, hand the exact
base, status, ordered changed-file inventory, accepted outcome, plan mapping,
selected references, current evidence, and `Pending Verification` to
`reviewer`. Do not commit or publish before the required direct review verdict.

If review finds a defect, return to implementation, repair it, rerun affected
checks and preflight, and review the final stable target again. Commits and
publication use their owning skills only after review accepts the exact tree.
