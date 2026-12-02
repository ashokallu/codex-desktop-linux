<!-- markdownlint-disable MD013 -->
<!-- Source/status reconciled: 2026-09-22; see the roadmap snapshot for the exact base. -->

# Feature Request Implementation Pipeline

```text
Type: owning accepted-feature execution pipeline
Use when: one or more accepted roadmap outcomes need triage, implementation
          order, lab selection, shared-surface scheduling, or a build-policy
          transition
Skip when: the outcome is not accepted, one already-triaged slice is being
           implemented, an installed defect is being diagnosed, or a package,
           install, acceptance or cleanup lane already owns the action
Owns: executable queue, dependency order, concurrency boundary, triage record,
      stage transitions, decision-versus-evidence classification, and exact
      next owner
Does not own: accepted product outcomes, implementation, Git mechanics,
              build/install execution, live acceptance, or cleanup
Allowed side effects: read-only triage and authorized pipeline/reference edits
Inputs: accepted roadmap state, live source/capability evidence, build mode and
        pin, shared-surface map, acceptance dependencies, and user decisions
Exit states: ready for lab | ready for implementation | needs evidence |
             needs product decision | blocked | deferred | complete
Outputs: ordered queue, one bounded next slice, triage card, deferred decisions,
         exclusive surfaces, proof ceiling, and re-entry trigger
```

This lane converts an accepted outcome into the smallest executable increment.
It exists so agents do not relitigate accepted outcomes, jump straight into an
expensive Desktop build, dispatch overlapping workers, or confuse a proved lab
mechanism with a live feature. The
[feature request roadmap](feature-request-roadmap.md) remains the authority for
what the user accepted and its current status. [Feature development](feature-development.md)
owns the implementation of exactly one slice selected here.

## Entry And Evidence

Before changing the queue:

1. Run shared live discovery and read the current roadmap, build policy,
   feature-development contract, rapid-alpha lab contract, defect ledger and
   every affected source owner.
2. Confirm the outcome is still accepted and distinguish current source,
   generated candidate, package, installed runtime and live acceptance.
3. Record the active build mode. A rapid-alpha pin preserves its local upstream
   and signed package; strict final refreshes them under its own authority.
4. Identify the next consumer of the increment and the exact artifact or
   evidence that consumer requires.
5. Keep unresolved implementation details with engineering unless they change
   the accepted outcome, authority, compatibility, privacy, persistence,
   default behavior or user-visible lifecycle.

Historical task reports and earlier alphas are leads. They cannot advance a
pipeline stage without current evidence.

## Current Open Queue

The owner accepted the numbered priority order on **2026-09-22** and later
added the P0 live-diagnostics and isolated-worktree-reuse requests above it.
The live-diagnostics request also has a separately selected trusted full-host
capability, with its own access and qualification boundaries.
The numbered order balances daily usefulness, dependencies and remaining work:
finish a bounded usable ACP slice,
then make task communication and result consumption reliable. Priority is an
order for allocating effort, not a claim that an entire FR must close before
any lower row can begin. Each execution still needs its own bounded slice and
authority; accepting this order authorizes no provider call or runtime change.

| Priority | Feature | Next bounded delivery | Rationale | Dependency and scheduling rule |
| --- | --- | --- | --- | --- |
| **P0** | `FR-10` existing isolated-worktree reuse | Enable an admitted successor or different Workhorse to safely continue in the exact existing isolated checkout, and support review directly against the main checkout. | Session failure or handoff must not strand uncommitted work or require Git diff transfers. | [Accepted outcome and acceptance](feature-roadmap-pending.md#p0-reuse-existing-isolated-acp-worktrees). Reconcile writers, preserve target identity and enforce exclusive writes; source, installed and live proof remain separate. |
| **P0** | `FR-10` live host access | Provide read-only diagnostics across harnesses and separately allow the owner to select trusted full-host ACP access. | A project-only sandbox cannot support live system investigation or broader host work. | [Accepted outcomes](feature-roadmap-pending.md#p0-read-only-live-host-diagnostics-for-acp-agents) distinguish bounded diagnostics from full-host authority. Audit per-harness support and serialize overlapping host surfaces; priority does not authorize provider calls, admission changes or a build. |
| **1** | `FR-10` ACP task integration | Finish the in-progress isolated-worktree admission work for a small useful agent set, prove installed behavior, and make send -> follow-up -> cancel -> review dependable. | Much of the infrastructure exists. Closing a usable slice converts that investment into everyday coding capacity and reduces manual supervision. | Reverify each selected agent's exact record/runtime and the applicable parallel-work gate. Stop this first increment at a small proven set; do not wait for every provider, source-bound Codex writes or direct-branch writing before moving on. |
| **2** | `FR-6` durable concurrent cross-task inbox | Persistent busy-recipient queuing, distinct delivery identities, visible unread state, acknowledgements and reply correlation, beginning with the six-sender broker/projection lab. | Removes uncertainty about which message arrived, what was consumed and which request a response answers. Establishes the shared task boundary used by FR-7 and FR-8. | After the applicable FR-10 parallel-work gate, make this the first shared task-plane production port. It is not a prerequisite for external ACP concurrency. Serialize production integration with FR-7 and FR-8 unless exact surfaces are proved disjoint. |
| **3** | `FR-7` complete results and bounded history | Phase A: retrieve one complete canonical specialist final through bounded continuation. Then Phase B: bounded multi-task history reads with independent pagination/errors. | The strongest correctness improvement: a completed specialist is of limited value if the coordinator misses its final blocker or conclusion. On standalone user value, Phase A outranks FR-6; the recorded integration dependency places it third. | Prepare the Phase A source map and isolated lab when selected; port only after FR-6 stabilizes the shared boundary. Phase B follows Phase A. Preserve exact attribution, single-task reads and old clients. |
| **4** | `FR-9` trusted structured decisions | Complete review, hardening and fresh installed acceptance for the current CLI pin. | The implementation exists, but dependable approval evidence is essential for consequential actions and makes greater autonomy usable. | Independent of the shared task-plane ports: run alongside early items when owners and surfaces are disjoint. Satisfy its approval-reliance requirements before relying on that path; fourth priority never postpones a mandatory approval gate. |
| **5** | `FR-8` section-aware coordination | A: child placement; B: durable groups of existing specialists; C: safe relocation and campaign closeout. | Fits several ongoing activities: preserves specialist context and reduces manual organization. Reliable delivery and complete results make those groups useful. | Follow FR-6 and FR-7 shared-boundary stabilization. Implement A -> B -> C and accept each independently; visual grouping grants no messaging or ancestry authority. |
| **6** | `FR-3` reliable visible harness terminals | Phase A: accurate rendered-screen reads. Then Phase B: safe human/agent input ordering; later C: optional adapters; D: work orchestration. | Valuable for interactive and terminal-only workflows, but the four-phase effort is substantial. ACP offers another route for several agents, reducing the urgency of the complete terminal stack. | Preserve A -> B -> C -> D and the applicable FR-10 gate. Move Phase A earlier if current evidence shows frequent terminal-state misreads; a disjoint lab may then run beside FR-6. Serialize any shared task-plane production edit. |
| **7** | `FR-11` experimental Linux Remote acceptance | Validate already-installed pairing, connectivity, key storage, topology separation and cleanup through the existing smoke contracts. | Useful away from the workstation, but contributes less directly to local multi-agent reliability. The remaining work is chiefly acceptance, not first adoption. | Preserve real account checks and one app-server owner. Move this earlier if daily mobile supervision becomes the owner's priority. Installed presence never substitutes for authorized live Remote proof. |

### FR-10 First-Increment Stop Condition

Move effort to FR-6 after a small useful agent set has exact current role proof,
dependable isolated-workspace operation, readable results and exact cancellation
with process/workspace reconciliation. Apply the existing installed UX and
per-agent admission gates; a shared helper, signature alone or another agent's
pass is not enough. Record remaining Phase D work rather than calling the whole
FR complete. Direct current-branch writes, trusted Codex-origin write dispatch
and additional providers remain separate later increments. Do not expand this
first slice into an all-provider completion requirement.

### Priority Exceptions And Dependencies

FR-9 can proceed independently alongside the first items and must finish its
required proof before consequential reliance on its approval path. FR-3 Phase A
may move earlier for a reproduced frequent terminal blocker; FR-11 may move
earlier for an explicit daily mobile-supervision need. Record the changed
priority and evidence before dispatch rather than silently reordering work.
These exceptions never relax admission, source integrity or live-proof gates.

The shared native task production order remains **FR-6 -> FR-7 -> FR-8**.
FR-7 Phase A is a correctness fix and precedes its convenience-oriented batch
reader. A lower-priority independent lab can proceed with an explicit owner
and disjoint files, but it must not delay the higher-value delivery or imply
that an installed integration gate passed.

`FR-1`, `FR-2` and `FR-5` remain live-accepted at the last exhaustive baseline
and are not reopened by this queue. `FR-4` stays a repository cross-harness workflow,
not a custom Desktop package feature. Reopen any of those only when current
source or live evidence shows an affected dependency or regression.

### Current Continuation Boundary

The [roadmap reconciliation](feature-request-roadmap.md#reconciliation-snapshot-2026-10-01)
binds the inspected source and evidence ceiling. Its
[implemented register](feature-roadmap-implemented.md) separates delivered
mechanisms from the [pending register](feature-roadmap-pending.md), which owns
remaining implementation, rationale and installed proof. The older accepted
queue remains the scheduling decision; FR-10's detailed continuation must use
the reconciled register rather than the old per-agent matrix.

Claude-first admission and the shared Phase D child-session UI are implemented.
Current Desktop admissions live beside `linux-features/acp-task-ui/`; do not
use the historical OpenCode `2.0.2`/Muse 1.2 Phase B/C records to decide today's
OpenCode route eligibility. Conversely, a newer read-only record grants no
historical or new writable role.

The current FR-10 continuation is per-agent write admission and installed
acceptance. Shared isolated-clone lifecycle and readback do not admit every
adapter. The roadmap snapshot records the then-current per-agent stages;
ongoing admissions may have advanced since that snapshot. Re-read each exact
agent record and its runtime verification before choosing the next proof.
Remaining agents stay read-only unless their own role is proved. Every
runtime must verify its own signature and byte binding. The owner panel may
exercise an eligible isolated-worktree ladder. Codex-origin sends remain
read-only unless the implemented main-owned write ingress, exact turn ceiling,
Workhorse role and both admission stages permit that exact route. Source
presence alone does not enable it. Direct current-branch writing has no admitted route.

The priority decision above selects the order of work, not authority for
provider use, writer dispatch, package construction, installation or restart.
Respect any active exact-agent owner and join its evidence before
updating the corresponding row. Do not recreate the already implemented host
or reset historical admission evidence.

FR-9 remains independent. Its feature-owned source now pins
`rust-v0.155.0-alpha.16.3`; the native question no longer appends machine binding
metadata. Fresh installed proof and the deferred human/security review,
hardening, durable regression and full enabled-feature acceptance remain the
strict-final boundary before consequential reliance or distribution. The last
installed checkpoint contains the older CLI pin, not this `.16.3` source port.

FR-11 has passed adoption and installed-presence boundaries. Its existing
smoke contracts own the remaining real-account, key-storage, pairing,
connectivity, topology-isolation and cleanup proof. The installed manifest
alone does not select or authorize those operations.

The historical FR-10 Phase C gate remains narrowly mechanism-accepted. It does
not automatically admit present agent/runtime combinations for parallel work.
After the applicable gate and explicit slice selection, follow the priority
order and exceptions above. Keep FR-6 -> FR-7 -> FR-8 production ports ordered
on their shared task boundary. The parent owns integration, framework/configuration,
registries, package output and semantic-collision review; each worker needs
exclusive files, a bound and a consumed terminal result.

The accepted FR-7 Phase A roadmap update changes its internal first slice, not
the current global queue or authority. It authorizes no source map, lab,
production patch, task, worker or build by itself. When FR-7 is explicitly
selected later, start with its canonical-result source map and isolated lab;
never jump directly to the Phase B batch reader or port ahead of FR-6.

## FR-10 Phase C Closure Record

- Owner and effect ceiling: the parent selected a local-only, separately
  approved OpenCode/Meta `worktree-contributor` test. No build, installation,
  app restart, commit, push, production port, or Phase D work was authorized.
- Candidate and proof: OpenCode `2.0.2`, binary SHA-256
  `9bd5ef79ceb3d2bb79092cdd8d5fb274596374adc327a46578033f7cd4fc5d2a`,
  Phase B admission `7eaa8b1a58d1823cd6e78b7a80234e5edbc511be422b4225405e5592d81e5098`,
  Phase C admission `e25a77094f04ca7610b2ba95267fc4f7a3125429d38b0748c71571930803ee6d`,
  and 50-file executing source manifest
  `5be462368e0d5af21865dca8155cbc4fb873586bef207a613f873da0dfd328e2`.
  The durable v4 `phase-c-result.json` SHA-256 is
  `9cea37c8b89680f02e6ae5a3424f03c2babcad9147339eb194ad34174428c198`.
- Outcome: two concurrent disjoint synthetic worktrees each had one exact
  writer, RO workspace with one scoped RW path, hidden Git metadata, absent
  parent/sibling mounts, bound terminal supervision, and no forbidden paths.
  Both patches were independently applied to the same pinned base. Parent
  checkout stayed clean. An activity-triggered cancellation reached
  `CANCELLED_BY_PARENT`, wire release and `CONFIRMED_EMPTY` cleanup; five
  task-owned worktrees were removed, leaving only the clean source worktree.
- Cost qualification: the two writer turns reported USD
  `0.0026346760000000003` combined. Cancellation had no usage update, so
  the full three-turn amount is `Pending Verification`, not that subtotal or
  zero for cancellation. The USD 0.01 per-turn and USD 0.02 suite thresholds
  are post-request observations, not hard provider limits. Earlier v1-v3
  failed evidence remains historical; v1 spend is unknown.
- Status at Phase C closure: `mechanism-accepted` only for this exact pinned
  role. At that closure, no next implementation slice or paid run was selected.
  Phase D was selected later; its current source slice is recorded above.
  Existing wrappers remain the rollback route.

## FR-10 Phase B Closure Record

```text
Feature implementation triage:
- feature and accepted outcome: FR-10 ACP parallel-work foundation; one shared
  provider-neutral lifecycle/control core followed by role-specific adapter
  admission, isolated parallel worktrees, and an optional later Desktop host
- current stage and evidence: `port-ready` only for the exact
  `readonly-contributor` admission. Phase A remains `mechanism-proved` by the
  stable permissioned 33-scenario provider-free lab and independent security
  PASS. Phase B pins OpenCode `2.0.2`, executable SHA-256
  `9bd5ef79ceb3d2bb79092cdd8d5fb274596374adc327a46578033f7cd4fc5d2a`,
  Meta, `meta/muse-spark-1.2-contributor`, the selected-entry auth projection,
  required ACP capabilities, no-repository containment, and the post-request
  spend policy in `scripts/acp/opencode-meta-admission.json`.
- next consumer and required artifact: no Phase C slice is selected. A later
  Phase C plan needs separate provider, writable-worktree, worker, and process
  authority plus two exact disjoint task contracts and a parent join plan.
- one bounded slice: Phase B admitted only the pinned adapter for prompt-only
  read-only contribution against an empty workspace. It did not admit
  repository reads, tools, file writes, shell, general web, or another identity.
- source owner and affected consumers: `scripts/acp/` owns the host-neutral core,
  exact admission pin, Meta CONNECT proxy, OpenCode adapter, smoke entrypoint,
  wrapper comparison, and tests; `scripts/harness/agent-call-muse.sh` remains an
  unchanged operational baseline and rollback route.
- dependency and exclusive surfaces: no FR-3, FR-6, FR-7, FR-8, worktree writer,
  packaging, generated output, controller production port, or Desktop surface
  is part of Phase B.
- concurrency decision and parent integration owner: the same ACP connection
  proved two concurrent exact sessions with per-job update, response, cost,
  terminal, and release attribution; parent-owned worktree allocation, review,
  and integration remain Phase C.
- build mode and rapid pin or strict-final boundary: strict-final source and
  bounded personal-machine admission only; no Desktop build, package,
  installation, or runtime port was selected.
- lab hypothesis and smallest faithful surface: one exact adapter can preserve
  the Phase A identity and lifecycle contracts while adding selected-entry
  authentication, OS containment, Meta-only egress, provider-reported spend,
  continuation, cancellation, and complete cleanup.
- migration result and compatibility boundary: the installed package is
  `@opencode/cli@2.0.2`; V1-only ACP flags and config fields were removed. The
  native V2 config uses an ordered deny-all rule and a selected private key-file
  reference. One unambiguous pre-response control update may provisionally bind
  `session/new`; its response must return the same session identity. OpenCode
  `1.18.30` live evidence is historical and no longer admits the adapter.
- preserved and intentionally omitted production boundaries: the payload uses
  a distinct network namespace, empty read-only workspace, denied tools and
  permissions, and a parent-owned CONNECT proxy restricted to
  `api.meta.ai:443`. Provider-enforced hard cost, writable worktrees, package
  identity, Electron wiring, and live UI remain omitted.
- success, negative, timeout and ambiguity observables: admitted marker,
  concurrent multi-session markers, same-frame cancellation after the first
  validated chunk, process-restart resume with exact token recall, exact model
  and capability checks, blocked bootstrap egress, post-request spend failure,
  wire release, and empty process/socket/run-root cleanup.
- production port map and forbidden prototype shortcuts: a future consumer must
  reuse the core and exact admission boundary; forbid permissive fallback,
  shared payload networking, raw auth copying, unbounded spend or evidence,
  synthetic authority, hard-coded process identity, and a second CLI/Desktop
  policy implementation.
- affected acceptance rows and proven dependents: no shipped surface changed;
  Phase B does not close AppShots, FR-3, FR-6, FR-7, FR-8, or Phase C.
- user-owned prerequisites or dialogs: the authorized admission suite made six
  successful provider requests: marker one, concurrent multi-session two,
  cancellation one, and resume two. Another paid/provider request needs new
  authority.
- current provider observations: marker reported USD `0.0001802`; the
  concurrent pair reported USD `0.0003636`; V2 emitted no usage update for the
  cancelled turn; resume reported USD `0.000058242` initially, USD `0.00014884`
  cumulatively, and USD `0.000090598` incrementally for its second turn.
- deferred tests and strict-final obligations: focused ACP tests, the Phase A
  lab, controller regressions, workflow/docs contracts, diff checks, and final
  review are the Phase B close gate. Production-owner, package, installed, and
  live proof remain later-phase `Pending Verification`.
- open questions classified as blocking or non-blocking: no blocking product
  choice. Production northbound transport and process placement remain later
  engineering choices unless evidence changes authority or lifecycle.
- adjacent Pending Verification evidence gaps that are not product decisions:
  the Muse wrapper's current live identity, provider-enforced hard cost,
  writable-worktree containment, production process placement, and Desktop UI.
- cleanup target, stop condition and re-entry trigger: every admitted run proved
  empty owned process, bridge, proxy socket, and run-root state without signal
  escalation. Re-enter only on exact Phase C selection or material admission
  pin, architecture, or product-semantics change.
- exact next lane and authority boundary: no next lane is selected; no provider,
  worker, worktree, build, install, restart, push, or broad cleanup authority is
  present.
```

## Stage Model

Use these stages without collapsing their proof boundaries:

```text
accepted -> triaged -> lab-ready -> lab-running -> mechanism-proved ->
port-ready -> porting -> source-verified -> candidate-ready ->
installed-affected-accepted -> strict-final-ready -> live-accepted
```

Side states are `needs-evidence`, `needs-product-decision`, `blocked`,
`deferred` and `rejected`. A lab can reach only `mechanism-proved`; it cannot
produce candidate, package, installed or live acceptance. A rapid-alpha
affected pass ends at `installed-affected-accepted` with
`AFFECTED_GREEN_FINAL_REGRESSION_REQUIRED`. Only strict-final exhaustive
acceptance may reach `live-accepted`.

Advance a stage only with the exact evidence named in its triage card. If a
shared schema, protocol, projection, feature-selection or patch anchor changes,
re-evaluate downstream slices and invalidate only the proof that change affects.

## Triage Card

Every selected slice records:

```text
Feature implementation triage:
- feature and accepted outcome:
- current stage and evidence:
- next consumer and required artifact:
- one bounded slice:
- source owner and affected consumers:
- dependency and exclusive surfaces:
- concurrency decision and parent integration owner:
- build mode and rapid pin or strict-final boundary:
- lab hypothesis and smallest faithful surface:
- preserved and intentionally omitted production boundaries:
- success, negative, timeout and ambiguity observables:
- production port map and forbidden prototype shortcuts:
- affected acceptance rows and proven dependents:
- user-owned prerequisites or dialogs:
- deferred tests and strict-final obligations:
- open questions classified as blocking or non-blocking:
- adjacent Pending Verification evidence gaps that are not product decisions:
- cleanup target, stop condition and re-entry trigger:
- exact next lane and authority boundary:
```

A triage response must provide one next slice, not merely repeat the full
roadmap. It must not create a worker, lab, build, package or live resource
unless the selected downstream lane and the user's current authority allow it.

## Per-Slice Execution Gates

1. **Bind the contract.** Copy the accepted outcome and non-negotiable
   invariants from the roadmap. Do not substitute field names or a preferred
   mechanism for the outcome.
2. **Inspect the real owner.** Read current source, public schemas, consumers,
   compatibility routes and nearby tests. Name the exact uncertainty.
3. **Choose the smallest faithful lab.** Prefer a direct-run logic or real
   system-integration program when it preserves the disputed boundary. Use a
   hybrid route or Desktop proof only when app identity, Electron wiring,
   packaging, loaded resources or the real rendered UI decides the result.
4. **Prove or reject one mechanism.** Exercise success plus a fail-closed,
   negative or timeout path with bounded output and cleanup. No unit-test
   framework is added during rapid alpha.
5. **Port only proved behavior.** Reinspect production source, remove prototype
   shortcuts and preserve identity, authority, concurrency, compatibility,
   privacy, lifecycle and cleanup.
6. **Run focused source proof.** Syntax, format, compile and the smallest
   existing check must reject a broken port. Record deferred regression tests.
7. **Reach a clean source boundary.** Review and commit before any
   provenance-bearing package build. A source commit does not authorize a
   build, install, restart or push.
8. **Run the invalidated candidate/package gates.** Use generated-candidate
   proof and package parity only when the changed surface requires them.
9. **Run affected-first installed acceptance.** Exercise the changed rows and
   proven dependents with exact identity and cleanup. Do not rerun prior PASS
   rows during the rapid loop unless the dependency map says they changed.
10. **Converge at strict final.** Expire the pin, refresh and inspect upstream,
    add deferred tests, run full validation, review/commit/package/install under
    their separate authorities, and exhaustively accept every enabled feature.

## Rapid Alpha And Strict Final

During rapid alpha:

- do not fetch or rebase the custom repository's `origin/main` and do not query
  for a newer signed payload on every iteration;
- use the pinned source/upstream inputs, one changed variable and one bounded
  repair at a time;
- prefer the small executable lab before another full Desktop build;
- add no new unit/regression suite and run no broad/full suite;
- test current FAIL and `Pending Verification` rows plus proven dependents
  before prior PASS rows; and
- retain exact deferred tests, candidate/package proof gaps and cleanup state.
- for an explicitly local-only alpha, record advisory security findings and
  hardening tasks without blocking the first working workstation install;
  mandatory integrity/runtime guards and evidence of an immediate credential,
  data-loss, or host-compromise path still stop the lane.

These rules apply to the custom Desktop rapid-alpha branch. They do not waive
this repository's own fetch, review, commit and push workflow for skill
documentation.

At strict final, expire the pin, inspect the latest custom-repository
`origin/main` and signed upstream package, rebase under the accepted branch
policy, add the deferred regression tests, run all focused/full enabled checks,
prove clean candidate/package parity and run exhaustive installed acceptance.

## Non-Blocking Evidence-Bound Product Choices

The following two choices have already been considered. They add no new gate to
FR-8 Capability A once its queue dependencies are satisfied, and they do not
block the earlier FR-3, FR-6 or FR-7 work. Agents must preserve them as explicit
evidence questions, apply the provisional route below and avoid asking the user
again until the named evidence would change product behavior.

### Mixed-Project Section Membership

- **Known:** current public schemas create a section without a project ID and
  keep each task or project entry's project/environment identity separate.
- **Unknown:** the current one-project machine cannot prove whether the product
  permits or rejects actual mixed-project section membership.
- **Provisional route:** keep section identity project-agnostic in the design,
  preserve every member's existing project/host/cwd and make no cross-project
  support claim. Inspect source and exercise an isolated public-schema lab.
- **Decision trigger:** return to the user only if current product behavior
  rejects mixed membership or supporting it would require a new policy,
  authority, privacy boundary or materially broader implementation. The later
  choice is then whether mixed-project membership is required or current
  project-scoped behavior should be preserved.

### `Archive all chats` UI Scope

- **Known:** safe closeout requires frozen membership, drained joins, exact
  per-task archive results, coordinator-last archival and separate section
  deletion. Current UI atomicity and partial-failure behavior are unproved.
- **Provisional route:** implement the secret-safe structured lifecycle and
  exact post-action readback first. Do not block Capability A or B on a bulk UI
  enhancement and do not infer success from a disappearing section.
- **Decision trigger:** ask the user only after the structured contract is
  proved and source/live evidence shows that matching or extending the native
  `Archive all chats` interaction would materially expand scope, compatibility
  obligations or user-visible semantics. Until then, native UI parity is a
  later optional increment, not an acceptance prerequisite for the structured
  lifecycle.

Projectless ChatGPT-conversation placement and `New chat in <section>` project
selection remain `Pending Verification` evidence gaps. They are not additional
product-choice blockers unless inspection exposes a material outcome or
authority decision.

## Decision And Re-Entry Rules

Engineering owns internal API names, storage layout, state-machine fields,
screen-emulator library choice, bounded buffer sizes, source file partition and
test mechanics when they preserve accepted invariants.

Return to the roadmap or user only when evidence requires a material change to
the accepted outcome, default, compatibility, authority, privacy, persistence,
user-visible lifecycle or cross-feature scope. A rejected hypothesis normally
returns to source inspection or another bounded lab; it does not reopen the
product outcome. A shared-surface collision returns here for serialization.

Report the current queue, chosen slice, non-blocking choices, adjacent
`Pending Verification` evidence gaps, proof ceiling and next owner plainly.
Never label an accepted feature dispatched, implemented, candidate-ready,
packaged, installed or live-accepted without the corresponding stage evidence.
