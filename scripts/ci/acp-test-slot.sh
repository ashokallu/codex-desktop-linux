#!/bin/bash
# Run one ACP test command in the host-wide single slot.
#
# Every worktree on this host shares one ACP test slot: the ACP suites spawn
# processes, sockets and sandboxes, and concurrent runs observe each other's
# load and report failures no single file reproduces. This wrapper takes the
# cross-worktree flock, then runs the command with a short disk-backed TMPDIR
# so runtime sockets do not land in RAM-backed /tmp.
#
# Usage: scripts/ci/acp-test-slot.sh <command> [arguments...]
#
# Environment overrides:
#   ACP_TEST_SLOT_LOCK    lock file path (default: <cache>/acp-tests.lock)
#   ACP_TEST_SLOT_TMPDIR  disk-backed TMPDIR (default: <cache>/t)
#   ACP_TEST_SLOT_OWNER   short non-secret owner label for wait diagnostics
#   ACP_TEST_SLOT_WAIT_SECONDS  maximum wait for the slot (default: 30)
#   XDG_CACHE_HOME        cache root (default: $HOME/.cache)
#
# The caller still owns the choice of focused command, concurrency and
# timeout; this helper only serializes it and fixes its temporary directory.
set -euo pipefail

cache_root="${XDG_CACHE_HOME:-$HOME/.cache}/codex-desktop-dev"
lock="${ACP_TEST_SLOT_LOCK:-$cache_root/acp-tests.lock}"
tmpdir="${ACP_TEST_SLOT_TMPDIR:-$cache_root/t}"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
identity="$script_dir/acp-test-slot-status.mjs"
mkdir -p "$(dirname "$lock")" "$tmpdir"
umask 077

if [ "${1:-}" = "--status" ] && [ "$#" -eq 1 ]; then
    if flock -n -E 75 "$lock" true; then
        echo "ACP test slot is free."
        exit 0
    else
        rc=$?
        if [ "$rc" -ne 75 ]; then exit "$rc"; fi
        node "$identity" status "$lock" || true
        exit 75
    fi
fi
if [ "$#" -eq 0 ]; then
    echo "usage: $0 --status | <test command> [arguments...]" >&2
    exit 2
fi

wait_seconds="${ACP_TEST_SLOT_WAIT_SECONDS:-30}"
if [[ ! "$wait_seconds" =~ ^[0-9]{1,4}$ ]] || (( 10#$wait_seconds > 3600 )); then
    echo "ACP test slot wait must be an integer from 0 to 3600 seconds." >&2
    exit 2
fi

# Keep the descriptor in the coordinating shell and its test descendants, so
# a cancelled coordinator cannot release the slot while a test still holds it.
exec 9>>"$lock"
if flock -n -E 75 9; then
    :
else
    rc=$?
    if [ "$rc" -ne 75 ]; then exit "$rc"; fi
    printf 'ACP test slot busy; waiting up to %s seconds.\n' "$wait_seconds" >&2
    node "$identity" status "$lock" >&2 || true
    if flock -w "$wait_seconds" -E 75 9; then
        :
    else
        rc=$?
        if [ "$rc" -eq 75 ]; then
            echo "ACP test slot is still busy; retry after the holder finishes." >&2
            node "$identity" status "$lock" >&2 || true
        fi
        exit "$rc"
    fi
fi

tests=()
for arg in "$@"; do
    case "$arg" in *.test.js|*.test.mjs) tests+=("${arg##*/}") ;; esac
done
env TMPDIR="$tmpdir" "$@" <&0 &
child=$!
node "$identity" record "$lock" "$$" "$child" "${ACP_TEST_SLOT_OWNER:-}" "${tests[@]}" >/dev/null 2>&1 ||
    echo "ACP test slot holder metadata could not be recorded." >&2
if wait "$child"; then rc=0; else rc=$?; fi
exit "$rc"
