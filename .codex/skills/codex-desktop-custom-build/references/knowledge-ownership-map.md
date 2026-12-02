<!-- markdownlint-disable MD013 -->
<!-- Last verified: 2026-09-01 (headed-harness narrative and FR-3 staleness ownership) -->

# Knowledge Ownership And Preservation Map

Use this map before moving, deleting, compacting, or duplicating custom Desktop
instructions. It prevents dated package evidence from becoming workflow law and
keeps the personal and packaged skills from competing as canonical owners.

## Evidence Classes

- **Durable contract:** authority, workflow, retry, proof, cleanup, or
  acceptance behavior that remains valid across builds. Keep it at one
  canonical owner.
- **Installed checkpoint:** package-bound evidence. A later package makes
  unmatched rows `PRIOR_PASS_NOT_RERUN`; it never changes the durable contract.
- **Historical diagnostic:** build IDs, package paths, hashes, PIDs, cursors,
  failed hypotheses, and repair chronology. Keep these in accepted task reports
  and Git history unless they are still needed to diagnose an open row.
- **Live fact:** current repository, package, process, capability, task, or
  artifact state. Rediscover it; never copy it from a dated reference into a
  current verdict.

## Canonical Ownership

| Knowledge | Canonical owner |
| --- | --- |
| Live repository/package/process/updater discovery and source precedence | [Shared contract](shared.md) and `scripts/discover-state.sh` |
| Stable local paths, branch lineage, and task-history anchors | [Machine profile](machine-profile.md) |
| Rapid-alpha versus strict-final policy | [Build policy](build-policy.md) |
| Small-program mechanism proof and Desktop port boundary | [Rapid alpha lab](rapid-alpha-lab.md) |
| Restart, reboot, password, portal, trust, and native-consent prerequisites | [Live test prerequisites](live-test-prerequisites.md) |
| Feature selection, leverage, dependencies, and disabled-by-default decisions | [Feature policy](feature-policy.md) and [feature portfolio](feature-portfolio.md) |
| Accepted feature outcomes and next implementation owner | [Roadmap index](feature-request-roadmap.md), [implemented register](feature-roadmap-implemented.md), [pending register](feature-roadmap-pending.md), and focused FR contracts linked by the index |
| Accepted-feature triage, execution order, stage transitions, shared-surface scheduling and non-blocking evidence-bound choices | [Feature implementation pipeline](feature-implementation-pipeline.md) |
| Native section model, FR-8 topology/lifecycle rationale, scheduling modes and explicit group fan-out/fan-in workflow | [Section-aware coordination](section-aware-coordination.md) |
| New feature classification and decision gate | [Feature request intake](feature-request-intake.md) |
| Current acceptance baseline, open proof, and closed-defect search anchors | [Acceptance defect ledger](acceptance-defect-ledger.md) |
| Installed smoke contract per enabled feature | [Feature smoke contracts](feature-smoke-contracts.md) |
| Acceptance coordinator/probe roles, prompts, joins, child questions, and procedural-failure quarantine | [Acceptance coordination](acceptance-coordination.md) |
| Generic native task, terminal, headed-UI, AppShot, automation, and compatibility-route mechanics | Packaged `desktop-task-coordination` skill |
| Build-specific acceptance of packaged capabilities | Personal acceptance lanes, smoke contracts, and defect ledger |
| Harness readiness, trust, response, and cleanup predicates | [Feature smoke contracts](feature-smoke-contracts.md) plus the repository's cross-harness skill |
| Electron topology and screenshot-free task-bound navigation diagnosis | [Native UI navigation](native-ui-navigation.md) |
| Rollout history versus projected UI-history repair | [Thread-history projection recovery](thread-history-projection-recovery.md) |
| Failure-pattern hypotheses | [Failure signatures](failure-signatures.md) |
| Artifact ownership, retention, and deletion | [Cleanup](cleanup.md) |
| Semantic user decisions that outlive one build | [Decision history](decision-history.md) |

## Non-Normative Narrative Documents

The [headed-harness contract](feature-roadmap-headed-harness.md) within the
feature request roadmap preserves the FR-3 user need and
headed-versus-headless tradeoffs. It remains normative, the feature pipeline
owns scheduling, and live schemas own implemented mechanics.
The custom-build roadmap maintainer must update or remove the narrative before
publication when its named FR-3 phase anchors or authority boundary change.

Phase B implementation must also reconcile the installed runtime's current
terminal-control contract because that consumer owns staged-input drift
behavior. It is not part of an acceptance-only roadmap change and must not be
edited early.

## Personal Versus Packaged Boundary

The packaged skill travels with the capability plane. It owns portable agent
decisions such as:

- select complete native operations before the fixed-inventory compatibility
  route;
- treat legacy as a route selected from live schemas, never a task type;
- resolve queued create receipts to canonical child identity before use;
- retain public parent-owned child relations and join terminal non-empty
  results without unsolicited callbacks;
- keep child structured questions authoritative;
- address exact task-owned terminals and long-initializing alternate-screen
  TUIs through generic capability contracts;
- use caller-bound headed-UI leases, native Keep/Resume, AppShots, and exact
  task-bound navigation; and
- quarantine ambiguous dispatch and require one concrete changed variable
  before another authorized attempt.

The personal skill owns repository paths, upstream/build policy, feature
portfolio, Electron implementation diagnosis, package construction, installed
acceptance, repository-specific harness predicates, rollback, and artifact cleanup.

Never move repository paths, provider names, package chronology, updater state, or
build internals into the packaged skill. Never copy generic task/terminal/UI
operation mechanics back into the personal skill.

## Compaction Rules

Before deleting or moving instruction text:

1. Classify every decision-bearing statement as durable contract, installed
   checkpoint, historical diagnostic, or live fact.
2. Name exactly one canonical owner for each durable contract and verify the
   selected skill can load that owner before deleting a duplicate.
3. Keep a short eager fail-closed invariant in the root router only when an
   incorrect first action would be destructive or unsafe.
4. Keep package chronology only while it explains an open row. When the row
   closes, retain its identifier and regression family in the compact ledger;
   use Git history and accepted reports for full archaeology.
5. Do not preserve hashes, PIDs, cursors, candidate paths, disposable package
   filenames, or retry-by-retry narratives in workflow references.
6. Preserve accepted outcomes that are not implemented. They remain in the
   roadmap even when all current defects are closed.
7. Update links and focused evals when a rule moves. Behavior-preserving
   compaction must not weaken authority, retry, proof, cleanup, or terminal-
   state requirements.

## Packaged Change Gate

A packaged-skill change requires:

1. one named observable agent decision;
2. deterministic source validation and the relevant behavior-model case;
3. a packaged skill version bump;
4. generated/package byte parity; and
5. fresh-task installed proof before any live capability claim.

Installed skill presence and source/installed hash parity prove only
materialization. The current task's live schema remains authoritative.

## Coverage Boundary

Text, regex, and static behavior-model coverage prove expected instruction
shape, not future model or product compliance. Live installed acceptance remains
separate. When paid or external model coverage is intentionally deferred, say
`Pending Verification`; do not keep a dated audit appendix in this map.
