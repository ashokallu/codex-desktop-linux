---
name: code-authoring
description: Author focused codex-desktop Rust, shell, Node/Electron, Nix, tests, workflows, configuration, packaging inputs, instruction changes, and UI/UX design work — components, layouts, states, mocks, plates, visual direction — before validation and review.
---

# Code Authoring

Use this skill after `work-orchestration` routes a phase to implementation. It
owns construction quality for the assigned executor until the exact local target
is stable enough for validation and direct review. It does not own planning, critic assignment,
build-mode selection, package/install/restart acceptance, Git publication, or
the final reviewer verdict.

## Entry Contract

Returning from validation, review, Git or build preparation to repair source is
a new authoring revision. Publish its full classification receipt before editing;
a progress note does not substitute for that phase entry.

Before the first meaningful edit or deliverable:

1. Bind requested behavior, exact repository and files, non-goals, allowed side
   effects, accepted plan or constraints, central failure, next consumer, and
   focused proof.
2. Inspect status plus the closest authoritative definitions, callers,
   consumers, tests, configs, docs, generated owners, and current conventions.
   For a visible surface, also inventory every state it renders, every band
   within one screen of it, and each datum it can actually retain.
3. Select the smallest applicable references below. For non-trivial work,
   always load change intake, implementation, and impact/conventions/judgment.
   Any UI/UX or visual work additionally loads design authoring and the
   source UI preview lane: render and inspect the changed states with Playwright,
   then present the images for structured owner layout approval.
4. Name any missing runtime, build, installed, provider, or environment proof
   `Pending Verification`; do not convert source inspection into runtime proof.

## Reference Map

- [Change intake](references/change-intake.md)
- [Impact, conventions, and engineering judgment](references/impact-conventions-and-judgment.md)
- [Implementation](references/implementation.md)
- [Repository language boundaries](references/repository-language-boundaries.md)
- [Interfaces, configuration, and trust](references/interfaces-config-and-trust.md)
- [State, concurrency, and operations](references/state-concurrency-and-operations.md)
- [Design authoring and UX](../work-orchestration/references/design-authoring.md)
- [Playwright source UI preview and owner approval](../work-orchestration/references/ui-playwright-preview.md)
- [UI, accessibility, and performance](references/ui-accessibility-and-performance.md)
- [Debugging, tests, and resilience](references/debugging-tests-and-resilience.md)
- [Dependencies, CI, packaging, and release inputs](references/dependencies-ci-and-release.md)
- [Docs and operator truth](references/docs-and-operator-truth.md)
- [Preflight and self-audit](references/preflight-self-audit.md)
- [Validation and review handoff](references/validation-review-handoff.md)

## Authoring Shape

- Fix the smallest owning mechanism. Do not add speculative abstractions,
  dependencies, flags, compatibility layers, fallbacks, or authority.
- Make invalid states explicit and fail closed at path, identity, signature,
  archive, IPC, command, permission, and result-integrity boundaries.
- Treat generated files and build artifacts as outputs. Change their source or
  sanctioned generator and inspect the resulting diff.
- Preserve unrelated work. Avoid broad formatting and remove only artifacts
  created by the current change.
- For conditional behavior, map meaningful states, precedence, effects,
  errors, cleanup, observability, docs, and proof before editing.
- For instruction changes, keep one canonical owner, use progressive
  disclosure, preserve authority and failure boundaries, update all required
  runtime mirrors together, and route behavior evaluation through
  `skill-quality-evals`. Static checks do not prove future model behavior.

## Exit Contract

Run a focused inner-loop check that can fail for the changed behavior and that
the current build policy permits. Before handoff, map every changed file and
meaningful mechanism to the request, reconcile docs with runtime truth, inspect
the complete diff, and route the exact stable target to `reviewer` when selected
or explicitly required, with purpose and interaction coverage. Commits and
publication remain separate.

Sensitive evidence, ambiguous execution, and completion wording route to the
shared [privacy](../work-orchestration/references/privacy-and-secrets.md),
[recovery](../work-orchestration/references/bounded-execution-recovery.md), and
[completion](../work-orchestration/references/atomic-completion-claims.md)
contracts. Build, package, install, restart, cleanup, and live acceptance route
to `codex-desktop-custom-build` when that workflow is triggered.
