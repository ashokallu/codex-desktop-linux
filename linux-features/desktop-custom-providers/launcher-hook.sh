#!/usr/bin/env bash
set -Eeuo pipefail

: "${CODEX_LINUX_APP_DIR:?CODEX_LINUX_APP_DIR is required}"
wrapper="$CODEX_LINUX_APP_DIR/.codex-linux/features/desktop-custom-providers/codex-desktop-provider.sh"
# Computer Use runs first and pins Electron to this exact bundled executable.
# Our wrapper preserves that executable and adds only Desktop-local settings.
bundled_cli="$CODEX_LINUX_APP_DIR/resources/codex"
if [[ -n "${CODEX_CLI_PATH:-}" && "$CODEX_CLI_PATH" != "$wrapper" && "$CODEX_CLI_PATH" != "$bundled_cli" ]]; then
  printf 'Desktop custom providers refuses a conflicting CODEX_CLI_PATH\n' >&2
  exit 64
fi
if [[ ! -x "$wrapper" ]]; then
  printf 'Desktop custom providers wrapper is missing or not executable\n' >&2
  exit 69
fi
printf 'env CODEX_CLI_PATH=%s\n' "$wrapper"
