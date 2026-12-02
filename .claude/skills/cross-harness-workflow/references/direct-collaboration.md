<!-- markdownlint-disable MD013 -->

# Direct Collaboration

Use this lane for one external harness call: review, plan challenge, bounded
contribution, implementation slice, bridge smoke, or continuation of an exact
provider session.

PR-bound pre-push collaboration uses this lane only when the user or accepted
workflow explicitly requires that external harness. The parent still owns the
repository's direct review and publication gates.

## Surface Selection

1. Bind the requested provider, model, role, session, target, and output.
2. Inventory currently available execution surfaces: purpose-built tool,
   installed plugin, provider CLI or wrapper, existing app session, or
   repository controller adapter.
3. Prefer the most structured admitted surface that preserves exact identity,
   isolation, cancellation, cost, and result evidence.
4. A user-selected existing session or visible surface is authoritative when
   it is still safe and callable. Do not replace it for convenience.
5. Use tmux only after selecting the provider surface and only when persistence
   or exact terminal ownership is needed.

An explicitly requested headless cross-harness review uses the named headless
script or CLI surface; do not substitute a different transport. If a named
script cannot be found, identify the available runner and the mismatch rather
than claiming the missing script was used.

The repository foreground controller currently has no real provider adapter.
Do not route a live provider through its test fixture or describe the fixture
as provider capability. Repository-owned provider CLI wrappers are separate;
load [local adapters](#local-harness-adapters), then admit the exact selected
wrapper.

## Prompt Boundary

Send one bounded Child Contract:

```text
Direct collaborator task:
- objective and exact target:
- requested provider/model/role/session:
- allowed context and privacy class:
- allowed and forbidden effects:
- owned files or read-only scope:
- deadline, attempt, and cost or usage ceiling:
- expected artifact and terminal states:
- evidence required for parent acceptance:
```

Do not send credentials, private history, unrelated source, hidden local state,
or parent conclusions that bias an independent review. State factual intent,
target, constraints, current evidence, and known gaps.

## Calls By Provider

- Council calls use the exact roster, model, reasoning-effort, and wrapper
  bindings in [council planning](council-planning.md#worthiness-and-roster).
  Pass every bound value explicitly; general direct-call defaults do not define
  the council tuple.
- Muse: always load [Muse orchestration](muse-work-orchestration.md); preserve
  the user's exact model and session, or use the installed CLI's current choice.
- Claude, Grok, Pi, OpenCode, or Codex: prove the exact currently
  selected model, tool surface, session behavior, permissions, and output
  transport. Do not infer flags or model availability from another harness.
- Existing headed sessions: verify exact terminal or app identity, input
  readiness, single-writer state, and final output. Do not automate labels or
  repainting surfaces as if they were stable protocol fields.

## Write And Shell Boundaries

Read-only review is the default unless the task explicitly delegates edits.
Writing workers use isolated registered worktrees and explicit file ownership.
For a writing council member, require the user-supplied source branch and
create a fresh registered worktree from it beneath the project's
`tmp/worktrees/` before dispatch; only an explicit user instruction may
override that location or isolation rule.
Shell or test capability requires its own admitted sandbox and command
boundary; write permission does not imply shell permission. External network,
Git, install, restart, desktop control, and remote mutations remain parent-owned
unless separately and explicitly authorized.

## Join

Wait for the exact task, consume a non-empty terminal result, compare requested
and observed identities, inspect artifacts or Git diff, validate relevant
claims, and prove writer release. Partial output may inform recovery but cannot
satisfy the task. On timeout or ambiguity, recover the same task before any
replacement call.

Close with provider/model/session, surface, cost or usage, terminal state,
artifacts, parent validation, and `Pending Verification`.

## Local Harness Adapters

Use these repository-owned wrappers only after provider admission selects a
matching installed CLI. Wrapper presence proves no authentication, model,
session, price, network, or live-provider capability.

### Entry Points

| Provider or lane | Command | Default effect |
| --- | --- | --- |
| Claude Code | `scripts/harness/agent-call-claude.sh` | read-only peer call |
| Codex CLI | `scripts/harness/agent-call-codex.sh` | read-only sandbox |
| Grok CLI | `scripts/harness/agent-call-grok.sh` | isolated read-only snapshot |
| Muse CLI | `scripts/harness/agent-call-muse.sh` | guarded non-interactive turn |
| Pi candidate | `scripts/harness/agent-call-pi.sh` | isolated reviewer/critic snapshot |

Use [the workhorse capability ledger](../../../../docs/agents/workhorse-harness-capability-ledger.md)
for release-specific evidence history, never for invocation authority. Codex
review calls load the compact
[review output contract](../../../../docs/agents/codex-review-output-contract.md)
through the wrapper when review-shaped input is detected.

Prompts should use stdin or an exact prompt file when the wrapper supports it.
Do not put secrets in prompts or process arguments. Preserve a user-selected
model, role, session, and transport exactly. Never convert a failed wrapper
admission into a different provider call.

The Grok wrapper enables only brokered Parallel Search and Context7 MCP
surfaces. It intentionally has no product-specific language server or service
integration. VPN monitoring in Claude requires an explicit caller-selected
`--vpn-url`; this repository owns no default internal endpoint.

Claude calls start fresh by default, even inside an existing Codex task. Use
`--fresh-session` for an explicit independence requirement. Reuse requires an
explicit `--resume`, `--session-alias`, or `--lane`; inspect the pre-dispatch
session-mode disclosure. Every `claude-code` model also requires the
[cold-session rule](session-cost.md#claude-headless-handoff-and-cache-policy):
never resume a cold session, even through an existing alias or lane. Recover
locally, safely close and start fresh only for authorized work. A fresh prompt
does not erase a resumed session's history. Prompts and curated context travel
through stdin, not a large argv entry. Bound context bytes and preserve complete result readback.

Claude tool-free calls use safe mode and replace Claude Code's default system
prompt with the compact wrapper contract. Passing `--setting-sources` opts back
into the named custom settings and disables safe mode. Claude's
`--max-budget-usd` is recorded as a post-request stop threshold: one final API
request can exceed it, and the wrapper must report and reject that outcome
without suggesting an automatic retry or threshold increase. Every live call
requires `--acknowledge-post-request-budget` after that risk is disclosed and
the caller's current spend authority is established.

### Coordination And Durable Muse Work

- `scripts/harness/agent-collab-handoff.sh` creates a bounded handoff packet.
- `scripts/harness/agent-collab-audit.sh` summarizes retained call manifests.
- `scripts/harness/agent-collab-controller.sh` sequences Claude planning,
  Codex execution, and optional Claude review. It is separate from
  `scripts/controller/run.mjs` and does not widen either controller's authority.
- `scripts/harness/agent-collab-vpn-smoke.sh --url <url>` probes one explicit
  VPN-only endpoint.
- `scripts/harness/muse-work` owns durable Muse task, PR, resume, and cleanup
  runs. Its readiness helper accepts only a clean registered linked worktree
  beneath `tmp/worktrees/` that shares this repository's Git common directory.

All retained run data stays beneath ignored `tmp/` paths. Cleanup commands
require an exact wrapper-owned run identity. A provider process, output file,
or detached worktree remains owned until its terminal state and release are
observed.

### Support Closure

Muse support is owned by the sandbox preflight, Bubblewrap selector, Git guard,
Meta CONNECT proxy, cleanup helper, Python work controller, and the
`scripts/harness/muse-msp/` package. Pi support is owned by
`pi_harness.py`, `pi-sandbox.py`, `pi-broker.mjs`, `pi-provider.ts`, and
`pi-harness-policy.json`. Do not copy or invoke one file without its closure.

Install the Muse controller's pinned local dependency before its tests:

```bash
npm --prefix scripts/harness/muse-msp ci --ignore-scripts
```

### Deterministic Verification

CLI upgrades do not require editing a release allowlist. Grok and Pi check the
installed CLI's required flags and record its current version and SHA-256 for
each run. Muse uses its existing minimum and capability probes. Claude and
Codex follow the installed CLI. Missing capabilities and runtime changes
during a run still fail closed. Successful sessions may continue after a
capability-compatible upgrade; model, source, role, and session checks remain.
Check Grok and Pi without credentials or a model call with
`scripts/harness/agent-call-grok.sh --check` and
`scripts/harness/agent-call-pi.sh --check`.

The machine-readable [adapter smoke contracts](../../../../scripts/harness/adapter-smoke-contracts.md)
require positive, rejection, interruption, cleanup, and live-proof boundaries
for every adapter. Registry coverage is deterministic evidence only.

These checks do not contact a model provider:

```bash
node scripts/harness/check-adapter-smoke-coverage.js
node --test scripts/harness/test-adapter-smoke-coverage.mjs
node --test scripts/harness/evals/test-pi-luna-session-eval.mjs
for file in scripts/harness/*.sh scripts/harness/muse-work; do
  bash -n "$file"
done
python3 -m unittest discover -s scripts/harness -p 'test_*.py'
node --test \
  scripts/harness/test-pi-broker.mjs \
  scripts/harness/muse-msp/test/controller.test.mjs
scripts/harness/check-agent-call-claude.sh
scripts/harness/check-agent-call-muse.sh
scripts/harness/check-agent-call-pi.sh
scripts/harness/check-agent-call-grok.sh
```

Also run `--help` on the selected entry point before a live call. Deterministic
checks prove local parsing, isolation, lifecycle, and fixture contracts only.
Provider authentication, exact model identity, paid usage, and live result
transport remain `Pending Verification` until a separately authorized call
observes them.
