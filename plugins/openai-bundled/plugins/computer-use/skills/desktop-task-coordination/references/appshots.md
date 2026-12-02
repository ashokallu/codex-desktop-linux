# AppShots

Use this reference when the user wants a focused-window AppShot attached to the
current Codex composer, or when a calling acceptance workflow must prove the
AppShot lifecycle. It extends [Shared headed UI](headed-ui.md) and
[Native Codex UI navigation](native-ui-navigation.md). It does not authorize
submitting the attachment. The ordinary dynamic row captures the previously
active external application; the exact `Attach current Rosterloom
window` row captures the currently focused Community window without a focus
handoff.

## Capability and Ownership

AppShots is a visible composer affordance, not a structured background capture
plane. Use it only when the current task exposes all required headed-UI
operations and the exact focused Codex window exposes a unique actionable
`Add files and more` control followed by a unique actionable dynamic
`Attach <application>` row or the exact actionable `Attach current ChatGPT
Community window` row requested by the user or acceptance procedure. Never
substitute one target class for the other.

Before mutation, require:

- zero Computer Use readiness blockers;
- an available lease with no pause;
- the exact focused PID and compositor window;
- `status_code=ready`, `matches_caller=true`, and the current task as
  `visible_thread_id`; and
- a clean source composer or an exact inventory of attachments already owned
  by the user.

Do not use screenshots, screen sharing, raw coordinates, global keyboard
input, shell input utilities, or an unnamed accessibility action as a
substitute for this proof.

## Capture Transaction

1. Discover the unique actionable `Add files and more` button before acquiring
   a lease. Acquire `pointer_click`, immediately rediscover the current task,
   window, and fresh semantic tuple, then issue exactly one protected element
   click. Require both `ok=true` from the protected click and a fresh tree with
   the expected attachment menu. Release immediately.
2. Reject static-text descendants when resolving the menu. Discover the unique
   actionable row for the requested target: dynamic `Attach <application>` for
   the previously active external window, or exact `Attach current ChatGPT
   Community window` for the current Community window. Acquire a new
   `pointer_click` lease, immediately recheck identity and the fresh row, and
   click it once. Require protected button-delivery acknowledgement, then
   release. A reported click without capture lifecycle or a new thumbnail is a
   failed objective, even when the pointer tool returned success.

   On GNOME, use the fresh element click for `Attach Google Chrome`. Chromium
   can acknowledge AT-SPI Press and dismiss this row without emitting a click
   or starting capture. The protected element click uses the verified row
   bounds under the `pointer_click` lease. Verify the new thumbnail before
   reporting that it attached.

3. Bind the resulting attachment to this exact operation. Require a new
   post-click AppShot lifecycle when the product exposes its safe lifecycle
   evidence: `start-request`, focused-window readiness, screenshot readiness,
   accessibility readiness, and `completed` for the capture. Fallback command
   failures may coexist with a later successful screenshot backend; they do
   not replace the required completed capture.
4. Require one new unsent thumbnail plus its exact remove control. Never infer
   attachment success from lifecycle alone, and never treat an older thumbnail
   as owned by the current action.

A protected click is a one-attempt operation. On expiry, pause, unexpected
input, missing button acknowledgement, focus change, or ambiguous menu state,
stop without replay, coordinate fallback, or a second click.

The current-window route must keep the exact Community process focused,
visible, mapped, and bounded before and after capture. Its backend uses a
private direct-AppShot native purpose that observes pointer activity without
turning the initiating composer click into a human-control pause. It does not
grant the agent a reusable Computer Use lease. Do not call Resume, acquire a
replacement lease, or focus another window for that internal capture. An
unexpected focus change cancels the capture and remains terminal for the
transaction. Public Computer Use operations keep the ordinary human-takeover
contract from the headed-UI reference.

## Preview and Cleanup

To prove the attachment is usable, discover the newly owned thumbnail as one
unique actionable control and open it with one protected element click. A
working preview exposes an exact `Image preview` dialog and app-owned preview
controls. For window-selection verification, inspect the visible image in
place and compare it with the exact intended window. The chip title alone
does not prove the image's contents. Use download or export only when the
user requested a file or the preview cannot provide the required evidence.
The modal may intentionally obscure the task marker. Do not issue a
new global pointer action from that unbound modal. Close it only through the
unique semantic `Close image preview` control under a
`semantic_app_action` lease, then require the original exact task context to
return.

Remove the unsent attachment through its unique semantic `Remove <application>`
control under a fresh `semantic_app_action` lease. Verify that the thumbnail,
remove control, preview, and attachment menu are absent; no message or image was
submitted; no owned capture temporary directory remains; and the final lease
is available with `pause=null`.

If preview cleanup cannot restore the original task context or the attachment
cannot be removed exactly, stop and leave the remaining cleanup to the user.
Do not click Back, send the composer, delete unrelated attachments, or use
approximate cleanup.

## Completion Evidence

Report the exact task, PID/window, protected click acknowledgements, actionable
menu row, new lifecycle, thumbnail, working preview, exact unsent removal,
final task restoration, lease/pause state, and any remaining temporary or
attachment state. A semantic activation no-op and the protected native click
path are separate results.
