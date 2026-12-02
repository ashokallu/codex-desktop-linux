# Recurring Maintainer Workflows

Use the [build and packaging guide](build-and-packaging.md) for source and
helper preparation. The repository's
[source checks](../.github/workflows/ci.yml) cover signed-input verification,
package-layout fixtures, and the release profile selection.

Keep the source commit, exact effective profile, signed package identity,
helper hashes, package variant, and artifact digest with each candidate.
Record build, package, installation, and native launch evidence separately.
A source check or synthetic package-layout fixture does not qualify an
installed app.

For agent issues, use the [installation guide](agents/acp-host-checklist-ubuntu-24.md)
and [session debugging guide](acp-session-debugging.md).

- Follow the [ACP lifecycle](../.codex/skills/codex-desktop-custom-build/references/acp-harness-lifecycle.md)
  when checking an installed adapter.
- Use the [scripted checkpoints](../.codex/skills/codex-desktop-custom-build/references/scripted-build-checkpoints.md)
  for authorized builds.
- Use the [renderer preview workflow](../.codex/skills/work-orchestration/references/ui-playwright-preview.md)
  for visible changes and the [owner-terminal guide](../.codex/skills/codex-desktop-custom-build/references/owner-terminal.md)
  for terminal handoffs.

Run `make check-maintainer-workflows` when checking changes to the maintained
build, admission, terminal or evidence workflows.
