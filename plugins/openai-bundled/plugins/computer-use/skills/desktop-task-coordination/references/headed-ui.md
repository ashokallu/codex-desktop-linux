# Shared Headed UI

Use shared headed UI only when the requested graphical action has no stronger
complete structured route or when visible interaction is itself part of the
objective.

The headed-UI plane is complete only when either native
`get_desktop_context` or structured `get_app_state.desktop_context`, plus
`acquire_ui_lease`, `ui_lease_status`, `resume_ui_after_human_control`,
`release_ui_lease`, and every targeted read or action needed for the bounded
sequence are live. A fresh-task bootstrap specifically requires the current
`get_app_state` and `submit_text_transaction` schemas to expose their desktop
context and bootstrap fields.

## Test Isolation And Clipboard Privacy

Run headed or editor acceptance only in a disposable isolated session/profile
or a private disk-backed fixture directory. For clipboard-path tests, use only a
test-owned sentinel and never probe, dump, quote, or inspect the user's live
desktop clipboard. A user-explicit production paste may use a private, bounded
opaque snapshot/restore to preserve the user's clipboard, but it must never
return, log, or diagnose the previous value or payload, and it must leave a
concurrent user clipboard change intact. Preserve available formats when
supported and report the concrete format/restore limitation otherwise. Preserve
takeover state; if an isolated test profile or sentinel cannot be established,
stop that test instead of falling back to shared desktop state. Do not place
credentials, replacement payloads, clipboard values, or private editor text in
diagnostics.

## Read-Only Contract Preflight

Before the first headed mutation after an install, app restart, bridge reset,
or context compaction, complete one read-only contract preflight. Inspect the
live installed wrapper, protocol, callable inventory, current bindings, and
current UI state. Generic documentation is a routing hint, not proof that an
operation is bridged by this installed runtime. Record the exact app identifier
form, supported methods and parameters, response shapes, closed lease-purpose
codes, and operation-to-purpose mapping before acquiring a lease.

Initialize or reinitialize the Computer Use runtime exactly as its live tool
contract requires. The first invocation after startup or reset contains exactly
one documented entry call, normally broad state discovery unless the caller
already has an exact mentioned tab, app, browser, or window. Read the returned
documentation and state before choosing the next call. A reset or context
compaction destroys every JavaScript binding: recreate each binding from a
successful result, and never continue with an empty identifier or a variable
whose assignment failed. When an app or window lookup fails, return to broad
read-only discovery; do not cascade through `getApp`, state, lease, or action
calls with guessed arguments.

- Treat `bridge closed; not replayed` after a restart as stale transport. Reset
  the tool connection once, perform fresh discovery, and never replay the old
  action.
- Confirm every JavaScript binding exists after a reset or failed call. Never
  reference an assignment whose creating call did not succeed.
- Call only method names and parameter shapes present in the live returned
  documentation. Do not translate camelCase API names into native snake_case,
  reach through an internal transport object, invent a native operation, or
  reuse a signature remembered from another build. An advertised method that
  is absent from the bridge is a product contract defect; an unadvertised or
  misspelled call is caller error.
- Prove that an operation is present in the installed bridge before calling it.
  The current Linux wrapper exposes `listWindows` as an exact alias of
  `listApps` and returns string IDs accepted by `getApp`; older installed
  wrappers may not. Never pass a numeric `windowId` object, and never use the
  upstream `cua.computer` surface, whose methods are explicitly unbridged and
  fail closed on Linux.
- Complete full-tree discovery and prove one unique target before the lease.
  For an atomic text submission, prove unique context, editor, and submit
  controls and confirm that the editor exposes AT-SPI `EditableText`. If any
  proof is absent, hand off with zero mutation; do not probe with `set_value`,
  clicks, keystrokes, guessed selectors, or unsupported parameters.
- Chromium and Electron editors in the current build do not expose AT-SPI
  `EditableText`; their `editable` state is not equivalent. Therefore
  `submit_text_transaction` and compatibility `fresh_task_bootstrap` must
  refuse those composers. Treat this as a known platform limitation, not a
  reason to weaken the gate or try global typing.
- Bulk text is available through the host-staged
  `cua.bulk_text_inspect` / `prepare` / `append` / `commit` / `discard` path.
  Bind an exact window, destination context, one unique editor, complete draft
  digest, caret/selection, and fixed authorized range; preserve existing text
  unless a replace is explicitly authorized. A target-owned
  `org.codex.ComputerUse.TextTransaction1` interface is used when present.
  Ordinary text fields that expose AT-SPI `Text` and `Component` use the
  practical focus/selection/private clipboard snapshot/restore route under a
  `semantic_app_action` lease; it rechecks focus, draft, and selection before
  delivery, verifies readback, never presses Enter or Send, and reports a
  mismatch as uncertain. This practical route is not atomic. Never substitute
  `set_value`, global typing, or printable key chords. Slack and the protected
  Community conversation composer remain unqualified. For VS Code and Sublime
  editor buffers, including unsaved tabs, use the optional editor adapter.
  With the intended tab active, invoke **Codex: Bind Current Editor Buffer**
  in the editor context menu or Command Palette. Refocus the buffer and call
  `cua.editor_write(app, { text })` for insertion at one caret with no selection.
  The host discovers and pins the adapter, checks the draft and caret, and
  verifies the full result. Inspect before another write if delivery is uncertain.
  For staged range edits, use `provider: "editor_buffer"` with the displayed
  `buffer_id` in inspect and prepare, passing the exact window and no
  accessibility selectors. Use a
  `bulk_text_insert` lease for commit. The adapter edits and verifies text
  through the editor's own API. Rebind when the revision changes.
  Sublime's separate saved-file route uses the same staged
  `cua.bulk_text_*` path with `provider: "sublime"` and an absolute
  `file_path`, requires one visible focused Sublime window, rejects a dirty
  title, matches the on-disk baseline, never autosaves unless the caller
  explicitly requests save-for-readback, and reports selection and readback as
  unavailable when it does not save. Report the missing capability
  instead of staging a claim. Do not use `set_value`,
  printable key chords, or non-fresh submission as a fallback for the
  protected Community window.
- Owner-panel fields are never headed-submission targets. In particular, the
  ACP `Source checkout` value belongs to the owner-only panel route. A
  `toggle button` whose name is a status sentence is a disclosure control,
  not a submit action.
- Acquire only the exact closed purpose code mapped to the operation, capture
  the returned lease ID, and keep recheck, action, result inspection, and
  release in one composed invocation. A rejected prose purpose, wrong purpose,
  missing lease ID, or undeclared binding is caller error, not product-defect
  evidence.
- Keep the acquired lease token in the same composed invocation that performs
  and releases the bounded action. Never release an empty, inferred, stale, or
  previously rejected lease ID. If acquisition fails, no lease exists to
  release and no protected action is permitted.

After any failure, classify it before another action as caller-contract error,
expected stale transport, correct fail-closed behavior, surface-contract
mismatch, or product defect. Do not learn an API by mutation, and do not infer
a product defect from a guard working as designed.

1. Follow the live Computer Use tool contract, including its required initial
   readiness call when one is specified.
2. Before the first headed action, verify from live desktop context that the
   exact invoking chat is visible in the foreground Community window. A
   window title, generic composer, package marker, or expected task ID alone
   does not prove which chat is visible. Recheck context after task navigation,
   an app or window switch back to Community, a pause, a modal close, or
   any other loss of the binding. Check it again immediately before mutating a
   chat-owned control. If the route is different or unknown, stop action
   delivery. Use authorized exact task navigation and verify the new route
   before continuing, subject to the human-control rules below.
3. For a protected scroll only, call `prepare_pointer_scroll` for the exact
   already-focused window while the global UI lease is idle. This may present
   native portal consent but sends no pointer input. After it succeeds,
   rediscover exact task, window, focus, and accessibility state. If consent is
   denied, the target changes, or preparation fails, stop; never open portal
   consent while holding a lease and never substitute another scroll backend.
4. Complete broad tree and target discovery before acquiring the shared UI
   lease. Then acquire one short sequence using the exact closed purpose code
   for that operation. Arbitrary prose is not a purpose. A busy, paused,
   monitoring-unavailable, or missing lease means wait, continue without
   headed mutation, or stop. The native activity monitor must also report that
   caller authority is bound to this lease; another task's live lease is never
   reusable.
5. Treat `expires_at_ms` as a hard action deadline. When the runtime can compose
   tool calls, keep acquire, a lightweight request-bound task/window recheck,
   the bounded mutation sequence, result reads, and release in one composed
   invocation. Do not spend lease time on model reasoning, commentary, broad
   discovery, or another assistant/tool boundary. Acquisition is not a UI
   transition and does not itself invalidate the exact element discovered
   immediately before it. Stop on unexpected focus, bounds, identity, layout,
   pause, or expiry.
6. Perform only the bounded sequence. Record the relevant pre-action state,
   then verify the requested effect in fresh visible or accessibility state.
   An action acknowledgement, a dismissed menu, or an elapsed timer does not
   prove the effect. Correlate screenshots, logs, and lifecycle events with
   this action using its request identity when available, or a bounded
   before-and-after comparison. For a build retest, verify that the running
   payload contains the change before reporting the fix as verified. If
   delivery is uncertain, inspect the exact target before any further action.
   Do not replay the input or use an approximate pointer fallback.
7. Release the lease immediately after the sequence completes or blocks,
   including error paths.

## Visible Waits And Blockers

Keep the exact invoking chat visible throughout Computer Use. Foreground
another app only for the bounded interaction it needs. Return to the
Community window and verify the chat as in step 2 after that interaction and
before reporting progress, waiting, running a non-UI diagnostic, handing off
a blocker, or finishing. Use the supported exact-window foreground route
under its required short lease and release it after verification. A chat-owned
modal may temporarily hide the route marker only while its ownership remains
bound to the initiating action.

On a cancel request, stop the sequence and use the Cancel or Close control of
the exact operation-owned dialog when it is present and authorized. Verify
that the dialog closed and that the chat safely returned. If it has already
closed, verify that state. If ownership, the control, or authority is missing,
report the blocker without acting on another dialog.

This is a visibility handoff, not authority to compete with the user. A focus
change observed while no protected action or lease is active is owner
navigation, not a task failure. When visible progress or blocker handoff still
requires the prior task, rediscover and return to the last exact verified app
and window through the supported short foreground lease; never reuse stale
elements or coordinates. A focus change during a protected action or an active
human-control pause still forbids reclamation until the native Resume decision
is consumed; keep the notification and Resume path authoritative.

## User-owned dialogs

Declare expected password, portal, trust, sign-in, keyring, screen-selection
and harness prompts before starting. On an unexpected dialog, identify the
requesting operation and yield at that state. Only the user answers. Preserve
the exact window or terminal and verify the permission, cancellation or
process result after the handoff. Avoid any action that could accept, hide or
invalidate the pending decision, including simulated input and timeout defaults.
Independent non-headed work can continue within that boundary.

## Human Takeover

The native activity monitor treats physical, unknown-source, extra, late,
out-of-order, or unexpected-focus events as takeover or ambiguity. It revokes
the global lease and presents a critical resident native notification with a
backend-owned reason label and two actions: `Resume Computer Use` and
`Keep control`.

- Stop every headed mutation when a pause is returned or observed. Do not
  activate a window, reclaim focus, finish a partial drag, resend input, or
  route around the pause.
- A structured question/attention capability may explain the pause and its
  fixed purpose, but its answer cannot resume Computer Use. Do not treat a
  default, timeout, silence, task message, or `Keep control` as consent.
- Wait for the native decision without asking the user to reply in the task or
  type `resumed`; that physical input can immediately create another takeover
  pause. Every five seconds, call `resume_ui_after_human_control` through the
  owning backend; it only consumes the one-time decision created inside the
  native Resume callback. Calling it cannot mint consent. The owning backend
  also checks automatically. If no decision is available or Keep control was
  selected, continue waiting while the task remains active; do not hand off
  merely because the user has not resumed yet. `ui_lease_status` alone observes
  state but does not consume the decision. A `no_pause` result can mean the
  owning backend already consumed it; reconcile the fresh lease before acting.
- After a successful clear, reacquire with a new lease and rediscover current
  task, window/PID, focus, layout, cursor, and AT-SPI objects. Restart from a
  declared safe checkpoint; never replay cached coordinates, text, or object
  references.
- When the app/server restarts after native Resume but before that fresh lease,
  the extension may retain the exact in-memory latch while the cleared pause
  file makes app-side status look available. Do not ask the user to repeat
  Resume merely from that split view. Treat the live
  `reconciliation_required` status as a required one-shot fresh lease
  reconciliation. Attempt exactly one fresh lease
  reconciliation: it may transfer only when the previous D-Bus caller is
  proven dead, the runtime session matches, the pause path is absent, and an
  already-consumed exact native Resume authorization is still present. Release
  the lease immediately when it succeeds. Without that authorization, the
  attempt remains fail-closed and must restore the native pause/notification
  path; it never clears the latch from elapsed time, restart, or caller death.
- No MCP argument, D-Bus setter, CLI, integrated terminal, shell injection, or
  task answer may clear the pause. If the native surface is unavailable,
  restore it or let the user log out/reboot; the agent stays paused.

Protected global pointer input is deliberately narrow: one click, one scroll
pulse, or one drag through the source-identified native pointer backend, exact
already-focused window, armed event sequence, 250 ms ceiling, and no
fallback/replay/retry. Scroll additionally requires one already-prepared,
compositor-authorized portal session bound to the exact XWayland parent; the
operation rejects a missing or invalid session instead of opening consent
under the lease. `type_text`, Enter/Return, multi-click, and unprotected pointer
fallbacks are unavailable. A physically concurrent event can still overlap
one already-committed bounded sequence before observation; never describe this
as zero-race arbitration. Non-Enter `press_key` is one bounded native chord and
remains global input with the same residual.

Composer and task-submission workflows never use global input. Use only
`submit_text_transaction` with exact window/PID, unique context/editor objects,
exact full readback, bounded discovery of one enabled dynamic submit object,
and semantic submit. Fresh-task bootstrap uses that operation's bound bootstrap
mode so source identity, one enabled closed-vocabulary fresh-task action,
submission, and stable created identity remain one lease-owned transaction.
Any mismatch hands control to the user with zero fallback, cleanup, retry, or
focus reclaim.

Read-only discovery may precede lease acquisition. Focus, window, pointer,
keyboard, accessibility-write, and value mutations require the lease. Never
bypass a busy lease through another input path.

If a later action reports no owned lease, first compare its invocation time
with the acquired `expires_at_ms`. An action that began after that deadline is
an expired transaction, not evidence that ownership moved to another process.
Do not retry a partial sequence or widen the lease solely to cover agent
analysis latency.

Do not use headed input for task-terminal commands or prompts when the exact
task-terminal plane is available. A focused application window does not prove
which task is visible, and process state does not prove that an app element,
task, or terminal is on screen.
