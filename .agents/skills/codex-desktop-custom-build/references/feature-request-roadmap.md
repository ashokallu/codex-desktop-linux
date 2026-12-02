<!-- markdownlint-disable MD013 -->
<!-- Source/status reconciled: 2026-10-01; runtime acceptance is separately bounded below. -->

# Feature Request Roadmap Lane

```text
Type: owning accepted-outcome and status lane
Use when: accepted custom-build outcomes need status, dependency, scope, or
          decision reconciliation
Owns: accepted outcomes, invariants, evidence-backed status, dependencies and
      the next implementation owner
Does not own: implementation triage/order, worker dispatch, Git mechanics,
              build/install execution, live smoke mechanics, cleanup, or
              harness-specific routing
Allowed side effects: read-only planning and authorized roadmap edits only
Outputs: current roadmap table, invariant or decision delta, and exact next owner
```

Use [feature request intake](feature-request-intake.md) for a new proposal,
[feature implementation pipeline](feature-implementation-pipeline.md) to turn
accepted outcomes into ordered bounded slices,
[feature development](feature-development.md) for one selected slice, and
[acceptance defect ledger](acceptance-defect-ledger.md) for the current alpha's
open proof/repair rows. Read [build policy](build-policy.md) before recording a
new alpha or strict-final transition. When a downstream acceptance lane creates
or messages tasks, it must load [acceptance coordination](acceptance-coordination.md);
this roadmap does not authorize that execution.

## Status Contract

Keep decisions separate from execution evidence. Record one outcome state:

```text
accepted | deferred | rejected
```

Record the current evidence ceiling separately as `not-implemented`,
`source-verified`, `candidate-ready`, `integrated`, `packaged`, `installed` or
`live-accepted`. `blocked` is an execution disposition, not an outcome or proof
stage. The implementation pipeline owns `triaged`, lab, porting and affected-
acceptance stages. Bind every evidence change to current
source/task/commit/package/acceptance proof. A title, commentary message, patch
marker, build filename or earlier alpha is not proof.

Do not manufacture opaque roadmap or lock identifiers. Record the accepted
outcome and changed decision in language a cold worker can understand.

## Evidence Boundary

This roadmap owns accepted outcomes, not a duplicate installed checkpoint.
Run live discovery for current repository/package/runtime state and read the
[acceptance defect ledger](acceptance-defect-ledger.md) for the compact last
exhaustive baseline, later installed evidence ceiling, and open proof. A status
in this table never promotes an earlier package result to the current package.

## Read The Smallest Relevant Register

| Need | Canonical reference |
| --- | --- |
| What exists, why it was built, and what must not be reimplemented | [Implemented outcomes](feature-roadmap-implemented.md) |
| Unfinished implementation, partial delivery, installed proof and deferred work | [Pending outcomes](feature-roadmap-pending.md) |
| ACP lifecycle, parallel work, task experience and direct-branch invariants | [FR-10 contract](feature-roadmap-acp-foundation.md) |
| Trusted native user decisions and approval evidence | [FR-9 contract](feature-roadmap-structured-decisions.md) |
| Rendered terminal truth, owned sessions and headed harness work | [FR-3 contract](feature-roadmap-headed-harness.md) |
| Durable native peer messages | [FR-6 contract](feature-roadmap-task-inbox.md) |
| Lossless final results and batched task history | [FR-7 contract](feature-roadmap-result-readback.md) |
| Section placement, explicit peer groups and closeout | [FR-8 contract](feature-roadmap-section-coordination.md) |

The two registers are parts of this roadmap, not competing workflow owners.
Long contracts preserve requirements without making every status request load
them. An implemented mechanism with unfinished acceptance appears in both
registers: the implemented entry describes delivered scope; the pending entry
owns only its remaining work. Neither entry implies a live pass.

## Reconciliation Snapshot: 2026-10-01

The reconciliation uses source baseline `292d4684`, feature-owned documentation
and admission records, and the accepted requests and reported outcomes from
September 28 through September 30. No new provider or installed acceptance test
was run for this documentation update. Earlier foundation and September 22
evidence remains historical; the records and live verifiers own eligibility.

Material corrections to the older roadmap:

- All seven write records retain `stageB: pending`; the old Claude Stage B
  success does not admit current bytes. Recorded Stage A passes are not proof
  that their signatures survived later host/runtime changes.
- Native isolated-worktree ingress exists in source, with separate main-owned
  origin, turn grant and admission gates. It is no longer accurate to describe
  its entire implementation as absent or to infer an available write route.
- Shared council UI, receipt rendering and read-only transfer have substantial
  delivered scope. Their installed proof must not be replaced by another
  generic implementation task.
- Grok precedes AGY in the inspected Workhorse configuration; Muse remains
  absent. The full preferred order and each exact write tuple need qualification.
- Automatic read/write eligibility probes, task-scoped mobile council mode,
  autonomous ACP textarea input, Muse admission, writable transfer and native
  provider resume remain open, each with its own rationale and exit proof.

Rediscover package, process, configuration, worktree and signature state before
acting. Do not copy historical installer sizes, CLI pins, parked worktree
counts or temporary report paths into a fresh readiness verdict.

## Current Roadmap

Numbers identify accepted outcomes, not priority. The
[implementation pipeline](feature-implementation-pipeline.md#current-open-queue)
owns order and shared-surface scheduling. This split preserves that authority;
it does not dispatch any work or authorize a build.

| Outcome | Delivered boundary | Remaining owner |
| --- | --- | --- |
| FR-1 activity count | Historically live-accepted task count and bounded activity signal | Affected-surface reacceptance only; [implemented baseline](feature-roadmap-implemented.md#established-feature-baseline) |
| FR-2 attention | Historically live-accepted bounded alerts and pending-input distinction | Affected-surface reacceptance; optional producers remain separate |
| FR-3 headed harnesses | Existing exact terminal lifecycle | [Four accepted phases](feature-roadmap-headed-harness.md); normalization before sessions, adapters and work records |
| FR-4 orchestration modes | Consuming repository workflow, excluded from Desktop packaging | Reconcile that adapter separately; no new Linux feature |
| FR-5 fixed-inventory coordination | Historically live-accepted native relationships, legacy recovery and join obligations | Reopen only on affected dependencies or reproduced regression |
| FR-6 peer inbox | Existing parent-pull is not a durable peer inbox | [Inbox contract](feature-roadmap-task-inbox.md) |
| FR-7 complete readback | Existing reads do not establish lossless final continuation or batch history | [Readback contract](feature-roadmap-result-readback.md) |
| FR-8 section coordination | Existing section CRUD and task placement primitives | [Placement, groups and lifecycle](feature-roadmap-section-coordination.md) |
| FR-9 structured decisions | First-party source/control feature exists | [Strict-final proof](feature-roadmap-pending.md#other-accepted-feature-work) on current bytes |
| FR-10 ACP | Shared core, host, UI, read routes and bounded recovery mechanisms | [Detailed ACP pending register](feature-roadmap-pending.md) |
| FR-11 Remote | Experimental Remote host/control and settings features exist | Current-package Remote acceptance; task-scoped ACP remote mode is a separate gap |

The [ACP architecture navigation guide](../../../../docs/agents/acp-cross-harness-architecture.md)
maps source owners. The long accepted contracts remain normative for scope;
their dated diagnostic observations never override reconciled status or live
capability schemas.

## Maintenance And Implementation Handoff

For each accepted request, preserve **why**, **delivered scope**, **remaining
work**, **dependencies/next owner**, and **closure evidence**. Record whether
it is unimplemented, partly implemented, waiting for acceptance, or deferred.
Do not mark the whole request complete when only a source fix lands.

When implementation lands, move its delivered scope to the implemented
register and retain an acceptance-only row until the exact proof exists.
When proof closes, retain its bounded evidence ceiling and regression trigger;
do not accumulate retry transcripts, credentials, child IDs or temporary paths.
Keep the registers reachable from the skill kernel and mirror canonical skill
files byte-for-byte into `.claude/skills/` and `.agents/skills/`.

Load [the implementation pipeline](feature-implementation-pipeline.md) for the
next bounded slice and [acceptance coordination](acceptance-coordination.md)
only when its lane manages tasks. Roadmap status grants no provider call,
write role, commit, build, installation, restart or external action.

```text
Custom Desktop roadmap result:
- accepted outcome and immutable invariants:
- current evidence-backed status:
- dependency or material product decision:
- next owner: feature implementation pipeline | other exact lane
- authority boundary:
```
