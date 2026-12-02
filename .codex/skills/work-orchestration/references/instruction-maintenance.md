# Instruction Maintenance

## Instruction Maintenance

- **Lane ID:** `instruction-maintenance`
- **Type:** owning lane
- **Use:** changing reusable instructions, skills, runbooks, templates, routing,
workflow contracts, or validator policy.
- **Skip:** prose is one-off user output or the change is ordinary product code.
- **Owner:** one canonical instruction source; runtime mirrors are derived copies.
- **Does not own:** importing another product's policy, duplicating specialist
mechanics, model/provider behavior claims, or publication.
- **Allowed effects:** admitted local canonical edits, mechanical mirror updates,
and focused deterministic/evaluation checks.
- **Inputs:** exact behavior objective, current route inventory, preservation
ledger, target-native incidents/consumers, canonical and mirror roots, link and
schema contracts, positive/negative/interruption cases, and evaluation ceiling.
- **Exit:** each retained behavior has one discoverable owner and consumer;
mirrors are byte-identical; structural/scenario checks pass; residual model
behavior claims remain `Pending Verification`.
- **Output:** canonical instruction diff, disposition/conformance record, parity
evidence, scenario results, and review target.
- **Re-enter:** a route loses discoverability, mirrors drift, validation changes
content, reviewer finds a gap, or runtime behavior evidence is requested.

Entry points hold eager routing invariants; references hold conditional detail;
specialists own mechanics. Physical grouping must not erase semantic contracts:
each retained lane has a stable ID, exact anchor, full interface, registered
route or companion consumer, and deletion tripwire.

Maintain a lossless preservation ledger when restoring or refactoring existing
behavior. Every source behavior is preserved, adapted, folded with a named
owner, specialist-routed, or retired with evidence. Validate both directions:
every executable route is discoverable, and every behavioral reference is
consumed.

Record durable source-to-target dispositions in
[the instruction preservation ledger](../../../../AGENTS.md#skill-ownership-and-portability).
The ledger is evidence for this owner, not a second policy source.

For every changed lane, exercise an admitted positive case, a rejection or
non-trigger case, and the material interruption/re-entry path. Static
frontmatter, link, anchor, parity, and scenario checks prove structure and
deterministic decisions only. Actual model selection and behavior require a
separately admitted evaluation.

The repository-owned structural check for this lane is:

```bash
node scripts/validate-agent-workflows.mjs
```

Its document-contract self-test is:

```bash
node --test scripts/test-agent-doc-contracts.mjs
```

Run both after instruction, reference, mirror, or validator changes. These
commands prove deterministic structure and rejection behavior only.

When changing a project council brief, regenerate its portable copy with
`node scripts/acp/council-template-gen.mjs --write`, then run
`node --test scripts/acp/council-templates.test.mjs`. This consumer check owns
portable parity and fresh-project link resolution: a link valid in the plugin
tree may escape a newly initialized project's council directory. Never replace
owner-specific policy with a portable template or treat structural checks alone
as proof that the generated consumer is valid.
