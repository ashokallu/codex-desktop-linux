# Multi-terminal Tools

The current signed app stores terminal definitions, host tool-list construction,
execution, the terminal manager, and the primary-window action runner in
separate Rspack module owners. The patch follows their native imports, preserves
the execution allowlist and claim path, and rolls back related writes on failure.

Disabled-by-default app-native control for individual integrated terminals.
The feature binds every operation to the invoking thread and the app's own
terminal session id. It does not use screenshots, pointer input, keyboard
simulation, `/proc` discovery, or duplicated PTY file descriptors.

Enable it in `linux-features/features.json`:

```json
{ "enabled": ["multi-terminal-tools-linux"] }
```

The feature exposes tools for terminal inventory and creation provenance,
background creation or exact visible-panel activation, non-consuming copied
output, output-change waiting, staged exact input, single-use submission,
closure, and visible-thread comparison. Cross-thread terminal ids are rejected.
Stable-shell input rejects output drift. Live alternate-screen input may opt
into repaint tolerance while the exact screen identity remains unchanged.
`append_newline=true` emits the carriage-return byte used by xterm Enter,
rather than a literal line-feed.

In the Rspack desktop layout, terminal inventory reports attachment from the
host's exact session and window ownership. A visible prompt can arrive
independently of the renderer's attach event. Staging requires a positive host
binding and accepts up to 65,536 UTF-8 bytes, including any appended Enter.
Multiline data stays in one stage token and one backend write. Submit consumes
the token before checking the cursor, session generation, and ownership again.
`terminal_write_uncertain` requires inspecting the exact terminal before any
further action. A successful delivery acknowledges the backend write.

When this feature is enabled, the app-owned copied-output snapshot retains up
to 128 KiB per terminal instead of upstream's 16,000-character limit. Ordinary
reads remain capped at 16,000 characters by default. An exact owned terminal
may request up to 131,072 characters when completion evidence from a
continuously repainting TUI has fallen outside the ordinary tail. This remains
the app's copied buffer; it does not consume PTY bytes or read private harness
storage.

For a shell or line-oriented CLI that prints startup output, callers use the
existing wait/read operations before staging: two consecutive 750 ms quiet
waits within one 30-second deadline, followed immediately by stage and submit.
One `terminal_changed` result permits one fresh quiet cycle and restage; a
second drift blocks. No new terminal API or relaxed cursor rule is involved.

A long-initializing alternate-screen TUI is not line-oriented and does not use
the quiet-start gate. It may repaint for about a minute while plugins or MCP
servers initialize. Keep one bounded 120-second readiness budget, read and wait
only by the exact owned terminal ID, and require a positive prompt-ready TUI
surface with the same app-owned terminal ID, start/attach state, and
alternate-screen identity before staging with `allow_output_change=true`. Time
elapsed or cursor quiet alone is not readiness. Capture PID, TTY, and harness
logical-session identity only when the public task-terminal plane exposes them;
never replace the native ownership contract with private process or session
discovery. Capture the alternate-screen identity on the first post-launch read
and revalidate it at readiness. When the selected harness contract declares an
exact no-submit composer activation seed, stage and deliver it once with no
newline and repaint tolerance immediately after that first same-identity read.
Do not wait for the composer/footer or integration progress that the seed itself
unlocks. Require the same
terminal/start/attach/alternate-screen identity and public initialization
progress after the seed. The seed is not a model prompt, and callers must not
invent or repeat one for another TUI. After progress, the selected harness may
prove readiness through a composite of unchanged identity, completed or cleared
integration progress, stable interactive affordances, and no starting,
responding, error, login, trust, approval, or credential modal. A literal
model/effort footer is corroborating evidence, not a universal requirement.
When ordinary 16,000-character tails do not expose the selected readiness
surface, perform exactly one 131,072-character copied-buffer read before
declaring readiness absent. Omitting that read leaves the product row `Pending
Verification`, not failed. If the complete composite is public but a decorative
footer is absent, classify the footer as a projection limitation and continue;
do not call the TUI unhealthy or withhold its one model prompt.

For AGY on this workstation, `You are currently not signed in` plus an active
`Signing in...` spinner is transient startup progress. Continue the bounded
quiet/read cycle. Treat it as user-owned only if a stable actionable login,
trust, approval, or credential prompt remains.

When a TUI displays a two-key graceful-exit confirmation such as
`Ctrl+Q: press again to quit`, stage both control characters in one exact input
write. Splitting the confirmation across model or tool latency is not a valid
exit test. Require copied output to prove return to the same shell. Capture one
public resume identifier only when the TUI prints it; absence from the complete
copied buffer is not a terminal failure.

For an acceptance-only transaction that already requires graceful exit, one
exit may also flush a reply omitted by the live alternate-screen copied
projection, but only after response progress and a positively idle selected
harness readiness surface on the unchanged identity. A reply first visible
after shell restoration proves the harness response and same-shell lifecycle,
not pre-exit visibility. Preserve ongoing or user-owned work when that idle
proof is absent; never exit it merely to obtain readback.

Verdicts must distinguish a harness product/lifecycle failure, a public copied
projection limitation, and an agent-procedure failure. Missing or duplicate
activation, applying the line-oriented quiet gate to an alternate-screen TUI,
prompting before the selected readiness composite, skipping the required deep
read, or using the wrong exit transaction is an agent-procedure failure rather
than proof that the harness is unhealthy.

Every terminal tool uses the same conversation key as the app's terminal
panel. A mapped client-thread key is used only when its reverse mapping still
points to the exact invoking conversation; otherwise the canonical caller key
is used. This matches the app's local-thread route and prevents a stale mapping
from moving the session to a different key when its tab opens. The visible-tab
check separately uses the actual invoking thread and requires the visible route
to match before opening a tab. All later reads, input and closure use the same
verified manager key.

The `panel` enum is `right` and `bottom`, and `right` is both the default and
what an owner means by "the side panel". There is no `side` value. An agent
told to use the side panel therefore has to know that mapping, so the shipped
`desktop-task-coordination` terminals reference names the exact argument value
rather than the owner's word for it, and tells the agent not to reach for
`bottom` out of editor habit. That reference also owns the other defaults this
tool already implements -- an activated, visible tab, kept open -- so the
instruction and the tool cannot drift apart silently.

Only the `local-thread` and `home` routes can host integrated terminal tabs.
On any other visible route, `create_thread_terminal` keeps the background
terminal and reports `terminal_panel_route: false` with `activated: false`
instead of claiming an activation the app would reject, and
`show_thread_terminal` fails with `terminal_panel_unavailable`.

This is a private compatibility feature. Its patch validates the complete
current terminal-manager, app-tool, dispatcher, and route contracts and fails
closed when the signed upstream bundle drifts.

Validate it with:

```bash
node --test linux-features/multi-terminal-tools-linux/test.js
```
