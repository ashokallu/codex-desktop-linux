# Validation playbook

## Test selection and coordination

Choose validation before running or assigning it. Name the behavior covered,
the test command, its owner, and the source revision it will exercise. Start
with the smallest existing tests that cover the change and its meaningful
failure cases. Documentation or reversible presentation-only changes need
only the checks that can detect a relevant error. For changes across modules,
include focused integration or contract tests for the changed seams. Security,
isolation, recovery and data-integrity changes also need relevant refusal and
failure cases. Packaging and installed-app checks require their own authorized
build or installation; a source test is not a substitute.

Run ACP tests serially. The tests spawn processes and use Unix sockets.
Keep source test results separate from package and desktop checks.


## Fast source checks

```bash
bash -n install.sh scripts/lib/*.sh launcher/start.sh.template
bash tests/scripts_smoke.sh
node --test scripts/lib/upstream-linux-package.test.js
node --test scripts/patch-linux-window-ui.test.js scripts/lib/linux-features.test.js linux-features/*/test.js
cargo test -p codex-update-manager
cargo clippy -p codex-update-manager --all-targets -- -D warnings
```

## Source-security matrix

Cover valid, corrupt, unsigned, and wrong-key `InRelease`; `Packages` digest
mismatch; package digest mismatch; wrong name/version/architecture; unsupported
architecture; and incomplete official payload. These are unit-tested with local
fixtures and fail closed.

## Baseline build

Build with `features.example.json`, inspect `.codex-linux/build-info.json`, and
compare the official and staged `resources/app.asar` hashes. Confirm no runtime
replacement, external CLI, or local content server appears in the staged tree.
The hashes must match when neither required core nor enabled feature descriptors
exist. Otherwise inspect core/feature outcomes and hashes in the patch report;
an unchanged report must retain the official archive. Empty feature selection
alone does not guarantee equality. The custom output package's ASAR must match
its staged copy.
Confirm the desktop name is **Rosterloom**, its icon has the community
mark, and the package and launcher are `rosterloom`.

Smoke-test login, project open, terminal, file picker, URI launch, tray,
notifications, clean quit, and a second launch on GNOME Wayland, KDE Wayland,
and X11. Verify official/custom coexistence and shared-profile single-instance
behavior.

When upgrading an installation made by the former Linux port, also exercise the
recognized Browser/Chrome cache migration. Confirm the official clients use
`/tmp/codex-browser-use`, the Chrome app-server parent is not group-writable,
and unrelated/user-authored plugin caches are unchanged.

## Features

Build every retained feature independently and run its adjacent test. Enabled
drift must reject a candidate; disabled drift must not be probed. Retired IDs
are ignored and arbitrary unknown IDs fail.

## Package matrix

Inspect deb, RPM, pacman, AppImage, and Nix outputs on both architectures. Check
official ELF/runtime payload, dependencies, desktop identity, AppArmor path,
updater payload, and absence of official package-manager configuration.
AppImage must never inject `--no-sandbox`.

## Updater

Test new/unchanged releases, interrupted download, trust failures,
build-while-running, promotion-after-exit, rollback, cleanup, and state-schema
migration without losing installed/rollback artifacts.

## Direct ACP backend gate

For an ACP implementation change, exercise the affected adapter route
directly on the source being built before relying on the Desktop UI or
package verification. Record the route, selected model and access mode, and
the observed result. Provider calls require separate authorization. Report
provider-free checks and live adapter results separately.

## ACP child-task feature suites

Use the [scripted build checkpoints](../../.codex/skills/codex-desktop-custom-build/references/scripted-build-checkpoints.md)
for an authorized package build. Run the relevant ACP suites for the changed
behavior and keep source, package and installed results separate.

The `linux-features/acp-task-ui/*.test.mjs` suites are **not** covered by
`ci-local.sh core`. Run them from the **repository root** — several
resolve fixtures relative to the working directory, and running them from
`linux-features/acp-task-ui/` produces dozens of spurious failures:

```bash
node --test --test-concurrency=1 --test-timeout=600000 $(ls linux-features/acp-task-ui/*.test.mjs)
node --test --test-concurrency=1 scripts/acp/*.test.mjs
```

`--test-concurrency=1` is not a precaution that can be relaxed. These suites
spawn processes, own Unix sockets and build sandboxes, and Node's default
worker count is one per CPU. On a many-core machine a parallel run makes them
observe each other's load, and they then report failures that no single file
reproduces: a writer-scope suite loses a `/proc` entry, a launch suite sees an
incomplete owned process group, and a file-level failure appears with no
detail. Those are load symptoms. Re-run the failing file alone before
treating any of them as a regression, and keep the serial invocation for the
suite itself.

The confined-egress dial contract is enforced by this command:

```bash
node --test --test-concurrency=1 $(ls linux-features/acp-task-ui/*connect-proxy*.test.mjs \
  linux-features/acp-task-ui/host-claude-connect-proxy.test.mjs \
  linux-features/acp-task-ui/host-pi-*-connect-proxy.test.mjs)
```

`--test-timeout=600000` bounds a file rather than the run, so a long-running
file reports as a stuck file instead of killing the whole command. The ACP
suites take several minutes; several tests are long-running by design.

The generic runner `scripts/ci/run-node-checks.sh` takes the same kind of
knobs for the same reason: `NODE_TEST_CONCURRENCY` (default 4, `0` for Node's
own default), `NODE_TEST_TIMEOUT_SECONDS` and `NODE_TEST_KILL_AFTER_SECONDS`.
Its fixed worker count makes local runs comparable across machines. The runner
selects tracked `*.test.js` files and nested `test.js` files. The
[public workflow](../../.github/workflows/ci.yml) lists its own source and
fixture checks explicitly.
