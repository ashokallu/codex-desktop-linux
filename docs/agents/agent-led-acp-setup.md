# Set up ACP agents and a project council with a coding agent

Give this guide to a coding agent running on the Linux machine where you use
Rosterloom. The walkthrough uses the commands shipped with the
[Rosterloom release profile](../build-ubuntu-24.04.md#release-profile-build).
ACP agents are optional. You can install and use selected agents without a
project council, then add roles when you need them.

## Copy this request

Replace the bracketed values with your project and agent choices. Use
**setup and update**, **update only**, or **council only** to scope the work.

```text
Follow Rosterloom's agent-led ACP setup guide on this machine:
https://github.com/ashokallu/rosterloom/blob/main/docs/agents/agent-led-acp-setup.md

Project root: [absolute path to the project I want to configure]
Agents: [agent names or kinds, or "update the ones I already have"]
Scope: [setup and update, update only, or council only]
Council: [leave roles as they are, or list the role assignments I want]

Inventory the requested ACP CLIs and any separate adapters. Use the install
guide shipped with my Rosterloom build for the supported commands. Install
missing components for the agents I chose, or update installed components
as allowed by my scope. Use my existing install channels and keep my
credentials and other agent installs intact. Let me complete any login.

When council setup is in scope, initialize .codex-council in the project I
named, enable only the agents I chose, and refresh the project model catalog.
Use exact model and effort IDs from that catalog for the role assignments I
requested. Preserve the other project settings and custom briefs. Validate
the council and report the versions, readiness, changed files, and any step
that still needs me. Send no inference prompts and start no agent sessions.
```

## 1. Confirm scope and locate the installed tools

Run commands from the exact project the user selected. For **update only**,
use the host inventory and update steps. Refresh the catalog if the user
also requested it for a project with an existing council. For **council
only**, inspect the installed agents and leave package versions as they are.
Ask for a project path only when the requested work needs one and the current
workspace does not identify it. Ask before choosing agents or changing roles
when the owner's selection is unclear.

```bash
cd "/absolute/path/to/selected/project" || exit 1
project_root="$(pwd -P)"
app_root=/opt/rosterloom
council_node="$app_root/resources/cua_node/bin/node"
council_skill_dir="$app_root/resources/plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration"
council_config="$council_skill_dir/scripts/council-config.mjs"
install_guide="$council_skill_dir/briefs/ACP-INSTALL.md"
acp_cli="$app_root/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp"

test -x "$council_node" && test -f "$council_config" &&
  test -f "$install_guide" && test -x "$acp_cli"
```

Use the same terminal for later blocks. For a custom install, set
`app_root` to the app directory before assigning the other variables.
If tools are missing, confirm the installed build has the ACP feature.
The repository copy of the install guide describes the source revision it
ships with. Use the installed guide when deciding which versions to test
against the user's build.
[Release profile build](../build-ubuntu-24.04.md#release-profile-build) ·
[Repository install guide](../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/briefs/ACP-INSTALL.md)

## 2. Inventory, install, or update

```bash
"$acp_cli" updates
"$acp_cli" doctor
```

`updates` reports installed versions and published versions where the tool
knows the channel. `doctor` checks the host and reports readiness without
sending inference prompts. Use both reports and the packaged install guide
to resolve the agent executable, any separate adapter, and their install
channels. Check the desktop session's PATH if it differs from the shell's.

The install guide gives the supported commands for Antigravity (`agy`),
Claude Code (`claude-code`), Codex CLI (`codex-acp`), DeepSeek Harness
(`deepseek`), Grok Build (`grok-build`), MiniMax Code (`mcode`), MiMo Code
(`mimo`), Muse (`muse`), OpenCode (`opencode`), Pi (`pi`), Qwen Code
(`qwen-code`), and Mistral Vibe (`vibe`). Check both the CLI and adapter
where the guide lists separate packages. Use the guide's host and version
requirements, including any separate Linux binary or server listed for an
agent.

- **Setup and update.** Follow the installed guide for missing components of
  selected agents. Start with tested versions where the vendor offers pins.
  Update selected components already installed through their existing
  supported channels to versions compatible with the user's build.
- **Update only.** Upgrade the installed components in scope. Report which
  missing components would require a separate install. Wait for active
  sessions to finish before replacing their executables.
- **Verification.** Rerun `updates` and `doctor` after changes. Report the
  CLI and adapter versions separately where applicable. The user completes
  vendor login and enters credentials directly. CLI installation and catalog
  discovery are separate from live model access.

## 3. Initialize the selected project and enable agents

Review any existing `.codex-council/` first. Initialize without model
discovery so the catalog is refreshed once, after the selected agents are
enabled.

```bash
"$council_node" "$council_config" --init --no-catalog "$project_root"
```

Pass `--enable` once for each requested agent kind. For example, this command
selects OpenCode and Claude Code when their required components are installed.
Use the owner's actual selections in place of the example.

```bash
"$acp_cli" council-agents --project-root "$project_root" \
  --enable opencode --enable claude-code
```

The command preserves existing choices for the other agents. A paused agent
stays paused until the owner chooses to enable it. When the user wants to use
the existing project selection, keep `agents.json` as it is. A bare
`council-agents` run fills unconfigured entries from detected tools, so reserve
it for requests to include detected agents.

## 4. Refresh model discovery and validate the council

```bash
"$acp_cli" council-catalog --project-root "$project_root"
```

This refreshes `.codex-council/model-catalog.jsonc` for enabled agents. It
may query provider metadata and can take several minutes. Inspect the
timestamp and per-agent discovery results. For an unavailable catalog, report
the specific agent, fix the missing prerequisite within scope, and retry.
Use only the exact model and effort IDs that were discovered successfully.

For requested role changes, edit `config.jsonc` for shared project defaults
or `local.jsonc` for personal overrides. Copy a role block from the matching
example or existing configuration. A local override replaces its whole role
block. If the owner asked for a council scaffold and left roles unspecified,
keep the generated settings and report which seats still need selections.
Use `config.jsonc.example` as the reference for role settings. The optional
`--template` command prints a starter template. Run both validation commands
after editing the seats.

```bash
"$council_node" "$council_config" --check "$project_root"
"$council_node" "$council_config" --check-catalog "$project_root"
```

Check both validation results. Preserve existing custom role briefs and
project settings. Use the refresh flags in the
[council files reference](../acp-council.md#commands-at-a-glance) when the
owner also requests updates to the packaged guides or role briefs.

## 5. Confirm the result in Rosterloom

Open the selected project and enable ACP in that chat. In **ACP Agents**,
use **Load project council**, then **Refresh council** to check readiness.
Use **Check eligibility** or **Refresh models** on affected cards as needed.
An agent with the `acp_refresh_agent_models` Desktop tool can refresh a
specific card using the exact route from the current grant. The project
catalog and the live picker have separate refresh paths.

Report the project root, installed or updated tools, agents enabled and
discovered, files changed, and both validation results. Flag any remaining
owner sign-in or live Desktop checks. Loading settings and refreshing models
prepare choices for Send. Dispatch still follows the chat's current ACP grant
and round-plan approval setting.
