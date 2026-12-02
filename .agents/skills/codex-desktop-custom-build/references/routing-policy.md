
# Codex Desktop Custom Build

Maintain the personal ChatGPT Community build without copying volatile package
state into instructions or contaminating the packaged capability skill.

This repository is the canonical producer of this skill. Named external
harnesses may appear in acceptance references only as concrete Desktop
fixtures. Repository-specific provider invocation, admission, authentication,
spend, and process policy belongs in downstream adapters, never in this
canonical tree.

## Mandatory Entry

1. Select exactly one lane below. For source-only diagnosis, read that lane's
   applicable section; do not load build, installation or machine references
   until the inquiry actually needs their evidence or effects.
2. Before relying on installed/machine/package/updater/rollback state, read
   [shared](./shared.md) and [machine profile](./machine-profile.md),
   resolve this skill's absolute root and run its `scripts/discover-state.sh`.
   Shell discovery cannot prove live task tools; retain unknown until advertised.
3. Before implementation involving build policy, preflight, build, install or
   acceptance, read [build policy](./build-policy.md) and choose
   rapid-alpha or strict-final. Rapid alpha also reads
   [lab-first proof](./rapid-alpha-lab.md); live transitions/smokes read
   [live prerequisites](./live-test-prerequisites.md).
4. Read the [knowledge map](./knowledge-ownership-map.md) when ownership
   is unclear, not automatically after every compaction. Reuse adequately retained,
   unchanged contracts through the work-orchestration instruction ledger; reload
   missing or changed active sections. Never cache grants or acceptance evidence.
5. Before source mutation, use current AGENTS.md and discover the relevant live
   commands from README, Makefile and adjacent tests. Load complete active effect-owning
   sections and their required prerequisites before performing their actions. No instruction budget waives gates.

## Safety-Critical First Decisions

Load the complete active owning section and its required prerequisites before answering or acting. Keep these
fail-closed fallbacks eager:

- Only the user's native `Resume Computer Use` action authorizes one fresh
  lease. An agent answer, timeout, pause ID, shell/CLI input or D-Bus setter
  never resumes. Restart-before-fresh-lease enters the exact reconciliation
  contract in [live test prerequisites](./live-test-prerequisites.md).
- The owning backend checks for Resume every five seconds while paused; the
  agent also waits on `resume_ui_after_human_control`. `ui_lease_status` observes;
  `recover_human_control_notification` only restores the notification. Neither
  consumes Resume. Once cleared, acquire and release exactly one fresh lease,
  then rediscover the target. Do not ask the owner to click Resume again while
  its existing decision is pending.
- Unknown, malformed or attention-required space/runtime evidence stops work.
  The guards never authorize cleanup or app shutdown.
- Legacy is a capability-selected coordination route, not a task type. Never
  infer it from task age, ID, title, creation path, sidebar state, or static
  legacy-tool visibility. A complete native plane always wins; the legacy
  route requires an incomplete native plane plus the complete advertised
  source-bound quartet.
- Every task this workflow creates defaults to the saved Local checkout for
  this repository and the selected custom branch. A Codex-managed Worktree or
  another checkout requires an explicit user request. Verify canonical task
  placement before continuation or terminal creation; never mask a mismatch
  with a terminal `cwd` override.
- Every task uses only a complete native plane or the complete advertised
  source-bound legacy plane. Terminal uncertainty is not retry authority; no
  callback, duplicate, adoption, UI typing or private-state repair is allowed.
- Never silently close a healthy app or bypass the Chromium sandbox. A user-
  operated restart handoff ends the turn. Agent-owned handover requires the
  repository controller, a fresh explicit checkpoint and durable terminal
  readback.
- Never answer a harness login, trust, approval, password or credential prompt
  for the user.

## Structured User Questions

Follow [Required User Input Gate](../../work-orchestration/SKILL.md#required-user-input-gate).
Inspect the current runtime's advertised tools and restrictions before selecting
an ask surface. In CLI, an eligible native ask/input tool may request the exact
material decision or approval; do not block merely because Desktop's
`request_user_decision` is absent. An asynchronous prompt requires an explicit
user reply before dependent work; defaults, preselection, silence and elapsed
time are not approval. Child-owned questions stay with that child. Missing
capability blocks the exact question, not unrelated authorized work. Explicit
Desktop task-drain and runtime-handover surfaces retain their own gates.

## Lane Map

| Lane | Load when | Owns |
| --- | --- | --- |
| [Feature request intake](./feature-request-intake.md) | A newly proposed custom Desktop feature or behavior has not yet been classified into an existing owner | Current evidence, domain classification, outcome-versus-mechanism boundary, conditional acceptance, decision state, and exactly one next owner |
| [Feature request roadmap](./feature-request-roadmap.md) | Recording, reconciling, or reporting accepted custom-build outcomes, invariants, dependencies, status, or material decision changes | Accepted outcomes, invariant changes, evidence-backed status, dependencies, and the next implementation owner |
| [Feature implementation pipeline](./feature-implementation-pipeline.md) | One or more accepted outcomes need triage, implementation order, lab selection, shared-surface scheduling, or a build-policy transition | Executable queue, dependency/concurrency order, stage transitions, evidence-bound choices, one bounded next slice, and exact next owner |
| [Ubuntu upstream refresh build](./ubuntu-upstream-refresh-build.md) | One request combines latest `origin/main`, custom-branch rebase, newest signed ChatGPT package, and a new Ubuntu `.deb` | A deterministic single-flight journey across upstream update, strict preflight, Debian build, verification, run-owned scratch cleanup, and storage reconciliation |
| [Upstream update](./upstream-update.md) | Checking for a new official package, fetching/rebasing, or inspecting upstream drift | Signed-source freshness, branch relationship, update-manager boundary, and candidate inspection |
| [Alpha rebuild preflight](./alpha-rebuild-preflight.md#build-preflight) | Immediately before every generated candidate, clean app, or package rebuild | Mode-aware pinned-input verification for rapid alpha or current upstream/signed-package refresh for strict final, plus enabled helper readiness |
| [Feature portfolio](./feature-portfolio.md) | Deciding which optional features should be enabled, piloted, deferred, or removed | Public/local catalog comparison, dependencies, conflicts, and evidence-backed selection |
| [Feature development](./feature-development.md) | Adding a feature or repairing an enabled feature after upstream drift | Feature-local ownership, fail-closed patching, tests, isolated build, and full-set compatibility |
| [Build package](./build-package.md#build-package) | Preparing an app tree or installable package | Prerequisites, clean provenance, native helpers, signed build, package construction, and package verification |
| [Install and rollback](./install-rollback.md#install-artifact) | Installing, verifying, or reverting a package | Process shutdown, user/sudo boundary, installed readback, updater/manual-install differences, and separately authorized rollback |
| [Restart runtime](./install-rollback.md#restart-runtime) | Closing or relaunching Community after an exact installed-artifact transition | User-operated handoff or agent-owned controller checkpoint, fresh drain, durable terminal proof, and live runtime readback |
| [Incremental alpha acceptance](./incremental-alpha-acceptance.md) | Iterating after an exact exhaustive baseline has open FAIL or Pending Verification rows | Affected-set ordering, selected execution/cleanup, task identity reuse, and the non-terminal final-regression-required handoff |
| [Post-install acceptance](./post-install-acceptance.md#runtime-acceptance) | Strict-final exhaustive acceptance, or an explicitly requested diagnostic exhaustive run during rapid alpha | Fresh-task bootstrap and exhaustive live smoke for every enabled feature |
| [ACP runtime and authentication diagnosis](../../../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/installed-diagnostics.md) | An installed Community task reports an ACP login, model-catalog, selection, provider, continuation, or child-session problem | Safe local triage, auth-versus-cache classification, compatible-version handling, exact child evidence, and user-owned login guidance |
| [Diagnose and recover](./diagnose-recovery.md) | A build, plugin, tool, UI, task, terminal, hook, or acceptance check fails | Root cause, historical failure signatures, bounded retry, repair, and rebuild decision |
| [Cleanup](./cleanup.md) | After accepted installation or an explicit cleanup request | Ownership inventory, retention, safe deletion, reclaimed bytes, and residual state |

## Supporting Contracts

The [recurring maintainer workflow index](../../../../docs/maintainer-workflows.md)
maps common model, harness, admission, build, UI and storage operations to their
single owning lane and maintained tools. Use it for routing, not as a new gate.
Visible privileged commands additionally use the
[owner-terminal route](owner-terminal.md) before requiring manual command entry.

Before any ACP harness addition, version/path migration or admission renewal,
apply [ACP harness lifecycle](acp-harness-lifecycle.md) within the existing
feature-development and read/write-admission lanes. It owns runtime isolation,
onboarding completeness and the affected-proof decision; it grants no effects.

Load only the active [supporting contract](./shared.md); this index is not an eager reading list.

## Phase Boundaries

- Every rebuild uses [scripted checkpoints](./scripted-build-checkpoints.md)
  under the preflight/package owners. Freeze the signed ACP roster before
  building; failed read or write compatibility holds. Owner activation and
  installed acceptance remain explicit separate states, never green by omission.
- A successful build is not an installed package.
- A successful install is not a restarted runtime.
- A completed or inactive one-shot handover unit is not failure or runtime
  proof. Bind its durable terminal state, the exact live executable, one usable
  window, and absence of stale generated/official app processes.
- Package metadata or patch markers are not live feature acceptance.
- Registry coverage is deterministic contract coverage, not live smoke proof.
- Focused, unit, and package tests cannot replace a missing installed-
  integration contract or its live smoke.
- Updater `status` and `diagnose` are read-only evidence; `check-now` may
  download/build and requires explicit authority.
- Current upstream availability requires signed official version/SHA compared
  with installed build-info provenance; local refs and updater idleness cannot
  answer it.
- A task created before install/restart cannot disprove newly registered
  capabilities. Acceptance runs in a fresh task.
- A last verified installed checkpoint is not timeless current state and is
  not an exhaustive baseline. When package/source/skill identity changes,
  downgrade unmatched affected passes to `PRIOR_PASS_NOT_RERUN` or
  `Pending Verification`; keep candidate, installed, staged-source and future-
  package claims separate.
- A queued native create receipt is not a task identity. Load the packaged
  native-task contract for bounded canonical resolution, later rehydration,
  parent-owned joins and archive convergence. `relationship_unresolved` keeps
  the possible child quarantined; no callback, self-wait, adoption, duplicate,
  private state or product-file deletion repairs it.
- Reobserve or repeat an operation only after its owner names a state transition
  or changed variable. Terminal uncertain delivery is never retry authority.
- Every task create or cross-task send opens a join obligation. Record its
  stable identity, turn and cursor as `final unread` / `outcome unknown`, then
  consume the exact non-empty terminal result before a dependent follow-up,
  cleanup action, verdict, or handoff. A child-owned structured question is the
  only authoritative prompt; never mirror it from the parent.
- A final green smoke is exhaustive over the installed enabled-feature set.
- Incremental affected-green is never package acceptance. It ends only at
  `AFFECTED_GREEN_FINAL_REGRESSION_REQUIRED`, followed by exhaustive acceptance.
- Cleanup starts only after the install artifact is no longer needed for
  installation, acceptance, or rollback.
- Commit before packaging so build provenance can truthfully report
  `dirty=false`.
- Every rebuild enters [alpha rebuild preflight](./alpha-rebuild-preflight.md).
  Rapid revalidates its pin; strict final refreshes remote and signed-package
  evidence. A changed input invalidates the earlier packet.
- A selected lab must name its hypothesis, direct observables, bound, production
  port map, omitted boundaries and remaining Desktop proof. Before live work,
  [live test prerequisites](./live-test-prerequisites.md) names the
  loaded owner, transition and every user-owned action.
- Never bypass signature, source-integrity, or enabled-feature drift gates.
- Run every covered materializing command only through
  `scripts/run-guarded-command.js`, with an exclusive absolute log outside the
  custom repository and exact argv after `--`. A direct command, shell string,
  snapshot-only precheck, post-failure check, or ad hoc polling loop is not an
  equivalent guard.
- When Community remains open, the runner requires the exact `--app-root` and
  `--require-running`. Missing, malformed, non-green, timed-out, drifted, or
  attention-required storage/runtime evidence stops or terminates the owned
  command group. It never authorizes app shutdown/relaunch.
- Never infer install, sudo, rollback, cleanup, task creation, automation, or
  headed-UI authority from skill invocation.
- A user-operated app restart/reboot handoff is non-interactive: give exact
  guidance and end the turn. Never block the app-closing action behind a
  structured question; reserve the fresh `Proceed now` checkpoint for an
  agent-executed independent runtime-handover controller.

## Decision-Answer Fidelity

When the user asks for a decision, boundary, plan, prerequisite packet, or
success proof, load the selected owner and preserve every authority, retry,
identity, transition, proof, cleanup and terminal-state gate. If the owner or
evidence is unavailable, stop with the missing surface and `Pending
Verification`; never invent a shorter substitute or fabricate live results.

## Completion

For a decision, plan, next-step, or completion-boundary question, state the
immediate blocker and every remaining mandatory gate through the requested
terminal state. Do not stop after the first correct gate when later provenance,
verification, live-proof, cleanup, or authority gates still decide completion.
Post-install results must keep `FAIL`, `Pending Verification`, and optional
environment limitations as three distinct states.

Report each state atomically: inspected, changed locally, validated, committed,
pushed, built, installed, restarted, live-smoked, rolled back, or cleaned.
Name every skipped check and residual artifact. Do not call an update complete
until the user's requested terminal state and the current lane's exit proof are
both satisfied.
