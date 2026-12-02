<!-- markdownlint-disable MD013 -->

# Session And Cost Boundaries

Record exact requested and observed session identities, requested and observed
model identities, provider, role, authentication and billing route, pricing
class, spend or usage ceiling, expiration behavior, persistence/privacy class,
and whether reuse is supported. A subscription window is a usage boundary, not
a dollar budget. Do not add an artificial USD cap to a subscription-only call;
still bound the task, deadline, attempts, turns or requests, and result size.

Preserve a user-selected session except when the Claude cold-session rule below
requires retirement and a disclosed fresh handoff. Resume only after proving the
exact writer was released, the session remains compatible with the requested context class, and the provider supports reuse.
One model-side session has one writer; a terminal, wrapper, app, and protocol
controller must not race for it.

When the exact session still has a live writer, route first to
[result join and cancellation](result-join-cancel.md) to observe or reconcile
that writer's terminal state and release. Re-enter provider admission only
after that evidence changes; never start a replacement session as a shortcut.

Use the least costly admitted mechanism that still matches the request, but do
not trade away provider/model identity, isolation, context privacy, or result
integrity. Heartbeats and cache retention are not work and need separate
authority when they consume usage.

Do not dispatch when identity, the required task ceiling, session ownership,
privacy classification, or reuse semantics are unknown. For a confirmed
subscription route, remaining quota may be unobservable; record that gap and
let the provider enforce its window rather than inventing a dollar cap or
assuming unlimited usage. Distinguish a provider-enforced
hard ceiling from a post-request stop threshold that one final request can
exceed. Disclose the latter before dispatch, record requested and observed
spend, fail the wrapper when observed spend crosses it, and never recommend an
automatic threshold increase or retry. Report paid execution separately from
result quality and parent validation.

## User-Selected Harness Funding And Model Routing

These are user-provided routing preferences, not proof of current login,
remaining quota, model availability, billing, or provider admission. Recheck
the exact effective account and route before each live dispatch; a CLI that
silently changes billing routes has a different cost boundary.

| Harness | Intended route and boundary | Model selection |
| --- | --- | --- |
| Grok | Grok subscription, weekly usage window; no USD spend cap on a confirmed subscription call | Preserve the user's exact Grok model and effort; check current admission |
| Pi or OpenCode with OpenAI models | OpenAI Plus login, five-hour usage window; no USD spend cap on a confirmed subscription call | Preserve an explicit model and effort, or select from the current CLI catalog |
| Claude Code | Usage-based Claude for Enterprise through the Claude.ai login, not an API key; metered from the first token | Preserve exact Opus 5.5 identity and requested effort; apply the user's USD 100 post-request operational stop threshold and bound turns and time |
| Muse CLI | User-provided Muse API key; current pricing is described by the user as generous, not free or unlimited | Preserve an explicit model and effort, or select from the current CLI catalog |

The user confirmed usage-based Enterprise, so the earlier USD 100 threshold
still applies to Opus 5.5 as an operational post-request stop, not a hard
provider limit or permission to spend the full amount. The login is
`claude.ai`, but the billing is metered. For direct Claude CLI calls, pass the
wrapper's `--max-budget-usd 100` and
`--acknowledge-post-request-budget` after disclosing that one final request
can exceed the threshold. Do not expose credentials during admission.
Muse's metered API-key lane still needs finite
task-level usage and cost visibility; generous pricing is not an unlimited
budget. OpenCode 2.0.3 and each provider/model/role require their own current
admission.

## Claude Headless Handoff And Cache Policy

The mandatory Claude Code cold-session rule applies to every model with
`agent: "claude-code"`, including direct CLI work and
all council roles. It overrides otherwise-useful incumbent or old-session reuse.
At one hour since the last evidenced cache-refreshing request, earlier actual
expiry, cache invalidation or unknown freshness, do not resume the old history.
Recover context locally, preserve transcript/artifact evidence, reconcile any
writer, safely close and use a genuinely fresh authorized session with only the
concise handoff. No paid cold summaries, `/compact`, probes or keepalives. Do not
delete evidence, re-enable disabled models, or change model/effort to rotate.

Record exact old/new session IDs, model/effort, source/worktree identity, last
provider-request start and observed TTL/cache-read/write token counts when
available. An open session, recent response or wrapper completion time does not
prove warmth. Preserve decisions, diffs, checks, lineage and remaining work.
When no fresh admitted route exists for selected populated council work,
queue, reassign within policy or hold; do not substitute Main execution or
relabel the task ordinary. Unknown config stays held. Ordinary non-council
ownership remains separate; this policy grants no provider call or effect.

[Claude Code documents](https://code.claude.com/docs/en/prompt-caching) per-request
five-minute and one-hour TTLs. Usage-credit/API routes default to five minutes;
do not assume one hour from login or a session ID. The owner's one-hour maximum
never extends a shorter actual TTL. Check existing metadata without dispatching
a test prompt. Keep model/effort, stable prompt prefix, worktree and tool/MCP
configuration fixed where possible. Fresh sessions still cost input tokens;
send the smallest complete handoff rather than full cold history. Automatic
cache-aware selection/closure remains `Pending Verification`; instructions do
not establish runtime enforcement or measured savings.
