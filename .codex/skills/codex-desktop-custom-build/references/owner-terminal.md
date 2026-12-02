# Owner-Visible Terminal And Credential Handoff

Use for an already-authorized maintainer command that needs a visible terminal
or owner-entered credentials. This contract owns terminal selection and the
credential handoff, not permission for the command. Read the shipped Desktop
coordination skill's task-terminal and headed-UI contracts first.

## Select A Complete Route Before Handing Work Back

1. Discover the current task's actual terminal operations. Prefer the complete
   integrated terminal plane, using its exact owned IDs, staged input and copied
   output. Open it in the right-side workbench panel; use the bottom panel only
   when the owner explicitly requests it. A side-panel failure does not permit
   silently switching to the bottom. An installed feature or a remembered
   terminal is not capability proof.
   If exact terminal activation reports `thread_not_visible`, do not reopen
   that session with a generic workbench opener: the app may move it to another
   conversation key and the terminal tools can lose ownership. Diagnose the
   task binding and preserve the session.
2. If that plane is positively unavailable, discover native apps/windows through
   the live Computer Use API and check the system `xterm` executable. Missing
   integrated tools do **not** mean no owner-visible terminal exists. The owner
   may also explicitly select this native route.
3. Use a new dedicated xterm for this exact command. Never adopt an existing user
   terminal by title, focus or apparent idleness. Do not switch routes after an
   ambiguous delivery, active foreground command or unresolved terminal operation.
4. Follow the installed native API, not generic examples: Linux app identifiers
   may be string IDs. Inspect UI ownership before launch, and use the documented
   lease for protected observations/actions. A human-control pause still holds
   headed work; xterm, shell launch and credentials cannot bypass native Resume.
5. Only after both routes are unavailable or fail with a concrete unrecoverable
   blocker should the owner be given a command to execute manually. Explain the
   exact missing capability. Do not claim globally unavailable terminals based
   on one absent tool.

## Maintained Native Runner

Use `python3 scripts/owner-terminal.py launch --request <private-request.json>`.
The request and receipts live in a new mode-0700 directory under
`${XDG_STATE_HOME:-$HOME/.local/state}/codex-desktop/owner-terminals/`, with a
mode-0600 request. Do not put important command/control records in build cache.

```json
{
  "schemaVersion": 1,
  "title": "Approved build and cleanup",
  "cwd": "/absolute/authorized/checkout",
  "argv": ["/usr/bin/python3", "/absolute/checkout/scripts/build-runner.py", "run", "--spec", "/absolute/private-spec.json", "--cleanup-approved"],
  "sudo": true,
  "keepAlive": false,
  "holdSeconds": 30
}
```

Use actual discovered paths and separately authorized argv; the example grants
no build or deletion authority. Commands use argv directly, never a shell
string. Do not put secrets in argv, request files or titles. The runner launches
the root-owned system xterm as the ordinary owner, binds request/tool digests,
and records its exact PID/start identity. Repeating the same request is refused;
reconcile its result/process instead of opening another terminal.

`OWNER_TERMINAL_STARTED` proves process launch only. Rediscover the exact new
window and match its PID/title, then inspect its state. Require `ready.json` to
match the real TTY and selected checkout. For visible proof, inspect the actual
window using the documented native observation route. If no window appeared,
read launch/result evidence and stop; do not claim a presented password prompt.

The approved command is pre-staged with xterm's `-e` argv, so this fallback does
not depend on raw keystroke injection or terminal `EditableText`. Its result
receipt proves the command's exit, not the command's domain acceptance: read
the owning build/admission/cleanup receipts too. A missing result after launch
is uncertain work, never retry authority. Preserve request, process and result
records, and close only the exact owned window after its command is terminal.

## Password Entry And Sudo Lifetime

- The agent opens the visible terminal and starts the approved command. If sudo
  needs authentication, the runner presents native `sudo -v` in that TTY. It
  never supplies a password, uses `sudo -S`, captures auth stdin or records a
  terminal transcript. The owner types the password directly in the window.
- Confirm the exact owned window and actionable prompt. Then use the structured
  question tool to ask the owner to authenticate there; name its title and
  waiting command. Do not ask for a password in chat or make the owner retype
  the command. A reply is not auth proof: require `auth-ready.json` and the
  command's own successful receipts. Cancellation or failed login starts no
  privileged command.
- Fresh authorization skips the prompt. Keep the validation, approved command
  and any authorized refresh in the **same TTY**; sudo timestamps from another
  integrated terminal, shell or xterm may not apply.
- Set `keepAlive:true` only when the owner requested task-bounded maintenance
  for long authorized work. It refreshes every 45 seconds while that one command
  runs, never starts device login, and stops when the command ends. Do not change
  sudoers or start an indefinite refresh daemon. Record this obligation in the
  task ledger before compaction and observe its exact process/result.
- No privileged work means no new password request merely to demonstrate this
  procedure. A harmless TTY/window smoke proves terminal capability; real sudo
  authentication remains untested unless actually exercised by the owner.
