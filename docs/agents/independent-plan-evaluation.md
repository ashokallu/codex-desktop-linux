# Independent Plan Evaluation

Use this contract when the owner explicitly asks agents in direct sessions to
judge or compare architecture or implementation plans. Each judge owns a
read-only named-file review, including the reviewer skill's bootstrap, analysis,
and closeout. A plan review is about the proposed design and its evidence; it
does not require an unrelated code diff. This is not an instruction to start
sessions, select a provider, configure a council, or incur cost.

## Prepare A Round

1. Fix the requirements, constraints, source baseline, applicable instructions,
   candidate plans, and rubric version before asking any judge. Give every judge
   the same inputs. Identify the source by exact commit and, if relevant, a
   separately identified dirty or non-Git snapshot. Record each plan's path and
   SHA-256 and a SHA-256 for the frozen input manifest. The manifest identifies
   the source, requirements and other shared inputs by path and digest, this
   contract and version, candidate IDs and hashes, and the required judges. Do
   not put the manifest's own hash inside the bytes being hashed.
2. Select the exact number requested by the owner. For three candidates and
   three judges, require nine candidate reviews and three comparative dossiers.
   Each judge reviews every candidate independently; judges may run in sequence
   or in parallel when that is separately authorized. A missing or incomplete
   judge is a partial round, not a smaller completed round.
3. Use fresh, separate judge lineages with no authoring or material coauthoring
   context for any candidate and no access to another judge's work before their
   independent pass is complete. The same model in unrelated fresh sessions is
   allowed, but does not establish statistically independent model behavior.
   Record how lineage and isolation were checked without exposing private session
   identifiers. Unknown independence is `Pending Verification`; exposure or
   shared authorship is a compromised review. Do not silently replace or count it.
4. Use plan aliases such as A, B and C and judge aliases such as J1, J2 and J3
   where practical. Do not alter plan bytes to hide attribution: if authors or
   model names are visible in the inputs, disclose that the round is not fully
   blind and consider the possible bias.
5. Give each judge the prompt below and only the inputs needed for the review.
   Allow the requested report artifact or final response, but no changes to the
   plans, source, other reports, admissions, or external state. Do not infer a
   write admission or provider authority from the task. Recheck input identities
   before accepting a result; drift requires a new common baseline and affected
   reviews. Preserve original reports, dissent, and partial results.

When coordinating explicitly delegated review of another author's work, the
parent follows the repository's sealed-review rule: route the artifacts and
their metadata without reading their contents unless the owner expressly asks
the parent to inspect them. Read the complete judge packets; route any needed
content verification to an authorized reviewer. Metadata checks alone do not
validate a finding.

The frozen manifest can be a plain-text document with entries like these; use
the real paths and hashes for the round, and keep the bytes unchanged after
hashing it. Record author and judge lineages separately using consistent opaque
labels when the sessions are identified.

```text
Rubric: plan-evaluation-v1
Contract: <path>  SHA-256: <digest>
Source: <exact revision; add snapshot identity if the reviewed source is dirty>
Requirements and shared inputs: <each path and SHA-256>
Candidate A: <path>  SHA-256: <digest>
Candidate B: <path>  SHA-256: <digest>
Candidate C: <path>  SHA-256: <digest>
Required judges: J1, J2, J3
```

## Judge's Evidence And Finding Contract

Read each entire plan and the common requirements. Trace significant claims to
the identified repository source, tests, and other available evidence, rather
than treating the author or a prior review as authority. Inspect enough callers,
consumers, state transitions, and failure paths to substantiate a material
finding. Separate what the plan says, what source shows, what was tested, and
what remains an inference. Record inaccessible or missing evidence as `Pending
Verification` with the consequence and the smallest proof needed.

For each finding provide severity, a confidence level, exact plan and relevant
source location, violated requirement or invariant, trigger, practical
consequence, evidence, and the smallest useful correction. Classify its impact
as an ordinary live path, security, material performance, or edge-only; more
than one may apply. Rare security or material-performance consequences are not
edge-only merely because they are rare. Report reachable edge-only cases and the
owner's documented acceptance of them as non-blocking, without reducing their
severity or calling them fixed. Report distinct root causes; do not invent a
finding to meet a quota.

Calibrate confidence in findings conservatively: treat an initial high estimate
as medium, medium as low, and low as low. A low-confidence hypothesis remains
`Pending Verification`, not an established finding. This calibration applies to
judgment, not to directly checked literal facts or to the numerical rubric
score. A score never substitutes for the cited evidence.

Check source, deterministic tests, package, installation, qualification, and
live behavior as separate evidence layers. A convincing architecture or source
review proves none of the later layers. Evaluate external research quality when
the task requires external research or a plan relies on it; do not require a web
search simply to assign a score.

## Rubric: plan-evaluation-v1

These prompts are starting points, not an exhaustive checklist. Follow the
evidence to additional risks or strengths, including ones not named below.
Score each dimension from 1 to 10 with a concise rationale and evidence. Treat
relevance consistently across candidates: optional subtopics can be marked not
applicable for the round, but a required dimension cannot be silently omitted.

| ID | Dimension | Weight | Examples of what to investigate |
| --- | --- | ---: | --- |
| coverage | Correctness and requirement coverage | 15 | Does the plan cover the requested capabilities, constraints, normal flows, failures and their interactions? Does it solve the actual problem without silently deferring required work? |
| evidence | Repository grounding, evidence and factual discipline | 15 | Are important claims traceable to the exact source and baseline? Are observation, inference and unknowns separated, and are unsupported claims challenged rather than repeated? |
| security | Security, authority and trust boundaries | 15 | Who can do what, using which authority? Are untrusted inputs, identity, permissions, revocation, privacy and fail-closed behavior addressed where relevant? |
| lifecycle | Concurrency, lifecycle and state safety | 10 | What happens on races, retry, interruption, process death, restart, stale identity or partial failure? Are ownership, durable transitions and recovery explicit? |
| implementation | Workhorse-ready implementation guidance | 15 | Can an implementer locate affected components, contracts and call paths, follow ordered slices, and know acceptance conditions without guessing? Are dependencies and handoffs concrete without inventing APIs? |
| verification | Verification and failure-case coverage | 10 | Would the proposed checks detect the specified regressions and wrong-green cases? Are negative cases, test scope, evidence and source versus installed proof distinguished? |
| delivery | Delivery and migration compatibility | 5 | Does the sequence preserve existing users and compatibility where required? Are migration, rollback, packaging and separately authorized release steps accounted for when applicable? |
| simplicity | Simplicity and maintainability | 5 | Does each abstraction earn its place? Are there fewer conflicting authorities, clear ownership, and a reasonable path to operate and change the design? |
| decisions | Decision quality, risks and uncertainty | 5 | Are alternatives, tradeoffs, priorities, open decisions and residual risks explicit? Are confidence and any decision or backtest claims supported by evidence when relevant? |
| clarity | Clarity and usability | 5 | Can the next owner find decisions, rationale, scope, steps and outstanding questions quickly? Is the plan readable and useful without hiding critical detail? |

The dimensions cover writing clarity; grounding; traceability; factual accuracy
and non-hallucination; constraints; operational usefulness; architecture;
security; decision confidence; risks; prioritization; simplicity; verification;
actionability; and bias control. External source capability is assessed in the
evidence dimension only when relevant. Bias control is also an independent
integrity gate below, not something a high score can purchase.

Use these anchors as guidance, not mechanically: 1–2 fundamentally deficient;
3–4 major gaps; 5–6 partial; 7–8 workable with bounded gaps; 9–10 exceptional
and supported. A verified omission can justify a low score. If a required
dimension cannot be assessed, use `null` and explain the missing evidence; do
not turn the unknown into zero. The score for a complete review is
`sum(weight × rating / 10)` out of 100. For example, 8 on a 15-point dimension
contributes 12 points. Do not rescale around a missing required dimension.

## Gates And Comparison

Independence, frozen input identity, evidence traceability, constraint
adherence, and complete required coverage are integrity gates, separate from the
scores. A gate that cannot be established is held, not assumed passed; a proven
violation requires correction. A judge's attestation is evidence to investigate,
not by itself proof of independence. Consensus is not proof that a finding or
an architecture claim is true.

For each plan, use one judgment about the **plan**:

- `REVISE`: a substantiated blocking defect or unmet required constraint needs
  correction, regardless of the numerical score.
- `HOLD`: a load-bearing fact, necessary source or coverage, or an integrity
  gate is unverified; name the resolving evidence. A plan can have both a
  confirmed defect and an unknown: retain both and use `REVISE`.
- `READY`: the plan is sufficiently grounded and actionable for the next
  implementation decision, with no blocking defect or load-bearing unknown;
  report any accepted edge-only risks. This does not mean code, qualification,
  package, installation, or build readiness has been proved.

Only after independent reports are complete may the coordinator compare them.
Show each judge's complete score and reasons, each plan's mean and score range,
confirmed blockers, unverified claims, disagreements, and the best transferable
ideas even from lower-ranked plans. Rank comparable plans by their means and
label ties explicitly, but
keep `REVISE` and `HOLD` visible: a high average cannot override a defect, and
all candidates may need revision. Do not declare a winner when the evidence or
required judge coverage does not support one. A partial round can report the
available reviews and a provisional comparison without inventing an aggregate.
Do not convert plan scores into persistent model ratings.

For arithmetic, an optional local helper accepts the structured index described
below. It validates supplied identities, score ranges, coverage and obvious
contradictions; it does not read the plans or reports, prove the authenticity of
hashes or lineages, verify judgments, or authorize a decision. Independently
check the bytes and evidence before relying on its output.

## Reusable Judge Prompt

```text
Independently evaluate all the plans in the supplied frozen manifest against
the same requirements, source baseline and rubric. Read AGENTS.md, repo.md,
the active runtime's reviewer skill, and the repository's
docs/agents/independent-plan-evaluation.md; follow the full contract.

Judge alias: <J1/J2/J3 or another assigned alias>
Frozen manifest path and SHA-256: <path and digest>
Plan IDs, paths and SHA-256 values: <all candidates>
Requirements and exact source baseline: <paths, revision and any snapshot>
Allowed report destination or response-only mode: <destination or response>

Do not read other judges' reports before completing your independent review. If
you authored or materially contributed to a candidate, inherited an author's
context, or saw another judge's analysis, disclose it and hold independence.
Do not modify the plans, repository source, admissions, or other reports. No
provider call, build, installation, signing or external action is authorized
by this prompt. Follow the repository's ordinary reviewer phases and local
read-only boundaries; do not start or dispatch another agent.

Read each complete plan, compare it to the requirements and inspect relevant
source and evidence. For every plan give a findings-first review, READY/REVISE/
HOLD, all ten rubric scores with explanations and evidence, strengths, risks,
unknowns and concrete corrections. For every finding include its severity,
calibrated confidence, exact locations, trigger, consequence, impact category
and evidence. Verify material findings; mark hypotheses and inaccessible proof
Pending Verification. Include a requirement-to-plan coverage map and distinguish
source, test, package, installed and live evidence where relevant.

For each plan, organize the substantive assessment as GOOD (supported strengths),
BAD (material weaknesses and omissions), and UGLY (serious consequences or
blocking risks), with empty categories stated honestly. Do not manufacture a
weakness to fill a heading or let a heading replace the evidence and severity.

After reviewing each plan, provide your comparative ranking and rationale,
best ideas worth carrying forward from every candidate, tradeoffs, conflicts,
and what must be resolved before implementation. Preserve dissent and avoid
declaring a build ready from a design. Include your actual input hashes, rubric
version, independence limitations and any missing input in the report. The
report must be complete even if it exceeds a compact code-review packet.
```

## Optional Score Index

After receiving the original reports, the coordinator may construct one JSON
index. This is an index to the reports, not a substitute for them. Use opaque,
consistently assigned lineage labels, not private session identifiers. A null
lineage or `unknown` independence holds the aggregate; `compromised` or shared
lineage cannot be counted. Every report repeats the manifest and plan hashes,
and `reportSha256` identifies its preserved complete report. Score keys are the
IDs in the rubric table, with integer values 1–10 or `null`. `blockingFinding`
is true only for a substantiated blocker, in which case readiness must be
`REVISE`. A null score requires `HOLD` or `REVISE`.

```json
{
  "rubric": "plan-evaluation-v1",
  "manifestSha256": "<64 lowercase hex characters>",
  "candidates": [{"id": "A", "sha256": "<64 lowercase hex characters>", "authorLineage": "author-a"}],
  "judges": [{"id": "J1", "lineage": "judge-1", "independence": "attested"}],
  "reports": [{
    "judge": "J1", "candidate": "A", "manifestSha256": "<same manifest hash>",
    "candidateSha256": "<same candidate hash>", "reportSha256": "<complete report hash>",
    "readiness": "READY", "blockingFinding": false,
    "scores": {"coverage": 8, "evidence": 8, "security": 8, "lifecycle": 8,
      "implementation": 8, "verification": 8, "delivery": 8, "simplicity": 8,
      "decisions": 8, "clarity": 8}
  }]
}
```

The example illustrates the schema with one required judge and one candidate;
it is not a completed three-judge round. Keep the required judge list identical
to the frozen manifest, including absent judges. Run
`node scripts/compare-plan-evaluations.mjs <score-index.json>`; the helper writes
JSON to stdout and does not modify the index. Exit 0 means a complete index,
exit 2 a partial or held index, and exit 1 malformed or contradictory input.
Its result is based only on the supplied index and must be accompanied by the
complete reports and the coordinator's evidence assessment.
