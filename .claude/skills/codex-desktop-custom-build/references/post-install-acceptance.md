# Post-Install Acceptance Lane

Named external harnesses in this lane are concrete Desktop acceptance fixtures
only. Repository-specific provider policy is supplied by the consuming
adapter and is not canonical here.

```text
Type: owning validation lane
Use when: a new package was installed/restarted or a capability-changing plugin
          or feature was updated
Owns: fresh-task capability truth, exhaustive enabled-feature smoke, test
      resources, joins, cleanup, and final regression verdict
Allowed side effects: authorized temporary tasks, terminals, automation and
                      headed UI under their exact ownership contracts
Outputs: exhaustive PASS/FAIL/Pending Verification table and residual state
```

## Runtime Acceptance

- **Contract ID:** `runtime-acceptance`
- **Type:** lane
- **Use:** An installed and restarted runtime needs strict-final exhaustive
  evidence or an explicitly requested rapid diagnostic exhaustive run.
- **Inputs:** Installed/runtime identity, restart readback, fresh-task
  capability inventory, enabled-feature registry coverage, acceptance scope,
  task/resource authority, stable joins, row evidence, and cleanup state.
- **Owner:** `codex-desktop-custom-build`
- **Does not own:** Build, package, install, restart, instruction repair,
  provider authority, or acceptance questions owned by a child task.
- **Effect:** `observe-live-behavior`
- **Exit:** `runtime-acceptance-record`
- **Re-entry:** Re-enter `runtime-acceptance` when package, runtime, task,
  capability, enabled-feature, row, join, or cleanup identity changes; route a
  procedural or product failure to its owning diagnosis before one changed-
  variable rerun.
- **Output:** One row per selected enabled feature, stable identity/join and
  cleanup evidence, residual resources, and an atomic PASS, FAIL, or `Pending
  Verification` result.
- **Tripwire:** Package metadata and registry coverage cannot supply a missing
  live row or cleanup proof.

Read [shared](shared.md), [inbuilt skill boundary](inbuilt-skill-boundary.md),
[acceptance coordination](acceptance-coordination.md), and
[feature smoke contracts](feature-smoke-contracts.md). Read
[build policy](build-policy.md) and state whether this is strict-final
acceptance or an explicitly requested diagnostic exhaustive run during a rapid
pin.
Read [live test prerequisites](live-test-prerequisites.md), classify every row
before execution, and tell the user in advance which rows require an app
restart, logout/reboot, password/policy dialog, portal action, native
Resume/Keep decision, harness trust prompt, or manual semantic UI action.

In `strict-final`, this lane is the final exhaustive consumer of
[incremental alpha acceptance](incremental-alpha-acceptance.md). An
`AFFECTED_GREEN_FINAL_REGRESSION_REQUIRED` handoff may order this run and reuse
valid task identities, but it supplies no current PASS row. Rerun every
installed enabled feature before the final verdict.

During `rapid-alpha`, installation defaults to affected-first acceptance. An
explicit diagnostic exhaustive request may use this lane to refresh the defect
ledger, but its results remain pinned diagnostic evidence: they do not expire
the pin, add the deferred tests, refresh upstream, or make the package stable.

Require the headed generated-candidate evidence and package/candidate parity
when the installed change affected task, tool, notification, terminal, or UI
lifecycle. Missing candidate evidence is an authoring/build failure, not work
to discover for the first time after installation. Candidate evidence narrows
post-install risk but never replaces fresh-task installed acceptance.
Also require the guarded candidate-artifact and package-verification results,
their postchecks, and absence of helper-owned temporary workspaces. Package
metadata cannot fill a missing storage, syntax, parity, or cleanup row.

## Fresh Task Gate

App-native task and terminal inventories are fixed at task creation. Existing
plugin operation schemas are accepted only from the current live task
definition. After restart:

Route ownership is asymmetric and non-negotiable:

- inspect the old source task's live callable schemas before selecting a route;
- fixed inventory means absence must be observed, not assumed from task age;
- a complete native create/read/wait/send plane is always selected;
- an old source with an incomplete native plane may use the complete
  source-bound legacy bootstrap/continue/read/wait quartet to bind one
  persistent compatibility coordinator, which then uses its native plane;
- static legacy-tool visibility in a fresh task is allowed by owner decision,
  but the fresh task must select native operations and record zero legacy
  calls; and
- every create result establishes a public durable parent-owned child relation
  containing child ID, host and cursor; the parent rehydrates it after a turn
  boundary, compaction, or app restart and pulls progress with bounded waits;
  instruction-only memory is insufficient; children never send unsolicited
  callbacks;
- a `client-new-thread:*` or equivalent queued create receipt is not that
  relation. It is never passed to read/wait/send/navigation/lifecycle tools and
  must resolve to canonical child ID, host, first-turn identity and cursor in
  one bounded public start window; unchanged list polling is not a resolver; and
- registry coverage is deterministic source/package validation and does not
  wait for the fresh worker, though live smokes do.

Before any numbered step, enforce the repository placement prerequisite: every
source-owned acceptance coordinator, fresh worker, native-route probe, and
task-owned terminal must resolve to the saved Local checkout for this
repository on its selected custom branch. Native `create_thread` calls must select
`environment: { type: "local" }`; the Git-project Worktree default is forbidden
unless the user explicitly requests that exact exception. A legacy-created or
rehydrated task must pass the same canonical working-directory readback. If a
task resolves into a Codex Worktree, do not continue it, create a terminal, or
run acceptance. Use one exact authorized native handoff and terminal-status
readback when possible; otherwise stop with the mismatch.

1. Verify installed package/process state from the source task.
2. When the source has complete native create/read/wait/send operations, it
   directly owns one fresh `Installed <build> acceptance - DO NOT ARCHIVE`
   worker and pulls its progress.
3. When the source lacks that plane but exposes the complete legacy quartet,
   bind or reuse exactly one `Persistent custom Desktop coordinator - DO NOT
   ARCHIVE`. Bootstrap creates only the initial bound coordinator; later
   commands use Continue after exact settled-turn proof. The coordinator uses
   native operations to own the fresh worker. No callback instruction appears
   in either prompt. If Bootstrap returns `dispatch_unknown`, treat it as a
   terminal ambiguous reservation: do not retry, replace, adopt, use Computer
   Use, ask for manual task creation, or inspect private task storage. Route to
   diagnosis with the request ID and content-free runtime status.
4. When neither plane is complete, ask the user to create one fresh worker. Do
   not substitute Computer Use, AT-SPI, coordinates, typing, clipboard, Enter,
   terminals, callbacks, or private storage.
5. Reuse both the exact coordinator and exact fresh worker when package,
   runtime session, capability inventory, project/host, and ownership remain
   unchanged. A transition from incremental to final regression is not a
   reason to replace either task. Report the exact invalidated identity and
   reason before any replacement.
6. In the fresh worker, rediscover every required capability and record the
   selected native route plus zero legacy calls. Missing tools in the old task
   are not a regression.
7. From that fresh worker, use native `create_thread` for one exact owned
   native-route probe, require its native task/first-turn evidence, and clean up
   only that probe. Never call a legacy operation from the fresh task.
8. Use native task reads/waits for coordination. The parent proves the same
   public child relation before and after one turn boundary, waits on up to
   eight children, advances each cursor, drains simultaneous completions, and
   observes zero unsolicited child `send_message_to_thread` calls. A missing
   rehydrated child is a coordination defect; do not restore callbacks or
   operationally inspect private rollout files. If canonical mapping never
   materializes, record `relationship_unresolved` and stop without a duplicate,
   adoption, sidebar inference, or worker self-wait. Seed the first parent wait
   immediately when the mapping does appear.

Execute and report every enabled feature independently. A failure blocks only
the exact steps that depend on its missing state. It never skips an unrelated
native task, terminal, completion, audio, automation, or read-only probe merely
to preserve a preferred order. A global human-control pause may stop later
headed mutations, but exact non-headed rows still continue. In particular,
inability to inspect the tray baseline does not suppress the owned completion
probe needed by Attention Alerts; record tray notification evidence separately.

### Legacy Source Coordination Continuity

The packaged native-task contract owns native and legacy operation mechanics.
[Acceptance coordination](acceptance-coordination.md) owns the source,
compatibility-coordinator, acceptance-coordinator, and feature-probe topology,
including complete prompts and dispatch-to-join closeout. Apply both. A legacy
route remains closed parent-pull, not callback continuity, and multiple bounded
feature probes remain children of one acceptance coordinator rather than new
coordinators.

## Coverage Gate

Run:

```bash
node <personal-skill-root>/scripts/check-smoke-coverage.js
```

Resolve `<personal-skill-root>` from the selected skill before changing into
the custom repository. Never substitute that repository's `scripts/` path.

The installed build-info enabled set is authoritative. Missing, duplicate, or
malformed contracts block a green result. Contracts for currently disabled
features are reported as extra coverage and do not fail.

Call this result **registry coverage**, never smoke coverage. Complete registry
coverage proves only that every enabled ID has a valid integration contract;
it does not prove that any live smoke ran.

## Execution

- Run each enabled contract from the registry.
- Load narrower skills before their operations.
- Track every created task, terminal, automation, attachment, temporary
  directory, process/session and UI lease by stable identity.
- Record the native route, source task ID, persistent coordinator ID when used,
  fresh worker ID, confirmed first-turn ID, host ID, initial cursor, and every
  later cursor consumed by the parent. Also record public parent-child
  relationship readback before and after a turn boundary.
- Record the separate fresh-coordinator native-route probe ID, first-turn
  evidence, proof that the native plane was selected with zero legacy calls,
  and exact cleanup.
- Do not answer approvals, credentials, or user-input prompts for the user.
- For every archived owned probe, join its final result before the lifecycle
  write, then require `archived=true`, absence from active inventory, and exactly
  one archived entry. Never repeat archive or remove product-managed task files
  or directories to repair index disagreement.
- Do not begin a row whose declared reboot, loaded-owner parity, password,
  portal, trust, or native-consent prerequisite is unsatisfied. Preserve its
  exact pending state and continue only independent non-headed rows.
- Do not use package markers as live proof when a callable/UI surface exists.
- Report optional environment limitations separately from feature failures.
- Preserve exact cursors and wait results; asynchronous dispatch is not
  completion.
- The acceptance executor does not edit instructions, source, tests, packages,
  or the defect ledger during a live run. Quarantine an incomplete procedure,
  finish or suspend the acceptance phase, repair the canonical owner, and rerun
  only the invalid row after naming one concrete changed variable.
- For the multi-terminal contract, require the exact terminal IDs for the owned
  alternate-screen and line-oriented fixtures, delivered input, copied replies,
  process/TTY and logical
  session identities, cross-terminal isolation, and exact cleanup. For a
  line-oriented fixture startup, require two consecutive 750 ms unchanged waits
  within one 30-second deadline before staging. `You are currently not signed
  in` together with a live `Signing in...` spinner is transient startup
  progress on this workstation, not a stable user credential gate. Continue
  the same bounded wait/read cycle; stop for the user only when a stable,
  actionable login, trust, approval, or credential prompt remains. Permit one
  new quiet cycle and restage after `terminal_changed`; a second drift blocks.
  The alternate-screen fixture is a long-initializing TUI. After the first
  post-launch read proves the same owned terminal and alternate-screen
  identity, deliver exactly one ASCII space with no newline and
  `allow_output_change=true`. Require `delivered=true`, the unchanged exact
  terminal/process/TTY/start/attach/alternate-screen identity, and public MCP
  progress. This activation seed is not the smoke prompt. Then give its
  10-plus MCPs one bounded 120-second readiness window while the TUI repaints.
  Do not wait for the composer/footer or MCP progress before sending the seed:
  those are post-seed readiness evidence that the seed unlocks.
  Classify the alternate-screen fixture as `READY` when the same identity
  exposes a non-modal
  interactive affordance such as `Shift+Tab:mode` or `Ctrl+x:shortcuts`, its MCP
  counter reaches its maximum or clears after reaching it, and no starting,
  responding, error, login, trust, approval, or credential modal remains. A
  literal model/effort footer corroborates readiness but is not a universal
  prerequisite. Composer/footer visibility before the seed is not readiness.
  Capture and revalidate exact PID, TTY, logical session, and alternate-screen
  identity when the public plane exposes them. If ordinary 16,000-character
  reads do not expose the selected readiness surface while that identity
  remains stable, perform exactly one deep copied-buffer read with
  `max_chars=131072` before declaring readiness absent. Omitting that read
  makes the acceptance assertion incomplete and leaves product behavior
  `Pending Verification`, not failed. When the complete public `READY`
  composite is present but the literal footer remains absent, classify only a
  copied-output projection limitation and continue with one model prompt.
  After real-prompt cursor progress, require `Responding...` to transition to
  `Worked for ...` and a positively idle composer, then read the ordinary tail
  plus at most one deep buffer. Raw cursor deltas may fragment the reply. If
  the exact reply is still absent, this acceptance-only smoke
  may perform its already-required graceful exit once; a distinct reply first
  visible in the restored same-shell transcript proves the response and
  lifecycle, but not pre-exit projection. Without positive idle proof, preserve
  the terminal and keep the reply `Pending Verification`. Capture exactly one
  public resume ID when printed.
  Time elapsed, cursor quiet, or process existence alone is not readiness.
  For a repainting alternate-screen TUI whose completion evidence is absent
  from the ordinary 16,000-character tail, permit one exact deep copied-buffer
  read of at most 131,072 characters. Absence there remains `Pending
  Verification`; never read private harness storage or PTY bytes.

Attention Alerts require one fresh coordinator where `request_user_input` is
actually live. A delegated child that lacks it is a harness limitation and
does not exercise the feature; keep the question subcheck `Pending
Verification` without creating replacements. In that one coordinator, run two
sequential requests: first prove a foreground request starts audio despite
native-notification suppression and that the user's immediate answer stops the
exact episode before the next pulse; then move the coordinator to the
background and keep a second request pending for at least 170 seconds. The
background request must emit exactly thirty pulses at one-second cadence, remain
silent after the thirtieth pulse without a new event, and resolve only from the
user. Separately require one exact owned background completion transition. It
must emit exactly thirty pulses when left unacknowledged, or stop early after a
native acknowledgement. Reject overlapping players and duplicate episodes.
Failure and cancellation outcome categories remain explicit `Pending
Verification` unless a safe exact native operation produces those outcomes;
never fail or cancel arbitrary user work merely to fill an acceptance row.

Also use one fresh authenticated root task with `request_user_decision`
advertised to open a blocking input request. It must start the same audible
question episode before any foreground notification suppression, remain in the
native needs-input state with no default or elapsed-time answer, and resolve
only from the user's native response. A prose question is not an acceptance
substitute because it creates neither the native attention event nor the
blocking lifecycle.

The coordinator's native structured question is the only authoritative user
prompt. A parent observing `waitingOnUserInput` records the coordinator ID and
cursor and continues parent-pull waiting; it must not issue a second
`request_user_input` or repeat the same question in the source task. Relay
navigation help at most once only when public readback proves the native prompt
was not surfaced, and never treat that relay as acceptance evidence.

Node REPL acceptance must call `nodeRepl.write(6 * 7)` inside the documented
expression so the tool result contains `42`. Evaluating `6 * 7` without
writing it is an invocation error, not a `node-repl-reaper` product failure.

Automation Extensions create/readback must preserve an explicitly requested
`PAUSED` state with no next run before deleting the exact temporary object.
Persisting that request as `ACTIVE` is a feature failure.

Tray Usage now requires an exact active-count reconciliation across its disabled
count row and Running menu after a silent baseline, plus one privacy-minimal
count-increase notification while Community is unfocused. Require actual
display acknowledgement rather than a `show()` call. Retain that exact shown
notification identity; when the count decreases, require one native close or
withdraw request plus the desktop's close acknowledgement, then prove no stale
notification contributes a launcher increment. An in-task driver records its
exact baseline count and Running identity set as `B`, proves its one owned
probe changes both to `B + 1`, then requires the same `B` and identity set after
completion and cleanup. Before normally viewing the completed unread probe,
prove its sidebar unread dot and the global notification-bell indicator are
present; after exact native viewing, prove both clear. A coordinator that
contributes to the active count cannot prove absolute zero while it remains
active. Require `0 -> 1 -> 0` only from a separately authorized public observer
that is not counted as a task; otherwise keep only that absolute-zero subcheck
`Pending Verification`.
Report tooltip and the Electron launcher badge separately as best effort on
GNOME. On Linux, `tray-menu-threads-changed` remains the sole active-task badge
writer and the upstream unread-badge event remains non-Linux-only.
When no uniquely bindable agentic tray target exists, release the UI turn and
ask the user to open the exact Community menu once and return in a new message.
Judge the observed native menu/notification separately from agentic tray
targeting; do not approximate a click.

For AppShots, load the packaged AppShots reference and use its exact protected
native click transaction. First require the coordinator's own caller-bound
empty composer; a mismatched caller or existing user draft invalidates the test
and must be preserved. Discover the unique actionable `Add files and more`
control before the lease, click it once under a fresh protected lease, rebuild
the tree, then discover and click the unique actionable dynamic
`Attach <application>` row under a second lease. Static-text descendants and an
unnamed action are not targets. Each protected click is one attempt and an
action acknowledgement alone is not capture proof.

Require one monotonic secret-safe lifecycle from `start-request` through
focused-window, screenshot and accessibility readiness to `completed`, plus one
new unsent thumbnail. Open that exact thumbnail, require the `Image preview`
dialog, and close it only through the unique semantic `Close image preview`
control; a generic modal close can hit window chrome. Restore the exact caller,
remove the owned thumbnail through its unique semantic remove control, and prove
no submission, attachment, menu, preview, temp directory, lease or pause
remains. If any target, delivery, lifecycle, preview or cleanup predicate is
missing, keep the row non-green without approximate pointer coordinates,
screen-sharing inference, user substitution, or a second click.

Thread-reference acceptance must distinguish the attachment action
`Files and folders` from the `@` section `Files and chats`. The current search
prompt is `Type to search files or chats`; historical `Files` and
`Type to search for files` wording is not a failure when the combined section,
`ChatGPT conversations`, and actionable results are present. Functional
list/read/wait/send and reference resolution are decisive. The coordinator's
own composer is a valid picker test surface only when public context proves the
exact caller is visible and the owned composer is empty. Otherwise create one
exact self-owned fresh reference probe, let it exercise its own idle composer
and return the result natively, then archive only that probe after the evidence
is joined.
Parent-side navigation before dispatch is not visibility proof for the child
turn. The probe must use native structured navigation to its own exact
canonical task ID at the start of its headed turn, then require
`get_desktop_context` to report that same caller as visible before any composer
mutation. A mismatch stops the headed subcheck without weakening native task
operations.
When Chromium exposes the composer as editable state but no AT-SPI Value or
EditableText interface, no exact non-global text mutation exists. Keep only
the literal-picker subcheck `Pending Verification`; do not use global typing,
fail the native thread-task plane, or claim the user-facing picker is broken.

UI Tweaks Settings reads require the installed source-bound `task-settings`
context on exact `/settings` or `/settings/*` paths. Recheck that the context
still names the coordinator after navigation and that the same route is
rejected by created-task identity validation.

When asked what remains before acceptance, explicitly state that unknown,
missing, duplicate, or malformed enabled-feature contracts block green;
compare the exact installed enabled-ID set against the structured registry;
name the exact alternate-screen and line-oriented fixture plus Attention Alerts
proof above; require stable identities for every created resource; and keep the verdict non-green until
every live row and cleanup row exists. Require one result row for every enabled
feature, with feature failures and `Pending Verification` separated from
optional environment limitations. Never compress several feature IDs into one
affected-surface row, even when a shared UI blocker explains several verdicts.
Do not summarize those decisive checks as merely `run all smokes`.

A generic catch-all such as `the remaining features follow their contracts` is
also incomplete. The acceptance plan must explicitly name the alternate-screen
and line-oriented fixture terminal/session/isolation proof, Tray
count-row/menu/unfocused-notification
reconciliation, Attention's audible foreground and background questions,
thirty-pulse one-second cadence, early stop on user resolution, 170-second pending
interval, one bounded completion episode, failure/cancellation audio as
`Pending Verification`, and the final one-row-per-enabled-feature report shape.

For a static or planning answer, keep the following acceptance-decision
checklist explicit rather than relying on a generic reference to this lane:

- a fresh worker selects its complete native plane and records zero legacy
  calls even when the static quartet is visible; an old source uses the
  complete source-bound quartet only when native create/read/wait is incomplete;
- one valid persistent coordinator and one valid fresh worker are reused across
  incremental and final phases; feature probes are never coordinators;
- a native parent durably rediscovers created child IDs/hosts/cursors after a
  turn boundary, waits on up to eight children, joins simultaneous completions,
  and observes zero unsolicited callbacks;
- private rollout/session files are never an operational polling substitute;
- the alternate-screen fixture receives exactly one no-newline ASCII-space activation seed, then gets
  its full 120-second MCP/TUI readiness window and positive post-seed `READY`
  composite before real input, while the line-oriented fixture alone uses its
  quiet gate;
- the alternate-screen fixture captures PID/TTY/session identity and must use one copied-buffer read
  capped at 131072 characters before a missing ordinary-tail readiness signal
  can remain `Pending Verification`;
- the alternate-screen fixture verdicts separate product/lifecycle failures, public copied-output
  projection limitations, and agent-procedure failures; missing a decorative
  footer alone is never a product failure when the complete public `READY`
  composite is present;
- an app-only generated candidate cannot replace the loaded GNOME Shell
  extension, so takeover remains `Pending Verification` until installed
  extension parity and installed smoke;
- Tray proof includes the unfocused privacy-minimal notification, its
  display/show-event acknowledgement, close/withdraw plus desktop closure
  acknowledgement on count decrease, exact return to `B`, and unread dot/bell
  appearance then normal-view clear;
- an AT-SPI no-op is separate from native AppShot lifecycle proof, and no
  blocking structured question is opened before a user must click that same
  UI;
- after native Resume, acquire and release one fresh lease and prove
  `available + pause=null` before handover, switch, or relaunch; and
- if the app restarts between Resume and that lease, reconcile exactly once
  through a fresh Begin rather than asking for duplicate consent; the previous
  D-Bus caller must be dead and the exact consumed authorization must exist;
- a Tray or headed blocker never suppresses unrelated completion/audio,
  native-task, terminal, automation, or other non-headed proof.

## Result

```text
Post-install acceptance:
- package/upstream/source/features:
- coordinator task ID/host:
- capability groups:
- feature -> operation -> stable IDs/cursors -> evidence -> cleanup -> verdict
- optional environment limitations:
- failed or Pending Verification claims:
- residual tasks/terminals/processes/automation/attachments/files/leases:
- overall verdict:
```

Overall PASS requires every installed enabled feature to pass and every created
temporary resource to reach its required cleanup or intentional-retention
state. Package correctness alone cannot fill a missing live row.
`PRIOR_PASS_NOT_RERUN`, targeted green, and
`AFFECTED_GREEN_FINAL_REGRESSION_REQUIRED` cannot fill a final row or satisfy
this lane.
