#define _GNU_SOURCE
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static int copy_all(int fd, const char *data, size_t size) {
  while (size) {
    ssize_t n = write(fd, data, size);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) return -1;
    data += n; size -= (size_t)n;
  }
  return 0;
}
int main(void) {
  const char *token = getenv("ACP_PROJECT_TOOLS_TOKEN");
  if (!token || strlen(token) != 64 || strspn(token, "0123456789abcdef") != 64) return 64;
  signal(SIGPIPE, SIG_IGN);
  /* Statically linked: no loader/preload/Node environment is interpreted. */
  if (close_range(3, ~0U, 0) != 0) return 70;
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return 71;
  struct sockaddr_un address = { .sun_family = AF_UNIX };
  const char *location = "/opt/acp-project-tools/socket";
  memcpy(address.sun_path, location, strlen(location) + 1);
  if (connect(fd, (struct sockaddr *)&address, sizeof address) != 0) return 72;
  if (copy_all(fd, "{\"token\":\"", 10) || copy_all(fd, token, 64) || copy_all(fd, "\"}\n", 3)) return 73;
  struct pollfd inputs[2] = { { .fd = STDIN_FILENO, .events = POLLIN }, { .fd = fd, .events = POLLIN } };
  char buffer[16384];
  for (;;) {
    int ready = poll(inputs, 2, -1);
    if (ready < 0 && errno == EINTR) continue;
    if (ready < 0) return 74;
    for (int i = 0; i < 2; i++) {
      if (inputs[i].revents & (POLLIN | POLLHUP)) {
        ssize_t n = read(inputs[i].fd, buffer, sizeof buffer);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0) return 75;
        if (!n) {
          if (i == 1) return 0;
          shutdown(fd, SHUT_WR); inputs[0].fd = -1;
        } else if (copy_all(i == 0 ? fd : STDOUT_FILENO, buffer, (size_t)n)) return 76;
      }
      if (inputs[i].revents & (POLLERR | POLLNVAL)) return 77;
    }
  }
}
