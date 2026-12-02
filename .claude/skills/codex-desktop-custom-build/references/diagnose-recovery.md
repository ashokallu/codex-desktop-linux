# Diagnose And Recovery Lane

```text
Type: owning diagnosis lane
Use when: build, install, plugin, tool, UI, task, terminal, hook, updater, or
          post-install acceptance behaves unexpectedly
Owns: failure classification, current evidence, one changed-variable retry,
      root cause, repair location, and rebuild decision
Allowed side effects: read-only by default; authorized repair only after cause
Outputs: reproduced cause, fixed/validated cause, no-regression classification,
         or exact blocker
Next lane: feature-development, build-package, install-rollback, or cleanup
```

Read [failure signatures](failure-signatures.md) only after recording the
current symptom. Historical matches are leads, not instructions. Read
[build policy](build-policy.md) before deciding the repair/rebuild validation
scope.

When a bounded comparison proves that durable task rollout records exist but
the Desktop's projected history is missing or stale, load
[thread-history projection recovery](thread-history-projection-recovery.md).
That companion owns the forensic snapshot, offline candidate, activation and
rollback constraints; this lane retains root-cause classification and retry
control. Do not use private rollout storage for routine task coordination,
polling, child adoption or acceptance evidence.

## Evidence Order

1. Current task capability inventory and ownership.
2. Installed package/build-info/patch/resources.
3. Current process identity, launcher/runtime timestamps, hooks and logs.
4. Current custom source, feature README/tests, generated report and package.
5. Updater state and rollback.
6. Historical failure signatures.

Process-environment evidence is allowlist-only. Read only explicitly named,
non-secret keys required for the current hypothesis and return only those
keys' redacted or non-sensitive values. Never use `ps e`, `ps eww`, `env`,
`printenv`, `set`, `export -p`, a broad `/proc/*/environ` decode, or an
equivalent environment dump. If an unexpected tool result contains credential
values, stop the workflow, do not repeat or reuse them, notify the user, and
require credential rotation before resuming.

Separate:

- source/build defect;
- packaging/materialization defect;
- install/restart defect;
- old-task capability limitation;
- headed-UI/ownership mismatch;
- external/account/environment limitation; and
- bad acceptance assertion.

### Still-broken-after-build tripwire

A "same story" / "still broken" report after a build never triggers a rebuild
first. It opens with the installed-vs-built comparison: installed `dpkg`
version, `/opt/codex-desktop/.codex-linux/build-info.json` source commit,
installed ASAR markers for the claimed fix, install mtime versus running
process start times. Only when the installed app provably contains the fix and
was restarted after install does the diagnosis continue to source; otherwise
the next action is install/restart, not another build.

### Repeated composer diagnosis traps

- For a disabled composer Send with text present, compare the running and
  installed build first. Inspect only the relevant allowlisted blocked-reason
  field in current app logs, without message content or account identifiers;
  distinguish a usage-limit flag from caller, provider and transport failures.
  Do not treat one disabled reason as permission to bypass the others.

Do not weaken ownership, delivery, visibility, task, or patch integrity gates to
make a smoke pass. Retry once only after current evidence identifies one
changed variable. During rapid alpha, use
[rapid alpha lab-first proof](rapid-alpha-lab.md) to select a small executable
lab, a real system-integration lab, a hybrid route, or direct Desktop proof.
Run only the invalidated focused/compile/build/package/affected checks; defer
new tests and broad/full suites. During strict final, add the deferred tests and
run focused regression, isolated official build, full enabled build, package
verification, fresh install, and exhaustive live smoke before closure.

For a legacy `dispatch_unknown`, preserve the uncertain reservation and inspect
only content-free runtime status, broker handshake state, and secret-safe
closed logs. Never retry, adopt, replace, use Computer Use, ask for manual task
creation, or read private task storage until one changed variable proves a safe
next attempt.

Do not assume every legacy `dispatch_unknown` is response loss. If runtime
status proves Electron queued the terminal response, trace the native lifecycle
before changing transport. A user-archived bound coordinator requires an exact
archived-inventory preflight before any future Continue write and a distinct
pre-dispatch result; it never authorizes automatic unarchive, replacement, or
retry of the uncertain request. If a long read-only Wait returns one
`bound_thread_unavailable` after prior clean slices and no app, binding, or
lifecycle change, isolate the private slice boundary. Any recovery belongs
inside the same public Wait, remains same-cursor and tightly bounded, and must
exclude every write path.

Every diagnosis-sequence or rebuild-boundary answer ends with the retry rule:
no retry until the current cause is narrowed; then exactly one retry with the
identified changed variable. A stale log, binary presence, or descriptor marker
cannot supply that variable.

## ACP adapter update maintenance

When the owner asks to check or update ACP adapters, first select the exact
source or installed consumer and bind both `--feature-dir` and `--core-dir`.
`codex-desktop-acp updates` reports pins and available vendor metadata without
changing the runtime; an unavailable lookup is not proof of currency. It
reports version, runtime, reader and writer evidence separately. The MiniMax
OAuth helper has a separate pin whose installed integrity is not checked by
that report. `stage-adapters [--only …]` stages the selected source's existing
pins and checks the candidate; `--dry-run` plans only and proves no closure.
Neither runs a vendor updater. Checkout `updates` and `stage-adapters` use the
checkout by default; installed-oriented commands can prefer the installed
feature. `where` reports its own resolution, not every command's. See the
[ACP harness lifecycle](acp-harness-lifecycle.md).
Separate the global harness CLI version from Desktop's private adapter closure.
Query the official ACP registry and the adapter's package registry; do not
assume every harness has a separate adapter package. Claude and Codex currently
use private npm adapter closures, Pi uses `pi-acp`, AGY and Cursor use
registry-native servers, and Grok/OpenCode use their harness ACP paths.

Use read-only `npm view <package> version dist.integrity --json` queries for `@agentclientprotocol/claude-agent-acp`, `@agentclientprotocol/codex-acp`, and `pi-acp`. For native entries, inspect `antigravity-acp` and `cursor` at the exact `agentclientprotocol/registry` main commit with `gh api`; record that commit. Do not invent an install step for Grok, OpenCode, AGY, or Cursor when the registry shows no separate adapter artifact.

For an npm adapter update, stage the exact package under `~/.local/share/codex-desktop/acp-agents/<adapter>/<version>/` with `npm install --ignore-scripts --save-exact --prefix <absolute-version-root> <package>@<version>`. Never replace or delete the prior closure during staging. Verify registry integrity, package-lock SHA-256, adapter entry SHA-256, complete dependency-tree digest, and any bundled agent binary SHA-256. For Codex, verify the exact resolved `@openai/codex` package and platform binary too.

Update runtime and candidate pins from verified package bytes, then run focused
adapter lifecycle and access-boundary checks. Report source, staged closure,
package, installation and live behavior as separate results.

OpenCode owns its ACP service in the harness package; it has no separate adapter artifact. Keep its owner-managed global CLI separate from a private Desktop ACP compatibility closure. If a newer global version has a reproduced ACP regression, an exact earlier private version may be staged under `~/.local/share/codex-desktop/acp-agents/opencode/<version>/` using `npm install --ignore-scripts --save-exact`. Bind the verified platform binary directly instead of running the package postinstall. Report both versions and the reproduced incompatibility. A working private version does not justify changing or downgrading the owner's global CLI, and a later global update does not replace the private ACP pin without isolated protocol and confinement proof.

### Reporting

Return one atomic row per agent with installed status/reason, auth state, catalog observation, selected model/effort and verification label, tested initial/follow-up/cancel/cleanup evidence, and the next owner action within authority. Use `CURRENT_PASS`, `CURRENT_FAIL`, or `CURRENT_PENDING_VERIFICATION`. Recommend a rebuild only for a source-owned fault that no installed bounded recheck can repair.
