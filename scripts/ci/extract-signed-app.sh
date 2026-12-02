#!/usr/bin/env bash
set -Eeuo pipefail

# The caller resolves and verifies the signed package before invoking this script.
package="$1"
signed_app="$2"
extracted="$3"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
error() { printf '%s\n' "$*" >&2; exit 1; }
source "$SCRIPT_DIR/scripts/lib/asar-patch.sh"

mkdir -p "$signed_app"
dpkg-deb --fsys-tarfile "$package" | tar -xf - -C "$signed_app" --strip-components=4 \
    ./usr/lib/chatgpt/ChatGPT \
    --wildcards --no-wildcards-match-slash './usr/lib/chatgpt/resources/*.asar*'
test -x "$signed_app/ChatGPT"
test -s "$signed_app/resources/app.asar"
test -d "$signed_app/resources/app.asar.unpacked"

asar_cli="$(resolve_asar_command)"
extract_app_archives "$asar_cli" "$signed_app/resources" "$extracted" "$extracted.renderer"
[ ! -d "$extracted.renderer" ] || rmdir "$extracted.renderer"
