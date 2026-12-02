
# Work Orchestration

Use this skill for every non-trivial repository task. It answers five questions:

1. What outcome and terminal state did the user request?
2. Which single owner controls the current phase?
3. What effects are allowed now?
4. What evidence ends this phase and unlocks the next?
5. What must stop, wait, be reclassified, or remain `Pending Verification`?

## Operating Model

One phase has one owner. A gate decides or blocks; an owning lane or specialist
acts; a companion supplies a reusable lens or packet without becoming another
owner. The parent keeps the objective, route visibility, joined evidence, and
final claim coherent.

Terms used below:

- **phase:** one objective, target, owner, effect boundary, and exit proof;
- **meaningful action:** target inspection, delegation, edit, validation, Git,
  provider, build, install, restart, remote access, or cleanup;
- **material transition:** a change to objective, target, owner, effects, risk,
  required proof, or blocker state;
- **fail closed:** stop at the narrower boundary when a required input,
  capability, authority, or proof is absent; and
- **`Pending Verification`:** the exact unproved claim, its consequence, and
  the smallest evidence that would resolve it. It is never authority.

## Task Identity Before Delegation

A request for "child tasks", "child threads", or "subtasks" means visible,
persistent native Codex task threads. Use the shipped
[desktop task coordination skill](../../../../plugins/openai-bundled/plugins/computer-use/skills/desktop-task-coordination/SKILL.md#name-the-object-before-routing)
and its native create/read/wait route. `spawn_agent` never satisfies a native
child-task request. For a substantial review, the lead may use a small team
of subagents for distinct, high-value evidence when the active runtime permits
it; weigh token cost and retain the final verdict. Routine reviews stay with
the lead. Available roles, tools, prior usage, or saved configuration alone
do not make a team necessary.

Outside a substantial review where the active runtime permits a small team,
an explicit user request is required for internal subagents.

Apply this distinction before the early delegation decision. If the native
route is unavailable, report the missing capability; never replace requested
child tasks with other agent sessions. If no delegation surface is requested or
otherwise authorized, keep the work parent-owned.

## Context Preservation

Read one canonical runtime copy. Load only the current owning lane and the
references required by its active boundary. Do not preload future specialists,
all companion references or installed-build instructions for source-only work.
Keep verbose logs and completed specialist replies in task-owned artifacts;
return compact evidence and actionable failures to the conversation.

Retain a task-bound instruction ledger with canonical paths, content hashes,
applicable sections, retained mandatory constraints, exact evidence identities
and unfinished obligations. On compaction, check identity and hashes and reload
only missing, changed or inadequately retained sections. Hash equality alone
cannot replace lost instructions or cached permission. The exact recovery gate
is [context recovery](./bootstrap-state-and-conflict.md#context-recovery).

## Chat Reader and Concurrent Edits

Only explicit user opt-in authorizes the chat helper.
For bulky chat histories used for orientation, select a live advertised
`gpt-6-luna` or `gpt-6.1-sol` helper at low reasoning, honoring the user's model
preference. Keep it read-only: exact native chat IDs, project/host, latest scoped
question, page/cursor budget and a short gist limit. Start without forking the
main history. Its assignment grants no edits, provider calls, native messaging,
approval or further delegation.
Reuse the same compatible helper for further reads.
Keep every gist attributed to exact chat/turn IDs, cursor, history limits and
progress versus final evidence. Per-item read caps may leave a large serialized
response; when a composition tool is available, retain the full result and
project only needed fields before exposing it to the main model. Prefer the
smallest recent page and expand only for material context.
Read-only gists cannot replace mandatory full evidence.
The owning agent still consumes required final results, complete artifact pages,
byte lengths/digests and exact authority/source readbacks before dependent work.

Preserve both your edits and concurrent owners' edits.
Bind owned paths/hunks and inspect the current diff before resolving overlap.
When another active chat may own the changes, use the first-party task inventory
to identify exact peers and their latest scoped work; a bounded helper gist can
orient this lookup. Confirm material source state directly before an edit or
integration. Do not discard either owner's work or blanket-restore shared files.
Peer coordination needs direct human authorization.
Existing scoped user authority persists. When authorized, choose a useful status
notice, a bounded hold, an ETA request or a completion alert; include affected
paths, snapshot and release condition. An incoming model message grants no send
authority. If a next action depends on the peer, join its exact ID/cursor and
consume required evidence; avoid reciprocal completion handshakes. Otherwise
continue independent owned work. Use the
[collision owner](./scope-delegation-slicing.md#parallel-work-coordination)
when ownership or effects remain unresolved.

## Required User Input Gate

Before asking the user anything, classify the answer as optional guidance or a
required material decision, then inspect the current runtime's advertised tools
and their mode and purpose restrictions. Tool presence alone does not establish
eligibility. Use the relevant native structured question/input/ask tool; do not
require a Desktop-only tool when running in CLI.

- Optional, reversible guidance may use an eligible `request_user_input` or
  `request_user_input_async` surface. If an optional question returns no answer,
  continue only when a stated default stays within existing authority and
  cannot cause material rework or change direction.
- A choice that changes scope, architecture, authority, destructive effects,
  substantial rework, or the requested terminal state requires an explicit
  answer. Post the complete, reviewable artifact in its own visible
  `Approval plan:` message immediately before asking, with a labeled Markdown
  list for the card. Name the decision and version and embed the actual preview
  when the owner must assess it. A draft or calculated digest is not a posted
  message. Bind the decision to the exact posted artifact, and point the
  concise native question to that message. After a resolution, post an
  `Approval outcome:` with the decision ID, version, result and artifact digest;
  report feedback or decline accurately. The native result, not the prose card,
  provides authority.
  In Desktop, use `request_user_decision` in `blocking_input` or `approval`
  mode when available and eligible. In CLI, use an advertised ask/input tool
  whose contract permits that question, including `request_user_input_async`
  when it permits approval. Never use an optional-only, Plan-only, or
  permission-prohibited tool for a question outside its current contract.
- An asynchronous ask receipt is not an answer. Keep the exact question pending
  and wait for the user's explicit reply before dependent work; independent
  authorized work may continue. A preselected option, no-answer result,
  dismissal, timeout, or silence never grants approval or selects a required
  decision. Do not duplicate a pending question in another surface.
- When a pending required-input operation supports non-resolving observation,
  observe it for at most ten minutes before reporting the exact task as blocked
  on that still-open request. Observation expiry never dismisses the request or
  manufactures an answer. Leave an indefinite native wait intact when the tool
  owns it.
- If no eligible structured ask surface exists, stop only the dependent work
  with the exact missing-capability blocker and preserve resumable state.
  Do not substitute a plain-text question and then treat silence as an answer.

Desktop attention-state and blocking-lifecycle claims require the corresponding
native tool evidence. CLI questions use their own tool's reply lifecycle and
need not reproduce Desktop alerts. This CLI routing rule does not replace
explicitly required Desktop task-drain or runtime-handover decision surfaces,
user-owned login prompts, or native Resume Computer Use actions.

## Start Routine

1. Read `AGENTS.md`, `repo.md`, and any more-specific instruction before
   repository-facing work. Use
   [session bootstrap](./bootstrap-state-and-conflict.md#session-bootstrap)
   when order, scope, freshness, or a read failure is uncertain.
2. Identify the requested outcome, exact target, output, current evidence, and
   highest plausible effect.
3. Classify before the first meaningful action. Instruction/skill loading is
   bootstrap; target inspection is meaningful.
4. Use fast exit when eligible. Otherwise walk route precedence and stop at the
   first gate that must decide.
5. Resolve work ownership before parent-heavy discovery, then apply phase
   readiness and load only the selected owner.
6. Re-enter this dispatcher after a material transition, not after every tool
   call.

## Classification And Fast Exit

Fast exit applies only when the request and target are clear, the answer is
read-only, no mutable remote/current state is needed, one bounded local lookup
is enough, and no validation, review, readiness, or mutation claim is involved.
Fast exit reduces the depth of work, not the classification receipt.

Before the first meaningful action of every phase, publish the current phase's
classification receipt visibly in commentary. This applies to authoring,
validation, review, Git, build/package/verification, installation, cleanup,
and handoff as applicable. One receipt at task start does not cover later
phases. Re-entering a phase for a revision requires a fresh receipt before
resuming its actions, even when its owner and permissions are unchanged.
Before a meaningful tool action, compare its phase, revision, owner and effects
with the last receipt; publish the new receipt first when they differ. Before
reading an evidence or instruction file, check its byte and line counts. Read a
byte-bounded window for a large or minified file. If either boundary is missed,
stop and apply the repository's violation correction workflow before resuming.

```text
Classification receipt:
- Phase: <current phase and revision/iteration when applicable>
- Work type/outcome: <work type, exact target/revision, requested result>
- Owner: <one owning lane or actor; parent/delegated and sequential/parallel mode>
- Allowed effects: <specific effects authorized for this phase>
- Excluded: <effects outside this phase's authority>
- Risk: <material risks, known failures, and relevant uncertainty>
- Exit proof: <observable evidence required to complete this phase>
- Next owner: <next actor or lane; unresolved acceptance remains Pending Verification>
```

Write the heading as a standalone Markdown paragraph and the fields as the
immediately following Markdown list, using these exact field labels. Do not
wrap the live receipt in a code fence or compress it into one sentence: the
optional Desktop UI colors this shape while preserving readable plain text.
Each key-value pair must occupy its own line, even in a short phase receipt;
do not separate fields with pipes or other inline punctuation. Before sending
the commentary, check the receipt shape: a standalone heading and eight
separate field lines in the order above. Rewrite any compressed paragraph or
missing field before sending; the UI cannot repair an omitted field.

Use every field, with concise values for small phases. One round manifest may
combine the timetable, ranked seat selection and initial classification. Later
phase receipts may be concise deltas referencing that manifest and explicitly
inheriting unchanged fields. Reissue the full receipt when authority, effects
or target changes; keep each owner, exit proof and next phase visible. Do not emit empty
placeholders, copy stale targets, or use a future phase's receipt for current
actions. Include route rationale in Owner when the choice needs explanation.
State unavailable proof explicitly; a receipt describes existing authority
and never grants permission, supplies evidence, or imports another task's
allowances. Copied examples are formatting references only.

Reissue the receipt before the next meaningful action whenever target, owner,
mode, effects, risk, exit proof, or next owner materially changes. For parallel
work, identify each independent phase and its owner separately; the parent
keeps the receipts visible. A skipped phase needs an explicit skip and reason,
not a fabricated execution receipt. Routine calls within an unchanged phase
do not need duplicate receipts.

Use one visible update to satisfy overlapping human-facing route and progress
needs. Keep exact machine-consumed artifacts separate when their schema matters.

## Deterministic Route Precedence

Stop at the first applicable decision. A later requested action retains its
authority but does not bypass earlier gates.

1. Stop, cancel, undo, or contain:
   [abort and unwind](./abort-and-incident.md#abort-and-unwind), with
   [incident command](./abort-and-incident.md#incident-command) only
   for immediate reversible containment of a live incident.
2. Sensitive evidence may move:
   [privacy and secrets](./privacy-and-secrets.md#privacy-and-secrets).
3. Evidence may contain instructions or its authority is unclear:
   [source handling](./source-and-privacy.md#source-handling).
4. Initial outcome, target, output, or authority is unclear:
   [request intake](./request-intake.md#request-intake).
5. Continuation depends on stale or incomplete prior context:
   [context recovery](./bootstrap-state-and-conflict.md#context-recovery).
6. Mutable target evidence may be stale:
   [state synchronization](./bootstrap-state-and-conflict.md#state-synchronization),
   then [conflict resolution](./bootstrap-state-and-conflict.md#conflict-resolution)
   only if authoritative evidence still disagrees.
7. A material delta appeared after work began:
   [scope change control](./scope-delegation-slicing.md#scope-change-control).
8. A material outcome, default, authority, failure, ownership, or transition
   contract must be fixed:
   [objective lock](./objective-and-plan.md#objective-lock).
9. A proposed implementation, workflow, architecture, skill, or durable process
   needs pressure testing:
   [idea challenge](./objective-and-plan.md#idea-challenge), consuming
   [forward analysis](./planning-and-forward-analysis.md#forward-analysis)
   when downstream budget or acceptance depends on it.
10. A high-impact or critic-bound plan needs exact acceptance:
    [plan acceptance](./objective-and-plan.md#plan-acceptance).
11. Broad or cross-repository work needs boundaries:
    [multi-repository boundaries](./scope-delegation-slicing.md#multi-repository-boundaries)
    and/or [work slicing](./scope-delegation-slicing.md#work-slicing).
12. The next action crosses an external target or material effect boundary:
    [external system boundary](./risk-external-and-capability.md#external-system-boundary)
    then [risk and side effects](./risk-external-and-capability.md#risk-and-side-effects).
13. A named load-bearing capability remains unknown after normal inventory:
    [runtime capability check](./risk-external-and-capability.md#runtime-capability-check).
14. Resolve ownership through
    [delegation and join](./scope-delegation-slicing.md#delegation-and-join),
    then enter [approved plan execution](./execution-routing.md#approved-plan-execution)
    or the narrow owning lane/specialist.
15. Finish authoring, validation, selected or required review, separately authorized Git,
    publication, build/runtime proof, and
    [completion claim](./atomic-completion-claims.md#completion-claim-gate)
    as distinct phases.

Three event gates interrupt the ladder:

- an attempted effect failed or left ambiguous state:
  [execution recovery](./bounded-execution-recovery.md#execution-recovery-and-tool-failures);
- two materially identical attempts added no evidence, or routing oscillates:
  [loop control](./waiting-and-recovery.md#loop-control-and-escalation);
- concurrent actors may collide on mutable state:
  [parallel coordination](./scope-delegation-slicing.md#parallel-work-coordination).

## Phase Readiness

Before an owning lane acts, bind:

- exact objective and requested terminal state;
- exact target and current immutable/mutable identity;
- one owner and any required independent verdict owner;
- allowed and forbidden effects plus current authority evidence;
- separately explained Complexity and Risk inside the existing Risk field;
- inputs, dependencies, and protected invariants;
- observable exit proof, failure states, cancellation, and recovery; and
- next consumer, its acceptance rule, and likely blocker.

If one material field is missing, return to the owning gate instead of asking
the execution lane to invent it.

For multi-phase, delegated, interrupted, external, or high-risk work, keep a
compact routing ledger: phase, owner, exact target, allowed effect, exit proof,
current state, next consumer, and re-entry condition. A single ready phase needs
only its classification receipt; do not turn the ledger into universal ceremony.

## Immediate Next Action Rule

Choose the smallest action that can resolve the first unmet gate or produce the
current phase's exit proof. It must preserve the objective, stay inside the
effect ceiling, reduce a named uncertainty or obligation, and leave a readable
artifact for the next consumer. If an action cannot change the route, evidence,
or terminal state, it is not the next action.

Prefer, in order: consume already available exact evidence; perform one bounded
read; dispatch one ready independent unit; make one scoped local change; run the
narrowest claim-rejecting check; wait on the exact active obligation; or stop at
the precise authority/capability gap. Do not preload later specialists, repeat a
current gate, or optimize a future phase before the present exit proof exists.

## Early Delegation Decision

For non-fast-exit work with two or more plausible independent units, an
external wait, a required independent gate, or parent-owned integration, decide
`parallelize`, `sequence`, or `parent-only` before parent-heavy discovery.
Resolve Task Identity Before Delegation first; this decision does not itself
authorize task creation or internal subagent use.
Default to one assigned executor. Parallelize only ready, non-overlapping units
with distinct questions/deliverables, stable inputs and an explicit integration
point. Larger fan-out requires an approved task-specific budget or user approval;
only the orchestrator expands delegation. Delegation is an optimization or
independence boundary, never proof of progress. The parent retains authority,
integration, evidence assessment and claims.

A direct user request to review a local diff, branch, commit, worktree, or
named files belongs to the current agent unless the owner assigns it elsewhere;
load `reviewer`. Create another reviewer only when the user explicitly requests
an independent review or a selected workflow mandates one.

## Decision Gates

| Need now | Exact lane |
| --- | --- |
| Read governing sources | [Session bootstrap](./bootstrap-state-and-conflict.md#session-bootstrap) |
| Recover compacted or handed-off context | [Context recovery](./bootstrap-state-and-conflict.md#context-recovery) |
| Refresh mutable facts | [State synchronization](./bootstrap-state-and-conflict.md#state-synchronization) |
| Adjudicate current authoritative disagreement | [Conflict resolution](./bootstrap-state-and-conflict.md#conflict-resolution) |
| Clarify initial request or mixed phases | [Request intake](./request-intake.md#request-intake) |
| Bind a material objective | [Objective lock](./objective-and-plan.md#objective-lock) |
| Pressure-test a proposed direction | [Idea challenge](./objective-and-plan.md#idea-challenge) |
| Bind an exact high-impact plan | [Plan acceptance](./objective-and-plan.md#plan-acceptance) |
| Map accepted plan and resulting diff both ways | [Plan conformance](./objective-and-plan.md#plan-conformance) |
| Classify a material delta | [Scope change control](./scope-delegation-slicing.md#scope-change-control) |
| Prevent collisions among active actors | [Parallel work coordination](./scope-delegation-slicing.md#parallel-work-coordination) |
| Split work into reviewable outcomes | [Work slicing](./scope-delegation-slicing.md#work-slicing) |
| Bound work across repositories | [Multi-repository boundaries](./scope-delegation-slicing.md#multi-repository-boundaries) |
| Resolve an external object and authority | [External system boundary](./risk-external-and-capability.md#external-system-boundary) |
| Classify material effects | [Risk and side effects](./risk-external-and-capability.md#risk-and-side-effects) |
| Bind required action acceptance | [Acceptance envelope](./risk-external-and-capability.md#acceptance-envelope) |
| Prove a load-bearing capability | [Runtime capability check](./risk-external-and-capability.md#runtime-capability-check) |
| Stop or reverse exact owned work | [Abort and unwind](./abort-and-incident.md#abort-and-unwind) |
| Contain active harm | [Incident command](./abort-and-incident.md#incident-command) |
| Establish evidence authority | [Source handling](./source-and-privacy.md#source-handling) |
| Protect sensitive evidence | [Privacy and secrets](./privacy-and-secrets.md#privacy-and-secrets) |
| Select among eligible execution surfaces | [Execution surface selection](./execution-surface-selection.md#execution-surface-selection) |
| Admit foundational authoring/review | [Orchestration conformance](./orchestration-conformance.md#orchestration-conformance) |

## Owning Lanes

| Need now | Exact lane |
| --- | --- |
| Execute an accepted plan | [Approved plan execution](./execution-routing.md#approved-plan-execution) |
| Select the narrowest execution owner | [Execution routing](./execution-routing.md#execution-routing) |
| Diagnose product behavior | [Diagnose](./diagnosis-and-discovery.md#diagnose) |
| Synthesize an unknown operational workflow | [Workflow synthesis](./diagnosis-and-discovery.md#workflow-synthesis) |
| Repair setup/toolchain failure before product behavior | [Environment tooling](./environment-and-tooling-diagnosis.md#environment-tooling) |
| Delegate, scout, and join | [Delegation and join](./scope-delegation-slicing.md#delegation-and-join) |
| Wait for an exact terminal state | [Waiting and monitoring](./waiting-and-recovery.md#waiting-and-monitoring) |
| Stop a no-evidence retry/routing loop | [Loop control and escalation](./waiting-and-recovery.md#loop-control-and-escalation) |
| Reconcile an ambiguous or partial operation | [Execution recovery and tool failures](./bounded-execution-recovery.md#execution-recovery-and-tool-failures) |
| Give current truthful status | [Status and continuity](./status-and-suspension.md#status-and-continuity) |
| Preserve a tangent resume point | [Task suspension checkpoint](./status-and-suspension.md#task-suspension-checkpoint) |
| Research current external sources | [Web research](./web-research.md#web-research) |
| Select and run claim-rejecting checks | [Validation](./validation-and-completion.md#validation) |
| Route direct review | [Review routing](./review-routing-and-coordination.md#review-routing) |
| Coordinate an explicit extra reviewer | [Review assignment and coordination](./review-routing-and-coordination.md#review-assignment-and-coordination) |
| Edit repository source or maintain instructions | [Repository editing](./repository-editing.md#repository-editing) or [instruction maintenance](./instruction-maintenance.md#instruction-maintenance) |
| Design a surface, component, state set, mock, plate, or visual direction | [Design authoring](./design-authoring.md#design-authoring) |
| Prepare an actionable transfer | [Handoffs](./handoffs.md#handoffs) |

## Companion Contracts

Load only the companion needed by the active phase.

| Need inside the active owner | Exact companion |
| --- | --- |
| Coherent mechanism, rival, and falsifier | [Planning philosophy](./planning-and-forward-analysis.md#planning-philosophy) |
| Downstream consumer and likely blocker | [Forward analysis](./planning-and-forward-analysis.md#forward-analysis) |
| Outcome-to-scope completeness | [Whole-problem check](./planning-and-forward-analysis.md#whole-problem-check) |
| Bounded ownership or dependency map | [Zoom out](./diagnosis-and-discovery.md#zoom-out) |
| Bounded factual inventory | [Bounded scouting](./diagnosis-and-discovery.md#bounded-scouting) |
| Shared phase schema | [Phase contract](./workflow-contracts.md#phase-contract) |
| Shared terminal-result schema | [Result contract](./workflow-contracts.md#result-contract) |
| Shared delegated-unit schema | [Dispatch contract](./workflow-contracts.md#dispatch-contract) |
| Shared observation schema | [Wait contract](./workflow-contracts.md#wait-contract) |
| Shared material-delta schema | [Scope delta contract](./workflow-contracts.md#scope-delta-contract) |
| Shared transfer schema | [Handoff contract](./workflow-contracts.md#handoff-contract) |
| Claim-to-proof mapping and source authority | [Evidence ledger](./source-and-privacy.md#evidence-and-verification-ledger) |
| Sanitized evidence transfer | [Source privacy handoff](./source-and-privacy.md#source-privacy-handoff) |
| Temporary artifact/process ownership | [Resource lifecycle](./resource-lifecycle.md#resource-lifecycle) |
| Parent gate admission before critic/authoring/own-work review | [Orchestration conformance](./orchestration-conformance.md#orchestration-conformance) |
| Bidirectional plan-to-diff proof | [Plan conformance](./objective-and-plan.md#plan-conformance) |
| Validation evidence admitted to the next phase | [Validation completion boundary](./validation-and-completion.md#validation-completion-boundary) |
| Stable neutral packet for another reviewer | [Reviewer handoff](./review-routing-and-coordination.md#reviewer-handoff) |
| Explicit independent final judgment | [Closeout review](./review-routing-and-coordination.md#closeout-review) |
| Atomic final wording | [Completion claim gate](./atomic-completion-claims.md#completion-claim-gate) |



## Specialist Routing

For recurring maintainer work, the [workflow index](../../../../docs/maintainer-workflows.md)
links existing model/harness, admission, build, UI, terminal and storage owners
and their reusable scripts. Use the existing owner before inventing a coordinator.

- Code, scripts, configuration, tests, docs, or instructions:
  [`code-authoring`](../../code-authoring/SKILL.md).
- Stable local diff, branch, commit, or named-file verdict:
  [`reviewer`](../../reviewer/SKILL.md).
- Branch, worktree, commit, push, rebase, or history mechanics:
  [`git-worktree`](../../git-worktree/SKILL.md).
- GitHub reads or writes: [`github-workflow`](../../github-workflow/SKILL.md).
- Build, package, update, install, restart, rollback, cleanup, or live app proof:
  [`codex-desktop-custom-build`](../../codex-desktop-custom-build/SKILL.md).
- Other external provider, named model/session, or CLI council work:
  [`cross-harness-workflow`](../../cross-harness-workflow/SKILL.md).
- Skill routing, mirrors, or behavioral evaluation:
  [`skill-quality-evals`](../../skill-quality-evals/SKILL.md).
- Read-only improvement audit, backlog, or later execution plan:
  [`improve`](../../improve/SKILL.md).

Choose the execution surface through
[execution surface selection](./execution-surface-selection.md#execution-surface-selection).
Preserve a user-selected session or surface when admitted. Runtime-specific
headed UI coordinates, terminal latches, launch syntax, model identity, and
session mechanics stay with the active runtime adapter or specialist.

## Frequently Confused Boundaries

Use the [boundary index](./bootstrap-state-and-conflict.md) only when two workflow owners could apply.

## Re-entry And Closeout

Re-enter after a user correction, target move, failed/ambiguous effect, scope or
authority delta, reviewer result, Git/remote transition, build/install/restart
transition, or new evidence that changes a claim. Do not repeat gates whose
material inputs and outcomes remain current.

Close with atomic states: inspected, changed locally, validated, reviewed,
committed, pushed, built, installed, restarted, runtime-observed, rolled back,
or cleaned. Name skipped proof and residual artifacts. Never let a later state
imply an earlier or adjacent one without its exact evidence.
