# Update manager

`rosterloom-update-manager` is an optional Rust component in native packages. It
updates the custom distribution without transferring ownership to the official
`chatgpt` package.

It updates the `rosterloom` package shown as **Rosterloom**. It does
not install, remove, or update OpenAI's separate `chatgpt` package.

The Debian package installs `/usr/bin/rosterloom-update-manager` and the
`rosterloom-update-manager.service` user unit. The updater uses the
`rosterloom-update-manager` subdirectory of each XDG configuration, state
and cache root. Its rebuild sources live in `/opt/rosterloom/update-builder`.
An update or rollback must identify its Debian input package as `rosterloom`.

The service stays off on a fresh install. To opt in for your account, run
`systemctl --user enable --now rosterloom-update-manager.service`. Package
upgrades respect each user's existing service enablement.

## Which updates the service handles

The service rebuilds your installed Rosterloom revision with a newer signed
OpenAI ChatGPT desktop runtime. For Rosterloom features and fixes, follow
the [tagged source upgrade steps](build-ubuntu-24.04.md#upgrade-rosterloom).

Signature checks establish where the upstream package came from. The build
rejects known incompatibilities, including enabled feature patch drift. A
successful build can still have launch or feature regressions. Keep the last
working package available and verify the features you use after an update.

## Release discovery

The service verifies OpenAI's signed stable `InRelease`, the digest of the
architecture-specific `Packages` file, and the selected package SHA-256. An
unchanged version/architecture/SHA tuple is a no-op. Downloads are cached as:

```text
<version>-<architecture>-<sha256>.deb
```

Signature, index, package hash, metadata, or payload failures never replace the
working app.

## Rebuild

The packaged update-builder extracts the official payload, applies required
core patches and locally enabled features, and generates a deb, RPM, or pacman
candidate. Its application tree and package outputs live in
`<workspace_root>/workspaces/<version>/codex-app` and `dist/`, separate from the
installed `/opt/rosterloom` tree. It contains its own minimal Node/ASAR build
tools but does not install them in the application runtime. The workspace build
uses `CODEX_INSTALL_TRANSACTION_ACTIVE=1` to stage its app directly rather than
promoting it over the managed installation.
Unattended and interactive rebuilds both verify signed stable metadata without
prompting, including for local package input. There is no option to skip this
verification.

When the release profile's composed CLI is enabled, a rebuild stages the
prebuilt copy from the update-builder and keeps the new package's signed CLI as
`codex.upstream`. The rebuild stops if the new package bundles a CLI version
that the composed source does not support.
The installer receives the same effective `repository_url` used for discovery
and download, overriding any unrelated inherited repository environment value.

Enabled feature drift rejects the candidate. Disabled features are neither
loaded nor probed. Native helper binaries belong to the project release package
and are not rebuilt for each upstream refresh. The minimal update-builder
copies those already staged release executables into the candidate workspace;
it contains no Cargo workspace.

## Promotion and rollback

Building may proceed while the managed app is running. Installation waits for
its process exit, then uses `pkexec` to authorize the distribution's native
package manager. The immediately previous managed package remains the rollback
target. Native installation and manual generated-tree promotion use different
transactions:

| Workflow | Candidate location | Replacement and recovery |
|---|---|---|
| Native updater | Configured workspace, with a rebuilt app and native package | Durable package transaction, authorized package-manager install, ownership-aware reconciliation |
| Direct `install.sh` / `make rebuild-install` generated tree | Sibling of the target app directory | Atomic directory exchange of an existing tree, with a separate promotion journal and previous-tree backup |

Before releasing the privileged command, the updater persists the package
identity and exact command-process owner behind a launch gate. After an
interruption it checks that owner, then verifies package-manager state and
installation effects before recording success. A nonzero package-manager exit
may follow partial file changes; it does not promise an unchanged installation
tree. An uncertain outcome retains the durable transaction for reconciliation;
unclassifiable ownership eventually requires the manual recovery described
below. Do not delete the journal to force another installation.

Automated user-local operations cannot override the running-app guard or
silently accept unverified input. A failed privileged installation remains
failed until an explicit retry or a newer candidate. If `pkexec` authentication
is cancelled before package mutation, the candidate instead remains ready; the
updater suppresses repeat prompts until an explicit retry or another app-exit
cycle.

Legacy schema-v1 candidate state is treated as an incompatible pending candidate
and reset; the installed package and recorded rollback artifact are preserved.
An active package transaction from schema 2, or any persisted transaction whose
owner lacks a reboot-safe identity, is marked failed without auto-reconciliation
and sets a manual-recovery barrier. Automatic checks remain paused until the
user confirms that no package manager is still running and explicitly retries
the interrupted operation with `install-ready` or `rollback`; the candidate and
rollback facts remain available. If owner classification stays unavailable
through the recovery grace period, the same manual state is entered rather than
assuming that the package manager exited.

## Commands

```bash
rosterloom-update-manager status
rosterloom-update-manager status --json
rosterloom-update-manager diagnose
rosterloom-update-manager diagnose --json
rosterloom-update-manager check-now
rosterloom-update-manager install-ready
rosterloom-update-manager rollback
```

- `status` shows the persisted candidate, installed, and rollback state.
- `diagnose` adds runtime paths, configuration, process-liveness, and package
  readiness details suitable for bug reports.
- `check-now` performs a signed release check immediately. When a newer release
  is available, it drives the normal download/build state machine.
- `install-ready` retries installation of an already prepared candidate after
  the application is closed or a package-manager problem is fixed.
- `rollback` installs the immediately previous retained managed package and
  blocks the rejected candidate tuple from immediate reinstallation.

After installing a package that includes the updater, manage the service for
your account with:

```bash
# Turn on background updates.
systemctl --user enable --now rosterloom-update-manager.service

# Inspect the service and its logs.
systemctl --user status rosterloom-update-manager.service --no-pager
journalctl --user -u rosterloom-update-manager.service

# Turn off background updates.
systemctl --user disable --now rosterloom-update-manager.service
```

To trigger one foreground daemon pass while debugging, stop the service and
run `rosterloom-update-manager daemon` from a terminal. Do not run two daemon
instances against the same state directory.

Update interaction is exposed through the service, CLI, desktop actions, and
notification actions. The upstream ASAR is not patched to add an update button.

## State and logs

The manager follows XDG locations:

```text
${XDG_CONFIG_HOME:-~/.config}/rosterloom-update-manager
${XDG_STATE_HOME:-~/.local/state}/rosterloom-update-manager
${XDG_CACHE_HOME:-~/.cache}/rosterloom-update-manager
```

Use `status --json` and `diagnose --json` instead of editing persisted JSON.
Official downloads are content-addressed; persisted candidate metadata binds
each rebuilt package to its signed upstream digest. Conservative cache cleanup
retains the installed source, current candidate, and immediately previous
rollback artifact. Downloads are pruned under the XDG cache's `packages/` independently
of build workspaces. Both building and workspace cleanup use the effective
`workspace_root` from `config.toml`, which defaults to that XDG cache directory;
workspace directories are its `workspaces/<version>` children.

Cleanup examines only direct child directories of that selected `workspaces/`
root. It removes a workspace once no persisted path (active workspace, rebuilt
package, rollback package, or an in-flight install transaction) points into it,
using both lexical paths and canonical paths where available. Symlink roots and
symlink entries are not followed. Changing `workspace_root` neither moves the
download cache nor scans or migrates previously configured workspace roots.

The authoritative service log is the user journal:

```bash
journalctl --user -u rosterloom-update-manager.service -n 200 --no-pager
journalctl --user -u rosterloom-update-manager.service -f
```

## Manual-update packages

To build `rosterloom` without the service and update-builder:

```bash
PACKAGE_WITH_UPDATER=0 make package
make install
```

Update that installation from a trusted checkout with:

```bash
PACKAGE_WITH_UPDATER=0 make update-native
```

AppImage and direct `codex-app/` builds require manual updates. Gentoo and
Nix/NixOS are unsupported.

## Recovery

`WaitingForAppExit` waits for the configured managed executable. The updater
scans `/proc/<pid>/exe` and compares its link target exactly with
`app_executable_path` in its `config.toml`, defaulting to
`/opt/rosterloom/ChatGPT`. Changing that setting changes which executable is
monitored. Process names and profile directories do not participate, so the
guard does not automatically cover official, portable, or separately installed
copies at other paths.

Close the matching managed app. `status --json` shows persisted waiting state;
`diagnose --json` includes `appExecutable` and `appRunning` from the same live
path check. If installation failed, fix the reported package-manager or polkit
problem and run `install-ready`.

Separately, official **ChatGPT** and **Rosterloom** share the upstream
`Codex` profile by default and must not run concurrently. The optional
[`community-profile-isolation`](../linux-features/community-profile-isolation/README.md)
feature provides separate Rosterloom state and packaged CLI resolution. This
profile constraint and its explicit isolation option do not change the
updater's executable-path matching rule.

Use `rollback` only after confirming the retained artifact is the version you
want. `make clean-state` deletes updater state and cache, including the managed
rollback path; it is not a normal troubleshooting step.

## Validation scenarios

Tests cover new and unchanged releases, interrupted downloads, all trust
failures, build-while-running, promotion-after-exit, rollback, cleanup, and old
state migration. Run:

```bash
cargo test -p codex-update-manager
cargo clippy -p codex-update-manager --all-targets -- -D warnings
```
