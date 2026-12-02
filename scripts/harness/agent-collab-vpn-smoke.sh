#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage:
  scripts/harness/agent-collab-vpn-smoke.sh [options]

Options:
  --url <url>          VPN-only URL to probe. Required.
  --timeout-sec <num>  Per-request timeout. Default: 8.
  --help              Show this help.

Returns 0 only when the explicitly selected URL is reachable from this execution
surface. The wrapper does not assume a product, account, or internal endpoint.
USAGE
}

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

url=""
timeout_sec="8"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --url)
      [[ $# -ge 2 && -n "${2:-}" ]] || die "--url requires a value"
      url="$2"
      shift 2
      ;;
    --timeout-sec)
      [[ $# -ge 2 && -n "${2:-}" ]] || die "--timeout-sec requires a value"
      timeout_sec="$2"
      shift 2
      ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
done

[[ -n "$url" ]] || die "--url is required"
command -v curl >/dev/null 2>&1 || die "curl is required"

if ! [[ "$timeout_sec" =~ ^[0-9]+$ ]] || [[ "$timeout_sec" -lt 1 ]]; then
  die "--timeout-sec must be a positive integer"
fi

if curl --fail --silent --show-error --location --head --max-time "$timeout_sec" "$url" >/dev/null; then
  printf 'vpn-smoke-ok %s\n' "$url"
else
  printf 'vpn-smoke-failed %s\n' "$url" >&2
  exit 1
fi
