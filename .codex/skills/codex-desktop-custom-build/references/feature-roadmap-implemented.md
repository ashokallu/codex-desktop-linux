<!-- markdownlint-disable MD013 -->

# Implemented Feature Outcomes

This register records delivered mechanisms and their rationale. **Implemented
does not mean fully accepted in the installed app.** The
[pending register](feature-roadmap-pending.md) owns the remaining qualification,
review and acceptance for each partial outcome. Use the
[roadmap index](feature-request-roadmap.md) for evidence vocabulary and date.

## Established Feature Baseline

| Outcome | Why it exists | Delivered boundary and regression trigger |
| --- | --- | --- |
| FR-1 activity count | Know whether Codex tasks are active without opening Community or exposing task content | Exact Linux running-task badge writer, tray count/menu/tooltip and bounded notification lifecycle; historically live-accepted. Recheck changed tray, badge, notification or unread dependencies independently. |
| FR-2 attention | Notice questions, approvals and completion while preserving pending input | Coalesced bounded pulse episode, request-resolution stop and completed-audio acknowledgement that does not silence pending questions/approvals; historically live-accepted. Optional failure/cancellation producers remain separately unproved. |
| FR-3 existing terminal lifecycle | Address and control the exact task-owned terminal | Existing nine native lifecycle operations have historical acceptance. Rendered-state normalization, new owned-session semantics and work orchestration are separate pending increments. |
| FR-4 orchestration modes | Choose native tasks, internal agents, visible terminals or headless wrappers appropriately | Owned by consuming repository workflows, excluded from Desktop packaging. Its adapter checks remain separate from Linux feature acceptance. |
| FR-5 fixed-inventory coordination | Recover native relationships and join work without duplicate creates or unsolicited callbacks | Native relation rehydration plus source-bound legacy Create/Continue/Read/Wait, explicit Unarchive and acknowledgement-only Recovery; every dispatch carries a join obligation. Historical acceptance does not prove newer task-plane bytes. |
| FR-9 structured decisions | Carry actual user decisions through trusted first-party evidence | Core control feature, typed approval/input/feedback distinction, identity/artifact binding and durable journal exist. Current pin and strict-final acceptance must be rediscovered; do not reuse the old CLI version as policy. |
| FR-11 Remote | Expose experimental workstation Remote host/control and settings | `remote-control-ui` and `remote-mobile-control` source and installed feature presence were recorded. Exhaustive account/pairing/key-storage/topology behavior remains pending; this does not supply mobile ACP grants. |

The [acceptance defect ledger](acceptance-defect-ledger.md) owns historical live
baselines and affected-surface proof. A later package does not inherit them.

FR-1 retains `tray-menu-threads-changed` as the sole Linux active-task badge
writer, using the exact running-task length and `codex-desktop.desktop`; the
upstream unread event stays non-Linux-only. A count decrease closes the retained
shown activity notification. Tray/menu/tooltip, shown-notification lifecycle
and unread indicators remain separate proof surfaces.

FR-2 retains up to thirty one-second pulses per coalesced process-global
episode. Community-local key-down acknowledges completed-task audio without
reading the key value; it never silences pending questions or approvals. Task
content and event identity remain absent from player arguments, logs,
persistence and notification text.

## ACP Foundation, Roles And Sessions

**Why:** share lifecycle and confinement mechanisms across Desktop and CLI while
making external specialists usable, attributable and independently reviewable.

Delivered source includes the provider-neutral ACP core, host bridge, exact
session/job binding, composer selection, direct messages, persistent child
activity, actor-attributed conversations, bounded result/artifact reads,
follow-ups, cancellation and explicit linked replacement. ACP child sessions
remain distinct from native Codex tasks.

The six-role workflow includes Investigator, Planner, Architect, Workhorse,
Critic and Code Reviewer. Role/session compatibility, ranked selection,
independent producer/judge lineages, bounded recovery, complete-result gates
and explicit fallback are documented. Task-appropriate read-only investigation
must remain useful; effect restrictions are not a blanket ban on diagnostic
tools. A pending reply is not an outage.

Shared isolated-clone infrastructure and native main-owned write ingress exist.
Per-agent admission and exact turn write ceilings remain separate gates. Source
implementation does not mean any of the seven Stage-B-pending routes is a
fully admitted writer. Direct-branch mode remains separately unadmitted.

Historical foundation ceilings remain Phase A mechanism proof, exact pinned
Phase B port readiness and Phase C mechanism acceptance. These do not qualify
today's Desktop routes. See the [foundation contract](feature-roadmap-acp-foundation.md)
and [architecture map](../../../../docs/agents/acp-cross-harness-architecture.md).

## Council Entry, Warmth And Model Choices

**Why:** a selected council must survive the first Send and remain ready after
idle time; users should not need a second click or repeated manual refreshes.

Delivered source fixes cover:

- Local Home/new-task ACP entry and pending task IDs, shared controller state,
  draft migration and first-turn selection binding.
- Current-turn host grant preparation/commit, intentional empty grants and
  exact model/effort checking without silent substitution.
- Visible-composer council warming, catch-up on return, one bounded preparation
  retry for catalog drift, and selected Pi/OpenCode pre-expiry refresh.
- Pi's 30-second discovery budget and preservation of saved choices/drafts
  while a genuinely unavailable route remains disabled.
- Detailed council initialization template comments, documented init/catalog/
  check commands, and plugin cache versions derived from staged skill content
  so newly shipped workflow instructions can reach fresh tasks.

The inspected Workhorse configuration now places Grok ahead of AGY and widens
candidate consideration to six. This repairs the older ranking/width issue;
Muse and the full preference still need qualification. All behavior above
retains [installed acceptance work](feature-roadmap-pending.md#installed-ui-and-workflow-acceptance).

## Consistent Council And Receipt Presentation

**Why:** cryptic operation rows, inconsistent forms and excessive composer
chrome make long orchestration difficult to follow and unsuitable for demos.

Delivered source provides:

- One blue-tinted receipt renderer for classification receipts and ACP round
  plans, with bold keys, normal values, one field per line and no unwanted
  quote/vertical bars. Later changes cover prose, inline/list/quote forms and
  streaming updates. The earlier violet-only round plan is superseded.
- Bordered harness and model-choice cards, including the primary choice;
  editable model/effort rows with a limit of four choices per harness; clearer
  removal controls and errors naming unfinished choices.
- Distinct model colors and separate semantic success/warning/error colors.
- A compact Project/Custom council disclosure under the composer, with up to
  three individual visible notices and an overflow count instead of a cryptic
  single warning plus count.
- Task/purpose and role presentation for ACP Send/Read/Observe, removal of
  divider text such as `---` as a task title, and documented cursor-first
  observation rather than invalid wait arguments.
- Duplicate Investigator-card and AGY selection fixes, all-turn activity,
  and a panel-created-session filter. Tools can locate manual children using
  existing paginated all-turn results and immutable origin metadata.

These were repaired more than once during upstream changes. Installed visual,
navigation, streaming and interaction checks remain explicit pending work.

## Latest Availability, Direct-Message And AppShot Repairs

**Why:** an intentionally empty council should not look like a host failure;
removing an agent should not strand disabled stale controls; a repository name
in a terminal title should not make that terminal look like Community itself.

The latest source repair separates empty selection, missing turn record,
revocation and wrong-turn selection across ACP tools. Expected disablement is
neutral, availability problems use warnings, and provider/transport failures
remain errors. Direct-message deselection clears stale agent/model/target and
follow-up bindings while preserving draft/history and preventing stale sends.

AppShots now uses app/window ownership rather than title fragments for the
affected self-app and portal checks. One earlier Terminal capture included both
image and accessibility text, but did not test the repository-title collision.
Its regression test and official-bundle patch check passed in the reported
repair; installed title-collision/focus acceptance is still pending.

OpenCode's stale executable digest was also corrected. The final repair was
committed, packaged and reported installed, but its source/package checks do not
close runtime acceptance or the missing independent final review. Current
readiness must use live discovery, not a temporary completion report.

## Admission Maintenance And Recovery Mechanisms

**Why:** keep unrelated routes stable during upgrades and preserve useful work
through failures without representing configuration as trust.

Delivered changes include OpenCode path decoupling, Grok versioned-executable
selection, Claude/Pi/OpenCode adapter and private Codex CLI refreshes, read-route
renewals, and prebuild admission consistency checks. Repeated Stage A renewals
provide historical source evidence only. New host/runtime bytes can invalidate
their signatures; current records and verifiers remain authoritative.

A child-startup registration race discovered during Grok Stage B was repaired
and tested in source. Durable read-only cross-agent transfer and linked
replacement exist. Their installed lifecycle, cleanup, ambiguous-delivery and
recovery acceptance remains open. Writable transfer and native provider resume
are not delivered by those mechanisms.

## Launch, Upstream And Storage Maintenance

**Why:** the app must launch reliably, current signed upstream must be supported,
and repeated build outputs should not consume space needed for development.

- The SIGCHLD guard addressed the reproduced handler-replacement loading
  incident; historical running-process and hydration evidence exists. This
  proves neither ACP write admission nor every later package's launch behavior.
- Obsolete single-file patch paths and two no-match thread-reference patches
  were removed, rather than reporting nonexistent anchors as already applied.
  The resumed-task journey remains an installed regression check.
- Compatible upstream changes were integrated while retaining the custom
  Computer Use backend. Full backend migration was deliberately deferred to
  preserve native task and terminal capabilities.
- Approved obsolete build artifacts and five unused ACP dependency versions
  were cleaned, retaining required inputs and recovery installers. No runtime
  credentials or active source work are disposable by implication.

Storage sizes and registered worktree counts change. Rediscover them before
cleanup; old parked-worktree lists are not a standing deletion queue. Cleanup
and a verified package are completed actions, not reasons to start another
build before installed acceptance.
