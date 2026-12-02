# Local data and first install

These paths describe the default Linux home-directory layout. They are per-user
data created by the application or its integrations. Some components
honor XDG directory variables. Some ACP paths use `$HOME` directly.

See the [filesystem storage guide](filesystem-storage.md) for profile,
archiving, feature state, and build and updater storage details.

| Path | Purpose | Removal or fresh-install behavior |
| --- | --- | --- |
| `~/.local/share/codex-desktop/` | Feature data, including some agent-specific files and credentials, and custom-provider compatibility data. Old project-tool and private CLI copies can also remain from earlier versions. | Not all of it is a cache. Deleting it can remove credentials or break configured features. Individual old copies need to be checked before removal. |
| `~/.local/state/codex-desktop/` | Community state, including ACP child records and conversations, session homes, isolated workspaces and other feature state. A developer's diagnostic or recovery artifacts can also be stored here. | Created as needed. Deleting state can permanently remove session history or prevent resuming an agent; it can also discard feature-specific data. |

The bundled ACP project tools use a separate private cache under
`~/.cache/codex-desktop/acp-project-tools/`. It is generated automatically
from the package and can be recreated; do not remove it during an active
session.

Package removal preserves user data. The default app also shares the upstream
Codex profile unless `community-profile-isolation` is enabled. See the
[uninstall instructions](../README.md#uninstall) before removing profiles,
credentials or state.

## What a new user needs

The `.deb` installs the Desktop application and its enabled integration code
under `/opt/rosterloom`; it declares its system package dependencies. ACP is optional. To use an agent, install its supported CLI and any separately
distributed adapter, make them available to the desktop session, and follow
the provider's sign-in instructions. See [Supported ACP agents](../README.md#supported-acp-agents).

Packages built with the bundled project-tools change include the pinned
dependencies and static client. ACP extracts and validates them automatically
on first use, without npm, a compiler or a network download on the user's
machine. Earlier packages required a separate staging command and could fail
on a fresh account when the old private bundle was missing.
