# Shared Contract

```text
Type: mandatory prerequisite lane
Use when: every custom Desktop build task
Owns: identity, live-state discovery, authority boundaries, source precedence,
      atomic completion language, and cross-lane safety
Outputs: current state packet plus one selected owning lane
Next lane: feature-request-intake, feature-request-roadmap, upstream-update,
           alpha-rebuild-preflight, feature-portfolio, feature-development,
           build-package, install-rollback, incremental-alpha-acceptance,
           post-install-acceptance, diagnose-recovery, or cleanup
```

## Identity

- The community package identity is `codex-desktop`, installed under
  `/opt/rosterloom`, and displayed as **Rosterloom**.
- OpenAI's package identity is `chatgpt`. It supplies the signed Linux
  payload but is not the custom package.
- The official and Community packages may coexist. They share the upstream
  Codex profile and single-instance behavior, so never run them concurrently.
- A coexistence decision requires the running app to close, then rechecks exact
  official and Community executable-process absence before launching only the
  explicitly selected app under current authority.
- OpenAI's signed stable Linux repository is the only unattended upstream
  trust source. A local `.deb` is structural input whose origin remains the
  caller's responsibility.

## Live State Before Decisions

Resolve the selected personal skill's absolute root and run
`<personal-skill-root>/scripts/discover-state.sh`. Do not reinterpret this as
`scripts/discover-state.sh` relative to the custom repository or current shell
directory. The state packet must distinguish:

- live host/kernel/desktop-session evidence from the current agent process;
- local repository evidence;
- installed package and build-info evidence;
- materialized packaged-skill evidence;
- updater and rollback evidence;
- running process evidence;
- generated artifact evidence; and
- task-local capability state, which remains `unknown` until advertised by
  the current task.

Do not turn a missing shell-observable capability into `false`. Do not fetch,
run `check-now`, build, install, start an application, open a task, or clean
artifacts during discovery.

## Cold-Session Resume Order

A new task or agent starts from evidence, not from the last chat summary:

1. Run discovery and bind the exact repository, branch/head/status, installed
   package/build-info, packaged skill, feature set, patch report, running
   process and generated-artifact state.
2. Read the [knowledge ownership map](knowledge-ownership-map.md) so portable,
   repository-specific, checkpoint and historical facts stay with one owner.
3. Read the [feature request roadmap](feature-request-roadmap.md) index, then
   its [implemented](feature-roadmap-implemented.md) and
   [pending](feature-roadmap-pending.md) registers for accepted outcomes and
   rationale. Read only the detailed contract needed for the selected outcome,
   then the [acceptance defect ledger](acceptance-defect-ledger.md)
   for the last exhaustive baseline, later affected rows and current next
   proof. None of these references overrides a live mismatch.
4. Discover the current task's advertised operations. A pre-install task keeps
   its old inventory; package/skill presence never proves those operations are
   live or broken.
5. When coordinating existing tasks, rehydrate public child or legacy binding
   identities before waiting or continuing. Historical task IDs are discovery
   leads, not authority to adopt, retry, archive or message a task.
6. State the selected build mode, immediate lane, exact authority ceiling and
   next observable. Keep installed, generated candidate, staged source and
   future package evidence as separate states.

If the installed source/package differs from the last verified checkpoint,
mark every checkpoint verdict `PRIOR_PASS_NOT_RERUN` or `Pending Verification`
as appropriate. Never rename an older checkpoint to `current` merely because
its feature source still exists.

## Source Precedence

1. Current user instruction and authorized target.
2. Governing instructions in the active repository.
3. Signed upstream metadata and current source files.
4. Installed build-info, patch report, package metadata, and current process
   state.
5. Update-manager state for its own candidate/rollback lifecycle.
6. Prior tasks, memories, package filenames, and historical output as leads.

For a manual `dpkg -i`, installed build-info is authoritative for the
installed source/upstream/feature snapshot. The updater may legitimately retain
an older managed rollback record.

## Authority

- Read-only inspection does not authorize fetch, build, install, task creation,
  automation, or cleanup.
- A static evaluation, copied scenario, hypothetical, requested decision, or
  requested proof shape does not authorize any live-machine mutation. Reason
  from the supplied fixture and describe the real workflow conditionally.
- Build authority does not authorize install.
- Install authority does not authorize rollback or artifact deletion.
- Acceptance may create only explicitly authorized, task-scoped test resources
  and must clean only resources it proves it created.
- User-required sudo input remains with the user.
- Never print tokens, credentials, environment contents, full command lines, or
  private task/session payloads.

## Current State Packet

```text
Custom Desktop state:
- checked at:
- build policy: rapid-alpha pin | strict-final | not selected
- host surface and evidence scope:
- canonical repository:
- branch/head/status/ahead-behind:
- installed package/build-info:
- installed upstream/version/hash:
- enabled features/settings:
- installed patch report:
- packaged coordination skill source/installed version and hash:
- current-task capabilities: live | incomplete | unknown
- updater/candidate/rollback:
- running official/community processes:
- generated artifacts:
- task anchors:
- last exhaustive baseline and later affected evidence:
- installed checkpoint versus staged/candidate/future-package split:
- selected lane and immediate observable:
- Pending Verification:
```

Select one lane from this packet. Re-enter shared discovery when the package,
branch, task, process, feature config, candidate, rollback, or authority changes.

## Supporting Contracts

- Feature rationale and status remain in the
  [feature request roadmap](feature-request-roadmap.md). Load its
  [implemented register](feature-roadmap-implemented.md) to avoid
  repeating delivered work and its [pending register](feature-roadmap-pending.md)
  for remaining implementation, rationale and acceptance. Detailed FR contracts
  are linked from the index; this roadmap family is the sole owner of FR-3
  requirements and status.
- Policy/proof: [build policy](build-policy.md) selects rapid or
  strict; [rapid lab](rapid-alpha-lab.md) owns mechanism proof and
  porting. A lab never replaces Desktop/package/installed proof.
- Runtime surfaces: use [native UI navigation](native-ui-navigation.md)
  for semantic no-ops or unbound Electron routes,
  [projection recovery](thread-history-projection-recovery.md) only
  for proved rollout/projection drift, and
  [live prerequisites](live-test-prerequisites.md) before live work.
- Installed ACP failures use [ACP auth and admission diagnosis](diagnose-recovery.md)
  before treating the feature as a black box, changing credentials, or
  recommending a rebuild. This lane is diagnostic authority only; provider
  calls, login completion, app restart, and package changes retain their own
  authority boundaries.
- Ownership: [inbuilt boundary](inbuilt-skill-boundary.md) separates
  portable coordination from build policy;
  [knowledge ownership](knowledge-ownership-map.md) is mandatory
  before moving, deleting or duplicating rules.
- Acceptance topology: [acceptance coordination](acceptance-coordination.md)
  owns coordinator/probe roles, complete probe prompts, dispatch ledgers,
  parent-pull joins, child-owned questions, procedural-failure quarantine, and
  coordinator closeout. Load it with either acceptance lane before creating,
  messaging, waiting on, or reporting from an acceptance task.
- Guards: [build space](build-space-guard.md) owns the guarded
  command runner for every covered materializing phase; [runtime health](runtime-health-guard.md)
  is sampled by that same runner while Community stays open. Direct guard
  snapshots are diagnostic evidence only and never authorize a raw command.
  Neither guard grants build, cleanup, app shutdown, or relaunch authority.
- Combined Ubuntu refresh/build requests must load
  [Ubuntu upstream refresh build](ubuntu-upstream-refresh-build.md).
  It is the journey contract across the existing owning lanes, not permission
  to install, restart, run a cross-distribution matrix, or delete pre-existing
  artifacts.
- Registries: [smoke contracts](feature-smoke-contracts.md) own one
  installed contract per enabled feature; [feature policy](feature-policy.md)
  owns portfolio decisions; [defect ledger](acceptance-defect-ledger.md)
  owns dated scheduling; [decision history](decision-history.md)
  owns durable choices; [failure signatures](failure-signatures.md)
  is diagnosis-only history. Live discovery remains authoritative.
