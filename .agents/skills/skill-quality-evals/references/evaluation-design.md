# Evaluation Design

## Evaluation Intake

- **Contract ID:** `evaluation-intake`
- **Type:** gate
- **Use:** A skill, instruction, policy, fixture, mirror, or routing behavior is
  being changed or evaluated.
- **Inputs:** Requested claim, exact repository, current status, candidate
  surfaces, allowed effects, proof boundary, and next consumer.
- **Owner:** `skill-quality-evals`
- **Does not own:** Product validation, review verdicts, Git, provider mechanics,
  or instruction edits.
- **Effect:** `inventory-evaluation-target`
- **Exit:** `evaluation-intake-record`
- **Re-entry:** Re-enter `evaluation-intake` when target, claim, authority,
  candidate bytes, or next consumer changes.
- **Output:** A bounded candidate inventory and ordered evidence plan.
- **Tripwire:** A filename or user-requested command is not a complete
  evaluation target.

Inventory the canonical skill entrypoint, linked references, scripts, fixtures,
metadata, runtime instruction surfaces, policy consumers, validation commands,
and existing evidence that can affect the claim. Include both tracked changes
and relevant new files. Map each planned evidence layer to its claim, allowed
effect, failure owner, exit proof, and next consumer.

Do not broaden from instruction behavior into product tests, builds, provider
calls, or publication merely because those surfaces exist. Record unavailable
proof instead of inventing a command or treating the requested activity as the
outcome.

## Candidate Preservation

- **Contract ID:** `candidate-preservation`
- **Type:** gate
- **Use:** Existing skill or instruction content may be replaced, consolidated,
  renamed, split, mirrored, or generated.
- **Inputs:** Current and proposed complete file inventories, triggers,
  references, callers, consumers, fixtures, and evidence dependencies.
- **Owner:** `skill-quality-evals`
- **Does not own:** The authoring decision or acceptance of changed behavior.
- **Effect:** `map-candidate-obligations`
- **Exit:** `preservation-disposition`
- **Re-entry:** Re-enter `candidate-preservation` when either inventory or a
  consumer changes.
- **Output:** Every current-only and proposed-only obligation marked preserve,
  adapt, rehome, intentionally diverge, or retire with evidence.
- **Tripwire:** Copying a candidate blindly can erase behavior that no surviving
  file or test names.

Build the disposition from independent inventories rather than deriving both
the expected and actual set from the candidate. Cover trigger language,
non-triggers, precedence, linked-reference contracts, portable/runtime-specific
details, metadata, scripts, fixtures, graders, callers, docs, and generated
ownership. A retirement needs the obsolete consumer or replacement owner; a
renamed route needs both producer and consumer updates.

Keep run-specific source paths, historical audit notes, and another
repository's taxonomy outside durable target instructions. Preserve the
behavioral obligation in target-native language or exclude it explicitly.

## Canonical Skill Resolution

- **Contract ID:** `canonical-skill-resolution`
- **Type:** gate
- **Use:** A candidate may have mirrors, aliases, renamed directories, ignored
  copies, installed copies, or another same-name `SKILL.md`.
- **Inputs:** Complete discovery roots, skill name, intended canonical path,
  runtime mapping, and candidate digest.
- **Owner:** `skill-quality-evals`
- **Does not own:** Provider invocation or mirror synchronization.
- **Effect:** `resolve-canonical-skill`
- **Exit:** `canonical-skill-record`
- **Re-entry:** Re-enter `canonical-skill-resolution` after any path, name,
  mirror, overlay, or candidate-content change.
- **Output:** One canonical path and digest, all aliases/mirrors, and every
  duplicate or shadow disposition.
- **Tripwire:** A same-name ignored or installed skill can make a passing run
  evaluate the wrong bytes.

Resolve the candidate before expensive or semantic work. Search every path the
selected evaluator can discover, not only tracked files. Reject ambiguous
same-name entrypoints, stale overlays, missing linked references, and runtime
aliases without an explicit mapping. A configured target path is intent, not
proof that the evaluator loaded it.

## Deterministic Evaluation

- **Contract ID:** `deterministic-evaluation`
- **Type:** lane
- **Use:** The candidate identity is stable and machine-checkable structure or
  decisions can reject it before semantic evaluation.
- **Inputs:** Canonical candidate, preservation disposition, repository-owned
  validators, fixtures, policy cases, links, schemas, and mirror expectations.
- **Owner:** `skill-quality-evals`
- **Does not own:** Model behavior, live runtime acceptance, or unrelated broad
  validation.
- **Effect:** `run-deterministic-evaluation`
- **Exit:** `deterministic-evidence`
- **Re-entry:** Re-enter `deterministic-evaluation` after candidate, fixture,
  policy, schema, or validator changes.
- **Output:** Commands, scopes, non-zero case counts, results, and exact gaps by
  deterministic claim.
- **Tripwire:** Green syntax or self-derived inventory can remain green while a
  contract and its only check disappear together.

Prefer independent required inventories, bidirectional link/registry checks,
consumer reachability, positive and negative decisions, schema parsing, mirror
digests, frontmatter validation, Markdown hygiene, and diff checks. A check must
exercise at least one relevant case and be able to fail for the changed
behavior. Deterministic failure returns to the owning authoring or fixture
surface; do not spend model tokens to rediscover it.

For this repository's agent-document and mirrored-workflow contracts, run:

```bash
node scripts/validate-agent-workflows.mjs
node --test scripts/test-agent-doc-contracts.mjs
```

The second command proves representative missing-document, missing-consumer,
and forbidden-provenance cases fail without mutating the working tree.
