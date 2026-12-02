# UI, Accessibility, And Performance

Use this reference for Electron windows, renderer/preload behavior, native UI,
tray, terminal/browser surfaces, forms, navigation, focus, keyboard input,
visible status, layout, zoom, animation, rendering cost, I/O fanout, or
performance claims.

## UI Boundary

Map the user task through the owning main/preload/renderer/native component,
state source, IPC/request boundary, styling, teardown, and visible loading,
empty, disabled, error, partial, success, and permission-denied states. Reuse
existing components, tokens, IPC owners, and lifecycle patterns. Do not move
filesystem, shell, credential, or privileged authority into renderer content.

## Accessibility And Locale

- Prefer semantic controls and native behavior before ARIA or custom event
  handling. Controls need stable accessible names and visible focus.
- Preserve keyboard order, activation, escape/close, focus restoration, and
  reachability through window, modal, menu, tray, terminal, and browser flows.
- Communicate status without relying only on color, icon, position, motion, or
  transient toast. Errors and disabled states must remain understandable.
- Check zoom, larger text, small and large viewports, long copy, translated
  content, locale-aware dates/numbers, and right-to-left layout when affected.
- Use role, name, label, text, or stable semantic IDs for tests and automation;
  avoid brittle CSS structure and blind sleeps.

## Performance And Scale

No speed, memory, latency, bundle, CPU, network, I/O, polling, or scale claim
without a relevant baseline or source-level bound. Check render/listener churn,
duplicate initialization, blocking main-thread work, process fanout, archive or
file scanning, unbounded lists/buffers, repeated parsing, payload size, and
cache behavior. Prefer the smallest hot-path fix and report proxy limitations.
Do not trade trust checks, correctness, cleanup, accessibility, or operator
truth for unmeasured speed; a timeout increase is not a performance fix.

Proof should cover the changed user task and a relevant failure state through a
focused UI/unit check or the owning headed workflow. Browser, compositor,
desktop portal, accessibility technology, packaged, and installed behavior are
`Pending Verification` unless actually exercised.

## Source Preview Before Packaging

Use the [source UI preview workflow](../../../../docs/ui-preview-workflow.md)
for feature-owned renderer changes: real source factories, mocked host data,
loopback reload or headless screenshots. Retain passing cases, rerun affected
failures, then perform two full final rounds. Do not rebuild for each UI revision.
This fixture proof never replaces official-bundle, real IPC or installed smoke
checks, and never grants provider, build, install or restart authority.
