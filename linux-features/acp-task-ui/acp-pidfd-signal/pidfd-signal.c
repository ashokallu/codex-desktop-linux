// A minimal pidfd signalling helper for the ACP transport.
//
// Usage: acp-pidfd-signal <pid> <expected-start-ticks> <signal-number> [process]
//
// The helper opens a pidfd for the named process, reads that process's start
// time from /proc/<pid>/stat and refuses to act when it is not the process
// the caller verified. It then asks the kernel to signal the process group
// that process leads when the kernel has the process-group pidfd flag
// (Linux 6.9 and later). With `process` as the fourth argument it signals
// only the verified process itself, which every kernel with pidfd_open
// accepts; the transport uses that to signal verified group members one by
// one when the group flag is unavailable. The kernel resolves each target
// from a pidfd, so a recycled process group id can never be signalled: the
// numeric group id is never used as a target.
//
// The exit codes are the transport's contract:
//   0  the group or process was signalled
//   10 the leader is gone
//   11 this host cannot use the requested pidfd route
//   12 the leader is not the process that was verified
//
// This file establishes no provenance, no signed admission and no isolation
// from another process running as the same user. It is a small, auditable
// syscall wrapper that the host stages next to the transport.

#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef __NR_pidfd_open
#define __NR_pidfd_open 434
#endif
#ifndef __NR_pidfd_send_signal
#define __NR_pidfd_send_signal 424
#endif

// Linux uapi pidfd.h: PIDFD_SIGNAL_PROCESS_GROUP.
#define PIDFD_SIGNAL_PROCESS_GROUP 4

#define EXIT_SENT 0
#define EXIT_GONE 10
#define EXIT_UNSUPPORTED 11
#define EXIT_MISMATCH 12

// Read the start time (field 22 of /proc/<pid>/stat) of a live process.
// The comm field can contain spaces and parentheses, so the fields after the
// last closing parenthesis are counted from there.
static int read_start_ticks(pid_t pid, unsigned long long *start_ticks) {
  char path[64];
  char buffer[4096];
  snprintf(path, sizeof path, "/proc/%ld/stat", (long)pid);
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) {
    if (errno == ENOENT || errno == ESRCH) return EXIT_GONE;
    return EXIT_UNSUPPORTED;
  }
  ssize_t read_bytes = read(fd, buffer, sizeof buffer - 1);
  close(fd);
  if (read_bytes <= 0) return EXIT_UNSUPPORTED;
  buffer[read_bytes] = '\0';
  char *close_paren = strrchr(buffer, ')');
  if (close_paren == NULL) return EXIT_UNSUPPORTED;
  int field = 2;
  unsigned long long ticks = 0;
  char *cursor = close_paren + 1;
  while (*cursor != '\0') {
    while (*cursor == ' ' || *cursor == '\t' || *cursor == '\n') cursor++;
    if (*cursor == '\0') break;
    char *token = cursor;
    while (*cursor != '\0' && *cursor != ' ' && *cursor != '\t' && *cursor != '\n') cursor++;
    field++;
    if (field == 22) {
      ticks = strtoull(token, NULL, 10);
      break;
    }
  }
  if (field != 22) return EXIT_UNSUPPORTED;
  *start_ticks = ticks;
  return EXIT_SENT;
}

int main(int argc, char **argv) {
  if (argc < 4 || argc > 5) {
    fprintf(stderr, "usage: %s <pid> <expected-start-ticks> <signal-number> [process]\n", argv[0]);
    return EXIT_UNSUPPORTED;
  }
  errno = 0;
  long pid = strtol(argv[1], NULL, 10);
  unsigned long long expected = strtoull(argv[2], NULL, 10);
  long number = strtol(argv[3], NULL, 10);
  if (pid <= 0 || number <= 0 || number >= NSIG) return EXIT_UNSUPPORTED;
  // Without `process`, signal the verified leader's whole group. That flag
  // exists on Linux 6.9 and later; an older kernel answers EINVAL and the
  // caller then signals verified members one by one in `process` mode.
  unsigned int flags = (unsigned int)PIDFD_SIGNAL_PROCESS_GROUP;
  if (argc == 5) {
    if (strcmp(argv[4], "process") != 0) return EXIT_UNSUPPORTED;
    flags = 0u;
  }

  // The pidfd is opened first: it pins the process the kernel will signal.
  int pidfd = (int)syscall(__NR_pidfd_open, (pid_t)pid, 0u);
  if (pidfd < 0) {
    if (errno == ESRCH) return EXIT_GONE;
    return EXIT_UNSUPPORTED;
  }
  unsigned long long ticks = 0;
  int state = read_start_ticks((pid_t)pid, &ticks);
  if (state != EXIT_SENT) {
    close(pidfd);
    return state;
  }
  if (ticks != expected) {
    close(pidfd);
    return EXIT_MISMATCH;
  }
  if (syscall(__NR_pidfd_send_signal, pidfd, (int)number, NULL, flags) != 0) {
    int failure = errno;
    close(pidfd);
    if (failure == ESRCH) return EXIT_GONE;
    // EINVAL is the answer of a kernel without PIDFD_SIGNAL_PROCESS_GROUP.
    return EXIT_UNSUPPORTED;
  }
  close(pidfd);
  return EXIT_SENT;
}
