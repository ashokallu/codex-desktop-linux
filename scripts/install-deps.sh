#!/bin/bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/lib/linux-target-detect.sh"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/lib/install-deps-rust.sh"
OS_RELEASE_ID="${OS_RELEASE_ID:-$(os_release_field ID 2>/dev/null || true)}"
OS_RELEASE_ID_LIKE="${OS_RELEASE_ID_LIKE:-$(os_release_field ID_LIKE 2>/dev/null || true)}"
OS_RELEASE_VERSION_ID="${OS_RELEASE_VERSION_ID:-$(os_release_field VERSION_ID 2>/dev/null || true)}"

run_privileged() {
    if [ "$(id -u)" -eq 0 ]; then
        "$@"
    elif [ "${CODEX_PRIVILEGE_HELPER:-}" = "pkexec" ]; then
        command -v pkexec >/dev/null 2>&1 || {
            echo "pkexec is required when CODEX_PRIVILEGE_HELPER=pkexec" >&2
            return 127
        }
        pkexec "$@"
    else
        "$SCRIPT_DIR/sudo-with-alert.sh" "$@"
    fi
}

info() { printf '[deps] %s\n' "$*"; }
fail() { printf '[deps][ERROR] %s\n' "$*" >&2; exit 1; }

build_path() {
    printf '%s:%s\n' "$HOME/.cargo/bin" "$PATH"
}

cargo_works_for_build() {
    PATH="$(build_path)" cargo --version >/dev/null 2>&1
}

rustc_works_for_build() {
    PATH="$(build_path)" rustc --version >/dev/null 2>&1
}

rustup_available_for_build() {
    PATH="$(build_path)" command -v rustup >/dev/null 2>&1
}

node_build_ready() {
    command -v node >/dev/null 2>&1 &&
        node "$SCRIPT_DIR/lib/verify-managed-asar.js" node >/dev/null 2>&1 &&
        command -v npm >/dev/null 2>&1 &&
        command -v npx >/dev/null 2>&1
}

install_nodesource_apt() (
    local nodejs_major="$1"
    local keyring=/usr/share/keyrings/nodesource.gpg
    local source_list=/etc/apt/sources.list.d/nodesource.list
    # Independently published in ioBroker's NodeSource APT setup and
    # cross-checked against the signed NodeSource 22.x and 24.x indexes.
    local expected_fingerprint=6F71F525282841EEDAF851B42F59B5F99B1BE0B4
    local staging_dir fingerprint

    staging_dir="$(mktemp -d)"
    trap 'rm -rf -- "$staging_dir"' EXIT
    curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
        -o "$staging_dir/nodesource.asc"
    fingerprint="$(gpg --batch --homedir "$staging_dir" --with-colons --show-keys "$staging_dir/nodesource.asc" |
        awk -F: '$1 == "pub" { keys++; primary = 1 } $1 == "sub" { primary = 0 }
                  $1 == "fpr" && primary { print $10; primary = 0 }
                  END { if (keys != 1) exit 1 }')" || fail 'Could not verify the downloaded NodeSource key'
    [ "$fingerprint" = "$expected_fingerprint" ] || fail 'Downloaded NodeSource key fingerprint does not match the pin'
    gpg --batch --homedir "$staging_dir" --dearmor --output "$staging_dir/nodesource.gpg" \
        "$staging_dir/nodesource.asc"
    run_privileged install -m 0644 "$staging_dir/nodesource.gpg" "$keyring"
    printf 'deb [signed-by=%s] https://deb.nodesource.com/node_%s.x nodistro main\n' \
        "$keyring" "$nodejs_major" | run_privileged tee "$source_list" >/dev/null
)

install_apt() {
    local nodejs_major="${NODEJS_MAJOR:-24}"
    local bootstrap_node=0 active_node
    case "$nodejs_major" in
        22|24) ;;
        *) fail "NODEJS_MAJOR must be one of: 22, 24" ;;
    esac
    if ! node_build_ready; then
        bootstrap_node=1
        active_node="$(command -v node || true)"
        if [ -n "$active_node" ]; then
            case "$(readlink -f -- "$active_node")" in
                /usr/bin/node|/bin/node) ;;
                *) fail 'Select a supported Node.js toolchain with npm and npx on PATH before bootstrapping; APT cannot repair the active non-system Node.js.' ;;
            esac
        fi
    fi
    run_privileged apt-get update -qq
    run_privileged env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-remove \
        bash ca-certificates curl dpkg-dev g++ gcc git gnupg jq make \
        pkg-config python3 rpm rpm2cpio tar unzip util-linux xz-utils
    if [ "$bootstrap_node" -eq 1 ]; then
        install_nodesource_apt "$nodejs_major"
        run_privileged apt-get update -qq
        run_privileged env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-remove nodejs ||
            fail 'Could not install Node.js without removing packages. Resolve the APT error or select a supported Node.js toolchain with npm and npx on PATH.'
    else
        info 'Using the supported Node.js, npm and npx already on PATH.'
    fi
}

install_dnf() {
    run_privileged dnf install -y bash ca-certificates curl dpkg gcc gcc-c++ git \
        gnupg2 make nodejs npm python3 rpm-build tar unzip util-linux xz
}

install_zypper() {
    run_privileged zypper --non-interactive install \
        bash ca-certificates curl dpkg gcc gcc-c++ git gpg2 make nodejs npm \
        python3 rpm-build tar unzip util-linux xz
}

install_pacman() {
    local -a packages=(
        base-devel ca-certificates curl dpkg git gnupg nodejs npm python
        tar unzip util-linux xz zstd
    )
    local rust_package

    # Match bootstrap-native's Rust resolution order. A user-local rustup
    # proxy can shadow a working distro Cargo once $HOME/.cargo/bin is
    # prepended for the native build.
    rust_package="$(PATH="$(build_path)" pacman_rust_bootstrap_package)"
    if [ -n "$rust_package" ]; then
        packages+=("$rust_package")
    fi

    if pacman_dependencies_installed "${packages[@]}"; then
        info 'pacman dependencies already installed; skipping system upgrade.'
        return 0
    fi

    run_privileged pacman -Syu --noconfirm --needed "${packages[@]}"
}

install_emerge() {
    local -a missing=()
    local atom
    for atom in app-shells/bash app-misc/ca-certificates net-misc/curl \
        app-arch/dpkg dev-vcs/git app-crypt/gnupg dev-build/make \
        '>=net-libs/nodejs-22.12.0[npm]' dev-lang/python sys-apps/util-linux app-arch/xz-utils; do
        if [ -z "$(portageq match / "$atom")" ]; then
            missing+=("$atom")
        fi
    done
    if [ "${#missing[@]}" -eq 0 ]; then
        info 'Gentoo build dependencies already installed; skipping emerge.'
    else
        run_privileged emerge --noreplace --oneshot "${missing[@]}"
    fi
}

install_emerge_feature_dependencies() {
    local plan atoms atom
    local -a missing=()
    plan="$(node "$SCRIPT_DIR/lib/gentoo-feature-support.js" --preflight)"
    printf '%s\n' "$plan" | python3 "$SCRIPT_DIR/lib/validate-gentoo-dependencies.py"
    atoms="$(printf '%s\n' "$plan" | node -e 'let input="";process.stdin.on("data",c=>input+=c).on("end",()=>console.log(JSON.parse(input).dependencies.bootstrap.join("\n")))')"
    while IFS= read -r atom; do
        [ -n "$atom" ] || continue
        if [ -z "$(portageq match / "$atom")" ]; then
            missing+=("$atom")
        fi
    done <<< "$atoms"
    if [ "${#missing[@]}" -gt 0 ]; then
        # Unlike --noreplace, allow replacement when an installed package does
        # not meet a feature's version, slot or USE requirements. Do not weaken
        # the user's keyword/license/USE policy or add these tools to world.
        run_privileged emerge --oneshot --update "${missing[@]}"
    else
        info 'Gentoo feature build dependencies already installed; skipping emerge.'
    fi
}

composed_cli_enabled() {
    grep -Eq '^(structured-user-decisions|project-codex-skills-only)$' <<< "$1"
}

install_rust() {
    local enabled_features="$1" required_rust
    if composed_cli_enabled "$enabled_features"; then
        required_rust="$(<"$SCRIPT_DIR/../linux-features/structured-user-decisions/rust-toolchain-version")"
        if ! cargo_works_for_build || [[ "$(PATH="$(build_path)" rustc --version 2>/dev/null)" != "rustc $required_rust "* ]]; then
            rustup_available_for_build || fail "Install rustup first. The release profile requires rustc $required_rust."
            PATH="$(build_path)" rustup toolchain install "$required_rust" --profile minimal
            PATH="$(build_path)" rustup run "$required_rust" cargo --version >/dev/null
        fi
        info 'Use export PATH="$HOME/.cargo/bin:$PATH" in the shell that builds Rosterloom.'
        info "Use export RUSTUP_TOOLCHAIN=$required_rust in that same shell."
        return 0
    fi
    cargo_works_for_build && rustc_works_for_build && return 0

    rustup_available_for_build || {
        info 'Rust is only required for the updater and retained native feature helpers.'
        info 'Install Rust or rustup for your distribution, then rerun this script.'
        return 0
    }

    PATH="$(build_path)" rustup toolchain install stable --profile minimal
    PATH="$(build_path)" rustup default stable
    cargo_works_for_build || fail 'Cargo is unavailable after Rust toolchain setup.'
    rustc_works_for_build || fail 'rustc is unavailable after Rust toolchain setup.'
}

manager="$(detect_package_manager)"
case "$manager" in
    emerge) install_emerge ;;
    apt) install_apt ;;
    dnf|dnf5) install_dnf ;;
    zypper) install_zypper ;;
    pacman) install_pacman ;;
    rpm-ostree)
        fail 'Use a toolbox/distrobox build environment on rpm-ostree systems.'
        ;;
    *) fail "unsupported package manager: ${manager:-unknown}" ;;
esac

for command in bash curl dpkg-deb gpgv node npm npx python3 sha256sum tar; do
    command -v "$command" >/dev/null 2>&1 || fail "required command is unavailable after bootstrap: $command"
done

node "$SCRIPT_DIR/lib/verify-managed-asar.js" node || fail 'Install a supported Node.js version and rerun bootstrap'
enabled_features="$(node "$SCRIPT_DIR/lib/linux-features.js" --enabled)"
if [ "$manager" = apt ] && composed_cli_enabled "$enabled_features"; then
    run_privileged env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-remove libssl-dev
fi
install_rust "$enabled_features"

if [ "$manager" = emerge ]; then
    install_emerge_feature_dependencies
fi

info "ready: node $(node --version), architecture $(uname -m)"
