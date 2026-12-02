# Electron UI And Accessibility

## Electron UI Review

- **Contract ID:** `electron-ui-review`
- **Type:** lens
- **Use:** renderer, preload, IPC, main process, native helper, navigation,
  settings, input, audio, or visible status changes.
- **Inputs:** UI entry point, renderer state, preload bridge, IPC schema, main
  handler, native boundary, errors, and lifecycle.
- **Owner:** current reviewing agent.
- **Does not own:** browser automation or visual validation during static review.
- **Effect:** trace behavior across every process and trust boundary.
- **Exit:** request/response shape, authorization, state, errors, cleanup, and
  user-visible feedback agree end to end.
- **Re-entry:** interface, security, resource, or accessibility review.
- **Output:** Electron/UI findings and live-proof gaps.
- **Tripwire:** visible renderer code does not prove preload, IPC, main-process,
  or native-helper wiring.

Check stale listeners, multiple windows, navigation and teardown, async races,
disabled/loading/error states, status truth, and whether failed native work is
distinguishable from success.

## Electron Accessibility

- **Contract ID:** `electron-accessibility`
- **Type:** lens
- **Use:** interactive controls, focus, keyboard behavior, dynamic status,
  dialogs, navigation, zoom, localization, or constrained layout changes.
- **Inputs:** semantic roles, names, states, focus order/restoration, keyboard
  path, announcements, copy, viewport, and directionality when applicable.
- **Owner:** current reviewing agent.
- **Does not own:** claiming assistive-technology or visual proof without runtime
  evidence.
- **Effect:** assess whether equivalent behavior remains perceivable and operable.
- **Exit:** semantic and keyboard contracts are source-supported; runtime gaps
  remain `Pending Verification`.
- **Re-entry:** Electron UI or tests-validation.
- **Output:** accessibility findings and explicit proof gaps.
- **Tripwire:** pointer reachability, visible labels, or one screenshot is not an
  accessibility proof.
