# Uninstall Rosterloom on Ubuntu

Use [package removal](#remove-the-package) to keep your settings and data for
a later reinstall. For a clean uninstall, also
[remove Rosterloom's local data](#remove-rosterlooms-local-data).

## Remove the package

1. Quit Rosterloom from its menu or tray and let any builds and ACP sessions
   finish. If you enabled the updater, let an active install or rollback
   finish, then stop its user service from the account that enabled it.

   ```bash
   systemctl --user disable --now rosterloom-update-manager.service
   ```

2. Choose one APT command.

   | Command | Effect |
   | --- | --- |
   | `sudo apt remove rosterloom` | Removes the app and installed integrations while keeping package configuration and your home-directory data. |
   | `sudo apt purge rosterloom` | Also removes package-managed configuration. Your home-directory data stays in place until you remove it separately. |

   The separate OpenAI `chatgpt` package and independently installed ACP
   agents have their own removal procedures.

## Remove Rosterloom's local data

**Back up the data you need first.** The updater folders can contain the
previous installer and rollback records. Integration folders can hold task
lists, ACP sessions, authentication, history, and isolated working copies
with uncommitted changes. Check the backups before proceeding.

### Rosterloom launcher and updater

Run this in Bash as the user who ran Rosterloom, using the same absolute XDG
directories as that installation. It lists existing Rosterloom-named folders,
including the updater's data-directory fallback.

```bash
config_root="${XDG_CONFIG_HOME:-$HOME/.config}"
data_root="${XDG_DATA_HOME:-$HOME/.local/share}"
state_root="${XDG_STATE_HOME:-$HOME/.local/state}"
cache_root="${XDG_CACHE_HOME:-$HOME/.cache}"

rosterloom_paths=()
for root in "$config_root" "$data_root" "$state_root" "$cache_root"; do
  for name in rosterloom rosterloom-update-manager; do
    path="$root/$name"
    if [[ -e "$path" || -L "$path" ]]; then
      rosterloom_paths+=("$path")
      printf '%s\n' "$path"
    fi
  done
done
```

Confirm every printed path belongs to the installation you are removing.
To delete those paths, run this in the same terminal and read the
confirmation prompt. Repeat per user if more than one account ran Rosterloom.

```bash
if (( ${#rosterloom_paths[@]} )); then
  rm -rI -- "${rosterloom_paths[@]}"
fi
```

If you created a user service override, review it separately under
`$config_root/systemd/user/rosterloom-update-manager.service.d/`. Run
`systemctl --user daemon-reload` after removing your override. Login-session
sockets under `$XDG_RUNTIME_DIR` are normally cleared when the session ends.

### Shared profiles and optional integration data

Rosterloom can use the same directories as ChatGPT, Codex CLI, and ChatGPT
Community. **Keep shared directories if you still use any of those apps.**
For each location below, remove only the directories or files you verified
belong exclusively to the installation you are removing.

| Location | Check before deleting |
| --- | --- |
| `$CODEX_HOME` (usually `~/.codex`) and the Electron profile (usually `~/.config/Codex`) | These are the default shared profiles. Removing them can erase local chats, archives, settings, plugins, and sign-in state for other Codex and ChatGPT apps. |
| `~/.codex-community` and `~/.config/Codex-Community` | The optional profile-isolation feature uses these paths. Remove them only if dedicated to the uninstalled copy. ChatGPT Community can use the same isolated profile names. |
| `codex-desktop/` under the XDG config, data, state, and cache roots | Several integrations keep their original directory name. These paths can contain Desktop tasks, ACP sessions and worktrees, agent credentials, and other feature state. Another ChatGPT Community installation can also use them. |
| Custom paths set through environment variables or updater configuration | Check overrides before removing the default folders. For example, `CODEX_LINUX_ACP_CHILD_TASK_ROOT` can move ACP session data and worktrees outside the usual state folder. |

For an individually verified path, use the exact path in place of the
example below and read the confirmation prompt.

```bash
rm -rI -- "/absolute/path/you-verified"
```

Keep projects and their `.codex-council` folders, external ACP tool profiles,
and files you exported or saved outside the app unless you separately intend
to remove them. [Full storage map](filesystem-storage.md)

## Remove files from a source build

A checkout-only build has no installed Debian package to purge. Quit the app
and check for active builds before removing or archiving the checkout.
Keep uncommitted work, installers you want to retain, and any worktrees
with changes you still need.

The Ubuntu guide uses `codex-app/`, `dist/`, `dist-next/`, and `target/`
in the checkout, plus `${XDG_CACHE_HOME:-$HOME/.cache}/rosterloom-build/tmp`
for temporary files. A custom build may use other output locations. If you
keep the checkout, review and remove only its generated outputs. Remove any
desktop shortcut you created that points to the removed checkout.
[Build output and recovery files](filesystem-storage.md#builds-updater-and-recovery)
