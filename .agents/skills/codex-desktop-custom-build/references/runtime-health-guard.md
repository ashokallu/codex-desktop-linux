# Running Desktop Runtime Health Guard

```text
Type: mandatory protective contract
Use when: custom-build work runs while ChatGPT Community remains open
Owns: exact runtime identity, bounded output, memory high-water detection,
      fail-closed attention, and non-mutating handoff
Does not own: app shutdown, relaunch, handover, build, or cleanup authority
Outputs: runtime evidence inside one terminal guarded-command report
```

Assume the user may be away from the system. A successful build is a failure if
the running Desktop dies unnoticed while the agent produces it.

## Required Checks

Resolve the exact running Community app root from live process evidence. Every
covered real-model run, native-helper build, official inspection, generated
candidate, package build, source-release build, or artifact verification must
use the guarded runner described by [build space guard](build-space-guard.md)
with:

```bash
node <personal-skill-root>/scripts/run-guarded-command.js \
  <exact-phase-repo-role-and-log-arguments> \
  --app-root <exact-running-app-root> \
  --require-running \
  -- <command> <exact> <arguments>
```

Resolve `<personal-skill-root>` from the selected skill before changing into
the custom repository. Never substitute that repository's `scripts/` path.

The runner performs the comprehensive runtime preflight and postcheck. Before
command release it establishes one supervised sampler worker through a
protocol-versioned ready handshake. While the command remains active, it sends
one identified runtime sample after every two-second wait, allows at most one
request in flight, and applies a five-second response deadline. This bounded
fault-detection allowance tolerates scheduling/procfs jitter during compilation
or compression; it is not a resource-threshold relaxation or an agent timeout.
The process census reads command-line/status data only for app-owned executables.
Responses must
match the request and pass schema and exact-runtime identity validation. Worker
or protocol failure terminates the guarded command as `monitor-failure`; a
valid runtime threshold breach is `resource-violation`. Do not run the
materializing command raw, rely on a snapshot-only precheck or post-failure
check, or replace the runner with manual bounded waits or ad hoc polling. Never
use a guessed installed path when a generated candidate is the live app.

The runtime inspection is read-only. The runner blocks before spawn or
terminates only its identity-verified command group when the required main process is absent or
duplicated, one renderer reaches 3 GiB RSS, the complete app tree reaches 20
GiB RSS, or host available memory falls below 2 GiB. The renderer limit preserves
headroom below the observed 3.18 GiB V8 renderer crash, under the owner's
explicit local parallel-chat allowance. The whole-app limit is
a separate safety budget for the combined app and owned helpers. These limits
are fixed in source, not configurable through command arguments.

The standalone `check-runtime-health.js` remains available for read-only
diagnosis. Its output never authorizes a later raw materializing command. A
runner stop does not authorize signalling, closing, or relaunching Community.

## Output Discipline

- Do not stream compiler logs, full Waza results/transcripts, full journals, or
  large JSON artifacts into the Desktop task.
- Write verbose output to an owned log/result artifact and return bounded
  summaries with exact paths, hashes, counts, and decisive error lines.
- Cap each tool result to the smallest evidence needed for the next decision.
  Use targeted `jq`, `rg`, or bounded tails instead of printing whole files.
- A model or grader pass does not authorize dumping its transcript into chat.

## Attention Boundary

`ok=false` or `attention_required=true` stops all new materializing work. Do
not close, relaunch, signal, or hand over the app. Use the live structured
required-input/attention surface to alert the user with the exact runtime root,
observed memory, phase, and reason. Silence, timeout, dismissal, or a default
keeps work stopped.

If the app exits before the next check, enter diagnosis. Read exact service,
journal, kernel, and crash evidence; do not describe the exit as user action or
resume the build automatically.
