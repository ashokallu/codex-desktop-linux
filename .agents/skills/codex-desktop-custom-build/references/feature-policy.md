<!-- markdownlint-disable MD013 -->

# Feature Policy Ledger

Policy identity: `custom-desktop-feature-policy@2026-09-06`.

This ledger records durable selection decisions and agent-use intent. It is not
the installed-state source of truth. Before using it, run live discovery and
compare:

1. the installed enabled IDs/settings from build-info and `features.json`;
2. the current [public optional-feature matrix](https://github.com/ilysenko/codex-desktop-linux#optional-linux-features);
3. every current local `linux-features/*/feature.json`; and
4. this policy ledger.

Treat a catalog ID missing from this ledger as `unclassified`. Report it and
stop before recommending enablement or a green build. Treat a policy-enabled
ID missing from the installed selection as drift, not an automatic removal
decision. Feature implementation and focused tests remain canonical in each
feature's source README/tests.

## Policy States

- `stable-enabled`: expected in the selected portfolio; live state and current
  capabilities still control use.
- `conditional`: disabled until its named prerequisite and acceptance delta are
  proved.
- `off`: deliberately disabled; only an explicit user policy change may reopen
  it.
- `unreviewed`: no durable enable/off decision exists. Do not infer a rejection
  reason or enable it incidentally.

## Stable Enabled

| Feature | Source | Why selected | How an agent leverages it |
| --- | --- | --- | --- |
| `appshots` | upstream | Attach a focused-window capture without broad screenshot handling. | Use the composer/AppShot flow under the headed-UI ownership contract; remove unsent test attachments. |
| `attention-alerts` | local-only | Make background questions, approvals and task outcomes noticeable while avoiding silent default answers. | Questions still require live user-input capability and the user answers; outcome sounds reuse existing native notifications and are independently configurable without exposing task content. |
| `automation-extensions` | upstream | Support multi-time schedules and eager automation operations. | Use the native automation tool and exact returned IDs; clean temporary acceptance automations. |
| `chronicle-skysight` | upstream | Provide opt-in recent desktop activity context and diagnostics. | Load Chronicle/Skysight guidance; use status before doctor and keep capture stopped unless authorized. |
| `computer-use-linux` | upstream | Supply native Linux headed-UI control when a visible action is genuinely required. | Load desktop coordination, prove visible-task identity, acquire the shared UI lease and verify the observed result. |
| `mcp-helper-reaper` | upstream | Prevent orphaned MCP helpers while preserving live sessions. | Passive reliability feature; agents verify hooks and dry-run behavior rather than controlling processes casually. |
| `multi-terminal-tools-linux` | local-only | Address, drive and read exact task-owned integrated terminals without keyboard-focus races. | Load desktop coordination and the owning harness skills; bind exact terminal IDs and prove delivery/output/cleanup. |
| `node-repl-reaper` | upstream | Clean leaked Browser Use `node_repl` helpers across app lifecycle events. | Passive reliability feature; agents verify ownership and the one-per-install watchdog. |
| `remote-control-ui` | upstream | Expose the experimental Remote settings needed to inspect and operate the explicitly selected Linux remote-control pilot without inventing backend state. | Treat the UI as presentation only; require current account/runtime evidence before claiming enrollment, connected clients, MFA, or remote availability. |
| `remote-mobile-control` | upstream | Enable the explicitly selected experimental Linux remote-host and outbound-control pilot while preserving one app-server owner and bounded private-key storage. | Keep pairing and authorization user-owned; inspect the actual key storage backend, exact local host, app-server owner, connection state, and revocation cleanup before relying on the capability. |
| `shallow-repository-watches` | upstream | Avoid recursive main-thread filesystem walks and Electron stalls. | Passive performance feature; agents use bounded navigation/focus smoke and do not combine it with the conflicting directory-only watcher. |
| `thread-tools-linux` | local-only | Let tasks list, read, wait on, message and reference other tasks safely. | Use native task operations and cursors; old-task or picker visibility alone is never capability proof. |
| `tray-usage` | upstream + local extension | Surface usage plus a privacy-minimal active-task count and background count-increase signal in the Linux tray. | Primarily user-facing; reconcile the exact disabled count row with the Running menu, require the notification `show` event, and never use task titles or absent account data as proof. On Linux, the live `tray-menu-threads-changed` snapshot is the sole active-task badge writer. An in-task driver proves one owned `B -> B + 1 -> B` transition; the decrease closes the retained shown activity notification and requires desktop closure acknowledgement so no shell increment remains. The completed unread task's sidebar dot and global bell must appear before normal viewing and clear afterward. Absolute `0 -> 1 -> 0` needs a non-counted public observer. The official `electron-set-badge-count` event remains the unread-count owner only on non-Linux. The packaged `desktopName` must match `codex-desktop.desktop`; launcher display remains best effort where LauncherEntry is unsupported. |
| `ui-tweaks` | upstream | Keep Suggested Prompts and the expanded inline model picker available. | Treat effective nested settings as authoritative; Dock customization remains separately `off`. |

## Conditional Or Pilot

| Feature | Source | Why disabled today | Reopen trigger |
| --- | --- | --- | --- |
| `agent-workspace` | upstream | Adds another hidden-desktop runtime and security boundary. | Reopen as a controlled pilot with an explicit use case, threat boundary and acceptance plan. |
| `api-key-model-visibility` | upstream | Has value only with an active API-key authenticated compatible provider. | Reopen when that provider is selected and its reported model allowlist can be tested. |
| `api-key-service-tier` | upstream | UI alone cannot prove the provider honors the requested service tier. | Reopen after a provider request proves `serviceTier` is accepted and effective. |
| `record-and-replay` | upstream | Captures retained desktop evidence and needs privacy/exclusion design. | Reopen as a controlled pilot with recording scope, exclusions, retention and cleanup agreed. |

## Explicitly Off

| Feature | Source | Why off | Reopen trigger |
| --- | --- | --- | --- |
| `directory-only-working-tree-watch` | upstream | Conflicts with the selected `shallow-repository-watches` strategy. | Reopen only if replacing the current strategy, with comparative stall/watch evidence and a migration plan. |

Nested policy: Dock-icon customization remains `off`. Do not enable it while
changing other `ui-tweaks`. Reopen only through an explicit user policy change
plus the resulting build and post-install acceptance delta.

## Unreviewed And Not Selected

These are not rejected features. No durable decision has been recorded, so the
only honest reason they remain disabled is that no approved current need and
acceptance case exists yet.

| Feature | Source | Reopen trigger |
| --- | --- | --- |
| `authenticated-proxy` | upstream | A real authenticated-proxy requirement and secret-safe launcher acceptance. |
| `browser-proxy` | upstream | A concrete browser-proxy requirement, trust boundary, routing model and secret-safe end-to-end acceptance. |
| `codex-micro` | upstream | Adoption of the named hardware plus USB/Bluetooth/hidraw policy validation. |
| `copilot-reasoning-effort` | upstream | A user request for persistent Copilot-auth reasoning defaults and compatibility proof. |
| `frameless-titlebar` | upstream | A compositor-specific window-decoration problem and visual/interaction acceptance. |
| `global-dictation` | upstream | An explicit dictation workflow with portal/X11 permissions, privacy and hotkey acceptance. |
| `linux-performance-workarounds` | upstream | A measured renderer issue whose benchmark identifies the applicable workaround. |
| `nix-store-bundled-marketplace-permissions` | upstream, outside public matrix | A Nix/read-only-store packaging path that reproduces the marketplace staging problem. |
| `omarchy-theme` | upstream | Use of Omarchy plus an explicit request for theme-derived CSS. |
| `persistent-status-panel` | upstream | A user workflow that benefits from persistent `/status` across task switches/restarts. |
| `pet-overlay` | upstream | An explicit avatar-overlay UX request with compositor placement acceptance. |
| `project-group-last-updated-sort` | upstream | A user request to change Last updated ordering for project groups. |
| `project-task-sort` | upstream | A user request to restore Created ordering in the alternate Projects sidebar. |
| `read-aloud` | upstream | A user accessibility/voice-output requirement and backend acceptance. |
| `read-aloud-mcp` | upstream | A user decision to let agents invoke speech, after `read-aloud` backend acceptance. |
| `shared-app-server-socket` | upstream | A demonstrated multi-client socket use case with ownership and isolation proof. |
| `thorium-chrome-plugin` | upstream | Actual Thorium use and bundled Chrome-integration compatibility proof. |

## Portfolio Output

Return one live reconciliation table:

```text
feature -> source -> live enabled? -> policy state -> prerequisite/conflict ->
agent leverage -> acceptance delta -> drift/unclassified result -> reopen trigger
```

Do not call the portfolio synchronized when any live/catalog feature is absent
from the ledger, any `stable-enabled` feature is unexpectedly disabled, or any
conditional/off/unreviewed feature is enabled without a current user decision.
