# ACP Cross-Harness Architecture

This is a navigation aid, not an architecture decision or a provider-call grant.
The feature request is described in the [feature roadmap](../../.codex/skills/codex-desktop-custom-build/references/feature-request-roadmap.md).

ACP support is transport capability. Each harness still needs a usable private
runtime, credentials where applicable, and support for the access mode selected
by the owner. The host checks the current selection and enforces the applicable
operating-system boundary. Model- and effort-specific signed qualification
records are not part of this path.

| Responsibility | Owner | Source |
| --- | --- | --- |
| ACP messages and session lifecycle | Desktop ACP core | [core](../../scripts/acp/core.mjs), [protocol](../../scripts/acp/protocol-v1.mjs), [stdio transport](../../scripts/acp/stdio-transport.mjs) |
| Private harness runtime and selected access | Desktop host | [ACP feature](../../linux-features/acp-task-ui/README.md), [runtime](../../linux-features/acp-task-ui/host-runtime.mjs) |
| Child task, grant, target and output lifecycle | Desktop host | [child task service](../../linux-features/acp-task-ui/host-child-task-service.mjs) |
| Optional council orchestration | Parent and owner-selected roles | [council skill](../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/SKILL.md) |
| Standalone worktree controller | Local controller | [controller](../../scripts/controller/) |

A read-only target, an isolated worktree, the current checkout and trusted
full-host access have different effects. A route exposes only modes supported
by its runtime. Trusted full-host access runs with the desktop user's host
permissions and is an explicit choice; it is not an automatic root grant.

Source checks establish source behavior only. A built package, an installed
application and a live provider session are separate observations.
