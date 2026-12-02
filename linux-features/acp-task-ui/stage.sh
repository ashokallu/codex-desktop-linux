#!/usr/bin/env bash
set -Eeuo pipefail

# Stage only the canonical ACP core closure needed by the Claude read-only
# adapter. The update-builder carries the same exact sources at scripts/acp/.
source_root="$SCRIPT_DIR/scripts/acp"
target_root="$INSTALL_DIR/.codex-linux/features/acp-task-ui/acp"
manifest="$SCRIPT_DIR/linux-features/acp-task-ui/acp-core-files.txt"

[ -f "$manifest" ] && [ ! -L "$manifest" ] || {
    echo "ACP core closure manifest is missing or unsafe" >&2
    exit 1
}
while IFS= read -r relative || [ -n "$relative" ]; do
    [ -n "$relative" ] || continue
    if [[ ! "$relative" =~ ^[A-Za-z0-9._/-]+$ ]] || [[ "/$relative/" == *"/../"* ]] || [[ "/$relative/" == *"/./"* ]] || [[ "$relative" == /* ]]; then
        echo "ACP core closure contains an unsafe path" >&2
        exit 1
    fi
    source_file="$source_root/$relative"
    target_file="$target_root/$relative"
    [ -f "$source_file" ] && [ ! -L "$source_file" ] || {
        echo "ACP core closure source is missing or unsafe: $relative" >&2
        exit 1
    }
    mode=0644
    # Executables: Pi launchers and the owner tool with its subcommands.
    case "$relative" in
        pi-rpc-launcher.mjs|pi-host-launcher.mjs|codex-desktop-acp|codex-desktop-acp.mjs|host-doctor.mjs|harness-updates.mjs| \
        stage-adapters.mjs|installed-inventory-probe.mjs|agy-owner-connect.mjs|muse-acp-agent.mjs) mode=0755 ;;
    esac
    install -D -m "$mode" "$source_file" "$target_file"
    cmp -s "$source_file" "$target_file" || {
        echo "ACP core closure changed while staging: $relative" >&2
        exit 1
    }
done < "$manifest"

# Stage the declared P01 scope-gate stage output through the existing verified
# stage module. The module compares the candidate against the supplied
# build-input digests; those digests are comparison data, not execution authority. A missing candidate, a missing expected
# digest, an architecture mismatch, or a readback mismatch fails staging
# closed, and the post-hook registration check requires the exact declared
# output and mode before the candidate is accepted.
node "$SCRIPT_DIR/linux-features/acp-task-ui/host-scope-gate/stage-gate.mjs"

# Compile the production kernel peer verifier into the staged feature dir
# (declared stage output, mode 0555). A source build without a verified
# prebuilt or working compiler fails with a diagnostic rather than producing
# an ACP feature package without its verifier.
node "$SCRIPT_DIR/linux-features/acp-task-ui/agy-peercred/build-verifier.mjs" "$INSTALL_DIR/.codex-linux/features/acp-task-ui/agy-peercred-verify"

# Compile the ACP pidfd group-signalling helper into the staged feature dir
# (declared stage output, mode 0555). The helper is the kernel handle that
# closes the recycled process-group race on a host without a Python
# interpreter. A source build without a verified prebuilt or working compiler
# fails with a diagnostic rather than producing a package without it.
node "$SCRIPT_DIR/linux-features/acp-task-ui/acp-pidfd-signal/build-helper.mjs" "$INSTALL_DIR/.codex-linux/features/acp-task-ui/acp-pidfd-signal"

# The ACP assignment service needs the same storage implementation even
# when the separate native task-list feature is disabled.
for task_list_file in coordinator.js store.js store-worker.js; do
    install -D -m 0644 "$SCRIPT_DIR/linux-features/live-task-list/$task_list_file" \
        "$INSTALL_DIR/.codex-linux/features/acp-task-ui/task-list-core/$task_list_file"
done

# Bundle project-tool dependencies at build time, not on a user's first run.
node "$SCRIPT_DIR/scripts/acp/project-tools-bundle.mjs" stage "$SCRIPT_DIR" "$INSTALL_DIR"

# Register the task-native ACP orchestration skill only with this feature.
node "$SCRIPT_DIR/linux-features/acp-task-ui/stage-plugin.js"
