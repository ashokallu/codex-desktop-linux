#!/bin/bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HELPER="$SCRIPT_DIR/lib/runtime-handover.py"

usage() {
    cat <<'HELP'
Usage: scripts/run-generated-runtime-handover.sh \
  --old-app <running-app-dir> \
  --candidate-app <generated-app-dir> \
  --fallback-app <installed-app-dir>

Prepares one private operation, starts a restartable transient user supervisor,
waits for its pidfd-bound READY generation, and atomically commits the handover.
The command returns after COMMIT; inspect the reported state file for the
terminal candidate_verified, rollback_verified, or failure state.
Cold-start and cooperative-stop verification each have a 60-second budget.
Post-COMMIT terminal failures request a persistent critical notification and
an error sound because no Community window may remain available to report them.

This controller never sends a process signal itself.
HELP
}

old_app=""
candidate_app=""
fallback_app=""
while [ "$#" -gt 0 ]; do
    case "$1" in
        --old-app) shift; [ "$#" -gt 0 ] || { usage >&2; exit 2; }; old_app="$1" ;;
        --candidate-app) shift; [ "$#" -gt 0 ] || { usage >&2; exit 2; }; candidate_app="$1" ;;
        --fallback-app) shift; [ "$#" -gt 0 ] || { usage >&2; exit 2; }; fallback_app="$1" ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
    shift
done

if [ -z "$old_app" ] || [ -z "$candidate_app" ] || [ -z "$fallback_app" ]; then
    usage >&2
    exit 2
fi

state_home="${XDG_STATE_HOME:-$HOME/.local/state}"
state_root="$state_home/rosterloom/runtime-handovers"
prepared="$(python3 "$HELPER" prepare \
    --state-root "$state_root" \
    --old-app "$old_app" \
    --candidate-app "$candidate_app" \
    --fallback-app "$fallback_app")"
mapfile -t prepared_fields < <(python3 -c '
import json, sys
value = json.load(sys.stdin)
print(value["operation_dir"])
print(value["units"]["supervisor"])
' <<<"$prepared")
[ "${#prepared_fields[@]}" -eq 2 ] || { printf 'Invalid runtime handover preparation result\n' >&2; exit 1; }
operation_dir="${prepared_fields[0]}"
supervisor_unit="${prepared_fields[1]}"
report_failed_controller() {
    status=$?
    if [ "$status" -ne 0 ]; then
        printf 'Runtime handover controller failed; operation evidence retained at %s\n' "$operation_dir" >&2
    fi
    exit "$status"
}
trap report_failed_controller EXIT
python_path="$(python3 -c 'import os,sys; print(os.path.realpath(sys.executable))')"
helper_path="$operation_dir/supervisor.py"
if [ ! -x "$python_path" ] || [ ! -f "$helper_path" ] || [ -L "$helper_path" ]; then
    printf 'Invalid immutable runtime handover supervisor\n' >&2
    exit 1
fi

systemd-run --user \
    --unit="$supervisor_unit" \
    --collect \
    --service-type=exec \
    --property=Restart=on-failure \
    --property=RestartSec=200ms \
    --property=StartLimitIntervalSec=0 \
    --property=KillMode=process \
    --property=SendSIGKILL=no \
    --description="Codex generated runtime handover supervisor" \
    -- "$python_path" "$helper_path" supervise --operation-dir "$operation_dir" >/dev/null

ready="$(python3 "$HELPER" wait --operation-dir "$operation_dir" --condition ready --timeout 15)"
generation="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["generation"])' <<<"$ready")"
python3 "$HELPER" commit --operation-dir "$operation_dir" --generation "$generation" >/dev/null
trap - EXIT

python3 - "$operation_dir" "$supervisor_unit" "$generation" <<'PY'
import json
import sys

operation_dir, supervisor_unit, generation = sys.argv[1:]
print(json.dumps({
    "schema_version": 1,
    "committed": True,
    "operation_dir": operation_dir,
    "state_file": f"{operation_dir}/state.json",
    "supervisor_unit": supervisor_unit,
    "generation": generation,
}, sort_keys=True))
PY
