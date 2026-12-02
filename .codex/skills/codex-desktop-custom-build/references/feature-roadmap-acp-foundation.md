<!-- markdownlint-disable MD013 -->

# Accepted Feature Contract

This reference preserves the accepted scope, rationale, invariants and proof
requirements extracted from the roadmap. Read the [roadmap index](feature-request-roadmap.md),
[implemented register](feature-roadmap-implemented.md) and
[pending register](feature-roadmap-pending.md) for reconciled status.
Dated observations below are historical evidence, not current runtime authority.
The [implementation pipeline](feature-implementation-pipeline.md) owns scheduling.

## FR-10 ACP Parallel-Work Foundation

The reader-oriented
[ACP cross-harness architecture](../../../../docs/agents/acp-cross-harness-architecture.md)
maps the owners below without duplicating this roadmap. This section and the
implementation pipeline remain canonical.

### Accepted Outcome And Dependency Role

FR-10 is the current foundational feature because it can remove repeated
provider-specific session and event handling before independent workhorses are
used to clear the remaining backlog. Desktop and CLI share one logical ACP v1
client/control core with thin host adapters. The core exposes one
transport-neutral northbound lifecycle for initialize, create session, prompt,
observe, cancel, resume, and close while normalizing terminal evidence.

Each job retains an exact session binding even when one protocol connection can
carry several sessions. Connection reuse is permitted only when cancellation,
authentication, event attribution, cleanup, and failure isolation remain exact.
Capability negotiation may reduce authority but never grant it.

ACP is necessary but not sufficient for safe parallel repository work. The
consuming repository adapter must additionally create or bind one exact
worktree per writable job, give it one writer, enforce filesystem/network/tool/
process/spend ceilings, retain an exact job/session/worktree/result ledger, and
leave validation plus integration to the parent. FR-6 is a native task inbox
feature and is not a prerequisite for external ACP workhorse concurrency.

### Binding Ownership And Safety Boundary

The effective authority for every ACP operation is the intersection of the
parent action authority, host policy ceiling, core allowlist, admitted adapter
capability, and OS-enforced sandbox. Missing, expired, unresolved, or
contradictory authority fails closed. Protocol availability, registry presence,
an agent capability advertisement, or an ACP permission request never admits a
provider or authorizes an action.

Keep these responsibilities separate:

- the shared core owns protocol lifecycle, capability reduction, exact session
  and event attribution, bounded evidence, cancellation state, and cleanup-safe
  terminal results;
- the consuming repository adapter owns provider selection and invocation,
  authentication, spend, process and descendant supervision, worktree
  isolation, persistence, normalized provider evidence, and per-role admission;
- the parent Codex owner retains plans, authorization, final synthesis,
  validation and review verdicts, repository integration, Git, publication,
  builds, installation, restarts, and external actions; and
- current wrapper/controller paths remain the operational baseline and rollback
  route until an exact ACP path has equivalent or stronger evidence for its
  admitted role.

Cancellation is incomplete until the exact job and descendants stop, the
worktree/result state is reconciled, and cleanup plus terminal evidence is
recorded. Unknown or malformed events retain only bounded secret-safe metadata,
keep the result incomplete, and never become apparent success. A supervisor
must remain able to detect and reap orphaned descendants after host or core
loss.

### Ordered Foundation Phases

1. **Phase A, provider-free core conformance.** Map the current controller,
   CLI, and future Desktop host boundaries. In a bounded logic lab, prove the
   ACP v1 lifecycle, capability reduction, exact concurrent session/event
   attribution, unsupported-capability rejection, malformed or reordered event
   handling, timeout, cancellation, host/core loss, descendant cleanup, and
   terminal result reconciliation. This phase starts no provider and creates no
   writable repository worktree.
2. **Phase B, one adapter admission.** Under separate authority, bind one pinned
   ACP adapter and prove its exact executable, authentication boundary,
   requested/effective identity, capabilities, containment, spend reporting,
   session continuation, cancellation, cleanup, and wrapper comparison. Success
   admits only that adapter for one bounded role.
3. **Phase C, parallel-work gate.** Run two disjoint, parent-approved tasks in
   two exact worktrees with one writer each. Prove neither worker can mutate the
   parent checkout or its sibling, both terminal results are complete and
   attributable, cancellation/reaping is exact, and the parent can review and
   integrate either result independently. Only this gate unlocks parallel
   backlog fan-out.
4. **Phase D, Desktop task surface.** Reuse the same control core from
   a disabled-by-default Desktop feature. The Claude-first read-only slice and
   shared child-session surface now exist. Additional agents enter through
   their own current Desktop admission records, not the historical OpenCode
   Phase B/C pin. Preserve attributable multi-turn conversations and exact roles.
   Offer isolated-worktree and direct current-branch writing only after each
   distinct role is admitted. Do not fork policy, session, registry, or
   evidence implementations between hosts.

### Phase D Task Experience And Direct-Branch Contract

The accepted design includes Settings eligibility controls; the implemented
composer picker uses host-reported per-route eligibility and exact turn
selection. Neither a checkbox nor an enabled entry grants provider, spend, or
write authority. Current Desktop OpenCode routes have their own records; the
historical Phase B/C pin is not their admission. Agent selection, workspace mode, and
the target are visible per task before a session starts. Worktree mode creates
one isolated checkout per writable session and remains the parallel default.
Direct-branch mode means writing to the task's existing named branch in its
current checkout, not creating another worktree on the same branch. Mode and
target are immutable for one session; switching either starts a new session.
There is no silent worktree-to-branch fallback.

The task shows the selected agent, effective provider/model, mode, exact
repository/branch or worktree, session state, cost observation when available,
and an attributable conversation. The user can send follow-up prompts directly
to the ACP agent; Codex-origin prompts are separately labeled. Streaming
updates and permission requests remain visible, cancellation is explicit, and
the final result links to a reviewable diff. No hidden Codex-only messaging,
automatic commit, merge, push, rollback, or deletion is part of this mode.
Cancellation is not complete until descendants and workspace state reconcile.

Each ACP session is an ACP child session of the initiating Codex task, not
an ordinary Codex thread with a borrowed ID. It has a stable task identity and
parent relationship, appears in the current task and task list, and supports
task-like open, read, wait, direct message, interrupt, and terminal-result
operations through one task-facing plane. The same child is addressable by the
user and Codex; every message records which actor sent it. Reopening the child
must recover its conversation and exact ACP session binding, or show a
reconciliation-required state instead of creating a duplicate. The parent
joins one non-empty terminal result before treating delegated work as done.
Multiple children are allowed only under their admitted workspace and writer
ownership rules; an ACP child session does not itself require a new worktree.

Direct-branch admission requires the exact branch, HEAD, checkout identity and
clean starting status; one exclusive checkout writer; scoped writable paths
with OS-enforced containment; collision detection for user/peer edits, branch
or HEAD drift and symlink changes; and a durable before/after evidence bundle.
On collision, stop writes and preserve changes for human review rather than
resetting the checkout. The existing linked-worktree OpenCode admission is
not valid for this mode. A separate role, adapter binding and live proof must
precede a branch-writing capability claim. Other agents remain ineligible
until separately admitted.

A user-authorized local-only dogfood probe may produce partial evidence before
strict-final convergence, but it does not skip or close an ordered phase. Phase
B converted the earlier OpenCode probes into one exact admission: executable,
provider, model, role, selected-entry authentication, capabilities, isolated
Meta-only egress, post-request spend checks, concurrent session attribution,
cancellation, process-restart resume, cleanup, and source-level wrapper
comparison are bound and proved together. A provider-enforced hard cost ceiling
remains unavailable; that limitation narrows the admitted role rather than
silently becoming stronger evidence.

### Current Decision And Next Owner

FR-10 remains accepted and partially delivered. Phase A is `mechanism-proved`;
Phase B is `port-ready` only for pinned OpenCode in its historical role;
Phase C is `mechanism-accepted` for its historical pin. Their
[closure records](feature-implementation-pipeline.md#fr-10-phase-c-closure-record)
do not admit current Desktop routes.

The shared host, composer selection, direct messages and durable child activity
are implemented. Native isolated-worktree ingress also exists in source; it
requires a main-owned origin, an exact turn write ceiling, a Workhorse seat and
both admission stages. An owner-panel Stage-B-pending ladder is not that grant.
Direct current-branch writing remains separately unadmitted.

The [pending admission register](feature-roadmap-pending.md#installed-write-admission)
replaces the historical September 22 per-agent matrix. All seven recorded
write routes have Stage B pending at the October 1 reconciliation; even a
recorded Stage A pass requires current signature and runtime-byte verification.
No historical Claude pass, shared helper or configured seat transfers admission.

Next ownership is the per-agent source qualification and installed acceptance
lane, followed by the separately selected UX, eligibility, recovery or Muse
increments in the pending register. Do not restart implemented shared UI work
or treat a packaged feature as complete Phase D acceptance.
