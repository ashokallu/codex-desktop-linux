#define _GNU_SOURCE
#include <errno.h>
#include <limits.h>
#include <poll.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <unistd.h>

/* The accepted native-tool socket is supplied by Desktop as fd 3. */
enum { MAX_ANCESTORS = 16 };
struct process { pid_t pid, parent; unsigned long long ticks; int fd; };

static int number(const char *s, unsigned long long *out) {
  char *end;
  if (!s || !*s || *s == '-' || *s == '+') return -1;
  errno = 0;
  unsigned long long n = strtoull(s, &end, 10);
  if (errno || *end) return -1;
  *out = n;
  return 0;
}

static int alive(int fd) {
  struct pollfd p = { .fd = fd, .events = POLLIN };
  return poll(&p, 1, 0) == 0;
}

static int inspect(struct process *p) {
  char filename[64], data[4096];
  if (snprintf(filename, sizeof(filename), "/proc/%ld/stat", (long)p->pid) >= (int)sizeof(filename)) return -1;
  FILE *file = fopen(filename, "r");
  if (!file) return -1;
  int ok = fgets(data, sizeof(data), file) != NULL;
  fclose(file);
  if (!ok) return -1;
  char *end = strrchr(data, ')'), *save, *field;
  if (!end || end[1] != ' ') return -1;
  field = strtok_r(end + 2, " ", &save);
  unsigned long long parent = 0, ticks = 0;
  for (int i = 0; i <= 19; ++i) {
    if (!field || (i == 0 && (*field == 'Z' || *field == 'X')) ||
        (i == 1 && number(field, &parent)) || (i == 19 && number(field, &ticks))) return -1;
    field = strtok_r(NULL, " ", &save);
  }
  if (parent > INT_MAX || ticks == 0 || !alive(p->fd)) return -1;
  p->parent = (pid_t)parent;
  p->ticks = ticks;
  return 0;
}

static int exact_socket(const char *expected) {
  struct sockaddr_un local;
  socklen_t len = sizeof(local), type_len;
  int type;
  type_len = sizeof(type);
  if (!expected || expected[0] != '/' || strlen(expected) >= sizeof(local.sun_path) ||
      getsockopt(3, SOL_SOCKET, SO_TYPE, &type, &type_len) || type != SOCK_STREAM ||
      getsockname(3, (struct sockaddr *)&local, &len) || local.sun_family != AF_UNIX ||
      len <= offsetof(struct sockaddr_un, sun_path) || len > sizeof(local)) return -1;
  size_t n = len - offsetof(struct sockaddr_un, sun_path);
  return memchr(local.sun_path, '\0', n) && strcmp(local.sun_path, expected) == 0 ? 0 : -1;
}

static int exact_executable(pid_t pid, unsigned long long dev, unsigned long long ino) {
  char filename[64];
  struct stat info;
  if (snprintf(filename, sizeof(filename), "/proc/%ld/exe", (long)pid) >= (int)sizeof(filename) ||
      stat(filename, &info)) return -1;
  return (unsigned long long)info.st_dev == dev && (unsigned long long)info.st_ino == ino ? 0 : -1;
}

int main(int argc, char **argv) {
  unsigned long long root, ticks, dev, ino;
  struct ucred peer;
  socklen_t len = sizeof(peer);
  struct process chain[MAX_ANCESTORS] = {0};
  size_t count = 0;
  int accepted = 0;
  if (argc != 6 || number(argv[2], &root) || root < 2 || root > INT_MAX ||
      number(argv[3], &ticks) || !ticks || number(argv[4], &dev) || number(argv[5], &ino) || !ino ||
      exact_socket(argv[1]) || getsockopt(3, SOL_SOCKET, SO_PEERCRED, &peer, &len) ||
      len != sizeof(peer) || peer.pid < 2 || peer.uid != geteuid()) goto done;
  pid_t pid = peer.pid;
  while (count < MAX_ANCESTORS && pid > 1) {
    struct process *p = &chain[count];
    p->pid = pid;
    p->fd = (int)syscall(SYS_pidfd_open, pid, 0);
    if (p->fd < 0) goto done;
    ++count;
    if (inspect(p)) goto done;
    if ((unsigned long long)pid == root) {
      if (p->ticks != ticks || exact_executable(pid, dev, ino)) goto done;
      for (size_t i = 0; i < count; ++i) {
        struct process again = chain[i];
        if (inspect(&again) || again.parent != chain[i].parent || again.ticks != chain[i].ticks) goto done;
      }
      if (exact_socket(argv[1]) || exact_executable(pid, dev, ino)) goto done;
      accepted = 1;
      break;
    }
    pid = p->parent;
  }
done:
  if (accepted) {
    fputs("[", stdout);
    for (size_t i = 0; i < count; ++i)
      printf("%s{\"pid\":%ld,\"parent\":%ld,\"ticks\":\"%llu\"}", i ? "," : "",
             (long)chain[i].pid, (long)chain[i].parent, chain[i].ticks);
    fputs("]\n", stdout);
  }
  for (size_t i = 0; i < count; ++i) close(chain[i].fd);
  if (!accepted) fputs("Native task-list peer verification failed\n", stderr);
  return accepted ? 0 : 1;
}
