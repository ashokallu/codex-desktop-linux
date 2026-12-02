<!-- markdownlint-disable MD013 -->

# Feature Request Intake Lane

```text
Type: owning qualification lane
Use when: a newly proposed custom Desktop feature or behavior has no verified
          domain classification or next owner
Skip when: the request is accepted unchanged roadmap work, explicit selection
           of a known optional feature, execution of one already-ready feature,
           or an ordinary upstream/build/install/acceptance/diagnosis/cleanup action
Owns: current evidence, domain classification, requested outcome, mechanism-
      versus-policy boundary, classification-dependent acceptance, decision
      state, and exactly one next owner or terminal disposition
Does not own: generic idea challenge, product-policy selection, feature
              implementation, portfolio writes, roadmap status/dispatch/join,
              diagnosis, upstream operations, tasks/worktrees, packaging,
              installation, live acceptance, or cleanup
Allowed side effects: read-only discovery and owner questions only
Inputs: user outcome and why now, live custom-build state, current source and
        feature catalogs, installed behavior, policy, dependencies, conflicts,
        capability boundaries, and material unknowns
Exit states: needs evidence | needs owner | accepted and routed | deferred | rejected
Outputs: one operational feature-request contract and exactly one next owner
Re-enter when: user outcome, evidence, classification, policy decision,
               dependency, conflict, source ownership, or acceptance changes
```

Use this lane after any globally required objective or idea-challenge gate. It
does not decide whether a broad product direction is worthwhile; it determines
what the request is inside the custom Desktop domain and where it belongs.

## Activation Boundary

Use intake only while classification is unsettled. Bypass it when cheap current
evidence already proves the request belongs to an existing lane:

- known optional-feature enable/defer decision ->
  [feature portfolio](feature-portfolio.md);
- one accepted, already-triaged implementation or repair ->
  [feature development](feature-development.md);
- accepted outcome/status changes ->
  [feature request roadmap](feature-request-roadmap.md);
- accepted implementation triage, ordering or shared-surface scheduling ->
  [feature implementation pipeline](feature-implementation-pipeline.md);
- signed upstream inspection -> [upstream update](upstream-update.md);
- ordinary package, install, acceptance, diagnosis, or cleanup -> its existing
  owning lane.

Do not require intake merely because those actions concern a feature. Intake
ends after it returns one owner; it does not remain as a second owner during
execution.

## Evidence Before Questions

Run shared live discovery, then inspect the smallest current evidence that can
classify the request:

1. public optional-feature matrix and current local feature manifests/READMEs;
2. installed enabled/settings state and package provenance;
3. current upstream/local implementation and affected consumers;
4. [feature policy](feature-policy.md), dependencies and conflicts;
5. packaged generic capability versus repository/harness-specific ownership;
6. account/server rollout or provider prerequisites a Linux rebuild cannot
   supply; and
7. security, privacy, persistence, maintenance and cleanup consequences.

Treat user descriptions and prior tasks as leads until current evidence can
confirm them. Ask only for decision-bearing outcome, tradeoff or owner policy
that evidence cannot determine. A question from intake authorizes no later
mutation.

## Conditional Section Impact

Custom sidebar sections are a native organizational primitive, not a mandatory
dimension of every feature request. Run this check only when the proposed
outcome affects task or project creation, sidebar placement, task discovery,
coordination membership, active-task counts or alerts, relocation, archival or
section cleanup:

1. Describe the standalone behavior when no custom section is used.
2. Keep task project, host, checkout/worktree, permissions and terminal
   ownership independent from section placement.
3. Identify which current section operations are actually public and which
   behavior is only an accepted future FR-8 contract.
4. Distinguish presentation membership from native parentage, coordination-
   group authority, message delivery and outstanding joins.
5. Define movement and closeout behavior, including whether the operation
   affects one exact task, an explicitly authorized membership version or only
   the section container.
6. Mark cross-project membership, projectless ChatGPT-conversation placement,
   `New chat in <section>` project selection and `Archive all chats` semantics
   `Pending Verification` until the relevant public source or live behavior is
   proved.

Record applicable findings in the existing current-behavior, dependency,
boundary and acceptance fields below. When the request does not touch these
surfaces, omit section analysis entirely; do not add section ceremony to an
unrelated feature.

## Classification

Return exactly one row:

| Classification | Evidence standard | Next owner or disposition |
| --- | --- | --- |
| Existing optional feature selection | Current catalog contains the feature; the remaining choice is enable, pilot, defer or off | `feature-portfolio` |
| Existing local feature extension | Current local feature owns the behavior and the accepted outcome changes or extends it | `feature-request-roadmap` after owner acceptance, then implementation pipeline triage |
| New local Linux feature | No current feature owns the accepted behavior; the signed bundle exposes a feasible, bounded integration point | `feature-request-roadmap` after owner acceptance, then implementation pipeline triage |
| Upstream or account rollout | Current evidence proves behavior is server/account/provider controlled or already upstream; rebuilding cannot supply the missing entitlement | identified upstream/product owner; when ownership or policy is unresolved, use the separate `Needs evidence` or `Needs owner` row instead |
| Bug or upstream drift | Previously accepted behavior is broken, missing, stale, or incompatible | `diagnose-recovery` while cause is unproved; use `upstream-update` only when signed upstream drift is already proved |
| Workflow or skill only | Outcome changes agent routing, proof, prompts, or repository workflow without changing the packaged app | owning instruction/skill workflow; no Desktop package gate |
| Needs evidence | A cheap current fact can still change classification or feasibility | parent `source-handling` for the named bounded reads, then re-enter intake |
| Needs owner | Remaining choice changes user-visible behavior, fallback, privacy, authority, persistence, default, or acceptance | the user; stop before another lane |
| Deferred | Outcome may be useful but its prerequisite, owner, evidence, or priority is intentionally not ready | record reopen condition |
| Rejected | Current evidence proves the request cannot meet the outcome or violates a protected invariant/non-goal | record evidence and what would reverse it |

Do not classify from a proposed mechanism alone. A request mentioning a badge,
notification, daemon, tmux, MCP, plugin, TUI, wrapper or model does not approve
that mechanism or determine its owner.

## Feature Request Contract

Use meaningful labels rather than internal plan IDs:

```text
Custom Desktop feature request:
- requested outcome and why now:
- current verified behavior and live-state boundary:
- classification and evidence:
- owning source and repository boundary:
- user-approved policy versus candidate mechanisms:
- decision-changing Pending Verification:
- dependencies and conflicts:
- security, privacy, persistence and maintenance consequences:
- packaged generic capability versus harness/workflow boundary:
- conditional acceptance and proof:
- authority held and actions not authorized:
- decision state: needs evidence | needs owner | accepted and routed | deferred | rejected
- exact next owner or terminal disposition:
- reopen condition:
```

Evidence may settle feasibility, current behavior and ownership. It may not
choose an unresolved behavioral policy. Return `needs owner` when badge versus
notification, fallback/error behavior, retention, privacy, authority, default,
or another user-visible choice remains material.

Never return intake as its own next owner. For `needs evidence`, name the
parent's bounded `source-handling` phase and the exact reads that return to
intake. For `needs owner`, name the user. For an accepted classification, name
one downstream lane. `deferred` and `rejected` are terminal dispositions with
reopen conditions.

## Conditional Acceptance

Build only the acceptance path required by the classification:

| Classification | Acceptance path |
| --- | --- |
| Existing or new Linux feature | Define the installed-integration contract, then use [build policy](build-policy.md): rapid alpha uses lab/focused compile/build plus affected smoke with tests deferred; strict final adds the deferred tests, isolated official build, full enabled-set compatibility, package/install and exhaustive acceptance |
| Existing feature selection | Policy, dependency/conflict and settings validation -> selection write only when authorized -> existing build/install/acceptance lanes only when separately requested |
| Workflow or skill only | Owning instruction validation, routing/behavior evals, review and publication; no Desktop package/install/smoke gate |
| Upstream or account rollout | Current entitlement/provider/upstream evidence and accountable owner outcome; no fake local implementation or package gate |
| Bug or drift | Current diagnosis and exact cause -> one changed-variable retry under the selected build policy -> affected proof during rapid alpha or full strict-final proof after repair authority |
| Deferred or rejected | Decision evidence, non-goal and reopen condition only |

Do not recite package, installation and live-smoke gates for a workflow-only,
account-rollout, deferred or rejected request. Do not omit them when a Linux
feature is actually selected for implementation.

## Roadmap Handoff

Route a single accepted ready feature directly to its owner. When two or more
accepted outcomes need coordinated dependency, dispatch, join or package
tracking, hand them to the roadmap lane with their complete request contracts.
Intake does not create or advance roadmap state itself unless the user has
authorized that roadmap update.

A feature description or accepted intake contract does not authorize source
edits, feature-selection writes, tasks, worktrees, roadmap updates, builds,
installs, restarts, live smokes or cleanup.
