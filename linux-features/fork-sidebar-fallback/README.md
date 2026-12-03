# Fork Sidebar Fallback

An opt-in check for **Failed to fork chat** with
`AppServerForkNotReadyError: execution-config-loading` caused by an unavailable
sidebar rollout client.

Earlier official packages read a background sidebar rollout gate before sending
`thread/fork`, and the missing client left fork placement undecided. The current
official package reads placement from saved sidebar state only, so it is ready
without a rollout client. This feature no longer edits the app. It verifies that
upstream behavior and reports the patch as `already-applied`.

## Enable

Add `fork-sidebar-fallback` to `enabled` in `linux-features/features.json`,
preserving your other selections, then rebuild:

```json
{
  "enabled": ["fork-sidebar-fallback"]
}
```

```bash
./install.sh
```

The feature is disabled by default. Other reasons for
`execution-config-loading` are outside this check.

The check requires exactly one fork placement reader across the scripts in the
main-process build and validates its storage reads, saved-section helper and
result, independently of filenames and minified bindings. A missing, ambiguous
or changed reader, or a returning sidebar rollout gate, rejects an enabled
feature build through the existing patch-report enforcement.

## Validation

```bash
node --test linux-features/fork-sidebar-fallback/test.js
CODEX_SIGNED_EXTRACTED_APP=/path/to/extracted-official-asar \
  node --test linux-features/fork-sidebar-fallback/test.js
```

The signed-bundle regression executes the shipped placement reader without a
rollout client and requires a ready placement.

The feature can be retired: the official package no longer needs the original
workaround. Disabling it leaves the app unchanged.
