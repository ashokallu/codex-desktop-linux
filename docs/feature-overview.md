# What Rosterloom adds

Rosterloom is a fork of the
[community Linux wrapper](https://github.com/ilysenko/codex-desktop-linux) for
OpenAI's official Linux desktop app. This page explains what the fork adds to
the desktop agent experience.

It is based on the author's three-page brief, **Linux Desktop Agent Harness**,
which covers work from July 27 to November 27, 2026.
[Read the original PDF](https://drive.google.com/file/d/12Ts6Hza8m-fdKcZRn5_NVoEPlI7ZP6F6/view).
The PDF is a dated snapshot, so its publication status may be out of date. The
source and the linked guides describe the current behavior.

**Where the pieces come from.** OpenAI supplies the desktop app and its Codex
harness. The upstream wrapper supplies the Linux packaging foundation. The
tables below describe the fork's contributions. The computer-use items extend
an existing Linux backend.
[Who supplies each layer](how-rosterloom-works.md#who-supplies-each-layer)

**What is turned on.** Every feature descriptor is off by default. A fresh
checkout builds with the
[27-feature release profile](../linux-features/features.release.json), and you
can choose [your own set](../linux-features/README.md). Agent features also
need the CLI, adapter and account for the agent you choose. You can
[build and open the app](build-ubuntu-24.04.md) without any of them.

## Multi-agent orchestration

The implementation supports 12 ACP adapter families: Antigravity, Claude Code,
Codex CLI, DeepSeek Harness, Grok Build, MiniMax Code, MiMo Code, Muse,
OpenCode, Pi, Qwen Code and Mistral Vibe. Support in the source does not mean
that every agent is installed, signed in or tested on your machine.

| Capability | What it does |
| --- | --- |
| ACP session host | Connects the desktop app to external agents through the Agent Client Protocol and manages the session lifecycle across providers. |
| Provider and model routing | Connects your model and reasoning choices to the selected runtime, such as DeepSeek through OpenCode Go. |
| Specialist councils | Assigns roles such as investigator, planner, implementer and reviewer. Independent work runs in parallel; dependent work waits for the evidence it needs. |
| Turn grants and plan approval | Binds dispatch to your current model and access choices. When approval is required, it applies to the exact assignments and limits shown. |
| Confined execution and writer handoff | Gives investigators read-only access and writers a scoped checkout. Verifies that the previous writer released its target before another takes over. |
| Confined tool startup | Makes the matching Code Mode executable available to isolated Codex sessions and lets them load larger project instructions. |
| Session steering and follow-ups | Lets you steer active work, follow up in the same session and queue messages with an explicit delivery state. |
| Retention and recovery | Keeps work available after interruptions, resumes eligible sessions and resolves uncertain delivery before a prompt is retried or replaced. |
| Complete report handoff | Returns small replies inline and verifies larger exported reports. |
| Shared isolated browser | Gives selected agents an isolated browser session under a grant scoped to that browser. |
| Session diagnostics and usage | Shows readiness, startup and lifecycle timing, token usage and available cost estimates. |
| Foreground batch runner | Runs predefined jobs in separate checkouts and keeps a durable result for each job. This is a source-checkout tool. |

Guides: [agent panel](../linux-features/acp-task-ui/README.md) ·
[access modes and sandbox](acp-access-and-sandbox.md) ·
[agent setup on Ubuntu 24.04](agents/acp-host-checklist-ubuntu-24.md) ·
[batch runner](agent-controller.md) ·
[known limitations](acp-council-known-limitations.md)

## Desktop tools and workflow

| Capability | What it does | Guide |
| --- | --- | --- |
| Task visibility | Shows progress, ownership, handoffs and usage in chat, and preserves reminders when you reopen it. Can alert you to questions and approvals. | [Live task list](../linux-features/live-task-list/README.md), [attention alerts](../linux-features/attention-alerts/README.md) |
| Workbench integration | Puts the task list, council controls and agent activity in the side panel while the conversation stays visible. | [Workbench tabs](../linux-features/acp-task-ui/README.md#workbench-tabs) |
| Native task continuity | Keeps parent-child relationships, checks completed results and keeps archive state consistent. | [Thread tools](../linux-features/thread-tools-linux/README.md) |
| Integrated terminal tools | Creates and selects exact terminal sessions, copies output without consuming it and stages input for the selected terminal. | [Multi-terminal tools](../linux-features/multi-terminal-tools-linux/README.md) |
| Structured user decisions | Offers a bounded answer, an explicit approve or decline, or feedback. An approval is bound to the displayed artifact and version. | [Structured decisions](../linux-features/structured-user-decisions/README.md) |
| Custom-provider routing | Routes a new local task from the existing model picker to the configured provider. | [Custom providers](../linux-features/desktop-custom-providers/README.md) |
| Bounded memory tools | Searches and reads selected memory with size limits and credential redaction. | [Memory access](../linux-features/memory-access/README.md) |
| Automation status readback | Returns structured status and schedules without prompts or private workspace details. | [Automation extensions](../linux-features/automation-extensions/README.md) |
| Project skill discovery policy | Limits automatic project skill loading to the intended directory and preserves personal and system skills. | [Project skills](../linux-features/project-codex-skills-only/README.md) |

## Linux computer-use improvements

These extend the existing Linux computer-use backend.

| Capability | What it does |
| --- | --- |
| Human takeover and explicit resume | Pauses agent input when you become active or ownership is uncertain. Only a native user action grants a fresh lease. |
| Target-aware bulk text input | Checks the selected window and editable control, and reports uncertain delivery before any retry. |
| Browser document and frame binding | Verifies the document and frame before a bulk edit in the embedded browser or Chrome. |
| Unsaved editor-buffer adapters | Apply edits to the exact open buffer in VS Code and Sublime Text. |
| Guarded window captures | Verify the target, use an interaction guard and yield when you take over. |

Guides: [Linux computer use](linux-computer-use.md) ·
[feature details](../linux-features/computer-use-linux/README.md) ·
[VS Code and Sublime buffers](../linux-features/computer-use-linux/README.md#exact-vs-code-and-sublime-buffers)

## Read further

- [How Rosterloom works](how-rosterloom-works.md) follows the app from the
  signed package to runtime and lists the full
  [feature inventory](how-rosterloom-works.md#feature-inventory).
- [Architecture](architecture.md) and
  [feature architecture](linux-features-architecture.md) cover the code.
- [Build Rosterloom on Ubuntu 24.04](build-ubuntu-24.04.md) is the step-by-step
  build guide.
