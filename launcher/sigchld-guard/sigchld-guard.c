// codex-desktop SIGCHLD guard.
//
// Loaded into the Electron main process through LD_PRELOAD by start.sh. It
// interposes sigaction(2) for exactly one case: a request to replace a live
// SA_RESTART SIGCHLD handler (libuv registers its child watcher this way) with
// a plain function handler that lacks SA_RESTART (Electron's no-op
// SIGCHLDHandler is installed with an all-zero struct sigaction).
//
// libuv registers its SIGCHLD handler only while no libuv SIGCHLD watcher is
// active. When the no-op wins the race while a Node child is alive, libuv never
// re-registers, every child becomes a zombie, and Node never emits `exit` or
// `close` for spawned processes. Keeping the working handler removes the race
// regardless of which side installs first.
//
// Everything else passes through unchanged: resets to SIG_DFL or SIG_IGN, other
// signals, SA_RESTART handlers replacing anything, and installs made while no
// SA_RESTART handler is present. The library removes its own entry from
// LD_PRELOAD during load so child processes do not inherit it.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

typedef int (*sigaction_fn)(int, const struct sigaction *, struct sigaction *);

static const char guard_library_name[] = "libcodex-sigchld-guard.so";
static sigaction_fn real_sigaction;
static int reported;

static void resolve_real_sigaction(void) {
    if (real_sigaction == NULL) {
        real_sigaction = (sigaction_fn)dlsym(RTLD_NEXT, "sigaction");
    }
}

static int has_function_handler(const struct sigaction *action) {
    return action->sa_handler != SIG_DFL && action->sa_handler != SIG_IGN;
}

static void write_all(int fd, const char *text) {
    size_t remaining = strlen(text);
    while (remaining > 0) {
        ssize_t written = write(fd, text, remaining);
        if (written <= 0) {
            if (written < 0 && errno == EINTR) {
                continue;
            }
            return;
        }
        text += written;
        remaining -= (size_t)written;
    }
}

static void report_once(void) {
    if (reported) {
        return;
    }
    reported = 1;
    const char *quiet = getenv("CODEX_LINUX_SIGCHLD_GUARD_QUIET");
    if (quiet != NULL && strcmp(quiet, "1") == 0) {
        return;
    }
    write_all(STDERR_FILENO,
              "codex-desktop sigchld-guard: kept the SA_RESTART SIGCHLD handler; "
              "refused a no-op replacement that would stop child reaping\n");
}

// Drop this library from LD_PRELOAD so processes spawned by the guarded
// process (Chromium helpers, the Codex app-server, shells, git) load without it.
static void scrub_own_preload_entry(void) {
    const char *value = getenv("LD_PRELOAD");
    if (value == NULL || *value == '\0') {
        return;
    }
    size_t length = strlen(value);
    char *copy = malloc(length + 1);
    char *result = malloc(length + 1);
    if (copy == NULL || result == NULL) {
        free(copy);
        free(result);
        return;
    }
    memcpy(copy, value, length + 1);
    result[0] = '\0';

    size_t out = 0;
    int removed = 0;
    char *save = NULL;
    for (char *entry = strtok_r(copy, ": ", &save); entry != NULL;
         entry = strtok_r(NULL, ": ", &save)) {
        const char *base = strrchr(entry, '/');
        base = base == NULL ? entry : base + 1;
        if (strcmp(base, guard_library_name) == 0) {
            removed = 1;
            continue;
        }
        if (out > 0) {
            result[out++] = ':';
        }
        size_t entry_length = strlen(entry);
        memcpy(result + out, entry, entry_length);
        out += entry_length;
        result[out] = '\0';
    }
    if (removed) {
        if (out > 0) {
            setenv("LD_PRELOAD", result, 1);
        } else {
            unsetenv("LD_PRELOAD");
        }
    }
    free(copy);
    free(result);
}

__attribute__((constructor)) static void codex_sigchld_guard_init(void) {
    resolve_real_sigaction();
    scrub_own_preload_entry();
}

__attribute__((visibility("default"))) int sigaction(int signum,
                                                     const struct sigaction *act,
                                                     struct sigaction *oldact) {
    resolve_real_sigaction();
    if (real_sigaction == NULL) {
        errno = ENOSYS;
        return -1;
    }
    if (signum != SIGCHLD || act == NULL || !has_function_handler(act) ||
        (act->sa_flags & SA_RESTART) != 0) {
        return real_sigaction(signum, act, oldact);
    }

    struct sigaction current;
    memset(&current, 0, sizeof current);
    if (real_sigaction(SIGCHLD, NULL, &current) != 0 || !has_function_handler(&current) ||
        (current.sa_flags & SA_RESTART) == 0) {
        return real_sigaction(signum, act, oldact);
    }

    // A working SA_RESTART handler owns SIGCHLD. Report success without
    // replacing it; the caller sees the retained disposition as the old one.
    if (oldact != NULL) {
        *oldact = current;
    }
    report_once();
    return 0;
}
