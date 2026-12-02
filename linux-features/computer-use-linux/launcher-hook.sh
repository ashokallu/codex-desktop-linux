#!/bin/sh
set -eu

: "${CODEX_LINUX_APP_DIR:?CODEX_LINUX_APP_DIR is required}"

bundled_codex="$CODEX_LINUX_APP_DIR/resources/codex"
if [ ! -f "$bundled_codex" ] || [ ! -x "$bundled_codex" ] || [ -L "$bundled_codex" ]; then
    echo "computer-use: bundled Codex executable is unavailable" >&2
    exit 1
fi
bundled_codex_real="$(readlink -f -- "$bundled_codex")"
[ "$bundled_codex_real" = "$bundled_codex" ] || {
    echo "computer-use: bundled Codex executable path is not canonical" >&2
    exit 1
}

printf 'env CODEX_CLI_PATH=%s\n' "$bundled_codex"

computer_use="$CODEX_LINUX_APP_DIR/resources/plugins/openai-bundled/plugins/unified-computer-use/bin/codex-computer-use-linux"
if [ -x "$computer_use" ] && [ ! -L "$computer_use" ]; then
    if ! "$computer_use" sync-gnome-extension >/dev/null; then
        echo "computer-use: GNOME extension sync was quarantined; ChatGPT will still start" >&2
    fi
else
    echo "computer-use: packaged helper unavailable for GNOME extension sync; ChatGPT will still start" >&2
fi
