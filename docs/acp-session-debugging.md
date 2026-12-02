# ACP session debugging

Start in the agent panel. Check the selected agent, workspace, access mode,
most recent delivery state and the last reported lifecycle stage. An executable
can be present without a working sign-in or a compatible adapter.

| Symptom | Local check |
| --- | --- |
| Agent missing | Confirm the CLI and adapter are on the desktop session's PATH and enabled for the project. |
| Launch refused | Read the rejection reason. Check workspace access and confined-route prerequisites before changing settings. |
| Send remains pending | Check startup timing and session activity. A local transport write alone does not prove delivery. |
| Delivery unconfirmed | Preserve the existing session and worktree. Reconcile the pending send before retrying to avoid sending it twice. |
| Session closed | Check recovery eligibility in the panel before starting a replacement session. Keep a cancelled session closed. |

Run the [local ACP diagnostics](agents/acp-troubleshooting.md#diagnosis)
to inspect installed prerequisites. Use [session recovery](acp-session-terminal-resume.md)
for an interrupted session. Report the version, adapter, access mode,
lifecycle stage and a short redacted excerpt. Keep prompts, authentication
state and opaque session references out of public reports.
