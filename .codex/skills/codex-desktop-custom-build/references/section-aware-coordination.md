<!-- markdownlint-disable MD013 -->
<!-- Last verified: 2026-09-02 (FR-7 lossless result and history boundary) -->

# Section-Aware Coordination Workflows

```text
Type: companion design contract
Use when: designing, implementing, reviewing or accepting FR-8 section-aware
          coordination, or deciding whether existing peers or new children
          should form a coordinated task group
Skip when: performing ordinary live task coordination with only currently
           advertised operations
Owns: native section model, optional organization and lifecycle rationale,
      topology selection, synchronous/asynchronous/hybrid scheduling semantics,
      explicit group fan-out/fan-in, and section/group/relationship distinctions
Does not own: current live tool availability, inbox transport, history pagination,
              task ancestry, repository worktrees or implementation field names
Allowed side effects: none; this reference records an accepted future contract
Inputs: exact section identity, user-authorized membership snapshot, coordinator
        identity, member roles and required result set
Exit states: topology selected | design returned to roadmap | blocked
Outputs: one explicit topology, scheduling mode, membership version and join plan
Re-enter when: membership, required results, task ownership, section placement,
               inbox semantics or live capability changes
```

This reference explains the supported sidebar setup orders, the two task-group
creation topologies and how a future coordinator should schedule the resulting
work. It is design authority, not a claim that the operations are installed.
Until the roadmap marks the public operations live, agents must use only the
task capabilities actually advertised in their current task and must not
simulate group persistence with memory, Computer Use, titles or private task
storage.

The canonical feature status, implementation order and acceptance owner remain
in [the section-coordination roadmap contract](feature-roadmap-section-coordination.md#fr-8-next-increment-section-aware-coordination).

## Current Native Section Model

Current alpha114 public schemas establish these separate identities:

| Surface | Current public evidence | Claim ceiling |
| --- | --- | --- |
| Custom section | Created from a name and returned with a section ID and ordered item keys | The schema does not encode project scoping; cross-project behavior is not proved by the current one-project machine |
| Project | Has its own project ID, path/host and repository metadata and may be moved as a project entry into a section | A project entry inside a section does not make the section project-owned and does not move the project's tasks |
| Codex task | Retains its own project ID, cwd, host and execution environment and may be moved independently into a section | Moving the task changes sidebar placement only; it does not change project, checkout, parentage or terminal ownership |
| ChatGPT conversation | May be represented in section ordering and can exist with no project ID | The current structured plane does not expose an exact move operation for a ChatGPT conversation, so placement remains `Pending Verification` |
| Section deletion | Removes the custom section while its tasks and projects remain available outside it | Deletion is not archival or task deletion |

Task creation still chooses a project or projectless environment separately and
does not currently accept a section target. A section may therefore organize
work related to one project, several projects, or projectless conversations in
the future contract, but it never supplies the execution target. The current
public schema does not encode project scoping for section identity; actual
mixed-project membership remains `Pending Verification` until source or live
acceptance proves it.

The user-observed UI paths `New chat in <section>` and `Archive all chats` are
useful product observations, not yet public contract evidence for project
selection, atomicity, partial failure or per-task readback.

## When Sections Help And When They Do Not

Use a section when shared sidebar locality materially helps a person supervise
a campaign, acceptance run, group of specialists or long-lived topic. A
section can exist before the coordinator, be added after a standalone task has
started, or remain presentation-only with no coordination group.

Do not require a section for an ordinary standalone task, one coordinator with
native children whose sidebar locality does not matter, headed terminals,
subagents, headless harnesses or unrelated feature work. Those resources keep
their existing owners and lifecycles. Section support is a quality-of-life
layer over exact task identity, never a prerequisite for useful coordination.

## Sidebar Setup Order Versus Coordination Topology

Sidebar setup order and task relationship order answer different questions:

- **Section first, coordinator next:** create or select the section, create the
  coordinator in it, then create native children or authorize existing peers.
  The section may predate every task in the campaign.
- **Coordinator first, section later:** start with a standalone project task,
  create a section when the work expands, and move the coordinator there.
  Future children may inherit that placement under Capability A; existing
  children do not move implicitly.
- **Threads first, coordinator next:** place existing independent specialists
  together, then explicitly authorize one membership snapshot under Capability
  B. Sidebar colocation does not rewrite ancestry.
- **No section:** retain ordinary standalone or native parent-child behavior.

The sections-first and coordinator-first sidebar workflows can both use the
coordinator-first task topology below. Moving or creating the visual container
does not decide who created whom.

## Why Both Creation Orders Matter

### Coordinator First, Children Next

Use this topology for new, bounded work whose decomposition is known when the
coordinator starts. The coordinator creates native children, retains their
canonical identities and owns every join.

Advantages:

- native parent-child relationships provide durable discovery and rehydration;
- child ownership, cleanup and result consumption are unambiguous;
- the coordinator can assign exact, non-overlapping work before dispatch; and
- Capability A can place each new child into the coordinator's custom section
  without changing its project, checkout, permissions or native ancestry.

Limitations:

- it does not reuse valuable context already accumulated in independent tasks;
- recreating existing specialists as children duplicates history and work; and
- section inheritance organizes the sidebar but does not authorize new peer
  messaging or convert section membership into a relationship.

### Threads First, Coordinator Next

Use this topology when independent long-lived tasks already exist and their
history, specialization or user interaction should be preserved. The user
explicitly authorizes one exact section snapshot as a coordination group.

Advantages:

- the coordinator can fan work out to the existing six or more specialists
  without recreating them or losing their histories;
- the user may assemble and rearrange the sidebar before choosing a
  coordinator; and
- existing peers remain independently usable before, during and after group
  coordination.

Limitations:

- section membership is discovery only and cannot prove authority;
- existing peers do not become native children and never appear in the
  coordinator's created-task relationship; and
- durable coordination needs a separate group identity, membership version and
  per-delivery join ledger. Remembered task IDs or a copied prompt are not a
  substitute.

The coordinator does not "take over" existing tasks. It receives bounded
authority to coordinate the explicitly selected peers while their ancestry,
project, workspace, archive state and user ownership remain unchanged.

### Hybrid

Use a hybrid when some useful peers already exist but the current objective
also needs temporary bounded workers. Existing peers enter through Capability
B; new workers remain native children and may enter the same section through
Capability A. The group records each member's role without relabelling peers as
children or children as adopted peers.

This is the target for complex real work: preserve durable specialist context,
add disposable workers only where needed, and join both through one explicit
result plan.

## Topology Decision Table

| Situation | Preferred topology | Durable identity | Section behavior | Main tradeoff |
| --- | --- | --- | --- | --- |
| New bounded decomposition | Coordinator first | Native parent-child relationship | Children inherit or target one custom section explicitly | Strong ownership; no reuse of older peer context |
| Existing specialist tasks | Threads first | Explicit section-backed group membership | Exact section snapshot seeds proposed membership only | Preserves history; requires separate authorization and rehydration |
| Existing peers plus temporary workers | Hybrid | Group membership plus native relationships | Both may be displayed together without merging identities | Strongest flexibility; most join bookkeeping |
| Presentation-only organization | No coordination group | Section membership only | Ordinary sidebar grouping | No authority to send, wait, archive or broadcast |

## Bootstrap The Roster Before Dispatching Work

Role discovery and task execution are different phases. Establishing that six
repo tasks exist and naming their responsibilities does not require each task
to message every other task.

Use this default for a threads-first or hybrid group:

1. Resolve the exact section and membership snapshot.
2. Read every selected member by exact task and host identity. Use one to three
   newest turns for orientation; when complete history is required, drain that
   task's own cursor to `hasMore=false` under a declared budget.
3. Build one coordinator-owned roster containing task identity, role, evidence
   source, capability boundary and contact route.
4. Send no social introduction or `wave back` prompt merely to prove that the
   roster exists. Read-only synthesis may end here.
5. Dispatch only a concrete dependency, question, evidence request or bounded
   work item. One coordinator owns every resulting join.

This keeps setup linear in the number of members. Adding a seventh specialist
requires one roster read, not six new introductions plus six replies. The
coordinator may publish a bounded role brief to the group only when the user
requests it or a later task needs that context; the brief is not authority to
broadcast work.

When the user explicitly requests two-way introductions, use directed
asynchronous rounds rather than reciprocal synchronous waits:

- round one sends the introductions and records each destination turn/cursor;
- every recipient returns its acknowledgement as its own terminal result;
- if a distinct return message is still required, send it only after the
  recipient turn can close and record it as a new delivery with a later join;
  and
- no task waits on another task whose completion currently depends on the
  waiting task's own turn closing.

Without an FR-6 delivery identity, several sends that enter one busy task turn
cannot be proved individually acknowledged from that shared turn ID. Preserve
each accepted send separately and keep per-message acknowledgement
`Pending Verification` instead of declaring the whole handshake complete.

## Scheduling Modes

Task dispatch is asynchronous at the transport boundary. "Synchronous" and
"asynchronous" describe when the coordinator establishes a join barrier, not
whether a message call blocks the recipient's execution or mailbox.

### Synchronous Join

Use when the coordinator cannot make the next material decision until every
required member returns.

1. Resolve the exact authorized membership version and required member set.
2. Capture each member's baseline cursor.
3. Dispatch one correlated delivery to each selected member.
4. Open one parent-owned join obligation per accepted delivery.
5. Wait and drain changed cursors until every required member has a non-empty
   terminal result or an explicit member-scoped terminal error.
6. Synthesize only after the barrier is complete.

Synchronous join does not mean sequential dispatch. Fan-out should remain
concurrent so six independent workers can progress together.

### Asynchronous Join

Use when the coordinator has orthogonal work that cannot affect the dispatched
scope and does not depend on its results.

1. Perform the same exact dispatch and join registration as synchronous mode.
2. Record one later-join checkpoint containing the group version, required
   deliveries, task/turn/cursor identities and the material work that remains
   independent.
3. Continue only that orthogonal work.
4. Return to the retained joins at the declared checkpoint, drain every changed
   cursor and consume every required non-empty final before dependent work.

The coordinator may not forget a join because it became busy elsewhere.
Compaction, restart or a new turn must rehydrate the group and outstanding
joins through the public contract.

### Hybrid Fan-Out/Fan-In

Use when some results are immediate prerequisites while others can arrive
later. Partition the required results before dispatch:

- **barrier set:** all members whose results gate the next decision;
- **deferred set:** results required only at a named later checkpoint; and
- **advisory set:** optional results that may refine but cannot silently block
  the accepted objective.

Every delivery still gets its own join record. A result cannot move between
sets merely because it is slow, inconvenient or asks for user input.

## Explicit Broadcast And Scatter/Gather

Section membership must never trigger an implicit broadcast. An authorized
group fan-out is a bounded collection of individually addressed deliveries,
not one atomic section-wide side effect.

For a user request such as "ask all six tasks this question and summarize":

1. Read the exact group and membership version. Do not enumerate the current
   sidebar and silently include new members.
2. Resolve the selected six canonical task and host identities.
3. Allocate one group correlation ID and one distinct delivery ID per member.
4. Capture a baseline cursor for every target before its send.
5. Send the same question or a clearly recorded member-specific variant to
   each exact target. One member's rejection cannot suppress valid siblings.
6. Persist the accepted destination, returned turn identity and wait cursor as
   one outstanding join per member.
7. Wait through the public bounded multi-target surface. After every wake,
   consume every changed target rather than only the last completion.
8. Treat empty projections as unread outcomes, not successful finals. Continue
   through the exact retained cursor or report the member-scoped blocker.
9. Produce the synthesis only when the declared barrier is satisfied. Preserve
   dissent, errors and missing members instead of inventing consensus.

Simultaneous completions must accumulate as distinct results. A later message
to the coordinator or another member cannot overwrite, acknowledge or complete
an earlier outstanding join. That deterministic delivery behavior is owned by
FR-6; FR-8 consumes it and does not reimplement an inbox.

## Busy Tasks, Peer Messages And Questions

Recipient execution state is advisory. Do not poll until a member becomes idle
before sending. A busy task may continue its current work while the FR-6 inbox
accepts an independently identified delivery. Likewise, X waiting on Z must
not stop Y from sending a new message to X.

Waiting is correlation-specific:

- waiting for delivery `d1` does not block mailbox ingestion of `d2`;
- completion of `d2` does not satisfy the join for `d1`;
- unrelated unread messages remain unread until their own consumer reads them;
  and
- backpressure or unavailability returns an explicit per-delivery rejection,
  never silent loss or title-based rerouting.

A structured user question remains owned by the exact member that asked it.
The coordinator records that member as `needs_attention`, does not answer,
mirror, default or replace the question, and pauses only dependent synthesis.
Independent peers and orthogonal coordinator work may continue. A required
member's unresolved question keeps its declared barrier open until the user or
member produces a terminal result.

## Membership And Rehydration

Keep these concepts independent:

| Surface | What it proves | What it never proves |
| --- | --- | --- |
| Native relationship | The coordinator created this child | Sidebar placement or authority over an existing peer |
| Section membership | The task is presented in this custom section | Parentage, broadcast consent or outstanding work |
| Coordination group | This membership version is user-authorized for bounded coordination | Archive, retitle, relocation or ancestry mutation authority |
| Dispatch/join ledger | This exact delivery still needs a terminal result | General permission over the member or unrelated messages |

Project/environment identity is a fifth independent surface. It proves where a
task executes and which saved checkout or worktree it uses; it never proves
section membership or group authority. Section placement likewise never
selects or repairs a project's cwd, host, branch or environment.

Membership refresh is explicit and versioned:

- a new section member is reported as added but unauthorized;
- a removed member receives no new group sends after reconciliation, while its
  already accepted joins remain open;
- a renamed or reordered item retains identity only through its exact task and
  host keys; and
- deleting the section never deletes tasks, rewrites ancestry or discards
  outstanding results.

## Relocation And Campaign Closeout

Relocation is explicit and identity-preserving:

- moving the coordinator moves only that exact task by default;
- moving an authorized group requires an explicit frozen membership version
  and returns one result per member;
- a newly added section member is not included in that group move; and
- outstanding deliveries and joins remain bound to their exact tasks even when
  a member leaves the section.

A section-backed campaign closes in phases rather than treating one sidebar
button as transaction authority:

1. Freeze the exact final membership version and stop new group dispatch.
2. Drain every required result and leave structured user questions with their
   exact owners.
3. Archive only the authorized completed members, recording one public result
   per task. Archive the coordinator last after its final synthesis and
   closeout record are durable.
4. Prove the archived members are no longer active and no required join became
   unread or unavailable.
5. Delete the section container separately and prove its tasks/projects were
   not deleted.

If a task is added after the freeze, a required member still needs attention,
or an archive outcome is uncertain, stop the closeout with the exact residual
state. Current UI `Archive all chats` atomicity and partial-failure semantics
remain `Pending Verification`; future FR-8 support must expose exact public
results rather than infer success from the section disappearing.

## Dependencies And Boundaries

- **FR-6 durable inbox:** owns concurrent delivery, acknowledgement,
  correlation, backpressure and the X/Y/Z non-blocking mailbox contract.
- **FR-7 result/history reads:** owns lossless bounded continuation of one
  canonical completed final plus paginated and batched history retrieval. A
  result reference or history batch is not a group registry or join ledger.
- **FR-8 Capability A:** owns coordinator-first child placement only.
- **FR-8 Capability B:** owns user-authorized existing-peer groups,
  rehydration and membership versions.

Current exact `list`, `read`, `wait` and `send` operations can manually address
known peers when they are advertised. They do not provide durable group
rehydration, section inheritance or broad authorization. Agents must report
that boundary instead of presenting a hand-maintained list as implemented
FR-8.

## Anti-Goals

- No automatic broadcast because tasks share a section.
- No all-to-all introduction or `wave back` mesh as group bootstrap.
- No reciprocal synchronous waits across the two directions of one handshake.
- No adoption or ancestry rewrite for existing peers.
- No child-to-parent callbacks as a substitute for parent-owned joins.
- No title, recency, sidebar order or memory substitution for exact identity.
- No private task storage, Computer Use or screenshots for group persistence.
- No global "wait until idle" lock before message delivery.
- No implicit archive, retitle, relocation or task cleanup authority.
- No second coordinator created merely because the first coordinator is busy.
- No project, host, checkout, worktree or terminal selection inferred from a
  section.
- No claim that current mixed-project membership or UI batch archival is proved
  from section schemas alone.

## Worked Workflows

### Current Public Plane, Read-Only Coordinator Bootstrap

The user places six specialists and one coordinator in a section. The
coordinator reads the exact section snapshot, reads every specialist to the
required evidence boundary, and records one role table. It sends no message
because no specialist has work to perform. Later, a user question activates a
single six-member fan-out; the coordinator retains and joins those exact
deliveries. Until FR-6 and FR-8 are live, the roster is session evidence rather
than a durable group relation, and the coordinator reports that limitation.

### Six Existing Specialists, One Synchronous Question

The user creates six durable specialist tasks, groups them in a custom section
and later creates a coordinator. The user authorizes the exact six-member
snapshot. The coordinator sends one correlated question to all six, opens six
joins, drains all completed cursors and waits for all required finals before
writing one synthesis. The peers remain independent tasks and native ancestry
does not change.

### New Workers With Orthogonal Parent Work

The coordinator creates three native children and explicitly inherits its
custom section. It dispatches independent research, records three joins and
continues preparing a result template that does not depend on the research.
At the declared join checkpoint it rehydrates the native relationships, drains
all three results and only then fills the template with child evidence.

### Hybrid Group With A User Question

Four existing specialists are authorized as peers and two new temporary
workers are native children. One peer asks the user a structured question.
The coordinator marks that exact join `needs_attention`, continues independent
joins and orthogonal work, and leaves the question with its owner. Final
synthesis remains blocked only if that peer belongs to the barrier set. No
replacement task or callback is created.

### Section-Backed Build Acceptance Campaign

The user creates one section for a new build, creates the acceptance
coordinator there and lets its native probes inherit that placement. Existing
specialist tasks may join only through an explicit authorized peer snapshot.
The coordinator retains every result and user question by exact task identity.
After final synthesis, it freezes membership, joins all required work, archives
the probes, archives itself last and deletes the section container separately.
The section improves supervision and bulk cleanup without becoming the project,
worktree, message bus or relationship authority.
