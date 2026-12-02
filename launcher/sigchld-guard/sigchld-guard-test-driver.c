// Test driver for sigchld-guard.c. Each mode installs SIGCHLD dispositions in a
// documented order and prints which handler the kernel reports afterwards.
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static volatile sig_atomic_t reaped_children;

// Mirrors libuv's child watcher: SA_RESTART, a full mask, and WNOHANG reaping.
static void libuv_like_handler(int signum) {
    (void)signum;
    int status;
    while (waitpid(-1, &status, WNOHANG) > 0) {
        reaped_children++;
    }
}

// Mirrors Electron's SIGCHLDHandler: a no-op installed from a zeroed struct.
static void noop_handler(int signum) {
    (void)signum;
}

static int install_libuv_like(void) {
    struct sigaction action;
    memset(&action, 0, sizeof action);
    action.sa_handler = libuv_like_handler;
    sigfillset(&action.sa_mask);
    action.sa_flags = SA_RESTART;
    return sigaction(SIGCHLD, &action, NULL);
}

static int install_noop(struct sigaction *previous) {
    struct sigaction action;
    memset(&action, 0, sizeof action);
    action.sa_handler = noop_handler;
    return sigaction(SIGCHLD, &action, previous);
}

static int install_disposition(void (*handler)(int)) {
    struct sigaction action;
    memset(&action, 0, sizeof action);
    action.sa_handler = handler;
    return sigaction(SIGCHLD, &action, NULL);
}

static const char *describe_current(void) {
    struct sigaction current;
    memset(&current, 0, sizeof current);
    if (sigaction(SIGCHLD, NULL, &current) != 0) {
        return "query-failed";
    }
    if (current.sa_handler == libuv_like_handler) {
        return (current.sa_flags & SA_RESTART) ? "libuv-like" : "libuv-like-without-restart";
    }
    if (current.sa_handler == noop_handler) {
        return "noop";
    }
    if (current.sa_handler == SIG_DFL) {
        return "default";
    }
    if (current.sa_handler == SIG_IGN) {
        return "ignore";
    }
    return "unknown";
}

static int reap_scenario(void) {
    struct sigaction previous;
    memset(&previous, 0, sizeof previous);
    if (install_libuv_like() != 0 || install_noop(&previous) != 0) {
        perror("sigaction");
        return 2;
    }
    pid_t child = fork();
    if (child < 0) {
        perror("fork");
        return 2;
    }
    if (child == 0) {
        _exit(0);
    }
    for (int attempt = 0; attempt < 200 && reaped_children == 0; attempt++) {
        struct timespec pause = {0, 10 * 1000 * 1000};
        nanosleep(&pause, NULL);
    }
    if (reaped_children > 0) {
        printf("reaped previous=%s\n",
               previous.sa_handler == libuv_like_handler ? "libuv-like" : "other");
        return 0;
    }
    // Without the guard the no-op owns SIGCHLD and the child stays a zombie.
    int status;
    pid_t waited = waitpid(child, &status, WNOHANG);
    printf("zombie waited=%ld\n", (long)waited);
    return 0;
}

int main(int argc, char **argv) {
    if (argc != 2) {
        fprintf(stderr, "usage: %s libuv-first|noop-first|reset|ignore|reap|env\n", argv[0]);
        return 64;
    }
    const char *mode = argv[1];
    if (strcmp(mode, "env") == 0) {
        const char *preload = getenv("LD_PRELOAD");
        printf("%s\n", preload == NULL ? "<unset>" : preload);
        return 0;
    }
    if (strcmp(mode, "reap") == 0) {
        return reap_scenario();
    }
    int failed = 0;
    if (strcmp(mode, "libuv-first") == 0) {
        failed = install_libuv_like() != 0 || install_noop(NULL) != 0;
    } else if (strcmp(mode, "noop-first") == 0) {
        failed = install_noop(NULL) != 0 || install_libuv_like() != 0;
    } else if (strcmp(mode, "reset") == 0) {
        failed = install_libuv_like() != 0 || install_disposition(SIG_DFL) != 0;
    } else if (strcmp(mode, "ignore") == 0) {
        failed = install_libuv_like() != 0 || install_disposition(SIG_IGN) != 0;
    } else {
        fprintf(stderr, "unknown mode: %s\n", mode);
        return 64;
    }
    if (failed) {
        perror("sigaction");
        return 2;
    }
    printf("%s\n", describe_current());
    return 0;
}
