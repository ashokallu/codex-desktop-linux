# ACP Control Core

This directory contains the Desktop ACP client, session lifecycle and owner
commands. The `acp-task-ui` feature stages the required core files into the
package. See the [feature guide](../../linux-features/acp-task-ui/README.md)
for available access modes and the [operating reference](../../linux-features/acp-task-ui/operating-reference.md)
for lifecycle, project context and recovery.

The host checks the selected adapter's runtime, the current owner grant and
selected access mode. Read-only, isolated worktree and current-checkout access
are distinct; available modes depend on the adapter. Trusted full-host access is
an explicit selection and runs with the desktop user's operating-system access.

## Owner commands

The installed package provides the following tool when the feature is enabled:

```sh
acp=/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp
"$acp" where
"$acp" doctor --no-router
"$acp" probe --kinds codex-acp,deepseek,agy
"$acp" updates --offline
"$acp" stage-adapters --only tools --dry-run
"$acp" agy-connect --json
```

The installed app uses its bundled project tools automatically. `stage-adapters`
is retained for source-only development and older packages; it is not needed for
the bundled route. Install ACP agents separately with their vendors' instructions. `agy-connect` starts the
owner's sign-in flow; it is not needed merely to inspect the source. The same
scripts can be run from a checkout with `node scripts/acp/<script>.mjs`.
Use `codex-desktop-acp --help` for the current commands and options.
`updates` compares installed command versions with available npm releases;
`--offline` skips registry lookups. It reports differences but does not
install updates or start a provider session.

For a finished child, `acp_read_child_task` can return a complete reply with
`complete: true`. A complete reply above the inline budget exports a private,
host-chosen artifact path in the same response; read that file once and verify
its UTF-8 length and SHA-256. Offset paging remains the fallback when no export
path is available. Use `history_view: timing` for timestamps without fetching
conversation bodies. Bounded and full reads remain available.

Source tests, a built package, an installed package and a live provider session
are separate checks. A successful staging or source test does not establish
that a provider account is signed in or that an installed session works.
