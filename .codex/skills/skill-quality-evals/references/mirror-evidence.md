# Mirror And Evidence

## Mirror Evaluation

- **Contract ID:** `mirror-evaluation`
- **Type:** lane
- **Use:** A canonical skill has runtime mirrors, generated copies, aliases, or
  an explicitly divergent runtime representation.
- **Inputs:** Independent canonical file inventory, runtime roots, complete
  relative paths, byte digests, link graph, contract IDs, and divergence records.
- **Owner:** `skill-quality-evals`
- **Does not own:** Deciding new runtime behavior or hiding an unsupported
  runtime behind a copy.
- **Effect:** `evaluate-runtime-mirrors`
- **Exit:** `mirror-evidence`
- **Re-entry:** Re-enter `mirror-evaluation` after any canonical or mirror byte,
  inventory, link, metadata, generator, or divergence change.
- **Output:** Per-runtime inventory, digest, reachability, and divergence result.
- **Tripwire:** Entrypoint parity can preserve one defect while references,
  scripts, metadata, or consumers drift unseen.

Treat `.codex/skills` as canonical in this repository. Compare the complete
relative file inventory and bytes for every mirrored skill, including
references, scripts, fixtures, and metadata. Revalidate after the final
canonical edit and after the mechanical copy; a pre-copy pass proves nothing
about the installed mirror.

Validate frontmatter, relative links and anchors, contract registration,
consumer reachability, stale names, duplicate first-class owners, forbidden
repository coupling, and semantic tripwires. Derive the required inventory
independently from the current candidate so deletion of a file and its registry
row cannot erase the expectation.

When runtime differences are real, record the canonical behavior, exact
divergent files and fields, runtime reason, owner, separate validation path, and
retirement condition. Byte equality is not required for an approved divergence,
but semantic equivalence and discoverability still need evidence. Do not claim
the canonical runtime's evaluation covers a divergent mirror.

Search evaluator-visible ignored, installed, cached, and temporary roots for
same-name skills. Mirror equality does not prove the canonical candidate was
selected; invocation attestation remains a separate real-model result.
