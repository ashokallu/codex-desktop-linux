# Tmux Persistent Harness Sessions

Use tmux only after an external provider surface has been selected and process
persistence, exact pane ownership, observation, or recovery makes tmux useful.
Tmux grants no provider capability, permission, admission, model identity, or
result integrity.

## Session Contract

Record a private socket, exact session/window/pane identity, provider process,
model-side session, working directory, target, owner, prompt state, deadline,
and cleanup rule. Avoid shared default sockets and ambiguous pane indexes.

One model-side session and one tmux pane have one writer. Do not attach another
wrapper, UI, controller, or agent to the same provider session. Visible output
or a pane title is not proof of input readiness.

## Submission

Prefer non-interactive wrappers with prompt input through stdin or an exact
prompt file. For an explicitly headed raw TUI, inspect the exact pane and stable
composer state before staging input. Submit one transaction and verify the
prompt actually entered the intended process. Never bypass stale-screen or
identity revalidation because a TUI repaints.

Do not paste credentials, private history, or shell interpolation into a pane.
Do not use tmux to answer provider trust, login, password, or approval prompts
for the user.

## Observe And Wait

Wait on exact pane/process/session evidence with bounded intervals. Capture
output without stealing keyboard focus or changing terminal state. An idle
pane, shell prompt, process exit, or provider-completed label is not enough;
join the provider's non-empty terminal artifact and verify identities.

## Recovery And Cleanup

On timeout or lost transport, inventory the exact process, pane, model session,
worktree, result artifact, and writer lock before retrying. Resume the same
released session when supported; do not start a replacement that races the old
writer.

Cleanup targets only the exact owned tmux session after terminal state,
artifact capture, and writer release are proved. Preserve dirty worktrees,
ambiguous processes, or retained evidence for parent inspection. Never delete
a session or lease merely because it looks stale.
