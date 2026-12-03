SHELL := bash
.SHELLFLAGS := -eu -o pipefail -c

APP_DIR ?= $(CURDIR)/codex-app
NEXT_APP_DIR ?= $(CURDIR)/codex-app-next
REBUILD_REPORT_DIR ?= $(CURDIR)/dist-next/rebuild
UPSTREAM_DEB ?=
PACKAGE_NAME := rosterloom
PACKAGE_FORMAT_DETECTOR := $(CURDIR)/scripts/lib/detect-package-format.sh
PACKAGE_WITH_UPDATER ?= $(if $(filter ebuild,$(shell "$(PACKAGE_FORMAT_DETECTOR)")),0,1)
MAX_BUILD_THREADS ?= 0
MAX_BUILD_THREADS_VALUE := $(strip $(MAX_BUILD_THREADS))
MAX_BUILD_THREADS_ENABLED := $(filter-out 0,$(MAX_BUILD_THREADS_VALUE))
CARGO_JOBS_ARG = $(if $(MAX_BUILD_THREADS_ENABLED),--jobs $(MAX_BUILD_THREADS_VALUE),)
RPM_BINARY_PAYLOAD ?= $(if $(MAX_BUILD_THREADS_ENABLED),w19T$(MAX_BUILD_THREADS_VALUE).zstdio,)
DEB_GLOB := $(CURDIR)/dist/$(PACKAGE_NAME)_*.deb
RPM_GLOB := $(CURDIR)/dist/$(PACKAGE_NAME)-*.rpm
PACMAN_GLOB := $(CURDIR)/dist/$(PACKAGE_NAME)-[0-9]*.pkg.tar.*
.DEFAULT_GOAL := help
.PHONY: native-preflight native-bootstrap-preflight package-native-install check-maintainer-workflows

UPSTREAM_ARG = $(if $(strip $(UPSTREAM_DEB)),"$(UPSTREAM_DEB)",)

define resolve_package_format
format="$$("$(PACKAGE_FORMAT_DETECTOR)")"; \
case "$$format" in deb|rpm|pacman|ebuild) ;; *) echo 'No supported native package format found.' >&2; exit 1 ;; esac
endef

.PHONY: help check test ci-pr ci-all build-updater maybe-build-updater build-native-feature-helpers update rebuild rebuild-install inspect-upstream build-app build-app-fresh setup-native guided-install bootstrap-native install-native update-native rebuild-next run-app deb rpm pacman gentoo appimage package install service-enable service-status clean-dist clean-state

help:
	@printf '\nRosterloom from the official OpenAI Linux package\n\n'
	@printf '  %-20s %s\n' 'make build-app' 'Build codex-app/ from the signed stable index'
	@printf '  %-20s %s\n' 'make rebuild' 'Build a side-by-side candidate'
	@printf '  %-20s %s\n' 'make rebuild-install' 'Build and transactionally replace codex-app/'
	@printf '  %-20s %s\n' 'make inspect-upstream' 'Verify and inspect without promoting an app'
	@printf '  %-20s %s\n' 'make setup-native' 'Configure optional Linux features'
	@printf '  %-20s %s\n' 'make guided-install' 'Choose features, then build, package, and install'
	@printf '  %-20s %s\n' 'make bootstrap-native' 'Install build dependencies, build, package, install'
	@printf '  %-20s %s\n' 'make install-native' 'Build, package, and install for this distro'
	@printf '  %-20s %s\n' 'make deb|rpm|pacman|gentoo' 'Build a native package in dist/'
	@printf '  %-20s %s\n' 'make appimage' 'Build the AppImage in dist/'
	@printf '  %-20s %s\n' 'make ci-all' 'Run the complete local CI suite'
	@printf '  %-20s %s\n' 'make check-maintainer-workflows' 'Test saved builds, admissions, owner terminals and evidence retention'
	@printf '\nVariables:\n  UPSTREAM_DEB=/path/to/chatgpt_<version>_<arch>.deb\n  PACKAGE_WITH_UPDATER=0\n  MAX_BUILD_THREADS=8\n\n'

check:
	cargo check $(CARGO_JOBS_ARG) -p codex-update-manager

test:
	cargo test $(CARGO_JOBS_ARG) -p codex-update-manager

check-maintainer-workflows:
	node scripts/check-maintainer-workflows.mjs

ci-pr:
	./scripts/ci-local.sh pr

ci-all:
	./scripts/ci-local.sh all

build-updater:
	cargo build $(CARGO_JOBS_ARG) --release -p codex-update-manager

maybe-build-updater:
	@case "$(PACKAGE_WITH_UPDATER)" in 0|false|no|off) echo '[make] updater omitted' ;; *) $(MAKE) build-updater ;; esac

build-native-feature-helpers:
	@set -e; enabled="$$(node scripts/lib/linux-features.js --enabled)"; \
	has() { printf '%s\n' "$$enabled" | grep -Fxq "$$1"; }; \
	require_exec() { [ -n "$$2" ] && [ -f "$$2" ] && [ ! -L "$$2" ] && [ -x "$$2" ] || { printf 'Missing executable %s: %s\n' "$$1" "$$2" >&2; exit 1; }; }; \
	if has structured-user-decisions || has project-codex-skills-only; then \
		require_exec 'for the pinned Codex CLI (run linux-features/structured-user-decisions/build-source.sh first)' "$${CODEX_STRUCTURED_USER_DECISIONS_SOURCE:-linux-features/structured-user-decisions/target/release/codex}"; \
		[ -n "$${CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256:-}" ] || { printf '%s\n' 'Set CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256 to the independently recorded CLI digest before building.' >&2; exit 1; }; \
	fi; \
	if has acp-task-ui; then \
		require_exec 'for the ACP scope gate (run linux-features/acp-task-ui/host-scope-gate/build.sh first)' "$${CODEX_HOST_SCOPE_GATE_SOURCE:-linux-features/acp-task-ui/host-scope-gate/target/release/codex-acp-scope-gate}"; \
	fi; \
	if has computer-use-linux; then \
		if [ -n "$${CODEX_COMPUTER_USE_BINARY_SOURCE:-}$${CODEX_COMPUTER_USE_COSMIC_BINARY_SOURCE:-}$${CODEX_COMPUTER_USE_INDICATOR_BINARY_SOURCE:-}" ]; then \
			require_exec CODEX_COMPUTER_USE_BINARY_SOURCE "$${CODEX_COMPUTER_USE_BINARY_SOURCE:-}"; \
			require_exec CODEX_COMPUTER_USE_COSMIC_BINARY_SOURCE "$${CODEX_COMPUTER_USE_COSMIC_BINARY_SOURCE:-}"; \
			require_exec CODEX_COMPUTER_USE_INDICATOR_BINARY_SOURCE "$${CODEX_COMPUTER_USE_INDICATOR_BINARY_SOURCE:-}"; \
		else cargo build $(CARGO_JOBS_ARG) --release -p codex-computer-use-linux --bin codex-computer-use-linux --bin codex-computer-use-cosmic --bin codex-computer-use-indicator; fi; \
	fi; \
	if has global-dictation || has wayland-global-shortcuts; then \
		if [ -n "$${CODEX_GLOBAL_DICTATION_LINUX_SOURCE:-}" ]; then require_exec CODEX_GLOBAL_DICTATION_LINUX_SOURCE "$$CODEX_GLOBAL_DICTATION_LINUX_SOURCE"; \
		else cargo build $(CARGO_JOBS_ARG) --release --manifest-path global-dictation-linux/Cargo.toml --target-dir global-dictation-linux/target; fi; \
	fi; \
	if has pet-overlay; then cargo build $(CARGO_JOBS_ARG) --release --manifest-path linux-features/pet-overlay/kwin-helper/Cargo.toml; fi; \
	if has read-aloud-mcp; then \
		if [ -n "$${CODEX_LINUX_READ_ALOUD_MCP_SOURCE:-}" ]; then require_exec CODEX_LINUX_READ_ALOUD_MCP_SOURCE "$$CODEX_LINUX_READ_ALOUD_MCP_SOURCE"; \
		else cargo build $(CARGO_JOBS_ARG) --release -p codex-read-aloud-linux; fi; \
	fi; \
	if has chronicle-skysight || has record-and-replay; then \
		if [ -n "$${CODEX_RECORD_REPLAY_LINUX_SOURCE:-}" ]; then require_exec CODEX_RECORD_REPLAY_LINUX_SOURCE "$$CODEX_RECORD_REPLAY_LINUX_SOURCE"; \
		else cargo build $(CARGO_JOBS_ARG) --release -p codex-record-replay-linux; fi; \
	fi; \
	if has mcp-helper-reaper; then \
		if [ -n "$${CODEX_MCP_HELPER_REAPER_SOURCE:-}" ]; then require_exec CODEX_MCP_HELPER_REAPER_SOURCE "$$CODEX_MCP_HELPER_REAPER_SOURCE"; \
		else cargo build $(CARGO_JOBS_ARG) --release --manifest-path linux-features/mcp-helper-reaper/reaper/Cargo.toml; fi; \
	fi

update: rebuild-install

rebuild:
	UPSTREAM_DEB="" REBUILD_REPORT_DIR="$(REBUILD_REPORT_DIR)" CODEX_NEXT_APP_DIR="$(NEXT_APP_DIR)" \
		./scripts/rebuild-candidate.sh $(UPSTREAM_ARG)

rebuild-install:
	UPSTREAM_DEB="" REBUILD_REPORT_DIR="$(REBUILD_REPORT_DIR)" CODEX_FINAL_APP_DIR="$(APP_DIR)" \
		./scripts/rebuild-candidate.sh --install $(UPSTREAM_ARG)

inspect-upstream:
	@node scripts/lib/verify-managed-asar.js node
	UPSTREAM_DEB="" ./install.sh --inspect --report-dir "$(REBUILD_REPORT_DIR)" $(UPSTREAM_ARG)

build-app build-app-fresh: build-native-feature-helpers
	@node scripts/lib/verify-managed-asar.js node
	UPSTREAM_DEB="" CODEX_INSTALL_DIR="$(APP_DIR)" ./install.sh $(UPSTREAM_ARG)

setup-native:
	bash scripts/bootstrap-wizard.sh

guided-install:
	./install-community

native-preflight:
	@if [ "$$($(PACKAGE_FORMAT_DETECTOR))" = ebuild ]; then PACKAGE_WITH_UPDATER="$(PACKAGE_WITH_UPDATER)" bash scripts/build-gentoo.sh --preflight; fi

native-bootstrap-preflight:
	@if [ "$$($(PACKAGE_FORMAT_DETECTOR))" = ebuild ]; then PACKAGE_WITH_UPDATER="$(PACKAGE_WITH_UPDATER)" bash scripts/build-gentoo.sh --preflight-bootstrap; fi

bootstrap-native: native-bootstrap-preflight
	bash scripts/install-deps.sh
	@export PATH="$$HOME/.cargo/bin:$$PATH"; \
	enabled="$$(node scripts/lib/linux-features.js --enabled)"; \
	if grep -Eq '^(structured-user-decisions|project-codex-skills-only)$$' <<< "$$enabled"; then \
	    RUSTUP_TOOLCHAIN="$$(cat linux-features/structured-user-decisions/rust-toolchain-version)"; \
	    export RUSTUP_TOOLCHAIN; \
	fi; \
	$(MAKE) install-native

install-native: native-preflight
	$(MAKE) build-app
	$(MAKE) package-native-install
	$(MAKE) install

update-native:
	git pull --ff-only
	$(MAKE) install-native

rebuild-next:
	UPSTREAM_DEB="" CODEX_INSTALL_DIR="$(NEXT_APP_DIR)" REBUILD_REPORT_DIR="$(REBUILD_REPORT_DIR)" ./install.sh $(UPSTREAM_ARG)

run-app:
	@[ -x "$(APP_DIR)/start.sh" ] || { echo 'Run make build-app first.' >&2; exit 1; }
	"$(APP_DIR)/start.sh"

deb: maybe-build-updater
	MAX_BUILD_THREADS="$(MAX_BUILD_THREADS)" PACKAGE_VERSION="$(or $(PACKAGE_VERSION),)" PACKAGE_WITH_UPDATER="$(PACKAGE_WITH_UPDATER)" ./scripts/build-deb.sh

rpm: maybe-build-updater
	MAX_BUILD_THREADS="$(MAX_BUILD_THREADS)" PACKAGE_VERSION="$(or $(PACKAGE_VERSION),)" PACKAGE_WITH_UPDATER="$(PACKAGE_WITH_UPDATER)" RPM_BINARY_PAYLOAD="$(RPM_BINARY_PAYLOAD)" ./scripts/build-rpm.sh

pacman: maybe-build-updater
	MAX_BUILD_THREADS="$(MAX_BUILD_THREADS)" PACKAGE_VERSION="$(or $(PACKAGE_VERSION),)" PACKAGE_WITH_UPDATER="$(PACKAGE_WITH_UPDATER)" ./scripts/build-pacman.sh

appimage:
	MAX_BUILD_THREADS="$(MAX_BUILD_THREADS)" PACKAGE_VERSION="$(or $(PACKAGE_VERSION),)" ./scripts/build-appimage.sh

gentoo:
	PACKAGE_WITH_UPDATER="$(if $(filter file default undefined,$(origin PACKAGE_WITH_UPDATER)),0,$(PACKAGE_WITH_UPDATER))" APP_DIR_OVERRIDE="$(APP_DIR)" bash scripts/build-gentoo.sh

package:
	@$(resolve_package_format); \
	case "$$format" in \
	  deb) $(MAKE) deb PACKAGE_WITH_UPDATER="$(PACKAGE_WITH_UPDATER)" ;; \
	  rpm) $(MAKE) rpm PACKAGE_WITH_UPDATER="$(PACKAGE_WITH_UPDATER)" ;; \
	  pacman) $(MAKE) pacman PACKAGE_WITH_UPDATER="$(PACKAGE_WITH_UPDATER)" ;; \
	  ebuild) $(MAKE) gentoo PACKAGE_WITH_UPDATER="$(PACKAGE_WITH_UPDATER)" ;; \
	esac

# The guided paths just built the source tree. Attest that exact tree before
# handing off to managed Debian packaging.
package-native-install:
	@$(resolve_package_format); \
	updater="$(PACKAGE_WITH_UPDATER)"; \
	case "$$format:$${updater,,}" in \
	  deb:|deb:1|deb:true|deb:yes|deb:on) helpers="$$(node scripts/record-release-helpers.mjs --attest-source-built "$(APP_DIR)")"; \
	    export CODEX_NATIVE_HELPER_SOURCES="$$helpers" ;; \
	esac; \
	$(MAKE) package

install:
	@latest() { "$(CURDIR)/scripts/select-latest-package.sh" "$$1"; }; \
	$(resolve_package_format); \
	case "$$format" in \
	  deb) artifact="$${DEB:-$$(latest '$(DEB_GLOB)')}"; \
	    [ -n "$$artifact" ] && [ "$$(dpkg-deb -f "$$artifact" Package)" = rosterloom ] || { echo 'Expected a Rosterloom Debian package.' >&2; exit 1; }; \
	    artifact="$$(realpath -- "$$artifact")"; \
	    "$(CURDIR)/scripts/sudo-with-alert.sh" apt-get install --no-remove -y "$$artifact" ;; \
	  rpm) artifact="$${RPM:-$$(latest '$(RPM_GLOB)')}"; [ -n "$$artifact" ]; if command -v dnf >/dev/null; then "$(CURDIR)/scripts/sudo-with-alert.sh" dnf install -y "$$artifact"; else "$(CURDIR)/scripts/sudo-with-alert.sh" rpm -Uvh "$$artifact"; fi ;; \
	  pacman) artifact="$${PKG:-$$(latest '$(PACMAN_GLOB)')}"; [ -n "$$artifact" ]; "$(CURDIR)/scripts/sudo-with-alert.sh" pacman -U --noconfirm "$$artifact" ;; \
	  ebuild) bash "$(CURDIR)/scripts/install-gentoo.sh" "$(CURDIR)/dist/gentoo/repository" ;; \
	  *) echo 'No supported package manager found.' >&2; exit 1 ;; \
	esac

service-enable:
	systemctl --user daemon-reload
	systemctl --user enable --now rosterloom-update-manager.service

service-status:
	systemctl --user status rosterloom-update-manager.service --no-pager

clean-dist:
	rm -rf "$(CURDIR)/dist"

clean-state:
	rm -rf "$$HOME/.config/rosterloom-update-manager" "$$HOME/.local/state/rosterloom-update-manager" "$$HOME/.cache/rosterloom-update-manager"
