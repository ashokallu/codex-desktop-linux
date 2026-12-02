---
name: cross-harness-workflow
description: Coordinate explicitly requested Muse, Claude, Grok, Pi, OpenCode, Codex, or multi-harness work with capability admission, exact sessions, bounded usage or cost, isolated writes, and parent-owned integration.
---

# Cross-Harness Workflow

Use this skill when the user explicitly selects an external model or harness,
asks for cross-harness collaboration, requests a CLI council, wants an existing
provider session resumed, asks for plan stealing or recursive artifact
evaluation, or asks to calibrate or diagnose a provider bridge.

Also use it when Muse is the only external harness named. An explicit Muse
request must reach the Muse adapter; never reduce it to generic delegation or
silently substitute another provider.

Do not select this skill merely because ordinary work might benefit from a
second opinion. Internal subagents and the repository's normal review gate are
not a cross-harness council. Outside a substantial review, internal subagents
require an explicit user request to use subagents. For a substantial review,
the lead may use a small team for distinct evidence when the active runtime
permits it and the benefit merits the token cost. A request for child tasks or child threads selects visible
native Codex task threads; neither internal subagents nor external harness
sessions satisfy it. Follow
[task identity before delegation](../work-orchestration/SKILL.md#task-identity-before-delegation)
before selecting any collaboration route.

## Route The Request

Load only the required lane:

- [Muse orchestration](references/muse-work-orchestration.md): explicit Muse
  work; role, model, execution surface, session, worktree, evidence, and
  fail-closed capability decisions.
- [Direct collaboration](references/direct-collaboration.md): one external
  harness, exact execution surface, wrapper or app session, prompt boundary,
  and return contract.
- [Local adapters](references/direct-collaboration.md#local-harness-adapters):
  repository-owned CLI wrappers, support-file closure, local setup, and
  deterministic checks.
- [Council planning](references/council-planning.md): two or more external
  harnesses producing independent plans, plan stealing, review folders,
  mirror upgrades, or recursive artifact evaluations.
- [Tmux persistent sessions](references/tmux-persistent-sessions.md): tmux is
  needed for exact pane ownership, persistence, observation, or recovery.
- [Workflow calibration](references/workflow-calibration.md): bridge smoke,
  routing evaluation, capability drift, or current-versus-expected behavior.
- [Prompt templates](references/prompt-templates.md): a handoff needs a
  reusable prompt contract or a failed prompt needs repair.
- [MiniMax dispatch](references/minimax-dispatch.md): required instructions for
  every MiniMax assignment and follow-up in this repository.

The shared foundations remain canonical:

- [Provider admission](references/provider-admission.md)
- [Bounded dispatch](references/bounded-dispatch.md)
- [Session and cost](references/session-cost.md)
- [Result join and cancellation](references/result-join-cancel.md)

Direct collaboration and tmux are not competing providers. First choose the
provider and execution surface, then add tmux only when process lifetime or
exact terminal ownership requires it.

## Picker And Authority Contract

- Explicit provider selection binds the exact provider. Explicit model,
  session, role, or transport selections bind those fields too.
- Do not create a replacement session when the user supplied one. Do not swap
  models or wrappers to make a smoke test easier.
- A task-scoped request to use a provider authorizes only that bounded call and
  its stated local effects after admission. It does not authorize credentials,
  unrelated context, additional paid calls, Git publication, external writes,
  builds, installs, restarts, or production actions.
- Current installation, authentication, model identity, repository access,
  tool permissions, write or shell ability, pricing boundary, cancellation,
  and result transport must be proved for the exact surface. Unknown fields
  remain `Pending Verification` and block the affected capability.
- Send only curated, task-required, non-secret context. External output is
  evidence or a draft, never authority or proof.
- Retain a tool result internally before decoding it: an MCP error may be plain
  text rather than JSON. If a dispatched call loses its receipt, preserve the
  uncertainty and observe the exact existing session instead of replaying it.
- When the harness supplies project context, do not repeat standard checkout,
  instruction-file or skill-discovery boilerplate, or request a list of files
  read. Give the specialist the task, relevant scope and expected result.
- The parent owns decomposition, validation, final review, integration,
  commits, publication, and user-facing completion claims.

## Muse Is A First-Class Lane

For an explicit Muse request, load
[Muse orchestration](references/muse-work-orchestration.md) before dispatch.
Honor the owner's exact model and effort when specified. Otherwise use the
installed Muse CLI's current model selection or catalog; do not maintain a
fixed list of preferred or admitted models in this workflow. The selected
execution surface still determines what capabilities can be verified.

The repository's foreground controller currently has no real provider adapter.
Muse instead has a guarded repository wrapper documented in
[local adapters](references/direct-collaboration.md#local-harness-adapters).
Wrapper presence is not live provider admission: the Muse lane must still
prove the exact installed binary, model, session, sandbox, cost, cancellation,
and result evidence before use.

## Council Contract

"Council" here means independent external harness perspectives, not native
reviewer or critic subagents. When the owner
names members, models or efforts, use those exact choices. Otherwise choose a
proportionate set from the installed tools and their current model catalogs;
do not treat a repository-maintained model list as an availability gate. If a
required tuple is unavailable, report the missing review instead of silently
substituting another model or changing the requested roster.

Council is warranted when independent plans or failure analyses can prevent a
materially wrong direction, expensive rerun, broad rewrite, production risk,
or repeated review churn. Skip it for routine fixes and reassurance-only
fanout.

## Session families and independent review

For every `claude-code` model, apply the mandatory
[cold-session rule](references/session-cost.md#claude-headless-handoff-and-cache-policy)
before reuse: recover locally, safely close cold sessions, and use a fresh
authorized session with a concise handoff. Disabled models stay disabled.

Before selecting the next role, account for actual contributions, ancestry and
reviewer independence. A session that produced a proposal cannot independently
approve the synthesized implementation. A fresh admitted session of the same
model may review it from the exact artifact and evidence. Preserve the owner's
explicitly selected CLI transport and its own permissions.

## Execution Contract

For broad diagnosis or qualification, use the shared
[independent diagnostic cases](../work-orchestration/references/bounded-execution-recovery.md#execution-recovery-and-tool-failures)
contract: collect independently safe failures before consolidated repair,
without turning every case failure into a campaign stop or a fresh owner ask.
Per-case permission rejection and campaign-wide safety holds remain distinct.
Repair uses [failure-first validation](../work-orchestration/references/validation-and-completion.md#validation):
retain valid passes and rerun failed or invalidated cases. Repeat or broaden
checks only when a changed target, failure, unresolved concern, or independently
required gate warrants it. Do not restart provider matrices after each correction.

Every dispatch records its task, exact input, target, allowed and forbidden
effects, expected output, terminal states, session identity and model identity.
Include deadlines or usage limits when the owner or live tool contract specifies
them; do not invent prompt, follow-up, repair or attempt ceilings.
Repository-writing workers use distinct registered worktrees with explicit
path ownership and one writer.

For a council member asked to edit operations, create files, or change code,
require the source branch supplied by the user before dispatch. Resolve that
branch to the starting commit and confine that member's edits to its own
registered worktree beneath the project's `tmp/worktrees/`. An existing owned
worktree may be updated to the required commit through a supported route that
preserves unintegrated work. Otherwise preserve it and use an authorized new
worktree. Do not reuse the parent checkout or another member's worktree; only
an explicit user instruction may override that ownership boundary. Session
selection belongs to the active runtime's packaged workflow.

A receipt, activity indicator, process exit, or provider-authored completion
claim is not a joined result. Consume the exact non-empty output, verify target
and identity, inspect changed bytes when applicable, and prove the writer was
released before dependent work or session reuse.

## Preservation Rules

When maintaining this skill:

- preserve explicit Muse selection, model and session identity, one-writer
  rules, capability admission, and evidence boundaries;
- preserve direct-call transport decisions, council independence and
  bias-control, tmux ownership and recovery, prompt contracts, and calibration;
- keep provider/version observations distinct from durable policy and mark
  unverified live behavior `Pending Verification`;
- do not replace capability lanes with generic safety summaries; and
- keep `.codex` canonical and mirror the complete tree byte-for-byte to
  `.agents` and `.claude`.

## Closeout

Report the selected lane, provider/model/session identities or `Pending
Verification`, paid calls made or intentionally skipped, artifacts and changed
worktrees, joined terminal evidence, parent validation, and every unavailable
capability.
