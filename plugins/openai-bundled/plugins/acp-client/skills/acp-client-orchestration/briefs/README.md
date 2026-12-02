# Project council

This directory contains editable workflow preferences for optional Codex Desktop
ACP use: the [Main policy](orchestrator.md), six specialist briefs and the
[paired workflow](references/paired-role-workflow.md). Setup and configuration
alone do not activate ACP, select models or grant any effects. Codex CLI uses
ordinary workflows for non-council work; loss of tools after selection is held.

## Project-owned documents

- [Install ACP agents](ACP-INSTALL.md): adapters, CLIs, versions and eligibility retry.
- `local.jsonc.example`: copy to the gitignored `local.jsonc` for whole-role overrides.
- [Investigator](investigator.md): evidence and diagnosis.
- [Planner](planner.md): independent executable plans and author-owned repairs.
- [Architect](architect.md): independent designs and author-owned repairs.
- [Critic](critic.md): full-artifact judgments, scores and attributable feedback.
- [Workhorse](workhorse.md): bounded implementation and validation evidence.
- [Code Reviewer](code-reviewer.md): full-submission, identity-bound verdicts.

Main reads its policy before council coordination, and the paired reference for
the actions it governs. A specialist receives its own brief and relevant
constraints, not the whole instruction tree. Prompts are human-visible: use
readable Markdown and preserve exact protocol payloads.

Choose assignments from outcome, uncertainty and required evidence, then real
capacity. Verification is universal; discretionary review states purpose and
interaction coverage with no universal count. Explicit full-scope/safety duties
remain binding. Comparisons are optional task choices, not inherited role stages.
Main handles non-delegated work without requiring an off role or brief; explicit
`mainExecutionRoles` assignments require their role briefs. Enabled unavailable
or unknown ACP assignments hold/queue/reassign and never transfer to Main after
tool/grant loss. Main self-review is not independent approval. No producer exception.

The initializer leaves seats empty and grants no effects. Role files are fully
editable project instructions; generated comments and the current checker retain limitations; unsupported
routes remain held. Source documentation alone is not installed adoption.

## Install and select ACP agents

Install the agents you want with their vendor's instructions, and make their
commands available to Rosterloom on the desktop session's `PATH`. Common
locations include `~/.local/bin`, `~/.mimocode/bin`, `~/.minimax-code/bin`,
`~/.grok/bin`, and your Node version manager's global bin directory. The exact
version tested by the current build is displayed in the agent card; newer or
older installed versions can be tried and version differences are shown there.

| Agent | Executable used for detection | Installation and adapter |
| --- | --- | --- |
| Antigravity | `agy_acp_server.par` | [Antigravity ACP server](https://zed.dev/acp/agent/antigravity-acp); the separate `agy` CLI is not this server. |
| Claude Code | `claude`, `claude-agent-acp` | [Claude Code](https://docs.anthropic.com/en/docs/claude-code/getting-started) and [`@agentclientprotocol/claude-agent-acp`](https://github.com/agentclientprotocol/claude-agent-acp). |
| Codex CLI | `codex`, `codex-acp` | [Codex CLI](https://developers.openai.com/codex/cli) and [`@agentclientprotocol/codex-acp`](https://github.com/agentclientprotocol/codex-acp). |
| DeepSeek Harness | `dsh` | [`@deepseek-ai/dsh`](https://www.npmjs.com/package/@deepseek-ai/dsh). |
| Grok Build | `grok` | [`@xai-official/grok`](https://www.npmjs.com/package/@xai-official/grok). |
| MiniMax Code | `mcode` | [MiniMax Code](https://github.com/MiniMax-AI/minimax-code/blob/main/docs/installation.md). |
| MiMo Code | `mimo` | [MiMo Code](https://mimo.mi.com/docs/en-US/tokenplan/integration/mimo-code). |
| Muse | `muse` | [Muse SDK and CLI](https://github.com/meta-models/muse-code-sdk), including `@muse-code/sdk`. |
| OpenCode | `opencode` | [OpenCode](https://opencode.ai/docs/). |
| Pi | `pi`, `pi-acp` | [`@earendil-works/pi-coding-agent` and `pi-acp`](https://www.npmjs.com/package/pi-acp). |
| Qwen Code | `qwen` | [Qwen Code](https://github.com/QwenLM/qwen-code/blob/main/scripts/installation/INSTALLATION_GUIDE.md). |
| Mistral Vibe | `vibe-acp` | [Mistral Vibe](https://docs.mistral.ai/getting-started/quickstarts/vibe-code/install-cli). |

See [ACP-INSTALL.md](ACP-INSTALL.md) for install commands and tested versions.
A new council lists every agent as `disabled`.

From a project that has `.codex-council/`, run:

```bash
/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp \
  council-agents --project-root "$PWD"
```

This checks for the executable names above and writes `agents.json`: detected
agents without an existing choice become `enabled`; missing agents become
`disabled`. All listed choices remain unchanged. Edit the new scaffold to
enable the agents you want. Detection does not install software,
authenticate, or make model calls.
Presence alone does not prove that the adapter, sign-in or session is ready;
the Control Panel reports those results. Edit the tracked file to choose different
project settings; use **Refresh council** to apply them.

To refresh the project's local model and effort reference, run:

```bash
/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp \
  council-catalog --project-root "$PWD"
```

The command reads `agents.json`, checks only enabled agents, and prints each
check and the paused, disabled or omitted agents it skips. Paused agents stay
in the catalog as paused entries without discovery. The refresh may query
provider metadata but sends no inference prompts. It updates only the local
model catalog, not the project's agent or role choices. `council-catalog` needs `agents.json` to select its checks; without that file,
ordinary ACP use still offers available agents.

## Authority and customization

Apply this project's actual instructions and current owner direction. Portable
defaults do not import the template source project's repository rules, model
ranks, exclusions, history or standing permissions. Session cancellation and
closure require explicit owner authority or a separately adopted bounded rule;
copying this directory is not that permission. No document grants writes,
provider prompts, commits, builds, installation, restart or cleanup.

`config.jsonc` holds shared role choices. `local.jsonc` is an optional ignored
whole-role override. Catalog files are local references, not admission proofs.
Run the loaded skill's `scripts/council-config.mjs --check <project-root>` after
an intentional edit; declaration validation is not live runtime acceptance.

These files are copied once by `--init`. Plugin/package updates never overwrite
an existing project council. The owner may edit role instructions and their
frontmatter freely. Agents use the project files; they never read packaged role
templates or compare project files with them. Do not rerun initialization over
an existing directory.
