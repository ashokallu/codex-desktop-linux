# ACP host checklist for Ubuntu 24.04

Use this checklist for Rosterloom's optional ACP agents on Ubuntu 24.04.
Adapter installation, sign-in and a live session are separate checks. See the
[preview support statement](../../README.md) for platform coverage.

## System prerequisites

- Install the desktop `.deb` using the normal installation instructions.
- For confined routes, install the Ubuntu system packages `bubblewrap`,
  `socat`, `sqlite3`, `zstd`, `python3`, and `git` as needed:

  ```bash
  sudo apt install bubblewrap socat sqlite3 zstd python3 git
  ```

  Bubblewrap must be usable with the machine's user-namespace and AppArmor
  configuration. The Desktop uses an installed system executable; it does not
  require holding these packages at a specific version. An existing package
  hold is managed by the machine owner.
- `zstd` is required by the DeepSeek Harness route, which reads the harness's
  own compressed session transcript to report token usage. Without it that
  route reports no usage rather than failing the session.
- Use a graphical desktop session with a usable `XDG_RUNTIME_DIR`. The exact
  location and sign-in requirements of each agent belong to its vendor.

## Install and enable agents

Install the vendor CLI and its ACP adapter if distributed separately. Put both
on the desktop session’s PATH. The [ACP feature guide](../../linux-features/acp-task-ui/README.md)
explains agent selection and access. In Rosterloom, enable ACP, select the
agent and choose an access mode. Use the provider’s own sign-in flow.
For optional Antigravity setup from source, see [Contributing](../../CONTRIBUTING.md#antigravity-from-a-source-checkout).

From a project with `.codex-council/`, detect installed agents:

```bash
/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp \
  council-agents --project-root "$PWD"
```

The tracked project configuration starts with agents disabled. Detection
marks installed agents enabled and missing agents disabled; existing paused
entries stay paused. The owner can edit these choices per project. Refresh the
agent list after changes. Detection does not authenticate or make model calls.
Refresh the catalog from the agent panel when model choices change. Keep
credentials out of project files, logs, screenshots and task messages.

## Diagnose and verify

The following command checks local prerequisites and, unless `--no-router` is
used, the host inventory. It does not send an inference prompt or start a login:

```bash
/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp doctor
```

The `stage-adapters --only tools` command prepares Desktop's own project-tool
dependencies. It does not install or pin the user's ACP agent runtimes.

Source tests, package inspection, and an installed-app session are different
checks. After installation, exercise the desired agent's model refresh, session
start, follow-up, cancellation, and resume as applicable. Do not infer a live
provider result from a provider-free test or from an executable being present.
