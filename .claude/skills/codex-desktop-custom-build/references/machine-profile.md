# Machine Profile

These are discovery rules, not frozen machine claims. Resolve the repository
from the selected skill's location or `CODEX_DESKTOP_CUSTOM_REPO`; do not put a
developer home path, task ID, host name, token, or authenticated session in a
tracked instruction.

| Purpose | Discovery anchor |
| --- | --- |
| Canonical repository | Three parents above this skill root, or `CODEX_DESKTOP_CUSTOM_REPO` |
| Custom branch | Current checked-out branch; verify before use |
| Installed Community app | `codex-desktop` under `/opt/codex-desktop` |
| Official upstream package | `chatgpt` from the signed stable Linux repository |
| Installed provenance | `/opt/codex-desktop/.codex-linux/build-info.json` |
| Installed patch report | `/opt/codex-desktop/.codex-linux/patch-report.json` |
| Local feature selection | `linux-features/features.json` in the canonical repository |
| Updater CLI | `/usr/bin/codex-update-manager` |
| Current acceptance identities | Discover from `acceptance-defect-ledger.md` |

## Task placement

Use native task discovery and exact IDs/cursors when the current task exposes
those operations. Historical titles and stored IDs are leads, never current
authority. A task created before install or restart retains its old capability
inventory.

Tasks created for this workflow default to the saved Local checkout for this
repository and its selected custom branch. A Codex-managed Worktree or another
checkout requires an explicit user request. Verify the canonical task working
directory and branch before continuation, terminal creation, or smoke.

Do not operationally read private task-history storage when structured task
operations are unavailable. A native parent must rediscover its child through
public task state before reading, waiting, messaging, or cleanup.

## Discovery drift

If the repository or selected branch is absent, stop before fetch, clone,
checkout, rebase, build, or cleanup. Report the exact missing anchor and ask
the user only when read-only evidence cannot identify an authorized target.
