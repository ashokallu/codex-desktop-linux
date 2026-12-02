# Task-Scoped Terminals

The task-terminal plane is complete only when all of these operations are live:

- `get_desktop_context`
- `list_thread_terminals`
- `create_thread_terminal`
- `show_thread_terminal`
- `read_thread_terminal_by_id`
- `wait_thread_terminal`
- `stage_thread_terminal_input`
- `submit_thread_terminal_input`
- `close_thread_terminal`

When this plane is complete:

1. Inventory terminals before creating or addressing one. Maintain a local
   control set from the terminal IDs returned by your own create calls. Use
   `created_terminal_ids` and `created_by_tool` as provenance after context
   loss, but never automatically adopt an unfamiliar ID merely because another
   agent created it. A terminal with `created_by_tool=false` is observational
   only unless the user explicitly selects its exact ID for control.
2. Before creating a terminal, verify that the owning task's public working
   directory matches the checkout selected by the calling workflow. When that
   workflow also fixes a branch, verify it through the repository's public Git
   state. A task in a Worktree must not open a terminal in the saved checkout,
   or vice versa, to conceal an environment mismatch. Stop and use the exact
   authorized task-handoff path first, or report the blocker. Then create each
   terminal with that exact absolute working directory, a useful title, and
   placement or activation matching the requested visibility. Treat it as
   visibly opened only when creation returns `activated=true` and
   `open_status.tabId` equals `terminal:<terminal_id>` with status `opened` or
   `existing`. Session `started` or `attached` state alone is not UI proof.
   If exact activation reports `thread_not_visible`, do not reopen that session
   with a generic workbench opener: it can change the conversation key and
   leave terminal tools unable to control it. Diagnose the task binding instead.
   Before creating an activated terminal or calling `show_thread_terminal`,
   call `get_desktop_context` and require the current task to match the visible
   task. Background task-bound operations may proceed without changing the
   visible task when their exact tool contract permits it.
3. Bind every later operation to the returned `terminal_id`. Never infer
   identity from tab order, title, process identity, visible focus, or a prior
   turn. New manually created terminals never retarget an existing operation.
4. Read copied output without consuming terminal bytes. Wait from the latest
   `output_cursor` instead of polling the screen. Poll several terminals
   independently by ID; the active visible tab is irrelevant. Use
   `show_thread_terminal` only when the user should see an exact terminal, and
   require its returned tab ID to match `terminal:<terminal_id>`.
5. Stage input first. Inspect the exact terminal, preview, newline choice,
   cursor, and expiry, then submit only when current authority covers that
   exact input. Require `delivered=true`; `submitted=true` alone is not delivery
   proof. Then require copied output, foreground-process identity, or another
   exact process change before claiming the command or prompt took effect.
   For a shell or line-oriented CLI whose startup output is still changing,
   use the existing wait/read plane before staging: require two consecutive
   750 ms `changed=false` waits from the latest cursor within one 30-second
   total deadline. Re-read after every changed cursor. Closure, detachment, or
   ownership change fails closed and creates no stage token. If submit returns
   `terminal_changed`, perform at most one new bounded quiet cycle and restage;
   a second drift is a blocker, not permission to relax cursor binding.
6. For a continuously repainting alternate-screen TUI, set
   `allow_output_change=true`; submission may ignore cursor drift only while
   the same alternate-screen identity, task ownership, terminal ID, start
   state, and attachment all remain unchanged. Never pause or signal a process
   merely to obtain a stable cursor. A long-initializing alternate-screen TUI
   may spend about a minute loading plugins or MCP servers. Give that class one
   bounded 120-second readiness budget, continue exact-ID reads/waits while it
   repaints, and require positive prompt-ready TUI evidence with the same
   app-owned terminal ID, start/attach state, and alternate-screen identity
   before staging. Capture the exact PID, TTY, and harness logical session only
   when the public task-terminal plane exposes them; never use private process
   or session discovery to manufacture this evidence. Capture the
   alternate-screen identity on the first post-launch read and revalidate it at
   readiness. Elapsed time or cursor quiet alone is never readiness. Inspect and
   restage after any other terminal change.
   Some harness-specific operating contracts declare one exact, no-submit
   composer activation seed that must be delivered before optional integrations
   begin initializing. Apply that seed only when the selected harness contract
   declares its exact bytes. Deliver it immediately after the first post-launch
   read proves the same owned terminal and alternate-screen identity when that
   same contract says the seed unlocks composer or integration progress. Do not
   wait for evidence that the seed itself must unlock. Stage and submit it once
   with `append_newline=false`
   and `allow_output_change=true`; require `delivered=true` and the unchanged
   task, terminal, start/attach state, and alternate-screen identity. The seed is
   neither readiness proof nor a model prompt. Require public initialization
   progress after it, and never invent or repeat a seed for another TUI.
   After any declared activation seed and its public progress, a stable composer
   prompt plus a model/effort footer is one positive readiness form. A
   specialized harness contract may instead define a public composite from
   stable interactive affordances, completed or cleared integration progress,
   unchanged terminal/alternate-screen identity, and the absence of starting,
   responding, error, login, trust, approval, or credential modals. A decorative
   footer omitted by the copied VT stream is then a projection limitation, not
   a product failure or a reason to withhold the one model prompt. A spinner
   without the specialized readiness composite, a modal, an error view,
   process/TTY drift, or a changed alternate-screen identity is not ready. After
   the exact reply,
   exit gracefully back to the same shell. When the TUI displays a two-key
   confirmation such as `Ctrl+Q: press again to quit`, stage both required
   control characters in one exact input write instead of splitting them across
   model or tool latency; capture exactly one public resume identifier when the
   TUI prints one; its absence from the full copied buffer is not a terminal
   failure. Never inspect private session storage.
   If ordinary 16,000-character tails do not expose the selected harness's
   readiness surface while the identity remains stable, perform exactly one
   deep copied-buffer read with `max_chars=131072` before declaring readiness
   absent. Omitting that read leaves product readiness `Pending Verification`;
   it is not a terminal product failure.
   For a line-oriented harness, a temporary authentication-status message
   together with an advancing sign-in spinner is transient startup progress,
   not a stable user credential gate. Continue the bounded quiet/read cycle.
   Stop for the user only when a stable actionable login, trust, approval, or
   credential prompt remains. The selected harness skill owns the exact status
   strings; this generic contract never invents or hard-codes them.
   If the user can see the unchanged TUI ready but the bounded copied buffer
   still omits the selected harness's complete public readiness surface, record
   a public copied-output/readiness limitation separately from TUI health. Do
   not call the harness unhealthy, restart it, or create another terminal. If
   the harness-specific public composite is fully proven, continue without a
   decorative footer; otherwise agent-driven staging still waits for exact
   public readiness evidence or an explicit user instruction bound to that
   exact selected terminal under the calling workflow.
7. A shell, CLI, or TUI starting successfully is not the requested work's
   completion. Continue reading and waiting by terminal ID until the intended
   response or terminal state is observed, then evaluate it against the parent
   action item's acceptance conditions. Start with the ordinary 16,000-character
   copied tail. If exact completion evidence is absent and the same owned
   terminal remains in the same alternate-screen identity, perform at most one
   explicit deep read with `max_chars=131072`. This uses only the app-owned
   copied buffer; absence from that read remains `Pending Verification` and
   never authorizes private session storage, PTY reads, or another terminal.
   For an acceptance-only transaction whose contract already requires graceful
   exit, a positively idle harness-specific readiness surface after response
   progress may permit that one exit to flush the app-owned copied transcript.
   A distinct reply
   visible only after same-shell restoration proves that the harness answered
   and that lifecycle cleanup worked; it does not prove pre-exit reply
   visibility. For ongoing or user-owned work, or whenever positive idle state
   is absent, preserve the terminal and report a copied-output projection
   limitation instead of exiting merely to expose output.
8. Close only a terminal owned by the current task and only when closure is in
   scope. Preserve user-created and unfamiliar terminals.

Do not use shared headed input for terminal commands or prompts when exact
task-terminal operations are available. Do not replace this plane with private
process discovery, duplicated terminal handles, or injected keystrokes.

## When the integrated plane is unavailable

If that plane is positively unavailable, or the owner selects a native route,
discover windows and the terminal executable through the live surfaces. Use
the workflow's dedicated terminal launcher where available. On Linux this can
be a new owned xterm. Bind the new process and window to the exact command and
checkout before asking the owner to act. Never adopt a terminal by its title,
focus or apparent idleness. Inspect live schemas for app identifiers and lease
requirements. A human-control pause holds this route too.

Preserve the original terminal on uncertain delivery, unresolved activation
or a running command. Reconcile before switching routes. If neither route
works, identify the concrete blocker and give the exact authorized manual
handoff. Keep credentials in the owned terminal and verify the command result.

## Required Defaults For Visible Work

These are requirements, not preferences, and each one is already the product
default. Each holds unless the current request explicitly says otherwise.
Silence is not an exception. An earlier task is not an exception. None of them
is a reason to ask a question first.

### An agent harness runs headed

When a request names an agent harness and an integrated terminal and says
nothing else about how to run it, start the harness in its interactive, headed
mode. Asking for a harness in an integrated terminal is by itself the
instruction to run it headed: the point of a visible terminal is to watch the
harness work, and a headless invocation leaves the owner a visible terminal
with nothing in it to follow.

Use a headless, batch, print, one-shot or `--print`-style mode **only when the
request names that mode**. A harness that offers both always starts in the
interactive one.

### An integrated terminal opens in the side panel and stays visible

The side panel is `panel: "right"`. There is no `"side"` value; `right` is
what the owner means by the side panel, and it is the default.

Use `panel: "bottom"` only when the request names the bottom panel. Do not
choose it because a terminal conventionally sits at the bottom of an editor,
and do not choose it because a previous task used it. If the side panel cannot
be opened, diagnose that failure; do not silently fall back to the bottom panel.

`create_thread_terminal` already defaults to `panel: "right"` and to an
activated, visible tab, so passing neither argument produces the required
behavior. Pass one only to carry an explicit contrary instruction from the
current request. Keep the terminal open and visible for the rest of the task;
do not close or background it to tidy up.

### A command needing a password is typed by the agent, never by the owner

When a command requires the owner's password -- `sudo` or any other
credential prompt:

1. Make the terminal visible first, so the prompt is where the owner will
   look.
2. Type and submit the command yourself through the staged-input operations.
   Never hand the owner a command to copy and paste; typing it is the agent's
   job and the reason the terminal plane exists.
3. Stop at the prompt and raise a **structured** user question asking the
   owner to enter their password in that terminal, naming the terminal and the
   exact command that is waiting. It must be the structured question tool:
   that is what raises the attention alert that brings the owner to the
   machine. A line of chat text asking for the password raises nothing and
   leaves them unaware the task is waiting.
4. Hold the task on that question until the owner answers. Elapsed time is not
   an answer, and the password is never something the agent supplies, reads,
   echoes or stores.

### A Codex worktree is not where headed harness work belongs

When a headed harness session is requested and the current task is not linked
to a project, the terminal opens in a Codex-managed per-task worktree, and the
harness will ask the owner to trust that path or exit.

Do not accept that silently and do not answer the trust prompt. Push back
first: tell the owner the terminal is in a Codex worktree rather than a
project checkout, and ask whether they want the session there. This is the one
place on this page where asking first is required rather than discouraged,
because the owner usually does not want a headed harness in a worktree.

A second confirmation from the owner is the answer. Proceed then, and let the
owner press trust in the terminal themselves. Never press it for them.
