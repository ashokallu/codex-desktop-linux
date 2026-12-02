# Install And Rollback Lane

```text
Type: owning operation lane
Use when: installing, restarting, verifying, or rolling back ChatGPT Community
Owns: process shutdown, user/sudo boundary, installed readback, launch state,
      updater/manual-install interpretation, and rollback
Allowed side effects: exact authorized package install/restart/rollback only
Outputs: installed and restarted | rolled back | exact blocker
Next lane: incremental-alpha-acceptance for a rapid package, or
           post-install-acceptance for strict-final/exhaustive acceptance
```

## Install Artifact

- **Contract ID:** `install-artifact`
- **Type:** lane
- **Use:** One exact verified package must be installed, read back, or replaced
  by a separately authorized rollback package.
- **Inputs:** Exact package path/hash, package-verification result, install or
  rollback authority, live-prerequisite packet, task/process drain, retained
  rollback state, and user-owned sudo/dialog boundary.
- **Owner:** `codex-desktop-custom-build`
- **Does not own:** Package construction, runtime relaunch, acceptance,
  artifact deletion, or inferred rollback authority.
- **Effect:** `install-exact-artifact`
- **Exit:** `install-readback`
- **Re-entry:** Re-enter `install-artifact` only after current evidence narrows
  a failed or interrupted transition and names one changed variable; ambiguous
  package-manager state enters diagnosis first.
- **Output:** Installed package identity/readback, or a separately authorized
  `rollback-readback`, with exact retained artifacts and blockers.
- **Tripwire:** Install authority never implies rollback or artifact-deletion
  authority.

## Restart Runtime

- **Contract ID:** `restart-runtime`
- **Type:** lane
- **Use:** The installed Community runtime must be closed or relaunched after
  exact package readback.
- **Inputs:** Installed identity, restart authority, current live-prerequisite
  packet, immediately refreshed task/process drains, user-operated handoff or
  agent-controller mode, and, for agent-controller mode only, exact matching
  checkpoint binding, durable controller terminal state, and live
  executable/window/process readback.
- **Owner:** `codex-desktop-custom-build`
- **Does not own:** Install, rollback, acceptance, peer-question answers, sudo,
  or cleanup.
- **Effect:** `restart-exact-runtime`
- **Exit:** `restart-readback`
- **Re-entry:** Re-enter `restart-runtime` after a user-operated handoff or a
  proved pre-commit interruption; ambiguous controller or runtime state enters
  diagnosis before any retry.
- **Output:** One user restart handoff, exact blocker, or durable terminal and
  live runtime readback bound to the installed artifact.
- **Tripwire:** A controller receipt alone is not terminal or live-runtime
  proof.

## Preflight

Read [live test prerequisites](live-test-prerequisites.md) and emit its packet
before staging the install, app close, logout, reboot, rollback, or any helper
that may open a password/policy dialog.

- Verify the package again and bind its absolute path/hash.
- Fully close official ChatGPT and ChatGPT Community. They share profile and
  single-instance state.
- When the current task is hosted by the app that must close, never perform a
  direct stop-then-launch sequence. Use the repository-owned independent
  runtime-handover controller with the intended installed app as fallback,
  then read its durable terminal state after reconnection. A committed
  controller response alone is not restart proof.
- Complete the task and process drain in [live test prerequisites](live-test-prerequisites.md)
  before the fresh `Proceed now` checkpoint. Exclude the initiating task by
  exact ID, wait for every other active/running task according to the user's
  structured choice, stop on any attention-required peer, and independently
  drain in-flight build, package, and handover operations. Refresh both
  inventories immediately before controller COMMIT.
- This lane owns the visible content of the agent-executed close/relaunch
  action card. Immediately before controller COMMIT, display one complete card
  containing the exact controller action, executable and affected application
  targets; expected interruption; fresh completed task/process drain evidence;
  timeout; abort and bounded recovery boundary; fallback or rollback; terminal
  readback; and stable decision ID, version, and lowercase SHA-256 binding.
  The current runtime's first-party structured-decision capability owns the
  trusted transport and binding mechanics, not the card content.
- When the root task's live inventory exposes `request_user_decision`, invoke
  it with `mode=approval`, the card's stable ID/version/digest, and no caller
  options. Commit the controller only after an `approved` result whose returned
  binding matches every requested field. When absence is positively known
  before presentation, stop with the missing structured-decision capability;
  the complete card remains evidence but is not a plain-text approval channel.
  After presentation, feedback, decline, cancellation, expiry, mismatch, or
  transport/persistence uncertainty stays non-authorizing and never opens a
  second channel.
- Prior authorization, `request_user_input`, MCP elicitation, a dynamic tool,
  commentary, chat, silence, dismissal, timeout, defaults, or feedback never
  satisfies the agent-executed controller checkpoint.
- That structured checkpoint applies only when the agent will invoke the
  independent app-closing controller in the same live turn. For a user-operated
  install, quit, restart, logout, or reboot handoff, never open
  an approval card, `request_user_input`, or another blocking interaction
  first. Provide the exact command and expected next message, end the turn, and
  leave the app free to close. Resume only after the user's new post-restart
  message. This user-operated handoff is the explicit non-activation case for
  the agent-executed approval checkpoint.
- Resolve exact target package identity; never install a glob.
- Keep sudo/password/policy-dialog entry with the user. State that the dialog
  may appear before launching the helper. A staged command is not an install.

Use the repository's current `sudo-with-alert.sh` or package-manager command
only when the user authorized that exact install.

When the package changes GNOME Shell extension content or contract identity,
the reboot must occur only after the user-scoped extension copy on disk matches
the installed package. The Community launcher may perform that copy after
GNOME Shell has already started; a reboot immediately after `dpkg -i` can
therefore load the old extension and update the files too late. Before the
reboot, run the installed helper's documented user-level window-targeting setup
or otherwise verify exact source/on-disk extension hash and contract parity.
If Shell started before the matching files were staged, do not rebuild or try
an in-session reload: report the timestamp/hash evidence and require one final
reboot after parity is on disk.

## Readback

After installation and restart, require:

- `dpkg-query` package/version/architecture/status;
- installed app.asar hash and build-info;
- source commit/branch/dirty state and enabled feature list;
- installed patch report and required resource/hook presence;
- a new running `/opt/rosterloom/ChatGPT` process whose executable identity
  is read from the live process, plus zero stale generated-candidate and
  official ChatGPT main processes;
- updater `diagnose --json`.

Do not interpret a completed or inactive one-shot handover service as a failed
launch. Read its durable terminal result and then prove the live executable,
usable window and process exclusivity independently. Package-manager success,
the user's restart report, a committed handover response, and service activity
are each necessary context at most; none substitutes for live runtime binding.

Manual `dpkg -i` may leave updater-managed installed-upstream fields null and
an older rollback artifact. Interpret installed build-info and updater state
within their separate ownership.

After readback, preserve the selected [build policy](build-policy.md): a rapid
alpha runs affected-first acceptance and cannot be called accepted; strict
final runs exhaustive post-install acceptance. An explicitly requested
diagnostic exhaustive run during rapid mode may use the exhaustive lane without
promoting the package or silently refreshing the pin.

When cleanup follows, hand off to the canonical
[post-candidate cleanup lifecycle](cleanup.md#post-candidate-cleanup-lifecycle)
at the checkpoint actually proved. Installation or runtime readback alone does
not satisfy the exhaustive-acceptance checkpoint.

## Rollback

Rollback is a separate operation:

- fully close both applications;
- resolve the updater's exact state-referenced rollback or an explicitly
  selected retained package;
- verify package identity/hash before install;
- run the authorized rollback;
- read back package/build/process state; and
- run acceptance appropriate to the restored feature set.

Do not delete failed/current artifacts until the rollback decision and
acceptance are complete.
