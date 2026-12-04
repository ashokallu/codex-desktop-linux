# ACP project council files

Rosterloom can steer ACP agents with a project council: a
`.codex-council/` folder in your project root that records which agents and
models serve each council role, the capacity of each role, and the
instructions each seat follows. The folder is optional. Without it you can
still select and use unassigned ACP agents; role controls stay disabled and
the ACP Agents panel warns that the project has no council.

These files express project preferences only. They do not install tools,
log in, or grant access. Installing ACP agents is a separate workflow; see
[Supported ACP agents](../README.md#supported-acp-agents) and the packaged
`ACP-INSTALL.md` guide. For role and fallback details, see the
[council setup reference](../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references/council-setup.md).

To have a coding agent install or update selected tools, refresh the model
catalog, and configure your project, give it the
[agent-led ACP setup guide](agents/agent-led-acp-setup.md).

## Commands at a glance

Run the commands from the project folder in a terminal. They use the Node.js
runtime shipped with the app:

```bash
cd "/path/to/your/project"
project_root="$(pwd -P)"
council_node=/opt/rosterloom/resources/cua_node/bin/node
council_skill_dir=/opt/rosterloom/resources/plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration
acp_cli=/opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp
```

| Action | Command |
| --- | --- |
| Initialize the council (once) | `"$council_node" "$council_skill_dir/scripts/council-config.mjs" --init "$project_root"` |
| Refresh the install guide and config example | `"$council_node" "$council_skill_dir/scripts/council-config.mjs" --init --refresh-docs "$project_root"` |
| Refresh council role briefs | `"$council_node" "$council_skill_dir/scripts/council-config.mjs" --init --refresh-briefs "$project_root"` |
| Detect installed agents | `"$acp_cli" council-agents --project-root "$project_root"` |
| Refresh the model catalog | `"$acp_cli" council-catalog --project-root "$project_root"` |
| Validate council settings | `"$council_node" "$council_skill_dir/scripts/council-config.mjs" --check "$project_root"` |
| Validate seats against the catalog | `"$council_node" "$council_skill_dir/scripts/council-config.mjs" --check-catalog "$project_root"` |
| Print a council template | `"$council_node" "$council_skill_dir/scripts/council-config.mjs" --template` |

The ACP Agents control panel lists these commands in its **Help** with copy
buttons, and the **Council files** topic there mirrors the file map below.
In the panel, **Load project council** reviews the project's choices;
selecting or loading them does not itself grant turn access.

## The folder at a glance

| File or group | Created by | Refreshed by | Editable? |
| --- | --- | --- | --- |
| `config.jsonc` | `--init` | Never overwritten; edit in place | Yes |
| `config.jsonc.example` | `--init` | `--init --refresh-docs`, only when missing | Reference copy |
| `agents.json` | `--init` (all agents disabled) | `council-agents` fills entries without a saved choice | Yes |
| `local.jsonc` | You (copy `local.jsonc.example`) | Never; gitignored | Yes, personal |
| `model-catalog.jsonc` | First `council-catalog` run (also after `--init`) | `council-catalog` replaces the whole file | Generated, gitignored |
| `orchestrator.md`, role briefs, `principles.md`, `references/` | `--init` | `--init --refresh-briefs`, preserving project edits | Yes |
| `ACP-INSTALL.md` | `--init` | `--init --refresh-docs` replaces it | Replaced on refresh |
| `.brief-baselines.json` | `--init` | `--init --refresh-briefs` | Internal metadata |
| `README.md`, `local.jsonc.example`, `.gitignore` | `--init` | Never | Reference and local ignore rules |

## Files in detail

### config.jsonc — role selection and capacity

The project configuration selects the council. Each role — investigator,
planner, architect, workhorse, critic, and code-reviewer — has `seats` and
capacity fields:

- `seats` list the candidates in rank order. Each seat names an `agent`, a
  `model`, and a `reasoning-effort` (use `""` when none), and may set `rank`.
  Use exact IDs from the model catalog or the live picker; the catalog does
  not select models for you.
- `width` caps the ranked candidates, `quorum` is the minimum eligible seat
  count, and `parallel-agents` caps concurrent dispatches.
- Optional `reuse-from` lets a read-only producer role reuse another
  producer's results, and `auto-writes` (workhorse only) opts into automatic
  writes.

`--init` writes `config.jsonc` from the same template as the example.
`--check` validates it without rewriting anything. Keep personal choices in
`local.jsonc` (gitignored; start from `local.jsonc.example`): a role block in
that overlay replaces the entire role block from `config.jsonc`. A legacy
`.codex-council.jsonc` is rejected with migration instructions; migration to
`config.jsonc` is never automatic.

### config.jsonc.example — the config example

A copy of the starter configuration kept next to your real one for
reference. `--init --refresh-docs` restores it when it is missing and leaves
an existing copy alone, so your reference can carry local notes safely.

### agents.json — agent enablement and the detect/install workflow

`agents.json` decides which agents this project uses. Each supported agent is
`enabled`, `disabled`, or `paused`; omitted agents are treated as disabled.
`enabled` agents show and load, `disabled` agents stay hidden, and `paused`
agents appear paused.

- `council-agents` detects installed executables and fills only entries you
  have not already set: installed agents become `enabled`, missing ones
  `disabled`, and every saved choice is preserved. `--enable <agent>` opts in
  a specific installed agent; it refuses paused agents and tools that are not
  installed.
- Installation is a separate action. The panel's **Set up ACP agents** and
  **Update ACP agents** topics copy install or update requests to send to
  your agent; they follow the packaged `ACP-INSTALL.md` guide for supported
  tools and tested versions.

### model-catalog.jsonc — the generated model catalog

A gitignored, generated reference of discovered model IDs and reasoning
options for the agents enabled in `agents.json`. `council-catalog` checks
only enabled agents; paused, disabled, and omitted agents are not checked,
and paused agents stay listed as paused. The refresh may query provider
metadata but sends no inference prompts, and it can take up to ten minutes;
a timeout preserves the previous catalog. Each refresh replaces the file,
including its comments, and preserves `config.jsonc` and `local.jsonc`.

Treat the catalog as a local reference snapshot, not an admission record:
visibility in the catalog never grants model access. Check `generatedAt` and
the per-agent discovery status in the file, and treat unknown efforts and
unavailable discovery as unresolved rather than guessing a seat.

### Role briefs, references, and the install guide

`orchestrator.md` is Main's coordination policy. The role briefs
(`investigator.md`, `planner.md`, `architect.md`, `workhorse.md`,
`critic.md`, `code-reviewer.md`), `principles.md`, and `references/` hold the
instructions each council seat follows. These are owner-authored project
files: edit them freely.

`--init --refresh-briefs` updates a brief when your copy is unchanged or
matches the recorded baseline. When both your copy and the packaged template
changed, it keeps your copy and reports the conflict, so a refresh never
silently overwrites your edits.

`ACP-INSTALL.md` is the project copy of the packaged install guide for
supported ACP tools and their tested versions. `--init --refresh-docs`
replaces it with the guide shipped by the current build; review the diff if
you track it in Git.

### .brief-baselines.json — internal baseline metadata

Records the shipped version (SHA-256) of each role guidance file. The
refresh tools use it to tell your edits from untouched template copies, so
`--refresh-briefs` can update unchanged files and preserve edited ones. The
tools maintain this file; leave it to them.

## Initialization, refresh, detection, and validation

- **Initialize** (`--init`) creates `.codex-council/` once. It refuses to
  overwrite an existing council. All agents start disabled, and the
  initializer generates the first model catalog without probing adapters;
  pass `--no-catalog` to skip that first catalog run.
- **Refresh guides** (`--init --refresh-docs`) renews the install guide and
  restores a missing config example.
- **Refresh briefs** (`--init --refresh-briefs`) renews role guidance while
  preserving project edits.
- **Detect agents** (`council-agents`) fills unset `agents.json` entries from
  installed executables. Run it after installing or removing agent CLIs.
- **Refresh the model catalog** (`council-catalog`) runs after enabling an
  agent or updating its CLI or adapter, so the catalog reflects what that
  agent currently offers.
- **Validate** (`--check`) checks the roles, seats, and optional local
  overrides, and reports declared seats, quorum, width, and parallel-agents
  per role. `--check-catalog` compares the configured models and reasoning
  efforts with the saved catalog and reports mismatches and availability
  warnings. Neither check rewrites your choices, validates `agents.json`, or
  proves live agent readiness; a matching tuple is never a live grant.
- **Print a template** (`--template`) prints a starter configuration in the
  terminal. Add a path to a saved catalog JSON to include its offered seats
  as commented examples.

After editing role seats, run both checks, then use **Load project council**
in the ACP Agents panel to review how the project's choices appear before
the next send. For known panel caveats, see
[ACP council known limitations](acp-council-known-limitations.md).
