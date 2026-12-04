# Build and packaging

On Ubuntu, `make build-app` produces the checkout app in `codex-app/`.
`make deb` packages it as `dist/rosterloom_<version>_<arch>.deb`. Use
`make deb PACKAGE_WITH_UPDATER=0` for manual updates. Both variants check
the staged launcher, desktop entry, AppArmor profile, installed file
ownership and effective feature configuration before writing the archive. The guarded build workflow repeats
the layout check on the extracted managed package during verification.

For a first build, follow the step-by-step
[Ubuntu 24.04 build guide](build-ubuntu-24.04.md). This page is the reference.
With the release profile, prepare the pinned CLI and scope gate before
`make build-app`, and record the helper inputs before `make deb`.

## Prerequisites

Baseline builds require Bash, curl, `gpgv`, `dpkg-deb`, Node.js 22.12 or newer, npm, npx,
Python 3, SHA-256 utilities, tar, make, and a C/C++ toolchain. The release
profile also requires **Rust 1.99.1** for the source-pinned CLI. Install Rustup
before running dependency bootstrap if the exact toolchain is absent. Ubuntu
24.04's distribution compiler does not satisfy the CLI pin. The script
installs the pinned toolchain with Rustup when needed. On APT systems, it also
installs `libssl-dev` when the selected features use the source-pinned CLI, and
`jq` for the package verification tools.

```bash
bash scripts/install-deps.sh
```

The Ubuntu 24.04 preview uses APT. Gentoo and Nix/NixOS are unsupported. On
rpm-ostree systems, build inside Toolbox or Distrobox and copy the resulting
AppImage or native package out. Debian-derived systems reuse
Node.js 22.12 or newer when `npm` and `npx` are on `PATH`. Otherwise the script
uses the NodeSource repository with a separately pinned key fingerprint. APT
runs with `--no-remove`, so a conflict stops the script instead of removing
packages. The script verifies the downloaded key before installing it. On apt systems,
`NODEJS_MAJOR=22` or `24` selects the NodeSource release line.

If you install dependencies manually, use `scripts/install-deps.sh` as the
authoritative package list. At minimum, the source verifier needs Bash, curl,
GnuPG, `dpkg-deb`, Node.js 22.12 or newer, Python 3, SHA-256 tools, tar, and `xz`; native
packaging additionally needs the target format's package builder.

## Build the application tree

### Prepare the release profile

After installing the prerequisites, select the recorded Rust toolchain in
a clean checkout. Keep the same shell for preparation and packaging.

```bash
export PATH="$HOME/.cargo/bin:$PATH"
export RUSTUP_TOOLCHAIN="$(cat linux-features/structured-user-decisions/rust-toolchain-version)"
rustc --version
```

Prepare the source-pinned CLI and ACP
scope gate required by the default profile. Run these commands from the root of
a clean checkout. The scope-gate builder refuses to overwrite an existing
output. Reuse that output only with the digest and source commit you recorded
when you built it.

```bash
export TMPDIR="${XDG_CACHE_HOME:-$HOME/.cache}/rosterloom-build/tmp"
mkdir -p "$TMPDIR"
linux-features/structured-user-decisions/build-source.sh
linux-features/acp-task-ui/host-scope-gate/build.sh
git rev-parse HEAD
sha256sum linux-features/acp-task-ui/host-scope-gate/target/release/codex-acp-scope-gate
```

Replace the placeholders below with the CLI SHA-256 printed by its builder,
the gate SHA-256, and the full commit of the clean checkout used to build the
gate. Keep these exports in the shell you use for the app and package steps.
Record the values at preparation time and reuse them for verification.

```bash
export CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256='<CLI SHA-256>'
export CODEX_NATIVE_HELPER_SOURCES='{"acp-scope-gate":{"sha256":"<gate SHA-256>","sourceCommit":"<full source commit>"}}'
make build-app
```

`make build-app` prepares the remaining enabled native helpers before the
installer resolves and verifies the latest signed stable package for the host
architecture. Calling `./install.sh` directly expects the helper inputs to be
prepared already. For a custom profile, prepare the CLI when
`structured-user-decisions` or `project-codex-skills-only` is enabled, and the
scope gate when `acp-task-ui` is enabled.

This is a Linux `.deb`-only source pipeline. Retired source inputs and
compatibility variables are rejected rather than emulated; the official
Electron runtime and native modules are preserved directly.

Use an already-downloaded package to avoid downloading the package body again:

```bash
./install.sh /path/to/chatgpt_<version>_<arch>.deb
UPSTREAM_DEB=/path/to/chatgpt_<version>_<arch>.deb make build-app
```

Local packages are verified against the same signed stable metadata:
the pinned key authenticates `InRelease`, its digest authenticates `Packages`,
and the indexed size/SHA-256 and package control fields must match the local
file. Only metadata is fetched; the package body is reused.

All builds verify without prompting or reading user input, whether or not a
terminal is attached. The supported compatibility baseline remains the latest
signed stable package.

Local verification failures distinguish an unavailable or invalid signed index
from a package that does not match the current signed stable release. They
retain the technical cause; the failure stops the build.

Source package formats from the retired build architecture are rejected with a
clear error and have no compatibility fallback.

Inspection writes reports without promoting an app:

```bash
make inspect-upstream
```

Generated metadata under `.codex-linux/build-info.json` uses schema v2 and
records the upstream package version, architecture, repository path and
SHA-256, plus the effective feature configuration digest. Before sharing build
evidence, record the source commit, helper inputs, signed upstream package
identity and resulting artifact SHA-256. These commands follow signed stable
at build time. Re-running them after the index advances may use a different
package, and a saved package body still has to match the current signed index.
Successful verification records `verified` in
`upstreamLinuxPackage.signatureVerification`, including when `UPSTREAM_DEB`
supplies the package body. Missing records have status `unknown`. The inherited
Nix recipe also uses the signed-metadata verifier. Its fixed hash does not
replace that check. [Nix status](nix.md)

### Record helper inputs and package

For a clean source build that you just prepared without prebuilt helper
overrides, record the eight staged helper inputs before managed packaging.
The command records your source-built attestation and checks the staged app's
source commit, effective profile digest, and previously recorded CLI and scope
gate digests. These hashes are comparison data for guarded rebuilds. Keep
independent per-helper records for prebuilt inputs.

```bash
helper_sources="$(node scripts/record-release-helpers.mjs --attest-source-built ./codex-app)"
export CODEX_NATIVE_HELPER_SOURCES="$helper_sources"
make deb PACKAGE_WITH_UPDATER=1
```

Use `PACKAGE_WITH_UPDATER=0` for manual updates. Keep the preparation and
helper exports in this shell. Record the exact package version, updater
choice, packaging command, and artifact SHA-256 for a candidate.

## Running the generated app

Run the staged application without installing it:

```bash
make run-app
```

This executes `codex-app/start.sh`. The wrapper sets the Rosterloom desktop
identity, loads enabled feature hooks, and forwards arguments and URIs to the
official `ChatGPT` executable. It does not provide a second single-instance,
tray, window, or lifecycle implementation.

Useful diagnostics:

```bash
./codex-app/start.sh --help
./codex-app/start.sh --diagnose
```

## Baseline ASAR invariant

`linux-features/features.example.json` contains no enabled features. For that
configuration, enabled-feature descriptors are empty; required core descriptors
are still discovered independently. The installer skips ASAR extraction only
when both sets are empty:

| Required core descriptors | Enabled feature descriptors | ASAR handling |
|---|---|---|
| None | None | No extraction; preserve the official input ASAR byte-for-byte |
| Present | None | Extract a temporary copy and run core descriptors |
| None | Present | Extract a temporary copy and run feature descriptors |
| Present | Present | Extract a temporary copy and run both sets |

Entering the patch flow does not necessarily change bytes. The patch report
records core and feature outcomes and the official-input/staged ASAR hashes.
If no descriptor reports a change, the installer keeps the original archive;
otherwise it repacks deterministically. An enabled feature drift blocks
candidate acceptance. Do not infer a permanently empty core registry from an
empty feature configuration.

Compare `resources/app.asar` in the verified official `.deb` with the staged
app's copy to audit patching. Separately, the copy inside a custom output
package must match that output's staged ASAR; this packaging comparison does
not imply equality with the official input when patches changed it.

## Package formats

First build `codex-app/`, then choose an output:

```bash
make deb
make rpm
make pacman
make appimage
```

For an installed native build, `make setup-native` is only the optional-feature
wizard, `make install-native` performs build/package/install, and
`make bootstrap-native` first installs build dependencies and then performs the
same installation flow. Before either combined installation command,
[prepare the release profile](#prepare-the-release-profile) and
[record the required helper inputs](#record-helper-inputs-and-package).
Both the pinned Codex CLI and ACP scope gate are required for the default
Rosterloom profile.

Shared payload logic lives in `scripts/lib/package-common.sh`. Native packages
install to `/opt/rosterloom`, provide `/usr/bin/rosterloom`, install a
separate **Rosterloom** desktop entry and community-marked icon, and may
include the updater service and its packaged build inputs. The service is off
on fresh installs. [Updater guide](updater.md)
Their dependency declarations correspond to libraries required by the official
ELF runtime. They do not install OpenAI's repository configuration.

The deb package uses the upstream dependency baseline. RPM and pacman templates
map those library capabilities to their distribution names. Native packages
adapt the upstream AppArmor policy to `/opt/rosterloom/ChatGPT`.

Initial managed Debian packaging installs `@electron/asar` 4.3.4 and its
dependencies from the checked-in npm lockfile with lifecycle scripts disabled.
The packager records the staged file digest and runs the staged launcher with
the app's bundled Node on PATH. The updater verifies the retained files before
use. It verifies them again when carrying them into the next package, using
the new app's bundled Node to probe the launcher. This route works without npm
or npx on the installed system. Repackage a pre-release builder that predates
the retained-file digest before using this managed update path.

AppImage carries the staged application's CLI and keeps the launcher sandbox
checks. The release profile stages a source-pinned CLI. Systems that prohibit
unprivileged user namespaces receive a diagnostic. On AppArmor-enabled hosts,
Debian package configuration reports profile load failures and can be retried
after the parser error is resolved.

### Package selection and installation

On Ubuntu 24.04, `make package` selects the Debian format and `make install`
installs the matching local Rosterloom package from `dist/`. Follow the [release preparation](#prepare-the-release-profile) and
[helper recording and packaging](#record-helper-inputs-and-package) steps
first. `make install` uses APT to resolve dependencies for the local
Debian artifact.

For manual-update packages that omit the service and update-builder:

```bash
PACKAGE_WITH_UPDATER=0 make package
```

### AppImage local self-build

```bash
make build-app
make appimage
```

The result is written under `dist/`. It is not system-installed and does not
include the native-package update manager. Delete the AppImage to uninstall it.
The official runtime libraries and the CLI selected by the build remain
inside the payload. The launcher still enforces the sandbox policy.

## Make target reference

| Target | Purpose |
|---|---|
| `make build-app` | Build `codex-app/` from signed stable metadata or `UPSTREAM_DEB` |
| `make inspect-upstream` | Verify and report without promoting an app tree |
| `make rebuild` | Build a side-by-side candidate |
| `make rebuild-install` | Build and transactionally replace the generated app |
| `make setup-native` | Configure optional features only |
| `make bootstrap-native` | Install dependencies, build, package, and install |
| `make install-native` | Build helpers/app/package and install for this distro |
| `make update-native` | Fast-forward the checkout and perform a native reinstall |
| `make run-app` | Run the generated app tree |
| `make deb\|rpm\|pacman\|appimage` | Build a specific artifact |
| `make clean-dist` | Remove generated package outputs |
| `make clean-state` | Remove updater config/state/cache; rollback is lost |

## Build variables and parallelism

| Variable | Default | Effect |
|---|---|---|
| `UPSTREAM_DEB` | signed stable discovery | Reuse a local package body; signed stable metadata verification is required |
| `APP_DIR` | `./codex-app` | Generated active app directory |
| `NEXT_APP_DIR` | `./codex-app-next` | Side-by-side candidate directory |
| `PACKAGE_WITH_UPDATER` | `1` on Ubuntu | Include the native updater when supported |
| `PACKAGE_VERSION` | UTC build timestamp | Override wrapper package version for release work |
| `MAX_BUILD_THREADS` | `0` | Limit Cargo and package-compression jobs; `0` uses tool defaults |
| `DEB_COMPRESSION` | `xz` | Use `zstd` for a faster Ubuntu rapid-alpha `.deb`; the default remains xz |
| `CODEX_LINUX_FEATURES_CONFIG` | `features.json`, then `features.release.json`, then `features.example.json` | Override the configuration path |

Example:

```bash
MAX_BUILD_THREADS=4 PACKAGE_WITH_UPDATER=0 make install-native
```

### Fast Ubuntu `.deb` iteration

For a local rapid-alpha loop, pin the branch/base, enabled-feature snapshot,
and an official `.deb` whose version, architecture, and SHA-256 were already
established through signed repository metadata. Recheck that file's hash on
each iteration. `UPSTREAM_DEB` then reuses those exact bytes instead of
downloading the package again; a local `.deb` by itself is not a trust root.
Use `CODEX_LINUX_FEATURES_CONFIG` to point at a separate feature-only config
without changing the user's `linux-features/features.json`.

Build a non-running generated candidate first. A JavaScript-only feature does
not require Cargo helpers. Keep the existing `target/`, Cargo registry, and npm
caches across iterations; do not run `cargo clean`, `make clean-dist`, or cache
cleaners as a routine build step. Cargo recompiles only invalidated inputs,
and the ASAR extractor uses a pinned version so npm can reuse its cache.
Package once the candidate is ready and source provenance is committed clean.

On Ubuntu, `DEB_COMPRESSION=zstd make deb` selects zstd level 3 for a faster
local alpha package. The default `make deb` remains xz. Keep the updater in the
package; `PACKAGE_WITH_UPDATER=0` changes installed behavior and is not a build
speed flag. Neither compression mode skips package verification. Agent-run
materializing commands still require the guarded build runner and its current
storage/runtime preflight; a candidate build does not authorize installation
or app restart.

## Update-builder payload

`stage_update_builder_bundle()` in
[`scripts/lib/package-common.sh`](../scripts/lib/package-common.sh) assembles
the minimal rebuild payload under `/opt/rosterloom/update-builder/` in native
package staging. It contains only source verification/extraction,
feature selection/descriptors/resources, the ASAR toolchain, package templates,
required build helpers, already staged release executables for enabled
native features, and the staged `launcher/sigchld-guard/prebuilt/`
`libcodex-sigchld-guard.so` so updater rebuilds need no C compiler. It
excludes the full repository, Cargo workspaces, and disabled features, and
never contains an app-runtime Node installation.

## Cross-format validation

Payload, launcher, updater, feature framework, or package-common changes affect
all formats unless explicitly scoped. Run:

```bash
bash tests/scripts_smoke.sh
./scripts/ci-local.sh pr
./scripts/ci-local.sh all
```

Inspect the final packages for the `ChatGPT` ELF, the ASAR identity/report
contract above, bundled commands, desktop files, AppArmor policy, update-builder,
and absence of upstream package-manager configuration.

Package inspection should also confirm the payload architecture matches the
builder (`amd64` or `arm64`), the desktop entry says **Rosterloom**, and
the package neither installs nor depends on OpenAI's APT source or maintainer
scripts.
