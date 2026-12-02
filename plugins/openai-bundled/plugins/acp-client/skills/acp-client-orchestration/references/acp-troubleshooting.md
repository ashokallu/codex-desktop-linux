# ACP troubleshooting and diagnostics

Desktop uses each person's installed agent CLI and ACP adapter. The versions
reported in the panel are informational; a version difference alone does not
block an agent. A missing executable, failed sign-in, incompatible protocol,
or failed confinement check can still prevent a session from starting.

## Project agent choices

Each project's `.codex-council/agents.json` controls its visible agents.
An omitted or `disabled` agent is hidden, `paused` is shown as paused, and
`enabled` can be loaded. Without `agents.json`, available agents can be selected
without roles; council roles require the project council. To
detect installations for kinds without an existing project choice, run:

```bash
/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp \
  council-agents --project-root "$PWD"
```

Detection preserves existing enabled, disabled and paused choices. Edit the
file to change them and refresh the council. Executable presence does not
prove sign-in or session readiness.

## Diagnosis

The installed package provides a command-line diagnostic. It reports metadata
and does not print credentials. Run it with Desktop closed if it would compete
for the same runtime resources:

```bash
acp=/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp
"$acp" doctor
"$acp" probe --kinds agy
"$acp" updates --offline
"$acp" where
```

`probe` performs model discovery and may start the selected agent's ACP
process, but sends no model prompt. Use `--help` on the command for its
current options. In the Control Panel, retry an individual agent when its
read or write state is unavailable; use the unhealthy-agent retry for multiple
agents. Check the reported reason and the agent's own sign-in when needed.

Bubblewrap and Socat must be installed as trusted system executables for
confined routes. Desktop resolves the current installation rather than
requiring a particular package version. For installation names and supported
agent commands, see [council setup](council-setup.md) and
[installed diagnostics](installed-diagnostics.md). A product source checkout
also contains `linux-features/acp-task-ui/README.md`.

## Sessions and recovery

Session activity and diagnostics show the last observed lifecycle stage,
delivery state and timing. A local transport write is not proof that a
provider received a message. Do not automatically replay an uncertain
delivery. A session the user deliberately cancelled must not be automatically
resumed.

An unexpectedly closed session can be reopened when the provider binding and
cleanup are verifiable. Recovery retries are shown in session activity. If
cleanup or a provider binding cannot be proven, retain the existing session
and its worktree while investigating; do not claim a successful resume or
discard pending work. Availability in source tests, an installed build, and a
live provider session are separate observations.

## Long tasks and connection limits

An active session may accept a queued follow-up. Its delivery state should be
checked before sending the same request again. Slow startup or a stalled
session can be investigated with the session timing and process diagnostics;
do not assume a timeout proves provider rejection or completed cleanup.

## Where the evidence lives

ACP child-task records are under the configured child-task state root, normally
`$XDG_STATE_HOME/codex-desktop/acp-child-tasks` or
`~/.local/state/codex-desktop/acp-child-tasks`. Worktrees and session homes are
owned by the host. Preserve them until their work and lifecycle state are
understood. Diagnostics should summarize relevant state without publishing
credentials, tokens or private conversation content.
