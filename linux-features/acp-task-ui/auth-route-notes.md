# ACP authentication and route notes

Agents use their own system-installed CLI and owner-managed login. Never paste
credentials, tokens, or callback URLs into task messages, logs, or diagnostics.
A CLI being present does not prove that its sign-in, ACP protocol, model, or
session lifecycle works in the installed Desktop build.

## Authentication stores

Each agent keeps its own login; signing in to one agent does not sign in to
another. The host projects the selected credential into a confined child where
that route requires it. A trusted full-host process uses the owner's ordinary OS
account and its accessible files instead.

For OpenCode Console, xAI and OpenAI OAuth, the host reads the selected active
provider entry from OpenCode's SQLite store. Console and OpenAI seed a child-owned
store with a proxy placeholder and necessary account metadata; the access token
stays in the host proxy, and refresh credentials remain with the owner. Missing,
stale, malformed, duplicated, or provider-mismatched entries are reported as
unavailable. Provider-free tests use synthetic credentials; a live provider turn
remains a separate verification.

Pi API-key routes use the selected provider's Pi credential. Their available
models and reasoning choices come from the ACP adapter, rather than a
Desktop-maintained model list. A prompt is not preceded or followed by a
Desktop balance request or blocked by a fixed per-runtime spending window;
provider-reported usage remains visible when supplied.

Claude readiness accepts a successfully logged-in CLI account. The host does
not require a particular account tier merely to accept its login status; actual
access and provider-side restrictions remain the provider's decision.

## Session maintenance

Grok Build and MiniMax Code expose **Refresh session** and **Auto refresh** in
their agent cards. Automatic maintenance is enabled by default and can be
changed independently for each agent. Renewal uses the installed CLI in a
sandbox and sends no inference prompt or new login request. Grok renewal shares
the CLI's credential lock and retains a recoverable copy if cleanup or a
credential update cannot be confirmed. A successful refresh rechecks readiness;
a temporary failure does not by itself prove that the account is signed out.

## Reading failures

- A loading or pending agent card means a check is still in progress; it is
  not by itself a final provider error. Use the agent's retry control for a
  failed readiness check.
- Local transport delivery is not a provider receipt. If delivery is unknown,
  do not automatically replay a prompt; inspect that child's delivery state.
- A process failure or restart may leave a session under repair. Follow the
  session's live status and cleanup state before resuming it or transferring
  its worktree. An explicit cancellation must not be automatically revived.
- Source tests, packaged behavior, and the installed app are separate proof
  layers. Record what was actually exercised and avoid treating a synthetic
  fixture as a live provider turn.

See [the installation checklist](../../docs/agents/acp-host-checklist-ubuntu-24.md)
and the [council setup instructions](../../.codex-council/README.md) for the
system commands and supported agent executables.
