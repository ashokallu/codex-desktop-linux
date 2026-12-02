#!/usr/bin/env bash
set -Eeuo pipefail

skill_root="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)"
repo="${CODEX_DESKTOP_CUSTOM_REPO:-$(CDPATH= cd -- "$skill_root/../../.." && pwd -P)}"
app_dir="${CODEX_DESKTOP_APP_DIR:-/opt/rosterloom}"
build_info="$app_dir/.codex-linux/build-info.json"
patch_report="$app_dir/.codex-linux/patch-report.json"
feature_config="$repo/linux-features/features.json"

json_file_or_null() {
    local file="$1"
    if [ -f "$file" ] && jq -e . "$file" >/dev/null 2>&1; then
        jq -c . "$file"
    else
        printf 'null'
    fi
}

safe_feature_config_or_null() {
    local file="$1"
    if [ -f "$file" ] && jq -e . "$file" >/dev/null 2>&1; then
        jq -c '
          def redact_sensitive:
            if type == "object" then
              with_entries(
                if (.key | test("(?i)(api[-_]?key|password|secret|token|credential|authorization)")) and
                   (.value | type) != "object"
                then .value = "<redacted>"
                else .value |= redact_sensitive
                end
              )
            elif type == "array" then map(redact_sensitive)
            else .
            end;
          {enabled:(.enabled // []), settings:((.settings // {}) | redact_sensitive)}
        ' "$file"
    else
        printf 'null'
    fi
}

os_release_json() {
    if [ -r /etc/os-release ]; then
        (
            set +u
            # shellcheck source=/etc/os-release
            . /etc/os-release
            jq -cn --arg id "${ID:-}" --arg version_id "${VERSION_ID:-}" --arg pretty_name "${PRETTY_NAME:-}" '{
              id:(if $id | length > 0 then $id else null end),
              version_id:(if $version_id | length > 0 then $version_id else null end),
              pretty_name:(if $pretty_name | length > 0 then $pretty_name else null end)
            }'
        )
    else
        printf 'null'
    fi
}

plugin_version_or_null() {
    local file="$1"
    if [ -f "$file" ] && jq -e '.version | type == "string" and length > 0' "$file" >/dev/null 2>&1; then
        jq -c '.version' "$file"
    else
        printf 'null'
    fi
}

sha_or_null() {
    local file="$1"
    local hash
    if [ -f "$file" ]; then
        hash="$(sha256sum "$file" | cut -d' ' -f1)"
        jq -cn --arg value "$hash" '$value'
    else
        printf 'null'
    fi
}

exact_executable_pids() {
    local expected="$1"
    local fd resolved pid
    for fd in /proc/[0-9]*/exe; do
        [ -e "$fd" ] || continue
        resolved="$(readlink -f "$fd" 2>/dev/null || true)"
        [ "$resolved" = "$expected" ] || continue
        pid="${fd#/proc/}"
        pid="${pid%/exe}"
        printf '%s\n' "$pid"
    done | sort -n | jq -Rsc 'split("\n") | map(select(length > 0) | tonumber)'
}

repo_json='null'
if [ -d "$repo" ] &&
    [ "$(git -C "$repo" rev-parse --is-inside-work-tree 2>/dev/null || true)" = "true" ]; then
    branch="$(git -C "$repo" branch --show-current 2>/dev/null || true)"
    head="$(git -C "$repo" rev-parse --verify HEAD 2>/dev/null || true)"
    origin_main="$(git -C "$repo" rev-parse --verify refs/remotes/origin/main 2>/dev/null || true)"
    dirty_count="$(git -C "$repo" status --porcelain=v1 2>/dev/null | wc -l | tr -d ' ')"
    relation='null'
    if [ -n "$head" ] && [ -n "$origin_main" ]; then
        relation="$(git -C "$repo" rev-list --left-right --count origin/main...HEAD 2>/dev/null |
            awk '{printf "{\"behind\":%d,\"ahead\":%d}", $1, $2}')"
    fi
    repo_json="$(jq -cn --arg path "$repo" --arg branch "$branch" --arg head "$head" --arg origin_main "$origin_main" --argjson dirty_count "$dirty_count" --argjson relation "$relation" '{exists:true,path:$path,branch:$branch,
          head:(if ($head | length) > 0 then $head else null end),
          origin_main:(if ($origin_main | length) > 0 then $origin_main else null end),
          unborn:(($head | length) == 0),
          clean:($dirty_count == 0),dirty_entry_count:$dirty_count,
          ahead_behind:$relation,
          remote_freshness:(if ($origin_main | length) > 0 then "local-ref-only" else "unavailable" end)}')"
fi

package_json='null'
if dpkg-query -W -f='${Status}' rosterloom 2>/dev/null | grep -Fqx 'install ok installed'; then
    package_json="$(jq -cn --arg package "rosterloom" --arg version "$(dpkg-query -W -f='${Version}' rosterloom)" --arg architecture "$(dpkg-query -W -f='${Architecture}' rosterloom)" '{package:$package,version:$version,architecture:$architecture,status:"install ok installed"}')"
fi

host_surface="$(jq -cn --arg kernel "$(uname -s)" --arg kernel_release "$(uname -r)" --arg architecture "$(uname -m)" --arg session_type "${XDG_SESSION_TYPE:-}" --arg current_desktop "${XDG_CURRENT_DESKTOP:-${DESKTOP_SESSION:-}}" --argjson wayland_display_present "$([ -n "${WAYLAND_DISPLAY:-}" ] && echo true || echo false)" --argjson x11_display_present "$([ -n "${DISPLAY:-}" ] && echo true || echo false)" --argjson distro "$(os_release_json)" '{
  evidence_scope:"current-agent-process-and-os-release",
  kernel:{system:$kernel,release:$kernel_release,architecture:$architecture},
  distro:$distro,
  desktop:{
    session_type:(if $session_type | length > 0 then $session_type else null end),
    current_desktop:(if $current_desktop | length > 0 then $current_desktop else null end),
    wayland_display_present:$wayland_display_present,
    x11_display_present:$x11_display_present
  }
}')"

patch_summary='null'
if [ -f "$patch_report" ] && jq -e '.patches | type == "array"' "$patch_report" >/dev/null 2>&1; then
    patch_summary="$(jq -c '
      .patches
      | group_by(.status)
      | map({key: .[0].status, value: length})
      | from_entries
    ' "$patch_report")"
fi

updater_status='null'
updater_diagnose='null'
updater_status_error='null'
updater_diagnose_error='null'
if command -v rosterloom-update-manager >/dev/null 2>&1; then
    if output="$(rosterloom-update-manager status --json 2>/dev/null)" &&
        jq -e . >/dev/null 2>&1 <<<"$output"; then
        updater_status="$(jq -c . <<<"$output")"
    else
        updater_status_error='"status unavailable"'
    fi
    if output="$(rosterloom-update-manager diagnose --json 2>/dev/null)" &&
        jq -e . >/dev/null 2>&1 <<<"$output"; then
        updater_diagnose="$(jq -c . <<<"$output")"
    else
        updater_diagnose_error='"diagnose unavailable"'
    fi
fi

artifact_json="$(
    if [ -d "$repo" ]; then
        for relative in codex-app codex-app-next dist dist-next target; do
            path="$repo/$relative"
            [ -e "$path" ] || continue
            size="$(du -sb "$path" 2>/dev/null | awk '{print $1}')"
            jq -cn --arg path "$path" --arg kind "$relative" --argjson size "$size" '{path:$path,kind:$kind,size_bytes:$size}'
        done
        find "$repo" -maxdepth 1 -type d -name 'codex-app.backup-*' -print 2>/dev/null |
            while IFS= read -r path; do
                size="$(du -sb "$path" 2>/dev/null | awk '{print $1}')"
                jq -cn --arg path "$path" --argjson size "$size" '{path:$path,kind:"codex-app-backup",size_bytes:$size}'
            done
    fi
)"
artifact_json="$(jq -sc '.' <<<"$artifact_json")"

source_skill="$repo/plugins/openai-bundled/plugins/computer-use/skills/desktop-task-coordination/SKILL.md"
installed_skill="$app_dir/resources/plugins/openai-bundled/plugins/computer-use/skills/desktop-task-coordination/SKILL.md"
source_plugin_manifest="$repo/plugins/openai-bundled/plugins/computer-use/.codex-plugin/plugin.json"
installed_plugin_manifest="$app_dir/resources/plugins/openai-bundled/plugins/computer-use/.codex-plugin/plugin.json"
skill_json="$(jq -cn --argjson source_version "$(plugin_version_or_null "$source_plugin_manifest")" --argjson installed_version "$(plugin_version_or_null "$installed_plugin_manifest")" --argjson source_sha "$(sha_or_null "$source_skill")" --argjson installed_sha "$(sha_or_null "$installed_skill")" '{source_version:$source_version,installed_version:$installed_version,
      version_match:(if $source_version != null and $installed_version != null then $source_version == $installed_version else null end),
      source_sha256:$source_sha,installed_sha256:$installed_sha,
      content_match:(if $source_sha != null and $installed_sha != null then $source_sha == $installed_sha else null end),
      materialized:($installed_sha != null),
      live_in_current_task:"unknown"}')"

pending='["current signed upstream metadata not queried; use upstream-update lane"]'
if [ "$repo_json" = 'null' ]; then
    pending="$(jq -c '. + ["canonical repository is unavailable"]' <<<"$pending")"
fi
if [ ! -f "$build_info" ]; then
    pending="$(jq -c '. + ["installed build-info is unavailable"]' <<<"$pending")"
fi
pending="$(jq -c '. + ["current task capability inventory requires task-native discovery"]' <<<"$pending")"

jq -n --arg checked_at "$(date --iso-8601=seconds)" --argjson host_surface "$host_surface" --argjson repository "$repo_json" --argjson installed_package "$package_json" --argjson installed_build_info "$(json_file_or_null "$build_info")" --argjson enabled_feature_config "$(safe_feature_config_or_null "$feature_config")" --argjson installed_patch_summary "$patch_summary" --argjson packaged_coordination_skill "$skill_json" --argjson updater_status "$updater_status" --argjson updater_diagnose "$updater_diagnose" --argjson updater_status_error "$updater_status_error" --argjson updater_diagnose_error "$updater_diagnose_error" --argjson community_pids "$(exact_executable_pids "$app_dir/ChatGPT")" --argjson official_pids "$(exact_executable_pids "/usr/lib/chatgpt/ChatGPT")" --argjson generated_artifacts "$artifact_json" --argjson pending_verification "$pending" '{
      schema_version:1,
      checked_at:$checked_at,
      evidence_scope:"local-read-only",
      host_surface:$host_surface,
      canonical_repository:$repository,
      installed_package:$installed_package,
      installed_build_info:$installed_build_info,
      enabled_feature_config:$enabled_feature_config,
      installed_patch_summary:$installed_patch_summary,
      packaged_coordination_skill:$packaged_coordination_skill,
      current_task_capabilities:{status:"unknown",reason:"shell evidence cannot prove task tool inventory"},
      updater:{status:$updater_status,diagnose:$updater_diagnose,
               status_error:$updater_status_error,diagnose_error:$updater_diagnose_error},
      running_processes:{community_pids:$community_pids,official_pids:$official_pids},
      generated_artifacts:$generated_artifacts,
      task_anchors:[],
      pending_verification:$pending_verification
    }'
