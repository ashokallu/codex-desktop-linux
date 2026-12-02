# Trusted full-host access for ACP agents

Trusted full-host access runs an eligible adapter with the desktop user's
normal filesystem and process permissions. The agent can read or modify files
outside the assigned workspace when those permissions allow it. Availability
depends on the adapter and the current grant.

Use this mode only for a task that needs host resources you are willing to make
available to the selected agent. Use a confined read-only workspace for review
or a confined isolated copy for scoped edits. A workspace choice sets the
starting folder. Confinement is a separate process access choice.

See [ACP access modes](../acp-access-and-sandbox.md) and
[assigned folders](../acp-assigned-folder-workspace.md).
