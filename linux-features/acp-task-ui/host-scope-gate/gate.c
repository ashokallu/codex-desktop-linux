#define _GNU_SOURCE
#include <errno.h>
#include <stddef.h>
#include <unistd.h>

/*
 * Source-only P01 feasibility helper. Production integration must use a
 * verified, statically linked executable and a host-owned gate actor.
 */
static int write_exact(int fd, const char *bytes, size_t length) {
  while (length != 0) {
    ssize_t written = write(fd, bytes, length);
    if (written < 0 && errno == EINTR) continue;
    if (written <= 0) return -1;
    bytes += written;
    length -= (size_t)written;
  }
  return 0;
}

int main(int argc, char **argv) {
  static const char ready[] = "ACP-SCOPE-GATE/1 READY\n";
  unsigned char release;
  ssize_t count;

  /* The host selects and verifies the absolute target; never search PATH. */
  if (argc < 2 || argv[1][0] != '/' || argv[1][1] == '\0') return 64;

  /* No host control or mount descriptor may leak into the target. */
  if (close_range(3, ~0U, 0) != 0) return 70;
  if (write_exact(STDOUT_FILENO, ready, sizeof ready - 1) != 0) return 71;

  do { count = read(STDIN_FILENO, &release, 1); } while (count < 0 && errno == EINTR);
  if (count != 1 || release != 0x01) return 65;

  /* Consume exactly one gate byte; subsequent stdin belongs to the target. */
  execv(argv[1], &argv[1]);
  return 72;
}
