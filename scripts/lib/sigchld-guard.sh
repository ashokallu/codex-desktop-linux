#!/bin/bash
# SIGCHLD guard staging for the Electron main process.
#
# Sourced by install.sh. Do not run directly. See launcher/sigchld-guard/README.md.
# shellcheck shell=bash

SIGCHLD_GUARD_LIBRARY_NAME="libcodex-sigchld-guard.so"
SIGCHLD_GUARD_SOURCE_FILE="$SCRIPT_DIR/launcher/sigchld-guard/sigchld-guard.c"
SIGCHLD_GUARD_PREBUILT_FILE="$SCRIPT_DIR/launcher/sigchld-guard/prebuilt/$SIGCHLD_GUARD_LIBRARY_NAME"

sigchld_guard_normalize_arch() {
    case "$1" in
        x86_64|amd64) printf 'amd64\n' ;;
        aarch64|arm64) printf 'arm64\n' ;;
        *) printf '%s\n' "$1" ;;
    esac
}

sigchld_guard_compiler() {
    local candidate
    for candidate in "${CC:-}" cc gcc clang; do
        [ -n "$candidate" ] || continue
        command -v "$candidate" >/dev/null 2>&1 || continue
        printf '%s\n' "$candidate"
        return 0
    done
    return 1
}

# ELF e_machine of a shared object: 62 is x86-64, 183 is AArch64.
sigchld_guard_elf_arch() {
    local machine
    machine="$(od -An -tu2 -j18 -N2 "$1" 2>/dev/null | tr -d '[:space:]')" || return 1
    case "$machine" in
        62) printf 'amd64\n' ;;
        183) printf 'arm64\n' ;;
        *) return 1 ;;
    esac
}

sigchld_guard_target_arch() {
    sigchld_guard_normalize_arch "${ARCH:-$(uname -m)}"
}

verify_sigchld_guard_object() {
    local library="$1"
    local label="$2"
    local target_arch object_arch magic

    [ -f "$library" ] && [ ! -L "$library" ] || error "SIGCHLD guard $label is missing or a symlink: $library"
    magic="$(head -c 4 "$library" | od -An -c | tr -d '[:space:]')"
    [ "$magic" = '177ELF' ] || error "SIGCHLD guard $label is not an ELF object: $library"
    target_arch="$(sigchld_guard_target_arch)"
    object_arch="$(sigchld_guard_elf_arch "$library")" || error "SIGCHLD guard $label has an unsupported ELF machine: $library"
    [ "$object_arch" = "$target_arch" ] || error "SIGCHLD guard $label targets $object_arch but this build targets $target_arch: $library
Cross-architecture builds must supply CODEX_SIGCHLD_GUARD_SOURCE with a $target_arch $SIGCHLD_GUARD_LIBRARY_NAME."
}

# The guard must preload into a process on this host without loader errors.
# The dynamic loader reports a failed preload on stderr and keeps running, so
# both a zero exit and silence are required. `env true` forces an external
# process (a bare `true` would be a shell builtin) and exists in Nix sandboxes,
# unlike /bin/true. Cross-architecture builds cannot run the object and rely on
# the ELF checks above.
verify_sigchld_guard_loads() {
    local library="$1"
    local output

    [ "$(sigchld_guard_normalize_arch "$(uname -m)")" = "$(sigchld_guard_target_arch)" ] || return 0
    output="$(LD_PRELOAD="$library" CODEX_LINUX_SIGCHLD_GUARD_QUIET=1 env true 2>&1)" ||
        error "SIGCHLD guard failed to preload on this host: $library
$output"
    [ -z "$output" ] || error "SIGCHLD guard produced loader output when preloaded: $library
$output"
}

compile_sigchld_guard() {
    local output="$1"
    local compiler

    compiler="$(sigchld_guard_compiler)" || return 1
    [ -f "$SIGCHLD_GUARD_SOURCE_FILE" ] || error "SIGCHLD guard source is missing: $SIGCHLD_GUARD_SOURCE_FILE"
    info "Compiling SIGCHLD guard with $compiler"
    "$compiler" -std=c11 -O2 -Wall -Wextra -Werror -fPIC -shared -fvisibility=hidden \
        -Wl,-z,relro,-z,now -o "$output" "$SIGCHLD_GUARD_SOURCE_FILE" -ldl ||
        error "SIGCHLD guard compilation failed: $SIGCHLD_GUARD_SOURCE_FILE"
}

sigchld_guard_dependency_warning() {
    [ -n "${CODEX_SIGCHLD_GUARD_SOURCE:-}" ] && return 0
    [ -f "$SIGCHLD_GUARD_PREBUILT_FILE" ] && return 0
    sigchld_guard_compiler >/dev/null && return 0
    warn "No C compiler (cc, gcc, or clang) found: the required SIGCHLD guard cannot be built." \
        "Install one (bash scripts/install-deps.sh) or set CODEX_SIGCHLD_GUARD_SOURCE to a prebuilt $SIGCHLD_GUARD_LIBRARY_NAME."
}

# Stage the guard at .codex-linux/lib inside the app directory. Sources in
# order: an explicit prebuilt object, the prebuilt object shipped in the
# update-builder bundle, or a fresh compile from launcher/sigchld-guard.
stage_sigchld_guard() {
    local target_dir="$INSTALL_DIR/.codex-linux/lib"
    local target="$target_dir/$SIGCHLD_GUARD_LIBRARY_NAME"
    local source=""
    local label=""

    if [ -n "${CODEX_SIGCHLD_GUARD_SOURCE:-}" ]; then
        source="$CODEX_SIGCHLD_GUARD_SOURCE"
        label="CODEX_SIGCHLD_GUARD_SOURCE"
    elif [ -f "$SIGCHLD_GUARD_PREBUILT_FILE" ]; then
        source="$SIGCHLD_GUARD_PREBUILT_FILE"
        label="prebuilt library"
    else
        source="$WORK_DIR/$SIGCHLD_GUARD_LIBRARY_NAME"
        label="compiled library"
        compile_sigchld_guard "$source" ||
            error "SIGCHLD guard could not be staged: no CODEX_SIGCHLD_GUARD_SOURCE, no prebuilt $SIGCHLD_GUARD_PREBUILT_FILE, and no C compiler (cc, gcc, or clang).
Install a C compiler with: bash scripts/install-deps.sh"
    fi

    verify_sigchld_guard_object "$source" "$label"
    mkdir -p "$target_dir"
    install -m 0644 "$source" "$target"
    verify_sigchld_guard_loads "$target"
    info "SIGCHLD guard staged from $label: $target"
}
