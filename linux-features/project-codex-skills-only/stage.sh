#!/usr/bin/env bash
set -Eeuo pipefail
# Both optional policies share one verified, composed CLI candidate.
bash "$SCRIPT_DIR/linux-features/structured-user-decisions/stage.sh"
