# Installed ACP Diagnostics

These checks concern the installed Desktop harness, independent of the current project. Paths under `scripts/` or `docs/` below belong to the product source checkout; use them only when that checkout is available, never as paths in an unrelated project.

For a slow or apparently empty activity panel, distinguish a pending or failed
list from a verified empty list. Compare the stored child count with the
rendered snapshot and inspect content-free `route-timings.jsonl` and
`startup-timings.jsonl` under the child-task state root. Separate cold and warm
list, store, recovery, provider
startup and renderer time; report counts and durations without task identifiers,
prompts or credentials. A larger timeout does not prove a bottleneck is fixed.

An executable on `PATH` or a working vendor CLI does not prove its model route
is ready. Check the installed runtime and its exact reported reason. Keep runtime
identity, authentication, model discovery and real provider calls as separate
evidence; Desktop uses the system-installed CLI and adapter.

## Installed ACP authentication and admission diagnosis

Runtime and access-mode diagnosis follows the owning product source checkout's ACP harness lifecycle guide.
Use a short private socket workspace for runtime probes.

Use this section when an installed Community build reports that an ACP agent is logged out, disabled, missing models, unable to continue, or rejected after selection. Diagnose the machine where Desktop is running instead of recommending a generic rebuild.

This section authorizes read-only local diagnosis only. It does not authorize a provider prompt, OAuth completion, credential mutation, app restart, package installation, rebuild, or source edit. Never read, print, copy, summarize, or transmit access tokens, refresh tokens, cookies, authorization codes, API keys, or complete credential files. The owner completes every browser, terminal, password, approval, and login interaction.

Separately authorized noninteractive renewal of an existing MiniMax session uses
the existing official OAuth route.
It needs no model prompt or owner interaction when the refresh grant is usable;
keep token processing and rotation inside the pinned official OAuth core.

Inspect credential metadata only when it changes the diagnosis: expected path, file type, owner, mode, modification time, and a provider-supplied expiry timestamp obtainable without displaying secret material. File existence or a usable interactive TUI process does not prove ACP authentication.

### First-pass classification

Start with the packaged owner tool, then the installed runtime and current task. `/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp doctor` reports host, pinned binaries, Node paths, harness CLIs, adapter closures, credential metadata (existence, mode, age, expiry; never a value), and the inventory, one PASS/WARN/FAIL line each; `codex-desktop-acp probe` adds model discovery per agent. Both are provider-free and run with the app closed. [ACP troubleshooting](acp-troubleshooting.md) covers the diagnostic commands, session recovery and evidence locations; quote its reported reason instead of reading credential files.

1. Read the current turn's exact ACP grant before planning an ACP call. Record selected agent, model, effort, task, turn, and read-only scope. Historical selection or child activity is not a current grant.
2. Read the installed ACP inventory and exact disabled reason. Preserve `not-admitted`, `model-discovery-required`, auth failure, confinement/network failure, provider refusal, and active child failure as separate states.
3. Compare installed package/build provenance with staged feature source. Do not substitute a repository checkout for `/opt/rosterloom`.
4. If a child exists, read that exact child before retrying. Report agent name with child ID, requested model/effort, last confirmed stage, provider reply, continuation availability, and cleanup. Generic tool-row optics are not the child outcome.
5. Use only provider-free read-only routes already exposed by the feature: inventory refresh, model discovery, login recheck, or supported native CLI auth/status help. A model prompt is a separate live-provider action. While the app is closed, the same routes are driven by the packaged owner tool: `/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp probe [--kinds a,b]` builds the installed router, lists the inventory, runs `refreshAgentModels` per kind, lists again, and shuts down with cleanup confirmation. No source checkout is needed. A host that lists the kind in `eligibleAgents` there localises a missing model list to the renderer bridge or panel; a host that does not shows the exact failing gate in the row's reason.

Classify the first failing boundary as picker/UI, catalog cache, authentication, admission/runtime, provider/model, continuation, or tool optics. Do not collapse these into "login expired" or "ACP unavailable."

### Version compatibility

Expected and installed versions are diagnostic metadata, not an exact-version kill switch. Harnesses update frequently.

- Never disable an ACP agent solely because a compatible CLI patch or minor version is newer than the documented or previously admitted version.
- Require the configured minimum adapter/protocol capability, canonical executable and package identity, confinement, and the operation actually needed.
- Keep a packaged adapter and its private dependency closure exact when those bytes are the admitted runtime. Do not confuse that internal closure with the owner's separately updated global harness CLI.
- A compatible external harness update must be rechecked through its protocol and confinement probes; a new version string or executable digest alone is not a blocker.
- A major/protocol break, missing capability, identity substitution, or observed runtime incompatibility may block and must name the concrete reason.
- Never silently fall back to another CLI, provider, model, effort, or PATH executable.
- Source integrity and confinement remain mandatory; loosening version equality does not loosen them.

### Catalog and provider guidance

The picker and renderer bridge hold a successful inventory/model snapshot for five hours without automatic refreshes, including panel opens, selection and Send recovery. Owner-triggered **Refresh council** or **Refresh models** overrides that quiet window. The host may retain the exact catalog for one day while runtime identity, confinement and admission revision remain unchanged; that longer retention is not a refresh timer. Do not clear still-offered choices during composition or same-child follow-up. Authentication expiry and current Send/dispatch authorization remain independent.

CLI-listed OpenCode models may be selected as **experimental** when exposed by the installed feature. Experimental means the exact route may reject the call; it never authorizes fallback. Muse uses `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, and `ultra`.

- **Claude Code:** the owner completes login, then checks the session-local **Logged in** confirmation. It is an owner assertion, not proof. Report a real 401 or revoked-token reply exactly and do not retry automatically.
- **Grok Build:** after owner OAuth, use **Recheck Grok login**. It must reread the current CLI credential and rebuild eligibility without restart when identity and confinement pass. A usable TUI memory session does not prove the ACP credential file.
- **OpenCode and Pi:** their provider logins are separate from Desktop, Codex CLI, and each other. Preserve the exact provider/model; never infer shared auth. A Pi API-key route that works in the CLI but never lists models in the panel is a discovery-bound failure, not a login failure: OpenRouter advertises 366 models, and until 2026-09-17 the adapter rejected any catalog over 64; the bound now equals the runtime's 512. OpenCode's OAuth credential readers pin `/usr/bin/sqlite3` by digest, so an apt upgrade of `sqlite3` fails both OAuth routes identity-closed until the pin is re-admitted from a `dpkg -V`-clean, signed-archive package; a running app then shows the whole OpenCode row as `runtime identity unverified` while a restarted app silently offers only its direct-key models. Since 2026-09-17 every multi-route kind (OpenCode extended, the older OpenCode direct-key composite, the Pi subscription composite) judges identity per offered route: one provider's stale OAuth token drops that route alone, named in the adapter's `routeGaps` with the runtime's reason, instead of flipping the whole kind between refused and admitted as the token ages and refreshes. One verified route keeps the kind's runtime proof, so the host's one-day catalog stays reusable while a sibling awaits rediscovery.
- **Codex ACP:** distinguish the separately updated external CLI from the exact packaged adapter closure. Compatible external CLI drift alone is informational. Map a changed closure to affected capabilities and cases; unchanged behavior may use a reviewed owner-signed provenance refresh, while changed behavior needs only its affected live proof.
- **Google Antigravity (AGY):** admitted 2026-09-17 against `agy-readonly-admission.json` for the official native `agy_acp_server.par` 1.1.1, not the `agy` TUI. Desktop never starts Google OAuth: the owner runs `codex-desktop-acp agy-connect` from the installed package (`/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp`), opens the printed URL in a host browser, then `codex-desktop-acp agy-smoke`; the credential lives only in `~/.local/share/codex-desktop/acp-agents/antigravity-acp/credentials`. The panel's status line reports `owner-terminal-required` or `admitted` and never a URL. An `authenticate` failure on a session means the private credential expired or was removed; rerun the Connect script. A row reading `admitted · Model or reasoning choices unavailable` while the same-host router probe lists `agy` in `eligibleAgents` is a renderer-bridge rejection, not a host or credential fault: the first installed build on 2026-09-17 carried a leftover kind-specific AGY exclusion there, removed the same day. A denied authority at the proxy (`deniedByAuthority` in the lease egress) is a review of `AGY_PERSONAL_OAUTH_AUTHORITIES` in `host-agy-connect-guard.mjs`, never an append. No usage telemetry exists on this route; the owner accepted uncapped spend on a Google AI Pro plan in the record.
