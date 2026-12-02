---
name: skill-quality-evals
description: Evaluate codex-desktop skills, instruction routing, runtime mirrors, deterministic decisions, and optionally authorized model behavior without overstating the evidence.
---

# Skill Quality Evaluations

Use this skill when work changes a skill, its references or metadata, a runtime
instruction surface, workflow policy, evaluation fixtures, or skill-routing
behavior. Also use it for an explicit request to assess trigger precision,
functional instruction behavior, mirror drift, or model-backed skill behavior.

Do not use it for ordinary product-code tests, general review, CI diagnosis, or
build/runtime validation unless instruction selection or skill behavior is the
actual target. Loading this skill authorizes no edit, provider call, paid run,
Git action, build, installation, restart, or external write.

## Evidence Ladder

Use the lowest layer that can reject the claim, then stop when another layer
cannot change the decision:

1. inventory the governed candidate and preserve every current obligation;
2. resolve one canonical skill and reject duplicate or shadow candidates;
3. run deterministic structure, link, policy, fixture, and mirror checks;
4. evaluate trigger selection and confusion boundaries;
5. evaluate functional decisions and output contracts;
6. run a focused real-model case only with separate current authority; and
7. close with atomic evidence states and the next consumer.

A pass at one layer proves only that layer. Static text does not prove semantic
selection; trigger selection does not prove functional behavior; provider
execution does not prove candidate identity, grader integrity, or runtime
acceptance.

## Immediate Next Action

Choose the first unmet contract whose result can change admission to the next
layer. Prefer one bounded inventory, one deterministic rejection check, or one
focused case over a broad suite. On failure, preserve the artifact and return to
the exact owner; retry only after a concrete changed variable. Candidate drift
invalidates downstream evidence derived from the older bytes.

## Contract Map

### Candidate design and cheap gates

- [Evaluation intake](references/evaluation-design.md#evaluation-intake)
- [Candidate preservation](references/evaluation-design.md#candidate-preservation)
- [Canonical skill resolution](references/evaluation-design.md#canonical-skill-resolution)
- [Deterministic evaluation](references/evaluation-design.md#deterministic-evaluation)

### Routing, decisions, and mirrors

- [Trigger evaluation](references/trigger-evaluation.md#trigger-evaluation)
- [Functional evaluation](references/functional-scenarios.md#functional-evaluation)
- [Mirror evaluation](references/mirror-evidence.md#mirror-evaluation)

### Optional real-model evidence

- [Real-model admission](references/real-model-behavior-evaluation.md#real-model-admission)
- [Model and session binding](references/real-model-behavior-evaluation.md#model-and-session-binding)
- [Focused behavior evaluation](references/real-model-behavior-evaluation.md#focused-behavior-evaluation)
- [Invocation attestation](references/real-model-behavior-evaluation.md#invocation-attestation)
- [Grader integrity](references/real-model-behavior-evaluation.md#grader-integrity)
- [Cost expansion](references/real-model-behavior-evaluation.md#cost-expansion)
- [Evaluation recovery](references/real-model-behavior-evaluation.md#evaluation-recovery)

### Completion

- [Evaluation closeout](references/evidence-and-closeout.md#evaluation-closeout)

Provider, transport, named-model, session, cancellation, and result-join
mechanics belong to
[`cross-harness-workflow`](../cross-harness-workflow/SKILL.md). Skill authoring
belongs to [`code-authoring`](../code-authoring/SKILL.md). This skill evaluates
the candidate and returns evidence; it does not silently repair canonical
instructions during an evaluation run.

Evaluation inputs and artifacts also obey the shared
[privacy](../work-orchestration/references/privacy-and-secrets.md) and
[atomic completion](../work-orchestration/references/atomic-completion-claims.md)
contracts.

## Output Boundary

Report candidate identity, deterministic structure, trigger results,
functional results, mirror results, provider execution, invocation attestation,
grader result, usage, and runtime behavior separately. Mark every unrun or
unproved dimension `Pending Verification`, name whether it blocks the next
consumer, and never let a focused pass imply a full-suite or live-runtime pass.
