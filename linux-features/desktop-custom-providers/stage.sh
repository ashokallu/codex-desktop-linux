#!/usr/bin/env bash
set -Eeuo pipefail

# Share the ACP credential parser without requiring ACP to be enabled.
source_file="$SCRIPT_DIR/scripts/acp/muse-credential.mjs"
target_dir="$INSTALL_DIR/.codex-linux/features/desktop-custom-providers"
[[ -f "$source_file" && ! -L "$source_file" ]] || {
  printf 'Desktop providers require the canonical Muse credential loader\n' >&2
  exit 1
}
install -D -m 0644 "$source_file" "$target_dir/muse-credential.mjs"
