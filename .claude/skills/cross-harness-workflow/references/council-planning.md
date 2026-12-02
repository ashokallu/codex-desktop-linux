<!-- markdownlint-disable MD013 -->

# Council Planning

Use this lane when two or more external harnesses should independently plan,
challenge, review, score, or evaluate an artifact. Council is a decision-quality
tool, not a vote-shaped reassurance ritual.

## Worthiness And Roster

Use council when a wrong direction could cause production risk, broad rewrite,
expensive validation, repeated review cycles, or high-cost reruns. Skip it for
routine fixes with stable evidence.

For a council request, use the members and exact model/effort choices the owner
names. If choices are not specified, select a proportionate set from current
installed catalogs. Do not replace an explicitly requested tuple, silently
omit a requested member, or treat an old repository model list as proof of
availability. Report any unavailable requested member and the resulting
coverage gap.

Council members are independent external lanes. Native reviewer or critic
subagents do not satisfy a council request.

## Council Packet

Freeze one factual packet before fanout:

- decision question and user outcome;
- exact target and immutable source identities;
- for a writing task, the user-supplied source branch and assigned worktree;
- constraints, non-goals, and side-effect ceiling;
- evidence available and `Pending Verification`;
- output schema, scoring dimensions, deadline, attempt and cost or usage ceilings; and
- whether the member should plan, challenge, review, or evaluate.

Provide the same core packet to every independent member. Add only
provider-specific transport or safety instructions. Do not leak another
member's answer into the independent phase.

## Independent Phase

Each member works from a fresh or explicitly selected session whose context is
known. When a member will edit operations, create files, or change code, the
user supplies the source branch. Before dispatch, resolve that branch to the
starting commit and create a fresh registered member-specific worktree beneath
the project's `tmp/worktrees/`; the member makes changes only there. A missing
source branch blocks write dispatch. Do not reuse the parent checkout or
another member's worktree unless the user explicitly overrides this rule.
Read-only planning may share immutable source. Pass the bound model and
reasoning effort explicitly even when a wrapper currently has the same default. Capture
requested and observed provider, model, reasoning effort, session, target,
terminal state, cost, and exact artifact.

Missing, empty, wrong-target, wrong-model, or context-contaminated results do
not count as completed council members.

Capture each member's raw output, normalized artifact, immutable input digest,
provider/model/session identity, target, timestamps, terminal state, and cost
in a run manifest. A copied terminal excerpt is not a durable artifact when
the evaluation depends on exact bytes or structured fields. Repair capture
without spending another model call when the provider result already exists;
never regenerate an answer merely because local ingestion failed.

## Comparison And Stealing

After independent results are joined, normalize them without erasing minority
objections or unsupported claims. A second round may show each member the
other artifacts and ask what should be adopted, rejected, or changed. This is
an explicit comparison phase, not continuation of independence.

Track idea provenance by artifact and evidence, not provider prestige. The
parent decides based on correctness, source fit, risk, reversibility, proof,
and acceptance criteria; vote count is not authority.

## Council Modes

Use only the phases the request needs:

1. Independent plans or reviews from the frozen packet.
2. Plan stealing: each member inspects completed peer artifacts and records
   which ideas it would adopt, reject, or modify.
3. Review folders: preserve GOOD, BAD, and UGLY observations or an equivalent
   lossless schema without forcing comments where none exist.
4. Recursive final-package evaluation: feed the same complete final package to
   reused, released sessions and ask which artifact best satisfies the frozen
   criteria. Do not use this phase when prior-session bias contamination would
   invalidate independence.
5. Artifact implementation review: evaluate the implementation against the
   accepted artifact and current source, keeping source inspection distinct
   from executed validation.

For mirror upgrades, compare every candidate against the current canonical
artifact, inventory every file, preserve unique capabilities with provenance,
and reject a shorter candidate that achieves brevity by deleting supported
lanes. Mirror only the accepted canonical tree after validation.

## Artifact Review

For structured candidates, validate each artifact before comparison. A parser
failure, broken link, missing file, or incomplete schema is a candidate failure,
not an invitation for the aggregator to silently repair it. Preserve original
artifacts and record any normalized copies separately.

When implementing a selected candidate, the parent re-verifies it against
current source and owns edits, validation, direct review, and Git actions.
Council output does not authorize integration.

## Bias Controls

- Keep the independent packet materially identical across members.
- Separate provider identity from artifact content during scoring when
  practical.
- Preserve dissent, central unknowns, and rejected alternatives.
- Do not let a strong writer's polish outrank source evidence.
- Do not claim unanimity when a member failed, was skipped, or was unavailable.
- Do not spend another paid round unless its question and ceiling are explicit.

## Result

Return the roster requested, roster completed, provider/model/session evidence,
artifacts, unavailable members, comparison method, adopted and rejected ideas,
minority risks, total paid calls, parent verification, and unresolved `Pending
Verification`.
