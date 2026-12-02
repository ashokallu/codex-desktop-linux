<!-- markdownlint-disable MD013 -->

# Pending Feature Outcomes

Read the [roadmap index](feature-request-roadmap.md) for the status contract and
reconciliation boundary. This register owns remaining work, not implementation
authority. The [implemented register](feature-roadmap-implemented.md) prevents
completed mechanisms from being repeatedly proposed as new work. Source and
package delivery are never substituted for installed acceptance.

## Installed Write Admission

**State:** partial implementation; source eligibility revalidation and installed
acceptance pending. This is the immediate continuation inside FR-10, not an
instruction to rebuild before checking the package already installed.

**Why:** the council cannot carry implementation work until real writers are
qualified. Repeated source renewals and UI builds have displaced the installed
ladder without completing it. Each successful route should become useful
without waiting for every other harness or for Muse.

**Current boundary:** the seven records below all retain `stageB: pending`.
Their recorded Stage A passes are historical until signature and current-byte
verification succeeds. The feature README explicitly identifies stale write
bindings after the September 30 host/runtime changes. Read admission does not
renew write admission. The inspected tuples are evidence leads, not a permanent
configuration prescription:

| Route | Recorded write tuple | Remaining qualification |
| --- | --- | --- |
| AGY | `gemini-3.8-flash-high / acp-effort-unavailable` | Current Stage A/signature validity, then installed Stage B |
| Claude Code | `opus / high` | Same; older Claude Stage B evidence does not admit these bytes |
| Codex ACP | `gpt-6-sol / high` | Same; council now selects `gpt-6.1-sol / high`, which this record does not cover |
| Grok Build | `grok-4.7 / xhigh` | Same; rerun installed startup and complete the ladder |
| OpenCode DeepSeek | `deepseek/deepseek-v4-flash / low` | Same; actual executable digest and private closure must match |
| Pi DeepSeek | `deepseek/deepseek-flash / off` | Same; subscription or other provider choices do not inherit this tuple |
| Cursor | `default[] / acp-effort-unavailable` | Same; selection and runtime must be freshly checked |

**Remaining work and closure:**

1. Verify the installed artifact, source identity, actual executable/closure,
   per-agent signature and exact selected tuple. Renew only invalid Stage A
   evidence through its authorized lane; do not copy new hashes into old proof.
2. Prove an actual isolated workspace write and host readback, a same-session
   follow-up, a denied outside write, source preservation, branch/base/child
   binding, process teardown and clone cleanup. Retained artifacts require an
   explicit lifecycle disposition, not a misleading cleanup success.
3. Record an independent result for each route. A timeout, auth lapse or failed
   route must not erase another route's successful evidence.
4. Exercise native main-owned write ingress separately after final admission,
   with its exact turn write ceiling and configured Workhorse seat. Panel
   ladder permission is not native tool permission.

**Historical installed attempts that constrain the next test:** Codex ACP
proved its inside write and corrected `/etc` denial with no forbidden host file,
but cancellation left the isolated checkout present. Namespace-local `/tmp`
success was not a demonstrated host escape. Grok failed during startup before
any provider reply or marker write; its startup-registration race was repaired
in source, but no completed installed rerun was recorded. Reconcile cleanup
semantics and rerun current bytes rather than promoting either partial result.

**Owner/dependencies:** per-agent qualification and installed acceptance lanes;
[write qualification](../../../../docs/agents/validation-playbook.md),
[feature contracts and records](../../../../linux-features/acp-task-ui/README.md).

## Automatic Read And Write Eligibility

**State:** accepted design, independently criticized and revised; not implemented.
The existing tuple/signature gate remains effective until replacement proof.

**Why:** routine CLI, model and effort changes repeatedly make useful agents
unavailable and cause another admission/build cycle. A tested baseline should
support bounded qualification of new combinations without silently trusting
untested runtime bytes or asking for a signature on every routine update.

**Accepted design:**

- Generate inspectable `read-eligible-tests.md` and `write-eligible-tests.md`
  templates in `.codex-council`. They describe the ladders; Markdown and model
  self-reports cannot decide eligibility.
- Implement a trusted host runner. Read checks cover identity, follow-up,
  cancellation, egress and cleanup. Write checks add a disposable isolated
  clone, an inside write, host-observed outside denial, source readback and
  teardown.
- Cache each result against executable and confinement revisions plus the
  selected agent/model/effort and test revision. A prior binary's pass cannot
  authorize changed bytes. Keep read and write results separate.
- Define a narrowly scoped owner-signed delegation for qualifying selected new
  combinations. A successful probe can activate only the capability and scope
  that delegation permits; it cannot invent turn authority or allow direct
  branch writes.
- Treat login expiry and timeout as temporary route unavailability; quarantine
  an observed confinement violation. Lower only the affected route's effective
  selection priority, preserving configured owner preferences and explanations.
- Limit background checks to selected combinations, with a cost budget and one
  probe at a time. Provider-free catalog warming is not this model-backed test.

**Closure:** demonstrate new CLI/model/effort qualification, cache reuse and
invalidation, denied writes, transient failure recovery, quarantine, revoked
delegation and truthful UI states on installed bytes. Tests must reject forged
agent claims and stale evidence. Existing routes remain usable within their
actual gates while this separate mechanism is built.

**Owner/dependencies:** admission runner, host policy and UI owners, then
independent review and installed acceptance. Preserve the existing seven-route
ladder as the baseline rather than replacing it with an untested proposal.

## Per-Task Mobile Remote Council Mode

**State:** accepted task-scoped direction; implementation pending.

**Why:** mobile prompts arrive without the Desktop council-selection UI. The
owner needs to continue useful council work while away from the workstation,
instead of every remote turn losing its council and blocking qualification.

**Scope:** an explicit Desktop checkbox for each individual task, enabled before
going remote, uses that task's project council for later mobile-origin prompts.
The final direction supersedes a magic phrase and a global preference. Existing
Remote host/pairing features do not implement this ACP grant behavior.

**Remaining work:** design host-owned task binding, enable/revoke state,
configured roster snapshot or revalidation policy, exact-turn grant creation,
read/write ceilings and visible status. Handle changed project config, stale
auth/admission, absent project, restart and concurrent tasks explicitly. A
mobile message or claimed magic phrase alone must not mint authority. Do not
require a change to the closed-source mobile client.

**Closure:** enable task A while leaving task B disabled; send real remote
prompts and prove A's exact grant and B's refusal. Test revocation, config/auth
drift and restart, with no cross-task leakage or implicit write permission.

**Owner/dependencies:** Desktop host grant and task UI owners, with native
remote acceptance after review. Select a bounded design before implementation.

## Muse ACP Integration And Admission

The current integration uses the installed Muse CLI and SDK with an ACP-to-MSP
bridge and a confined runtime. See the [ACP operating reference](../../../../linux-features/acp-task-ui/operating-reference.md)
for current behavior. Source tests, package verification and installed or live
acceptance are separate claims.

## P0 Reuse Existing Isolated ACP Worktrees

**Decision and state:** Accepted by the owner as P0; implemented in source
(`linux-features/acp-task-ui/host-checkout-reuse.mjs`,
`host-isolated-worktree.mjs`, `host-child-transfer-ledger.mjs`,
`host-child-task-service.mjs`, `child-task-store.mjs`, `child-task-store-v2.mjs`,
`host-release-contracts.mjs`, and `host-muse-runtime.mjs`) with provider-free
lifecycle and confinement coverage (`host-isolated-worktree-reuse.test.mjs`).
Per-route write admission requalification, package build, and installed
cross-harness acceptance remain **Pending Verification**.

**Required outcome:** Allow an authorized replacement or different admitted
Workhorse to continue in the exact existing isolated checkout, including its
tracked and untracked work, without requiring Git diff transfer, copying it to
a different checkout, or pretending a new checkout is the original. Bind the
real target, source and existing content to the new session and show the
coordinator which checkout is in use. Support recovery and deliberate
cross-agent handoff as distinct, attributable operations.

**Safety and acceptance:** Reconcile the former writer and outstanding effects
before a successor can write; enforce one writer at a time and fresh exact
role, target, scope and admission checks. Preserve evidence, enforce containment
against symlink or path swaps, and never automatically replay an uncertain
prompt. Test clean and dirty checkouts, untracked files, interrupted writers,
concurrent reassignment, stale grants, cancellation and cleanup. Report when
exact-target reuse is unavailable instead of silently selecting another target.
This does not enable current-checkout writes or alter existing admissions.

**Review workflow:** Reviewers must be able to inspect the owner's main
checkout directly through a read-only view after changes are integrated,
including uncommitted changes, without requiring patch or Git diff transfer.
Bind each verdict to the actual reviewed checkout content and base. Do not
infer installed support from source-only tests.

**Next owner:** The feature implementation pipeline and ACP host/session
owners for a bounded design and implementation slice, followed by independent
review and installed acceptance. This record authorizes no provider prompt,
build, install, signing or admission change.

## Session Recovery And Transfer

**State:** read-only durable transfer implemented in source, installed
acceptance pending; writable transfer and provider-native resume unimplemented.

**Why:** long work loses expensive context when a provider drops or Desktop
restarts. The coordinator needs to retain completed evidence and transfer an
unfinished responsibility without duplicate dispatch, uncertain writes or
pretending a new session is the old transport.

**Remaining work:** accept prepare/dispatch/read/settle against installed host
state; reproduce the observed refusal after reported cleanup and reconcile the
exact source/transfer state. Prove idempotent retry after ambiguous delivery,
ranked same-role selection, complete artifact readback, cancellation and
failure. Separate a linked replacement from provider-native resume.

Writable transfer needs an explicit effects/diff/checkout reconciliation design
before replacement can write. Provider-native resume needs per-route protocol,
confinement, credentials and replay evidence. Neither inherits the read-only
implementation or source-only supervisor experiments.

**Closure/owner:** session lifecycle and transfer owners under the
[session recovery guidance](../../../../docs/acp-session-terminal-resume.md), followed
by independent review and installed fault-injection acceptance. Never replay an
uncertain writer automatically.

## Exact-Target ACP Text Entry

**State:** requested, diagnosed; implementation and installed acceptance pending.

**Why:** the ACP message textarea is focusable but the Linux Computer Use route
rejects autonomous typing because the required accessibility text interface is
absent. Manual testing can unblock admission, but it should not be a permanent
substitute for a usable automation path.

**Remaining work:** introduce a narrowly bound input transaction with a uniquely
identified window and purpose, exact task/field identity, fresh preflight and
pre-submit recheck, human-input ownership and post-action readback. Preserve
the user's draft, reject ambiguous focus and stale generation, and separate
text entry from submission. Do not enable global typing or clipboard fallback
as an accidental bypass. Existing terminal input tools are a different surface.

**Closure:** enter/read back text in the ACP textarea, then exercise task/window
switch, human edits, stale target, pause/resume and ambiguous focus rejection.
No wrong field may be modified; submission still needs its own action authority.

**Owner/dependencies:** Computer Use bridge owner with the ACP panel consumer;
the [feature contract](../../../../linux-features/computer-use-linux/README.md)
and current task-bound UI route govern the existing ceiling. This is distinct
from FR-3's terminal-core normalization work.

## P0 Read-Only Live Host Diagnostics For ACP Agents

**Decision and state:** Accepted by the owner as P0; the shared capability is
not established in the installed build, and per-harness status needs audit.
This is a capability for ACP agents across harnesses and roles, not a
MiniMax-specific workaround. It must not be represented as available merely
because a session has a read-only project target.

**Why:** An agent investigating a Desktop or system problem needs evidence from
the running host, not only source in its project sandbox. The current MiniMax
read-only runtime mounts the project separately and uses an isolated process
namespace; it does not provide the live host view needed for that work. Audit
the other harnesses and their installed capabilities before asserting their
individual behavior.

**Required outcome:** Give appropriately authorized ACP agents a useful live,
read-only view of the host system, across supported harnesses. The capability
must expose relevant process and resource information, timing evidence and
bounded, relevant logs with clear provenance and explicit unavailable or denied
states. It must work for investigators and other roles that need diagnostics,
including agents whose separate project target permits writes. OS permissions
and the granted diagnostic scope still apply; do not claim universal access
where the host cannot supply it.

**Separate trusted-host request:** The owner also wants a selectable ACP mode
with host access comparable to Main under the user's OS account. It can read
and change accessible host files, use host commands, local services and network;
it is not the read-only diagnostics capability. Preserve existing confined
modes, label the broader authority and qualify each affected route explicitly.
The [trusted-host requirements](../../../../docs/agents/acp-trusted-full-host-access.md)
define the outcome; no full-host route is currently established by this record.

**Safety and acceptance:** Enforce read-only behavior at the host boundary;
do not expose credentials, saved authentication, private keys, unrelated
conversation content, or live control sockets as diagnostic data. Reading a
filesystem through a read-only mount alone does not prove that process, device,
socket or command access is read-only. Specify and test the allowed operations,
redaction, bounds, authorization, cancellation and failure behavior. Verify
real live-host evidence from representative admitted harnesses and require
coverage or an explicit capability gap for each supported harness. Preserve
existing admission and project-write boundaries. Source tests, packaging,
installation and installed live acceptance remain separate evidence stages.

**Next owner:** The feature implementation pipeline, then the shared ACP host
and harness owners for a bounded design and implementation slice. Choosing a
specific broker, transport, default, or release mechanism remains engineering
work; this record authorizes no provider call, build, installation, signing or
admission change.

## Reliability, Warm Council And Selection

**State:** multiple source fixes delivered; sustained installed proof remains
open. Persistent automatic cooldown and health-based ranking are unimplemented.

**Why:** a council that works once but blocks Send after an idle interval cannot
support long work. Pi/OpenCode catalog breadth, auth expiry and intermittent
startup failures must not force repeated manual refreshes or broad harness bans.

**Remaining acceptance:**

- Measure visible idle-to-follow-up Send with Pi and OpenCode selected, including
  the pre-expiry refresh, 30-second Pi discovery budget, bounded retry and
  hidden-window return. Preserve exact choices and drafts; do not silently
  substitute a model or effort.
- Reproduce OpenCode concurrent-startup configuration loss and intermittent
  catalog/real-discovery failures. A serialized pass does not close concurrency.
- Exercise Claude connection drops, AGY timeouts and Grok long-session behavior
  with repeated turns, idle gaps, concurrent independent sessions, bounded
  output/memory/storage, cancellation, EOF and cleanup reconciliation.
- Retain completed reports, distinguish provider failure from shared host
  failure, and try eligible ranked standbys without repeating unchanged failed
  routes at every phase. Do not assume heartbeats solve connection resets.
- If implementing persistent health/cooldown, bind it to exact route evidence
  and explain effective ranking; a single model failure must not demote the
  whole harness. Coordinate its authority with automatic eligibility above.

**Owner/closure:** route and host lifecycle owners; installed endurance results
must report failure rate, successful follow-up rate and recovery overhead for
the exact runtime. Use the
[ACP validation playbook](../../../../docs/agents/validation-playbook.md).
Provider-free soak tests are not real-provider endurance evidence.

## Workhorse Order And Additional Models

**State:** configuration alignment partly delivered; full preference and broader
qualification pending.

**Why:** deterministic selection should express the owner's desired
**Muse -> Grok -> AGY** order when each is eligible, while model discovery
should not hide the difference between a listed choice and a qualified writer.

At reconciliation the Workhorse width is six, Grok rank 10 and AGY rank 20;
Muse has no seat. The former AGY-first/Grok-outside-width problem is repaired.
Codex's configured `gpt-6.1-sol / high` still differs from the recorded write
tuple. Inspect config, optional overrides and actual turn grant before routing.

Qualify Muse before inserting it as the first eligible Workhorse. Align any
remaining model/effort mismatches without claiming admission from configuration.
Further Pi models and OpenCode provider/model/effort combinations need their
own evidence under the current ladder or a later accepted eligibility runner.

**Closure/owner:** council configuration and admission owners show the selected
and skipped reasons for each route, admitted tuple coverage and width behavior.
No blanket harness admission or automatic choice substitution is intended.

## Installed UI And Workflow Acceptance

**State:** source-delivered behavior below is pending installed acceptance unless
an exact current-package result says otherwise. Reopen implementation only for a
reproduced defect; do not schedule the entire UI as missing again.

| Surface and reason | Required installed proof |
| --- | --- |
| New-task panel and first-turn council: the entrypoint repeatedly disappeared or lost selection | Empty local Home/task entry, informational pre-ID panel, first Send both immediately and after settling, exact grant on that turn |
| Orchestrator activation: an available council must actually be consulted | Fresh grant check, actual shipped skill selection/cache version, Investigator-first routing for unknown problems and independent gates; no claim based only on instruction text |
| Receipts and round plans: consistent readable status during streaming | Shared single-palette cards, bold keys, normal values, one field per line, no stray bars; inline, list, quote, prose, partial-stream and removal cases |
| Council cards: demo-ready model selection | Agent and model borders including choice one, four-choice limit, add/edit/remove, specific unfinished-choice errors, distinct model colors and accessible states |
| Compact council: composer space and visible problems | Project/custom disclosure, up to three separate notices, overflow, red errors/amber warnings and auth expiry while collapsed |
| Empty council: intentional disablement must not look like host failure | Neutral empty-grant result across tools; missing, revoked and wrong-turn records remain distinct; genuine provider/transport failures remain errors |
| Direct messages: removed agents must not remain selected | Clear stale agent/model/target/follow-up bindings, preserve draft/history and reject delayed stale sends |
| Manual children: tests must remain findable | All-turn activity and panel-origin filter after navigation/reopening; complete paginated tool discovery using existing origin metadata |
| Tool titles and progress: operations need readable context | Initial purpose and follow-up title/role, no `---` or transient internal IDs as labels, correct Observe cursor contract, truthful pending/failed/reply-ready states |
| Attach Terminal: capture must follow actual app identity | Normal screenshot plus accessibility capture and the `codex-desktop-linux` terminal-title collision; verify focus restoration and reject false self-app classification |
| Runtime choices: updates must reach the real picker | Claude callable selection, Codex GPT-6.1 Sol discovery, actual OpenCode digest and affected read routes; latest CLI labels alone are insufficient |
| Removed obsolete thread-reference patches: upstream behavior must still work | Live resumed-task/reference journey against the current package, not a no-match patch reported as already applied |

Investigators must have task-appropriate read-only access to logs, processes,
system evidence and tools; constrain effects separately. Reuse healthy sessions,
allow independent ready investigations, preserve distinct producer/judge
lineages and consume full results. These are workflow expectations whose actual
behavior needs observation, not permission to use an unavailable provider.

**Owner:** installed acceptance lane and the relevant feature owner on a
reproduced failure. The earlier successful Terminal AppShot did not exercise
the title-collision repair. Old AGY dropdown, duplicate Investigator and list
fixes belong in this regression coverage, not a new feature proposal.

## Review And Upstream Integration Follow-Through

**State:** the selected upstream v0.7.20 delta is integrated in source as
`0.7.20-community.1`; package and installed acceptance remain pending.

**Why:** failed reviewer connections must not become implied independent
approval. Upstream Computer Use changes must not remove the custom native
task/terminal plane during a repair build.

Review the final ACP/AppShot changes and rebase resolutions against the stable
source and available deterministic evidence. The final repair covered OpenCode
digest, council availability messages, direct-message state and AppShot identity.
Temporary reports may no longer exist; recover committed evidence or rerun the
smallest missing check instead of citing an unavailable report as proof.

The integration preserves native task/terminal ownership, request-bound task
metadata, leases, persisted human-control pauses and authenticated AppShot
capture. It ports MCP 3 request metadata, scoped accessibility observations,
post-action captures, bounded native X11 capture and passive activity indicators.
Protected typing/Enter restrictions and the absence of global input or arbitrary
shell fallbacks remain intentional Community policy, not standalone parity.

The new indicator requires the complete backend/COSMIC/indicator helper set.
GNOME's `computer-use-gnome-alpha104-pause-v2` must be loaded from the exact
staged generation before headed acceptance. An app restart alone cannot prove
that Shell has loaded it; quarantine remains correct until generation/path
readback and any required owner logout/reboot complete. Do not call the
integration installed or accepted merely because Git contains its ancestry.

**Closure/owner:** build owner for guarded source/package proof, then the owner
and installed-acceptance lane for the exact loaded GNOME generation and protected
task/terminal regression checks. Self-checks are not independent approval.

## Other Accepted Feature Work

The prior roadmap's open outcomes remain accepted. This ACP reconciliation did
not rerun their implementation or installed proof. Preserve their detailed
contracts and revalidate mutable status before selecting work.

| Outcome | Why it is wanted | Remaining scope and closure owner |
| --- | --- | --- |
| FR-3 | Agents need coherent current terminal state and safe human coexistence rather than interpreting stale VT fragments | [Four phases](feature-roadmap-headed-harness.md): normalized truth, owned sessions/input ordering, optional semantic adapters, terminal-local work orchestration; terminal owner, ordered A through D proof |
| FR-6 | Six or more native tasks need durable peer delivery without loss, overwrite or callback loops | [Inbox](feature-roadmap-task-inbox.md): immutable delivery identity, ordering, acknowledgement, rehydration and UI projection; native task-plane owner |
| FR-7 | A coordinator must consume a complete canonical final and several task histories without truncation ambiguity | [Readback](feature-roadmap-result-readback.md): result references and bounded UTF-8 continuation, then explicit bounds and independent batch pages/errors; native task-plane owner |
| FR-8 | Organize work without conflating sections, projects and parent/peer relationships | [Section coordination](feature-roadmap-section-coordination.md): atomic child placement, explicit versioned groups, safe move/archive/delete and unresolved joins; sidebar/task owner |
| FR-9 | Native-looking forms alone cannot grant trusted approval | [Structured decisions](feature-roadmap-structured-decisions.md): current-byte strict-final regression, human/security review, feedback separation and installed native input/approval proof; decision feature and acceptance owners |
| FR-10 broader UX/direct branch | Users need attributable child work, reviewable changes and explicit workspace modes | [ACP contract](feature-roadmap-acp-foundation.md): remaining Settings/task-list/review experience and separately admitted direct-branch mode; no automatic commit/merge or inherited isolated-clone admission |
| FR-11 | Workstation Remote control must be useful without fabricated account state | Current-package key storage, real eligibility, authorized pairing, topology isolation and cleanup under [smoke contracts](feature-smoke-contracts.md); Remote owner |

FR-4 remains outside the Desktop package in consuming workflow adapters. The
historical FR-1/2/5 passes remain bounded baseline evidence, not new work unless
their dependencies change. Historical parked-worktree counts and storage sizes
are discovery inputs, not perpetual cleanup tasks; no deletion is authorized by
this register.
