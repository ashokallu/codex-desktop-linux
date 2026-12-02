#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stddef.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <unistd.h>

/* The host passes its accepted AF_UNIX socket as fd 3. No bytes are read. */
#define PEER_FD 3
#define MAX_LINEAGE 16

struct process {
  pid_t pid;
  pid_t parent;
  uint64_t start_ticks;
  int pidfd;
};

static int decimal(const char *value, uint64_t *number) {
  if (!value || !*value) return -1;
  uint64_t result = 0;
  for (const char *p = value; *p; ++p) {
    if (*p < '0' || *p > '9' || result > (UINT64_MAX - (*p - '0')) / 10)
      return -1;
    result = result * 10 + (*p - '0');
  }
  *number = result;
  return 0;
}

static int host_pid(const char *value, pid_t *pid) {
  uint64_t parsed;
  if (decimal(value, &parsed) || parsed == 0 || parsed > INT_MAX) return -1;
  *pid = (pid_t)parsed;
  return 0;
}

static int pidfd_alive(int fd) {
  struct pollfd pfd = {.fd = fd, .events = POLLIN};
  /* A readable pidfd means the process has exited; poll failure is denial. */
  return poll(&pfd, 1, 0) == 0 ? 0 : -1;
}

static int open_process(pid_t pid, struct process *process) {
  int fd = (int)syscall(SYS_pidfd_open, pid, 0);
  if (fd < 0 || pidfd_alive(fd)) {
    if (fd >= 0) close(fd);
    return -1;
  }
  process->pid = pid;
  process->pidfd = fd;
  return 0;
}

static int read_stat(struct process *process) {
  char path[64], line[4096];
  if (snprintf(path, sizeof(path), "/proc/%ld/stat", (long)process->pid) >=
      (int)sizeof(path)) return -1;
  int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
  if (fd < 0) return -1;
  ssize_t length = read(fd, line, sizeof(line) - 1);
  close(fd);
  if (length <= 0 || length >= (ssize_t)sizeof(line) - 1) return -1;
  line[length] = '\0';
  char *end = strrchr(line, ')');
  if (!end || end[1] != ' ') return -1;
  char *save, *field = strtok_r(end + 2, " ", &save);
  uint64_t parent = 0, ticks = 0;
  for (int index = 0; index <= 19; ++index) {
    if (!field) return -1;
    if (index == 1 && decimal(field, &parent)) return -1; /* field 4 */
    if (index == 19 && decimal(field, &ticks)) return -1; /* field 22 */
    field = strtok_r(NULL, " ", &save);
  }
  if (parent > INT_MAX || ticks == 0) return -1;
  process->parent = (pid_t)parent;
  process->start_ticks = ticks;
  return pidfd_alive(process->pidfd);
}

static int net_namespace(pid_t pid, uint64_t *inode) {
  char path[64], link[128];
  if (snprintf(path, sizeof(path), "/proc/%ld/ns/net", (long)pid) >=
      (int)sizeof(path)) return -1;
  ssize_t length = readlink(path, link, sizeof(link) - 1);
  if (length < 7 || length >= (ssize_t)sizeof(link) - 1) return -1;
  link[length] = '\0';
  if (strncmp(link, "net:[", 5) != 0 || link[length - 1] != ']') return -1;
  link[length - 1] = '\0';
  return decimal(link + 5, inode);
}

#ifndef AGY_PEERCRED_HELPER_ONLY
static int exact_socket(const char *expected_path) {
  struct sockaddr_un local;
  socklen_t length = sizeof(local);
  int type;
  socklen_t type_length = sizeof(type);
  if (!expected_path || expected_path[0] != '/' ||
      strlen(expected_path) >= sizeof(local.sun_path) ||
      strcmp(strrchr(expected_path, '/') ?: expected_path, "/agy-connect.sock") ||
      getsockopt(PEER_FD, SOL_SOCKET, SO_TYPE, &type, &type_length) ||
      type != SOCK_STREAM || getsockname(PEER_FD, (struct sockaddr *)&local, &length) ||
      local.sun_family != AF_UNIX || length <= offsetof(struct sockaddr_un, sun_path) ||
      local.sun_path[0] != '/' ||
      length > sizeof(local)) return -1;
  size_t path_length = length - offsetof(struct sockaddr_un, sun_path);
  if (path_length == 0 || path_length > sizeof(local.sun_path) ||
      !memchr(local.sun_path, '\0', path_length)) return -1;
  return strcmp(local.sun_path, expected_path) == 0 ? 0 : -1;
}
#endif

static int exact_executable(pid_t pid, const char *expected) {
  char path[64], link[PATH_MAX];
  if (snprintf(path, sizeof(path), "/proc/%ld/exe", (long)pid) >=
      (int)sizeof(path)) return -1;
  ssize_t length = readlink(path, link, sizeof(link) - 1);
  if (length <= 0 || length >= (ssize_t)sizeof(link) - 1) return -1;
  link[length] = '\0';
  return strcmp(link, expected) == 0 ? 0 : -1;
}

#ifndef AGY_PEERCRED_HELPER_ONLY
static int verify(const char *socket_path, pid_t expected_peer,
                  uint64_t expected_peer_ticks, uint64_t expected_net,
                  pid_t expected_bwrap, uint64_t expected_bwrap_ticks,
                  const char *ancestor_exe, const char *peer_exe) {
  struct process lineage[MAX_LINEAGE] = {0};
  size_t count = 0;
  struct ucred credentials;
  socklen_t length = sizeof(credentials);
  uint64_t inode;
  int accepted = -1;
  if (exact_socket(socket_path) ||
      getsockopt(PEER_FD, SOL_SOCKET, SO_PEERCRED, &credentials, &length) ||
      length != sizeof(credentials) || credentials.pid != expected_peer ||
      credentials.uid != geteuid() || expected_peer == expected_bwrap) return -1;
  if (open_process(credentials.pid, &lineage[0])) return -1;
  count = 1;
  if (read_stat(&lineage[0]) || lineage[0].start_ticks != expected_peer_ticks ||
      net_namespace(credentials.pid, &inode) || inode != expected_net ||
      exact_executable(credentials.pid, peer_exe))
    goto done;
  for (size_t depth = 1; depth < MAX_LINEAGE; ++depth) {
    pid_t parent = lineage[depth - 1].parent;
    if (parent <= 1 || open_process(parent, &lineage[depth])) goto done;
    count = depth + 1;
    if (read_stat(&lineage[depth])) goto done;
    if (parent == expected_bwrap) {
      if (lineage[depth].start_ticks != expected_bwrap_ticks ||
          exact_executable(parent, ancestor_exe)) goto done;
      for (size_t index = 0; index < count; ++index) {
        struct process reread = lineage[index];
        if (pidfd_alive(reread.pidfd) || read_stat(&reread) ||
            reread.start_ticks != lineage[index].start_ticks ||
            reread.parent != lineage[index].parent) goto done;
      }
      if (exact_executable(parent, ancestor_exe) ||
          exact_executable(credentials.pid, peer_exe) ||
          net_namespace(credentials.pid, &inode) || inode != expected_net)
        goto done;
      accepted = 0;
      goto done;
    }
  }
done:
  for (size_t index = 0; index < count; ++index) close(lineage[index].pidfd);
  return accepted;
}

int main(int argc, char **argv) {
  pid_t peer, bwrap;
  uint64_t peer_ticks, net, bwrap_ticks;
  if (argc != 9) goto denied;
  /* The host pins this path to the verified launcher for this session. */
  const char *ancestor_exe = argv[8];
  if (!ancestor_exe || ancestor_exe[0] != '/' ||
      host_pid(argv[2], &peer) || decimal(argv[3], &peer_ticks) || peer_ticks == 0 ||
      decimal(argv[4], &net) || net == 0 || host_pid(argv[5], &bwrap) ||
      decimal(argv[6], &bwrap_ticks) || bwrap_ticks == 0 ||
      verify(argv[1], peer, peer_ticks, net, bwrap, bwrap_ticks, ancestor_exe,
             argv[7]))
    goto denied;
  /* The caller compares this with its immutable expected identity. */
  printf("{\"pid\":%ld,\"startTicks\":\"%llu\",\"netNamespace\":\"net:[%llu]\"}\n",
         (long)peer, (unsigned long long)peer_ticks, (unsigned long long)net);
  return 0;
denied:
  fputs("AGY peer verification denied\n", stderr);
  return 1;
}
#endif
