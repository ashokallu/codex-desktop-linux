# Rosterloom filesystem storage

Archiving a Codex chat keeps it available in the archive and removes it from
the active chat list. The chat archive belongs to the Codex profile. The
Rosterloom app, optional integrations, updater, and build tools each manage
their own files.

- `~/.local/state/codex-desktop/` holds live and retained Rosterloom feature
  state. Wiping it can discard the Desktop task list, provider preferences,
  ACP conversations and resume data, and local handover records. Archiving
  a parent Codex chat leaves those stores in place.

Paths below use the usual Linux defaults. XDG-aware components resolve
configuration, data, state, and cache through `$XDG_CONFIG_HOME`,
`$XDG_DATA_HOME`, `$XDG_STATE_HOME`, and `$XDG_CACHE_HOME`, respectively.
Their usual fallbacks are `~/.config`, `~/.local/share`, `~/.local/state`,
and `~/.cache`. `$XDG_RUNTIME_DIR` is session-scoped, typically
`/run/user/<uid>`. Some features build paths directly from the home directory
or accept a specific override. Features create their directories as needed.

## Installed package and profiles

| Path | What it carries | Removal effect |
| --- | --- | --- |
| `/opt/rosterloom/` | Native-package app, Electron and CLI resources, enabled Linux features under `.codex-linux/`, and the `update-builder/` payload for updater rebuilds. `build-info.json` and `patch-report.json` record build provenance and applied patches. | Package-managed. Removing files here can break launch or updates. |
| `/usr/bin/rosterloom`, `/usr/bin/rosterloom-update-manager`, and system integration files | Launcher and updater entry points, desktop launcher and icons, and package-format-specific service and AppArmor files. | Use package management for removal. |
| `$CODEX_HOME` (normally `~/.codex/`) | Codex configuration, account state, local session and archive files, thread databases, plugins, and other profile data. `sessions/` and `archived_sessions/` are separate directories within the profile. | Deleting profile files can erase local chat history, including archived transcripts, or remove sign-in and configuration. |
| Electron user data (normally `~/.config/Codex/`) | Desktop preferences, window and web-session data, and Chromium storage and caches. The default Rosterloom and the official app share the upstream profile. | Removing the whole profile can reset the Desktop and remove local session data. |
| `~/.codex-community/` and `~/.config/Codex-Community/` | Separate Codex and Electron profiles when `community-profile-isolation` is enabled. The feature pins both paths for Rosterloom. | Same consequences as deleting the corresponding shared profile, limited to Community. |

See the [launcher](../launcher/start.sh.template), the
[profile isolation feature](../linux-features/community-profile-isolation/README.md),
and the [Codex diagnostics guide](codex-diagnostics-and-context.md). The
[first-install guide](local-data-and-first-install.md) describes what a new
user needs.

## Rosterloom configuration, data, state, and caches

| Default path | What it carries | Removal effect |
| --- | --- | --- |
| `rosterloom/` under the XDG configuration, state, and cache roots | The packaged launcher's app-specific configuration, state, and cache. | Removing these folders can reset launcher options or discard diagnostics. |
| `~/.config/codex-desktop/` | Per-user Rosterloom configuration. Enabled features can keep agent and route settings or pause policy here. Some settings also have project-local overrides. | Behavior can reset or a configured route can become unavailable. |
| `~/.local/share/codex-desktop/` | Feature and adapter data. `acp-agents/` can contain adapter runtimes and provider-specific data. `acp-auth/` and some agent-specific directories carry authentication material. | Removing an active runtime can break an agent. Removing authentication material can require a new sign-in. |
| `~/.local/state/codex-desktop/` | Launcher and feature state. This can include ACP child state, live task lists, assignment records, provider preferences, diagnostics, and runtime handover records. | A whole-directory wipe loses durable feature data and can interfere with active work or recovery. |
| `~/.cache/codex-desktop/` | Launcher or feature caches and runtime scratch. The bundled ACP project-tools archive is unpacked under `acp-project-tools/<bundle-digest>/` using a home-relative default. | The installed bundle can regenerate its extraction. An active process can still be using the cache. |
| `~/.cache/codex-runtimes/` | Tool-managed runtime bundles, such as the provisioned `codex-primary-runtime` used by Desktop tools. This root is separate from the package payload and the chat profile. | Removing a selected runtime can disable tools until it is provisioned again. Incomplete or completed installer scratch needs its own ownership check. |
| `$XDG_RUNTIME_DIR` and per-feature temporary directories | Short-lived sockets, lock endpoints and process coordination. Features may use private temporary or state paths when their own fallback applies. | Removing live endpoints can disrupt the running app or tool session. |

Sources include the [launcher](../launcher/start.sh.template),
[ACP feature guide](../linux-features/acp-task-ui/README.md), and
[bundled project tools](../scripts/acp/project-tools-bundle.mjs).

### Durable ACP and task state

The ACP child root defaults to
`$XDG_STATE_HOME/codex-desktop/acp-child-tasks/` (or
`~/.local/state/codex-desktop/acp-child-tasks/`). The
`CODEX_LINUX_ACP_CHILD_TASK_ROOT` environment variable can override it.

| Area within the child root | What it carries |
| --- | --- |
| `children/` and `history/` | Child records, session and workspace bindings, delivery state, and the durable ACP conversation journal. A child conversation can be relevant to a parent chat without being part of its archived Codex transcript. |
| `message-index/`, `evidence-index/`, related indexes and `artifacts/` | Message lookup, retained evidence and captured outputs. Preserve them with the journal when retaining ACP history. |
| `session-homes/` and `worktrees/` | Per-child runtime homes and isolated working copies. These can be needed to resume a session and can hold independent changes. |
| Send-intent, follow-up, and recovery records | Delivery, queued follow-ups, and ownership evidence that the host uses to reconcile interrupted work. |
| `legacy-archive/` | Migration data retained by the current child store. The name alone gives no evidence that the directory has stopped serving a purpose. |

The live task list has its own `codex-desktop/live-task-list/` state and
sibling identity directory. It stores task rows and their history separately
from both the Codex chat archive and ACP journals. Optional assignment and
provider-state directories can be present alongside it.

See [ACP path resolution](../linux-features/acp-task-ui/host-runtime.mjs),
[the child store](../linux-features/acp-task-ui/child-task-store-v2.mjs),
[ACP session debugging](acp-session-debugging.md), and the
[Live Task List feature](../linux-features/live-task-list/README.md).
Older installations can leave `acp-admissions/` campaign artifacts behind.
Those require version and reference checks before cleanup.

### Other feature storage

- Bundled plugin caches are scoped to `$CODEX_HOME/plugins/cache/`. An
  enabled Browser integration can also keep browser profiles or use private
  session scratch. Browser profiles can carry cookies and saved settings.
- The [Computer Use feature](../linux-features/computer-use-linux/README.md)
  can stage Community runtime scripts under
  `$CODEX_HOME/.community-cua-runtimes/<bundle-digest>/` and use per-session
  runtime files.
- [AppShots](../linux-features/appshots/README.md) uses temporary capture
  files. Its lifecycle diagnostics can record a bounded metadata ring under
  `appshots/` in the Community state directory.

## Builds, updater, and recovery

| Default path | What it carries | Removal effect |
| --- | --- | --- |
| `<checkout>/target/`, `codex-app/`, `dist/`, candidate or backup trees, and per-worktree output | Development builds, staged application copies, package artifacts and local promotion or rollback material. | Output can often be regenerated. Preserve the current installer and any live or recovery-referenced paths before removing worktrees or artifacts. |
| `~/.config/rosterloom-update-manager/config.toml` | Optional updater settings and path overrides. | Updater defaults can take effect if custom settings are removed. |
| `~/.local/state/rosterloom-update-manager/` | Updater metadata, logs, transaction state, and paths to candidate and rollback artifacts. The updater falls back to the local data directory when a state root is unavailable. | Removing it can discard rollback pointers or make an interrupted transaction harder to recover. |
| `~/.cache/rosterloom-update-manager/` | Default updater workspace and package cache, including any artifacts referenced by updater state. | Unreferenced scratch may be disposable. State-referenced candidates and rollback packages need separate checks. |

See the [build runner](../scripts/build-runner.py),
[updater path resolution](../updater/src/config.rs), and
[updater cache retention](../updater/src/cache_cleanup.rs). The package
database and installed build metadata establish the installed version. The
updater's state records its own transaction and artifact history, which can
retain older version fields after a manual install.

Before cleanup, check the exact target's owner, live process and mount
references, and build, updater, or worktree references. Follow the
[disk-reclamation runbook](disk-reclamation.md) for those checks and preserve
recovery material you intend to rely on.
