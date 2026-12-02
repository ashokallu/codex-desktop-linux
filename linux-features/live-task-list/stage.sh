#!/usr/bin/env bash
set -Eeuo pipefail

node "$SCRIPT_DIR/linux-features/live-task-list/build-peer-witness.mjs" \
    "$INSTALL_DIR/.codex-linux/features/live-task-list/task-list-peer-witness"
