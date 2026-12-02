#!/usr/bin/env bash
set -Eeuo pipefail

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
    printf 'Usage: %s <rosterloom.deb> [generated-app-dir]\n' "$0" >&2
    exit 2
fi

artifact="$(realpath "$1")"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
generated_app="${2:-}"
[ -f "$artifact" ] || { printf 'Package not found: %s\n' "$artifact" >&2; exit 2; }
[ "$(dpkg-deb -f "$artifact" Package)" = "rosterloom" ] ||
    { printf 'Not a rosterloom package\n' >&2; exit 1; }

workspace="$(mktemp -d "${TMPDIR:-/tmp}/codex-desktop-package-verify.XXXXXX")"
cleanup() {
    find "$workspace" -mindepth 1 -delete
    rmdir "$workspace"
}
trap cleanup EXIT

dpkg-deb -x "$artifact" "$workspace/root"
app="$workspace/root/opt/rosterloom"
build_info="$app/.codex-linux/build-info.json"
patch_report="$app/.codex-linux/patch-report.json"
jq -e '.appIdentity.id == "rosterloom" and .source.dirty == false and (.linuxFeatures.enabled | type == "array")' "$build_info" >/dev/null
jq -e '.patches | type == "array"' "$patch_report" >/dev/null

sha256() { sha256sum -- "$1" | awk '{print $1}'; }
present() { [ -e "$1" ] || [ -L "$1" ]; }
archive_failure() { printf '%s\n' "$*" >&2; exit 1; }

generated_match='null'
if [ -n "$generated_app" ]; then
    generated_app="$(realpath "$generated_app")"
    generated_match='true'
fi

for key in AppAsar WebviewAsar; do
    archive=app.asar
    [ "$key" != WebviewAsar ] || archive=webview.asar
    packaged="$app/resources/$archive"
    generated="${generated_app:+$generated_app/resources/$archive}"
    if [ "$key" = WebviewAsar ] &&
        ! jq -e 'has("upstreamWebviewAsar") or has("outputWebviewAsar")' "$patch_report" >/dev/null &&
        ! present "$packaged" && ! present "$packaged.unpacked" &&
        { [ -z "$generated" ] || { ! present "$generated" && ! present "$generated.unpacked"; }; }; then
        continue
    fi
    [ -f "$packaged" ] && [ ! -L "$packaged" ] ||
        archive_failure "Packaged $archive missing or not a regular file"
    actual="$(sha256 "$packaged")"
    jq -e --arg key "$key" --arg sha "$actual" '
        (.["upstream" + $key].sha256 | strings | test("^[a-f0-9]{64}$")) and
        .["output" + $key].sha256 == $sha
    ' "$patch_report" >/dev/null || archive_failure "Packaged $archive differs from the patch report"
    node "$script_dir/../../../../scripts/lib/verify-managed-asar.js" unpacked "$packaged"
    if [ "$key" = AppAsar ]; then asar_sha="$actual"; fi
    if [ -n "$generated" ]; then
        [ -f "$generated" ] && [ ! -L "$generated" ] && cmp -s "$packaged" "$generated" ||
            archive_failure "Packaged $archive differs from the generated app"
        if present "$packaged.unpacked" || present "$generated.unpacked"; then
            [ -d "$packaged.unpacked" ] && [ ! -L "$packaged.unpacked" ] &&
                [ -d "$generated.unpacked" ] && [ ! -L "$generated.unpacked" ] &&
                diff -qr --no-dereference "$packaged.unpacked" "$generated.unpacked" >/dev/null ||
                archive_failure "Packaged $archive.unpacked differs from the generated app"
        fi
    fi
done

patch_summary="$(jq -c '
  .patches
  | group_by(.status)
  | map({key: .[0].status, value: length})
  | from_entries
' "$patch_report")"

jq -n --arg artifact "$artifact" --arg package "$(dpkg-deb -f "$artifact" Package)" --arg version "$(dpkg-deb -f "$artifact" Version)" --arg architecture "$(dpkg-deb -f "$artifact" Architecture)" --argjson size_bytes "$(stat -c %s "$artifact")" --arg sha256 "$(sha256 "$artifact")" --arg asar_sha256 "$asar_sha" --argjson build_info "$(jq -c . "$build_info")" --argjson patch_summary "$patch_summary" --argjson generated_asar_matches "$generated_match" --argjson sound_asset "$([ -f "$app/resources/codex-notification.wav" ] && echo true || echo false)" '{
      schema_version:1,
      artifact:$artifact,
      package:$package,
      version:$version,
      architecture:$architecture,
      size_bytes:$size_bytes,
      sha256:$sha256,
      app_asar_sha256:$asar_sha256,
      generated_asar_matches:$generated_asar_matches,
      build_info:$build_info,
      patch_summary:$patch_summary,
      notification_sound_present:$sound_asset
    }'
