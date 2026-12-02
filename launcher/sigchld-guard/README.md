# SIGCHLD guard

`libcodex-sigchld-guard.so` is a tiny `LD_PRELOAD` library that `start.sh`
loads into the Electron main process only. It interposes `sigaction(2)` for
one exact case and passes everything else through unchanged.

## Why it exists

The official Linux runtime installs a no-op `SIGCHLD` handler from an all-zero
`struct sigaction` (Electron's `HandleSIGCHLD`). libuv, which Node uses to
spawn and reap child processes, installs its own handler with `SA_RESTART` and
a full signal mask, but only while none of its `SIGCHLD` watchers is active.
Whenever the no-op is installed after libuv's handler while a Node child is
still alive, libuv never re-registers: the kernel keeps delivering `SIGCHLD` to
a function that does nothing, no `waitpid` runs, every child becomes a zombie,
and Node never emits `exit` or `close`. Inside the Desktop this appears as
login-shell and Git probes that always time out, thread hydration that never
reaches `runtime_resume_started`, and the ACP picker "checking available
agents" forever. The signed 26.924 runtime reproduced this from its first
spawn.

## What it does

`sigaction(SIGCHLD, act, oldact)` is answered with success but without changing
the disposition when all of the following hold:

- `act` installs a real function (not `SIG_DFL` or `SIG_IGN`);
- `act->sa_flags` lacks `SA_RESTART`; and
- the current handler is a real function that has `SA_RESTART`.

`oldact` then receives the retained disposition, and one line is written to
stderr unless `CODEX_LINUX_SIGCHLD_GUARD_QUIET=1`. Resets to `SIG_DFL` or
`SIG_IGN`, `SA_RESTART` handlers, other signals, and installs made while no
`SA_RESTART` handler is present are forwarded to libc unchanged, so libuv's
own register/unregister cycle keeps working and a no-op installed first is
still overwritten by libuv as before.

During load the library removes its own entry from `LD_PRELOAD`, so Chromium
helpers, the Codex app-server, shells, Git and every other child start without
it.

## Build and packaging

`install.sh` stages the library at `.codex-linux/lib/libcodex-sigchld-guard.so`
inside the app directory, choosing the first available source:

1. `CODEX_SIGCHLD_GUARD_SOURCE`, an explicit prebuilt object (Nix uses this);
2. `launcher/sigchld-guard/prebuilt/libcodex-sigchld-guard.so`, which the
   package build places in the `update-builder` bundle for updater rebuilds;
3. compiling `sigchld-guard.c` with `CC`, `cc`, `gcc`, or `clang`.

The launcher exports `LD_PRELOAD` with that path when the file exists;
`CODEX_LINUX_DISABLE_SIGCHLD_GUARD=1` skips it, and `start.sh --diagnose`
reports whether it is present. Run `node --test launcher/sigchld-guard/sigchld-guard.test.js` for
the guard's own tests; they compile the library and a driver that reproduces
the fault without the guard and proves reaping with it.
