# ACP source rendering

Two production factories in `linux-features/acp-task-ui/patch.js` own different
surfaces. Render both when a design spans ACP settings and retained sessions.

| Requested surface | Maintained generator | Actual rendered hierarchy |
| --- | --- | --- |
| ACP Agents control panel | `node scripts/ui/preview.cjs --surface council --out <absolute-directory>` | `acpTurnPickerFactory` with `council-preview.cjs` renders ACP Agents, Council shortcuts, Next Send, and Current access. Agent/model cards here select candidates. |
| Retained session cards | `node scripts/ui/preview.cjs --surface acp --out <absolute-directory>` | `acpTaskInlineFactory` with `preview.cjs` renders ACP activity → Sessions → individual session cards. On an expanded card, find Session details, Read messages, and Follow-up message. |

Use the labels from the rendered baseline. If the current source calls the
view Sessions and the design calls for a Conversations tab, show where the
proposed tab belongs and how it hosts the existing cards. Verify the installed
label separately when the task needs an installed UI claim.

## Start with a runnable baseline

Run from the repository root. The recipe creates one new directory with two
HTML previews and two manifests under `output/playwright/`. It loads both real
factories through the maintained generator. It opens ACP Agents and loads the
synthetic project council when available. It then opens the first retained card
and its Read messages through their real summaries, leaving Session details
closed because it displays IDs. After each fixture change or click it waits for
the preview to stop changing, and it fails instead of capturing an unsettled
state.

```bash
node .codex/skills/ui-render/scripts/create-acp-baseline.cjs <unique-task-slug>
```

The script prints `controls/manifest.json` and `sessions/manifest.json` paths
relative to the repository. Capture each with `scripts/ui-preview.mjs` using
the [maintained capture command](../../work-orchestration/references/ui-playwright-preview.md#3-run-the-maintained-capture-command),
the installed workspace `playwright-core`, a sandboxed browser, and a private
disk-backed temporary directory. Keep the guard's command log outside the Git
checkout. Chrome aborts with `Socket path too long` when that temporary
directory is deep; use a short one under `~/.cache`. Inspect the result before
parsing it. Use a new capture directory and log for every rerender.

## Reject a false baseline

A passing capture report proves only that the browser drew something. View the
image, and check it against the accessibility snapshot, before you rely on it:

- **Wrong state.** The Activity overview and the "N of M visible session cards
  expanded" line must match the requested fixture state. The `activity` state
  shows 8 sessions. A 3-session render means the state change had not finished
  when the capture ran.
- **Wrong cards.** Retained session cards are `details[data-acp-session-card]`
  under ACP activity → Sessions. The Agent cards, role chips, and Role roster
  in ACP Agents choose agents for the next send. They are not sessions.
- **Reset disclosure.** Setting `open` on a card can be undone by the next
  render. Click the real summary and confirm that the card is still open in the
  image.
- **Clipped panel.** ACP Agents scrolls inside its own container, so a
  full-page screenshot omits everything below its fold. A control can appear in
  the accessibility snapshot and still be missing from the image. Scroll the
  real container to that control in both the baseline and the candidate.
- **Wrong name.** Use the labels in the rendered image. A name from the brief,
  such as "Conversations", is a proposal until the render shows it.
- **No vision.** A screenshot that nobody opened is not a baseline. If no
  vision tool is available, give the image paths to Main.

The recipe captures a desktop starting state. A retained card's history
disclosure may rerender after navigation or expansion. Use its real summary
control and wait for the rendered state. Check the current public DOM state or
accessibility snapshot for identifiers before viewing and sharing images.

For a candidate, use a separate preview generator or fixture layer with the
same production factory, input state, and capture conditions. If the change
touches peer review, show where an owner enables it and changes its exchange
cap, then show requester and reviewer cards. Keep the existing history
disclosure visible to establish where the proposed inbox sits. Include one
collapsed and one expanded card when both are affected. Mark every added
element, for example with a `data-` attribute and a visible label. Add it
beside existing controls rather than inside a header grid, and check the narrow
render for broken real layout. Before and after are comparable only when they
share the fixture state, viewport, theme, and scroll position. Name the pairs
so they sort together, and describe every difference besides the proposal as a
regression.

## Design for ACP

- Use the existing ACP Agents panel width and height as the design constraints.
  Stack mode journeys vertically. When redesigning access, give **Sandboxed** and
  **Trusted full host** one independently collapsible section each, with the mode's
  workspace, write controls, and consequences together. Show the selected mode
  even when its section is collapsed.
- Explain process access at the choice. **Trusted full host** runs with the desktop
  account's access outside the sandbox. Its workspace folder sets the starting
  directory, and the write target selects the destination for managed writes. The
  process retains the desktop account's access beyond that directory. Keep **Next
  Send** draft settings distinct from **Current access**. Place **Allow isolated-worktree
  writes this turn** near the write target where eligible, and explain unavailable states.
  Preserve typed absolute paths. If proposing a **Browse** action, use a supported
  native folder picker alongside text entry, and check selection and cancellation.
- When redesigning buttons across ACP Agents, inventory actions in each affected
  section. Keep equivalent actions recognizable across accordions, and check the
  hierarchy and wrapping at the actual panel width in every supported theme.
- Use a multi-screen agent exchange for a **Read messages** redesign, with realistic
  headings, code, and long lines. Show which surface scrolls and exercise keyboard
  navigation, expanding a message, jumping to the latest, and a new message arriving
  while the user reads earlier content. Preserve the reading anchor and expose new
  activity without jumping away. Keep full text, sender, time, delivery, and copy
  affordances available. Keep any code-block overflow within its own horizontal scroll
  area.
