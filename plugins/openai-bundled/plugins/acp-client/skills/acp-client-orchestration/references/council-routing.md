# ACP Council Routing

Use this contract only when the owner selects ACP work and the runtime exposes
its tools. Project council files, when present, supply that project's local
preferences; they do not grant access or force a council on unrelated work.
Without a selected council, ordinary work does not require ACP dispatch. If a
selected council loses its tools or grant, hold affected ACP calls and continue
independent work without assuming that the owner deselected it.

At task start, check the current turn grant before choosing a route. On each new
owner prompt, read grant changes when available and treat newly assigned roles
or models as steering for applicable ongoing work. An unavailable comparison is
unknown; only the current grant authorizes dispatch. Select enabled roles and
exact granted model, effort, access and target combinations. Keep eligible,
healthy specialists, independent verdicts and exact effect authority distinct.
Before selecting a role session, apply the
[role/session compatibility table](role-session-compatibility.md), including
actual contributions, ancestry, and the separate Critic and Code reviewer
families. A producer cannot independently approve its own synthesized work.

An enabled council whose current grant has `autoApprovePlans: true` may work
within that grant without a separate round-plan approval. When automatic
approval is off, post the concrete `ACP round plan` and request a structured
decision bound to that exact plan. Approve dispatches the plan; Decline lets
Main work directly; Give feedback means Revise and requires a revised decision.
Only explicit approval is consent. Silence, feedback, dismissal, timeout, an
unavailable decision tool and uncertain delivery are not consent or a choice
to work directly. Material changes to the objective, tuple, access or scope
need a new plan and decision.

Unassigned direct ACP work follows the selected access and current grant
without loading project council files. Explicit owner instructions override
default routing. ACP sessions, native child tasks, and internal subagents keep
their own identities and cannot silently substitute for one another.
For an unassigned ACP request, use the available tools and current turn grant
directly; do not inspect Git, project council files, repository workflow skills
or role templates unless the task needs them or a failure requires investigation.
An explicitly requested headless script or CLI review remains on that named
transport; do not substitute an ACP session.
A standalone CLI roster, worktree rule or wrapper does not override the
owner-selected ACP transport or its current grant.

For continuing work, preserve the recorded assignment, outputs and unmerged
changes. Refresh a stale idle workhorse through the supported same-session
route when available; do not create a replacement solely because it is stale.
Report unavailable routes. Apply the [session continuity rules](session-continuity.md),
including Claude cache guidance, before the next send. For cleanup or
recovery, observe the exact session and stay within the owner's authority.

For an ACP adapter, a direct CLI wrapper's budget is not proof of ACP
admission or a provider-side hard cap. Track the exact reported usage, stop
after an observed owner-set overrun, and recognize that an in-flight request
may exceed the threshold. Do not expose credentials during admission. Verify
each runtime, installed CLI, adapter, permissions and transport on the actual
execution surface; a standalone CLI is a separate surface and does not confer
ACP access. OpenCode and each provider, model and role need current admission;
an earlier OpenCode 2.0.3 pin is not proof of admission for a current route.

Some ACP workhorses cannot call the Desktop workspace-dependency tool even when
their trusted-host session can read its installed bundle. A missing worktree
`node_modules` does not prove Playwright is unavailable; check the installed
bundle and browser in the actual session. A trusted-host check proves only that
route. If a sandboxed session cannot access them, report the limitation; do not
widen mounts, use a live browser profile, disable the browser sandbox, or
install packages as an improvised workaround.

For diagnostic and result readbacks shown to the user, select only necessary
non-identifying fields. Do not print raw nested session, connection, job or
message records; identifiers can occur in nested or encoded fields. Keep the
complete original artifact for verification and authorized agent handoffs, and
redact sensitive values from any excerpts presented in chat.

Owner-selected ACP authoring and review follow this skill and any applicable
project council preferences. The project's source-construction and build
instructions still govern changes to that project's code. A requested review
remains with its assigned reviewer; do not add a judge merely because a
council or model is available.

Use the [authority and target rules](authority-and-targets.md) for file and
workspace handoffs, and the [round execution rules](round-execution.md) for
dispatch, observation, review and joining results. Full agent reports passed
to another agent remain unchanged as specified in the skill entry.
