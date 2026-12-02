# Vibe Check Status Bar

An agent can send intentional progress commentary during a task, for example:

```text
Quick vibe check: we’re in a good spot. The cost and recovery fixes are
committed. Recovery passed focused tests, but we still need to try it in the
app. Ledger’s heading pass is the one thing still cooking.
```

That commentary is ordinary assistant text. This feature renders the newest
intentional status update as a compact, responsive Community-owned status bar
at the bottom of the latest conversation turn, next to the composer, so the
current state is readable without expanding activity or scrolling prose.

## What counts

The app already classifies commentary from the local-thread turn item: an
`agentMessage` item carries `phase: "commentary"` for progress commentary and
`phase: "final_answer"` for the answer, and the signed webview maps that phase
to the conversation row role. This feature reuses that classification instead
of guessing from rendered text:

- the turn item must be an `agentMessage` item the app classifies as
  `commentary`;
- the item's own text must start with the literal marker `Quick vibe check:`
  after leading whitespace;
- the message body after the marker must not be empty.

Because the marker must start the message's own text, a quoted marker
(`> Quick vibe check: …`), a fenced marker, a marker inside prose, a user
message, a tool result, or a final answer can never match. Only the newest
qualifying commentary in the newest conversation turn drives the bar; older
turns and older commentary never do.

## How it renders

The bar mounts through the existing Community seam used by the ACP activity
row: a Community-owned sibling of the virtualized turn list inside the history
wrapper, after the latest turn. Upstream transcript DOM, CSS, and text are
never modified, so user, quoted, and tool content is never styled and the
upstream plain-text transcript remains the fallback whenever the feature is
disabled, the seam is absent, or no commentary qualifies.

The bar:

- keeps the upstream text in the upstream transcript and shows a condensed
  one-bar status built from the same item, labelled `Quick vibe check:`;
- clamps to two lines on wide layouts and three lines below 520 px, wraps
  without horizontal overflow, and keeps the full sentence in the `title`
  attribute;
- changes its dot and `data-state` between `streaming` and `settled` from the
  upstream turn status, and respects `prefers-reduced-motion`;
- updates the same DOM bar in place as commentary streams, so a streamed
  update never adds a second bar;
- hides itself for every state that does not qualify.

The feature is disabled by default. Add `vibe-check-status-bar` to the
`enabled` list in `linux-features/features.json`, then rebuild with
`./install.sh` or your normal package build. Remove the ID and rebuild to
disable it.

The feature supports the current signed official Linux package on amd64 and
arm64. An upstream update can prevent the seam from matching; an enabled
feature then fails the candidate instead of silently rendering nothing. When
that happens, disable the feature and rebuild, or update its patch for the
current official package.

## States

| State | Rendering |
|---|---|
| Latest turn is running and a qualifying commentary item is streaming | Visible bar, live dot, `data-state="streaming"` |
| Latest turn is settled and its newest item qualifies | Visible bar, static dot, `data-state="settled"` |
| Latest turn has no qualifying commentary | No bar; upstream transcript unchanged |
| User message, final answer, tool item, quoted or fenced marker | Never rendered in the bar |
| Seam or runtime unavailable | No bar; upstream transcript unchanged (plain-text fallback) |

## Validation

```sh
node --test linux-features/vibe-check-status-bar/test.js
```

The focused tests exercise feature registration, the conversation-seam
contract against the current signed thread bundle when
`CODEX_SIGNED_EXTRACTED_APP` points at an extracted official `app.asar`, patch
idempotence and drift reporting, the upstream commentary classification
boundary (user, final, tool, quoted, and fenced content never qualify), the
latest-turn selection rule, and in-place streaming updates without duplicate
bars. Set `CODEX_SIGNED_EXTRACTED_APP` to also patch the real signed thread
chunk.

Source previews are a local, optional step: render the real feature runtime
with synthetic turn data at wide and narrow widths through the repository UI
preview lane (`node scripts/ui-preview.mjs --help`) under a task-owned
`output/playwright/` capture directory. No preview artifacts are committed;
the focused tests cover the wide/narrow CSS contract.

A build with the feature alone must be verified against the signed official
package before release. Check a streaming turn, the settled state, a turn
without commentary, and a comment containing a quoted marker. Recovery: if the
patch reports drift, disable the feature, rebuild, and update
`conversationStatusSeams` for the new signed conversation thread bundle.