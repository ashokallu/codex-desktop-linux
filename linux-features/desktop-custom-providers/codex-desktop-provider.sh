#!/usr/bin/env bash
set -Eeuo pipefail
set +x

# Only Electron selects this wrapper. Do not change PATH, CODEX_HOME, auth.json,
# or the command used by the separately confined Codex ACP runtime.
#
# Desktop also hands Electron's CODEX_CLI_PATH to node_repl. Its trusted config
# connection starts this path as its own app-server for config/read and
# configRequirements/read (Browser Use requirements). MCP servers receive a
# filtered environment without CODEX_LINUX_APP_DIR, so that caller is not the
# Desktop app-server: run the unchanged bundled CLI from this wrapper's own
# installed layout, with no catalog override, provider keys or broker.
if [[ -z "${CODEX_LINUX_APP_DIR+set}" ]]; then
  wrapper_dir="$(cd -P -- "${BASH_SOURCE[0]%/*}" 2>/dev/null && pwd -P)" || wrapper_dir=
  app_dir="${wrapper_dir%/.codex-linux/features/desktop-custom-providers}"
  if [[ -z "$wrapper_dir" || "$app_dir" == "$wrapper_dir" || "$app_dir" != /* ]]; then
    printf 'Desktop custom providers cannot locate the bundled Codex CLI\n' >&2
    exit 69
  fi
else
  app_dir="${CODEX_LINUX_APP_DIR:?CODEX_LINUX_APP_DIR is required}"
fi
cli="$app_dir/resources/codex"
if [[ ! -x "$cli" ]]; then
  printf 'Desktop custom providers cannot execute the bundled Codex CLI\n' >&2
  exit 69
fi

# Startup policy belongs to the CLI shipped with this Desktop version. The
# composed helper can lag its startup protocol while serving normal sessions.
# Start these commands before catalog refresh or provider credentials.
app_server=0
skip_value=0
for argument in "$@"; do
  if (( skip_value )); then
    skip_value=0
    continue
  fi
  case "$argument" in
    --) break ;;
    -c|--config|--startup-client-info) skip_value=1 ;;
    app-server) app_server=1 ;;
    --startup-oauth|--print-startup-config|--startup-sign-out)
      (( app_server )) || continue
      upstream="$app_dir/.codex-linux/features/structured-user-decisions/codex.upstream"
      if [[ -e "$upstream" || -L "$upstream" || ${CODEX_STRUCTURED_USER_DECISIONS_ENABLED:-} == 1 ]]; then
        if [[ ! -f "$upstream" || -L "$upstream" || ! -x "$upstream" ]]; then
          printf 'Desktop startup policy requires the executable saved OpenAI CLI\n' >&2
          exit 69
        fi
        cli="$upstream"
      fi
      exec "$cli" "$@"
      ;;
  esac
done

if [[ -z "${CODEX_LINUX_APP_DIR+set}" ]]; then
  exec "$cli" "$@"
fi
: "${HOME:?HOME is required}"
catalog="${CODEX_HOME:-$HOME/.codex}/desktop-models.json"
routing="${CODEX_HOME:-$HOME/.codex}/desktop-model-providers.json"
app_id="${CODEX_LINUX_APP_ID:-rosterloom}"
if [[ ! "$app_id" =~ ^[A-Za-z0-9._-]+$ || "$app_id" == . || "$app_id" == .. ]]; then
  printf 'Desktop custom providers received an invalid application ID\n' >&2
  exit 64
fi
keys_dir="${XDG_CONFIG_HOME:-$HOME/.config}/$app_id/provider-keys"

# A failed existence test can also mean a dangling link or an inaccessible
# ancestor. Only bypass custom setup when each path is provably absent.
missing_path() {
  local target="$1"
  [[ "$target" == /* && ! -e "$target" && ! -L "$target" ]] || return 1
  local parent="${target%/*}"
  parent="${parent:-/}"
  [[ -d "$parent" && -x "$parent" ]] || missing_path "$parent"
}
if missing_path "$catalog" && missing_path "$routing" && missing_path "$keys_dir"; then
  exec "$cli" "$@"
fi
if [[ "$catalog" != /* || ! -f "$catalog" || ! -r "$catalog" ]]; then
  printf 'Desktop custom providers requires a readable absolute desktop-models.json path\n' >&2
  exit 64
fi
node="$CODEX_LINUX_APP_DIR/resources/cua_node/bin/node"
refresh="$CODEX_LINUX_APP_DIR/.codex-linux/features/desktop-custom-providers/refresh-model-catalog.mjs"
# A catalog override disables native metadata refresh. Recompose it for each
# app-server startup using the bundled CLI's metadata-only command, before any
# custom credentials are loaded. Keep ordinary shell/ACP configuration intact.
for argument in "$@"; do
  if [[ "$argument" == app-server ]]; then
    [[ -x "$node" && -f "$refresh" ]] || {
      printf 'Desktop model catalog refresher is missing\n' >&2
      exit 69
    }
    catalog="$("$node" "$refresh" "$cli" "$catalog" "${CODEX_HOME:-$HOME/.codex}")"
    break
  fi
done

# Load only into this Desktop app-server's environment. Nothing is sourced or
# printed, and shell Codex / separately launched ACP processes do not inherit it.
key_error() {
  printf 'Desktop provider keys require an owner-only directory (0700) and regular key files (0600 or 0400) with valid environment names and single-line values\n' >&2
  exit 78
}
if [[ -e "$keys_dir" || -L "$keys_dir" ]]; then
  [[ "$keys_dir" == /* && -d "$keys_dir" && ! -L "$keys_dir" && -O "$keys_dir" ]] || key_error
  [[ "$(stat -c '%a' -- "$keys_dir")" == 700 ]] || key_error
  shopt -s nullglob dotglob
  for key_file in "$keys_dir"/*; do
    key_name="${key_file##*/}"
    [[ "$key_name" =~ ^[A-Za-z_][A-Za-z0-9_]{0,127}$ && -f "$key_file" && ! -L "$key_file" && -O "$key_file" ]] || key_error
    key_mode="$(stat -c '%a' -- "$key_file")"
    [[ "$key_mode" == 600 || "$key_mode" == 400 ]] || key_error
    key_size="$(stat -c '%s' -- "$key_file")"
    (( key_size > 0 && key_size <= 4096 )) || key_error
    # The dedicated store cannot replace process-control variables such as PATH
    # or CODEX_HOME. Providers should use a conventional *_API_KEY env_key.
    [[ "$key_name" == *_API_KEY ]] || key_error
    if [[ -z "${!key_name:-}" ]]; then
      key_value="$(< "$key_file")"
      [[ -n "$key_value" && "$key_value" != *[[:space:]]* ]] || key_error
      export "$key_name=$key_value"
      unset key_value
    fi
  done
fi
# Encode one TOML basic string, without evaluating a shell/config fragment.
encoded="${catalog//\\/\\\\}"
encoded="${encoded//\"/\\\"}"
encoded="${encoded//$'\n'/\\n}"
encoded="${encoded//$'\r'/\\r}"
encoded="${encoded//$'\t'/\\t}"
# Desktop also appends -c flags after app-server. Codex's subcommand parser
# replaces a preceding config group, so keep our override in the final group.
if [[ -f "$routing" ]]; then
  launch="$CODEX_LINUX_APP_DIR/.codex-linux/features/desktop-custom-providers/desktop-cli-launch.mjs"
  [[ -x "$node" && -f "$launch" ]] || {
    printf 'Desktop provider credential launcher is missing\n' >&2
    exit 69
  }
  exec "$node" "$launch" "$@" -c "model_catalog_json=\"$encoded\""
fi
exec "$cli" "$@" -c "model_catalog_json=\"$encoded\""
