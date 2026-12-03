#!/bin/bash
# Apply enabled feature descriptors to the official Linux application archives.
# A build with no active descriptor never extracts or repacks either archive.
# Sourced by install.sh. Do not run directly.
# shellcheck shell=bash

print_patch_report_summary() {
    local patch_report="$1"
    [ -f "$patch_report" ] || return 0
    node - "$patch_report" <<'NODE'
const fs = require("node:fs");
const report = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const counts = {};
for (const patch of report.patches ?? []) counts[patch.status] = (counts[patch.status] ?? 0) + 1;
const summary = Object.entries(counts).map(([key, value]) => `${key}=${value}`).join(", ") || "none";
console.error(`[INFO] feature patch summary: ${summary}`);
NODE
}

patch_report_has_changes() {
    local patch_report="$1"
    node - "$patch_report" "$SCRIPT_DIR/scripts/lib/patch-report.js" <<'NODE'
const fs = require("node:fs");
const [reportPath, helperPath] = process.argv.slice(2);
const { reportHasPatchChanges } = require(helperPath);
const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
process.exit(reportHasPatchChanges(report) ? 0 : 1);
NODE
}

patch_report_has_only_required_core_changes() {
    local patch_report="$1"
    node - "$patch_report" <<'NODE'
const fs = require("node:fs");
const report = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const changed = (report.patches ?? []).filter((patch) => patch.status === "applied");
const valid = changed.length > 0 && changed.every((patch) =>
  patch.sourceKind === "core" && patch.ciPolicy === "required-upstream");
process.exit(valid ? 0 : 1);
NODE
}

# Hash an extracted archive tree by relative path, entry type, mode and content.
# Timestamps are intentionally excluded: archive classification must remain
# correct on filesystems with coarse mtimes and when clocks move backwards.
asar_tree_content_digest() {
    local root="$1"
    local excluded_root="${2:-}"
    node - "$root" "$excluded_root" <<'NODE'
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const [root, excludedRoot] = process.argv.slice(2);
const digest = crypto.createHash("sha256");
const visit = (directory, relativeDirectory = "") => {
  const entries = fs.readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name, "en"));
  for (const entry of entries) {
    const relative = path.join(relativeDirectory, entry.name);
    if (excludedRoot && (relative === excludedRoot || relative.startsWith(`${excludedRoot}${path.sep}`))) {
      continue;
    }
    const absolute = path.join(directory, entry.name);
    const stat = fs.lstatSync(absolute);
    const type = stat.isDirectory() ? "directory" : stat.isFile() ? "file" :
      stat.isSymbolicLink() ? "symlink" : "unsupported";
    if (type === "unsupported") throw new Error(`Unsupported extracted ASAR entry: ${absolute}`);
    digest.update(`${type}\0${relative}\0${stat.mode & 0o777}\0`);
    if (type === "directory") visit(absolute, relative);
    else if (type === "file") digest.update(fs.readFileSync(absolute));
    else digest.update(fs.readlinkSync(absolute));
    digest.update("\0");
  }
};
const absoluteRoot = path.resolve(root);
if (!fs.lstatSync(absoluteRoot).isDirectory()) throw new Error("Extracted ASAR root must be a directory");
visit(absoluteRoot);
process.stdout.write(digest.digest("hex"));
NODE
}

record_patch_report_asar_hashes() {
    local patch_report="$1"
    local upstream_sha="$2"
    local output_sha="$3"
    local upstream_webview_sha="${4:-}"
    local output_webview_sha="${5:-}"
    node - "$patch_report" "$upstream_sha" "$output_sha" "$upstream_webview_sha" "$output_webview_sha" <<'NODE'
const fs = require("node:fs");
const [reportPath, upstreamSha, outputSha, upstreamWebviewSha, outputWebviewSha] = process.argv.slice(2);
const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
report.upstreamAppAsar = { sha256: upstreamSha, preservedByteForByte: upstreamSha === outputSha };
report.outputAppAsar = { sha256: outputSha };
if (upstreamWebviewSha) {
  report.upstreamWebviewAsar = {
    sha256: upstreamWebviewSha,
    preservedByteForByte: upstreamWebviewSha === outputWebviewSha,
  };
  report.outputWebviewAsar = { sha256: outputWebviewSha };
}
fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
NODE
}

write_empty_feature_patch_report() {
    local report_path="$1"
    local app_asar="$2"
    mkdir -p "$(dirname "$report_path")"
    node - "$report_path" "$app_asar" "$SCRIPT_DIR/scripts/lib/patch-report.js" <<'NODE'
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const [reportPath, asarPath, helperPath] = process.argv.slice(2);
const { createPatchReport } = require(helperPath);
if (!fs.lstatSync(asarPath).isFile()) throw new Error("Official app.asar is not a regular archive");
const sha256 = crypto.createHash("sha256").update(fs.readFileSync(asarPath)).digest("hex");
const report = createPatchReport();
report.upstreamAppAsar = {
  sha256,
  preservedByteForByte: true,
};
report.outputAppAsar = { sha256 };
const webviewAsar = path.join(path.dirname(asarPath), "webview.asar");
const webviewStat = fs.lstatSync(webviewAsar, { throwIfNoEntry: false });
if (webviewStat) {
  if (!webviewStat.isFile()) throw new Error("Official webview.asar is not a regular archive");
  const webviewSha = crypto.createHash("sha256").update(fs.readFileSync(webviewAsar)).digest("hex");
  report.upstreamWebviewAsar = { sha256: webviewSha, preservedByteForByte: true };
  report.outputWebviewAsar = { sha256: webviewSha };
}
fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
NODE
}

# Resolve the ASAR CLI to a real executable path and invoke it directly.
#
# `npx --yes @electron/asar` re-parses its arguments through a shell on POSIX,
# and that shell performs brace expansion: the `{*.node,*.so,*.dylib}` unpack
# glob and multi-directory `--unpack-dir "{a,b}"` patterns reach asar as
# separate words, so asar silently honors only the first alternative. Calling
# the resolved CLI keeps glob arguments intact.
resolve_asar_command() {
    local verifier="$(dirname "${BASH_SOURCE[0]}")/verify-managed-asar.js"
    node "$verifier" node || error "Install a supported Node to patch the official application archives"
    if [ -n "${CODEX_ASAR_BIN:-}" ]; then
        [ -x "$CODEX_ASAR_BIN" ] || error "Configured ASAR tool is not executable: $CODEX_ASAR_BIN"
        if [ "$CODEX_ASAR_BIN" -ef "$SCRIPT_DIR/asar-toolchain/asar" ]; then
            node "$verifier" verify "$SCRIPT_DIR/asar-toolchain" ||
                error "The retained updater ASAR toolchain did not pass verification"
        fi
        printf '%s\n' "$CODEX_ASAR_BIN"
        return 0
    fi

    # The Ubuntu/Debian nodejs package ships node without npm/npx, and
    # check_deps() can only warn. Fail with actionable guidance here.
    command -v npx >/dev/null 2>&1 || error \
        "npx is required to patch app.asar with enabled feature descriptors, but was not found on PATH." \
        "Install npm (Debian/Ubuntu: sudo apt install npm) or make the version-manager Node bin directory" \
        "visible to this shell, then retry."

    local asar_cli asar_version
    asar_version="$(node "$verifier" version)"
    asar_cli="$(npx --yes --package="@electron/asar@$asar_version" -- sh -c 'command -v asar' 2>/dev/null | tail -n 1)"
    [ -n "$asar_cli" ] && [ -x "$asar_cli" ] || error \
        "Could not resolve the @electron/asar CLI through npx." \
        "Set CODEX_ASAR_BIN to an existing asar executable, then retry." \
        "Resolved path: ${asar_cli:-<none>}"
    printf '%s\n' "$asar_cli"
}

extract_app_archive() {
    local asar_command="$1"
    local archive="$2"
    local extracted="$3"
    [ -f "$archive" ] && [ ! -L "$archive" ] || error "${archive##*/} is not a regular archive"
    "$asar_command" extract "$archive" "$extracted"
    if [ -d "$archive.unpacked" ]; then
        cp -a "$archive.unpacked/." "$extracted/"
    fi
}

assemble_extracted_webview() {
    local app_extracted="$1"
    local webview_extracted="$2"
    if [ -e "$app_extracted/webview" ] || [ -L "$app_extracted/webview" ] ||
        [ ! -d "$webview_extracted/webview" ] || [ -L "$webview_extracted/webview" ] ||
        [ -n "$(find "$webview_extracted" -mindepth 1 -maxdepth 1 ! -name webview -print -quit)" ]; then
        error "Official split ASAR layout must contain a single webview directory in webview.asar"
    fi
    mv "$webview_extracted/webview" "$app_extracted/"
}

extract_app_archives() {
    local asar_command="$1"
    local resources_dir="$2"
    local app_extracted="$3"
    local webview_extracted="$4"
    local webview_asar="$resources_dir/webview.asar"
    extract_app_archive "$asar_command" "$resources_dir/app.asar" "$app_extracted"
    if [ -e "$webview_asar" ] || [ -L "$webview_asar" ]; then
        extract_app_archive "$asar_command" "$webview_asar" "$webview_extracted"
        assemble_extracted_webview "$app_extracted" "$webview_extracted"
    fi
}

pack_patch_archive() {
    local asar_command="$1"
    local archive="$2"
    local extracted="$3"
    local archive_work="$WORK_DIR/$archive"
    local unpack_dir_pattern
    local -a pack_command
    node "$SCRIPT_DIR/scripts/patches/lib/asar-layout.js" \
        "$archive_work.upstream-layout" "$extracted" \
        "$archive_work.ordering" "$archive_work.unpack-dir-pattern"
    unpack_dir_pattern="$(<"$archive_work.unpack-dir-pattern")"
    pack_command=("$asar_command" pack "$extracted" "$archive_work"
        --ordering "$archive_work.ordering" --unpack "{*.node,*.so,*.dylib}")
    if [ -n "$unpack_dir_pattern" ]; then
        pack_command+=(--unpack-dir "$unpack_dir_pattern")
    fi
    "${pack_command[@]}"
    "$asar_command" list --is-pack "$archive_work" > "$archive_work.output-layout"
    node "$SCRIPT_DIR/scripts/patches/lib/asar-layout.js" verify \
        "$archive_work.upstream-layout" "$archive_work.output-layout"
}

stage_repacked_asar() {
    local packed="$1"
    local destination="$2"
    mv "$packed" "$destination"
    if [ -e "$destination.unpacked" ] || [ -L "$destination.unpacked" ]; then
        remove_tree_safely "$destination.unpacked"
    fi
    if [ -d "$packed.unpacked" ]; then
        mv "$packed.unpacked" "$destination.unpacked"
    fi
}

patch_asar() {
    local app_dir="$1"
    local resources_dir="$app_dir/resources"
    local app_asar="$resources_dir/app.asar"
    local webview_asar="$resources_dir/webview.asar"
    local app_extracted="$WORK_DIR/app-extracted"
    local webview_extracted="$WORK_DIR/webview-extracted"
    local patch_report_json="${CODEX_PATCH_REPORT_JSON:-$WORK_DIR/patch-report.json}"
    local descriptor_count
    local core_descriptor_count
    local upstream_sha
    local patched_sha
    local upstream_webview_sha=""
    local patched_webview_sha=""
    local asar_command archive
    local app_tree_before app_tree_after webview_tree_before webview_tree_after
    local split_root=""
    local -a changed_archives=()
    local -a archives=(app.asar)

    [ -f "$app_asar" ] || error "app.asar not found in $resources_dir"
    core_descriptor_count="$(node - "$SCRIPT_DIR/scripts/patches/runner.js" <<'NODE'
const { corePatchDescriptors } = require(process.argv[2]);
process.stdout.write(String(corePatchDescriptors().length));
NODE
)"
    descriptor_count="$(node "$SCRIPT_DIR/scripts/lib/linux-features.js" --patch-descriptor-count)"
    descriptor_count="$((descriptor_count + core_descriptor_count))"
    if [ "$descriptor_count" -eq 0 ]; then
        info "No ASAR feature descriptors enabled; preserving official application archives byte-for-byte"
        write_empty_feature_patch_report "$patch_report_json" "$app_asar"
        CODEX_PATCH_REPORT_RESOLVED="$patch_report_json"
        return 0
    fi

    asar_command="$(resolve_asar_command)"

    upstream_sha="$(sha256sum "$app_asar" | awk '{print $1}')"
    info "Extracting temporary application archives for $descriptor_count active descriptor(s)"
    extract_app_archives "$asar_command" "$resources_dir" "$app_extracted" "$webview_extracted"
    if [ -e "$webview_asar" ] || [ -L "$webview_asar" ]; then
        upstream_webview_sha="$(sha256sum "$webview_asar" | awk '{print $1}')"
        archives+=(webview.asar)
        split_root=webview
    fi
    for archive in "${archives[@]}"; do
        "$asar_command" list --is-pack "$resources_dir/$archive" > "$WORK_DIR/$archive.upstream-layout"
    done
    app_tree_before="$(asar_tree_content_digest "$app_extracted" "$split_root")" ||
        error "Could not fingerprint the extracted app.asar tree"
    if [ -n "$split_root" ]; then
        webview_tree_before="$(asar_tree_content_digest "$app_extracted/webview")" ||
            error "Could not fingerprint the extracted webview.asar tree"
    fi

    mkdir -p "$(dirname "$patch_report_json")"
    node "$SCRIPT_DIR/scripts/patch-linux-window-ui.js" \
        --report-json "$patch_report_json" \
        --enforce-critical \
        "$app_extracted"
    print_patch_report_summary "$patch_report_json"

    app_tree_after="$(asar_tree_content_digest "$app_extracted" "$split_root")" ||
        error "Could not fingerprint the patched app.asar tree"
    if [ "$app_tree_before" != "$app_tree_after" ]; then
        changed_archives+=(app.asar)
    fi
    if [ -n "$split_root" ]; then
        webview_tree_after="$(asar_tree_content_digest "$app_extracted/webview")" ||
            error "Could not fingerprint the patched webview.asar tree"
        if [ "$webview_tree_before" != "$webview_tree_after" ]; then
            changed_archives+=(webview.asar)
        fi
    fi
    if ! patch_report_has_changes "$patch_report_json"; then
        [ "${#changed_archives[@]}" -eq 0 ] ||
            error "ASAR contents changed without an applied patch-report entry"
        info "No ASAR descriptor changed the current bundle; preserving official application archives byte-for-byte"
        record_patch_report_asar_hashes "$patch_report_json" "$upstream_sha" "$upstream_sha" \
            "$upstream_webview_sha" "$upstream_webview_sha"
        CODEX_PATCH_REPORT_RESOLVED="$patch_report_json"
        return 0
    fi
    [ "${#changed_archives[@]}" -gt 0 ] ||
        error "Patch report recorded applied descriptors without an ASAR content change"

    if [ -n "$upstream_webview_sha" ]; then
        mv "$app_extracted/webview" "$webview_extracted/"
    fi
    for archive in "${changed_archives[@]}"; do
        if [ "$archive" = app.asar ]; then
            pack_patch_archive "$asar_command" "$archive" "$app_extracted"
        else
            pack_patch_archive "$asar_command" "$archive" "$webview_extracted"
        fi
    done
    for archive in "${changed_archives[@]}"; do
        stage_repacked_asar "$WORK_DIR/$archive" "$resources_dir/$archive"
    done
    patched_sha="$(sha256sum "$app_asar" | awk '{print $1}')"
    if [ -n "$upstream_webview_sha" ]; then
        patched_webview_sha="$(sha256sum "$webview_asar" | awk '{print $1}')"
    fi
    record_patch_report_asar_hashes "$patch_report_json" "$upstream_sha" "$patched_sha" \
        "$upstream_webview_sha" "$patched_webview_sha"
    CODEX_PATCH_REPORT_RESOLVED="$patch_report_json"
}

inspect_upstream_linux_package() {
    local app_dir="$1"
    local report_dir="${REPORT_DIR:-${REBUILD_REPORT_DIR:-$SCRIPT_DIR/dist-next/rebuild}}"
    local app_asar="$app_dir/resources/app.asar"
    local patch_report="$report_dir/patch-report.json"
    mkdir -p "$report_dir"
    write_empty_feature_patch_report "$patch_report" "$app_asar"
    info "Inspection report: $patch_report"
}
