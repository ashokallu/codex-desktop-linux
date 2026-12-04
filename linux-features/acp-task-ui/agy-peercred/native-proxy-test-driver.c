/* Test-only source seam: the production binary pins /usr/bin/bwrap and never
   substitutes a resolver or an ancestor executable. */
#define _GNU_SOURCE
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>

/* Observes the socket exactly as bind() created it. A listener that needs a
   later mode change to reach 0600 fails to start in the test build. */
static int listen_after_mode_check(int fd, int backlog) {
  struct sockaddr_un address = {0};
  socklen_t length = sizeof(address);
  struct stat info;
  if (getsockname(fd, (struct sockaddr *)&address, &length) ||
      lstat(address.sun_path, &info) || !S_ISSOCK(info.st_mode) ||
      (info.st_mode & 07777) != 0600) return -1;
  return listen(fd, backlog);
}
#define listen(fd, backlog) listen_after_mode_check(fd, backlog)

#define AGY_PROXY_NO_NETWORK
#define AGY_NATIVE_PROXY_TEST
#include "native-proxy.c"

static int unit_checks(void) {
  static const struct { const char *authority; int accepted; } authorities[] = {
    {"accounts.google.com:443", 1}, {"oauth2.googleapis.com:443", 1},
    {"accounts.google.com.evil:443", 0}, {"*.google.com:443", 0},
    {"accounts.google.com:80", 0}, {"ACCOUNTS.GOOGLE.COM:443", 0},
    {"127.0.0.1:443", 0},
  };
  for (size_t index = 0; index < sizeof(authorities) / sizeof(*authorities); ++index)
    if ((exact_authority(authorities[index].authority) == 0) != authorities[index].accepted)
      return -1;
  static const struct { const char *address; int accepted; } addresses[] = {
    {"8.8.8.8", 1}, {"0.1.2.3", 0}, {"10.0.0.1", 0},
    {"100.64.0.1", 0}, {"127.0.0.1", 0}, {"169.254.1.2", 0},
    {"172.16.0.1", 0}, {"192.0.2.1", 0}, {"192.168.1.1", 0},
    {"198.18.0.1", 0}, {"198.51.100.1", 0}, {"203.0.113.1", 0},
    {"224.0.0.1", 0}, {"240.0.0.1", 0},
  };
  for (size_t index = 0; index < sizeof(addresses) / sizeof(*addresses); ++index) {
    struct in_addr address;
    if (inet_pton(AF_INET, addresses[index].address, &address) != 1 ||
        public_ipv4(address.s_addr) != addresses[index].accepted) return -1;
  }
  static const struct { const char *request; int accepted; } requests[] = {
    {"CONNECT accounts.google.com:443 HTTP/1.1\r\nHost: accounts.google.com:443\r\n\r\n", 1},
    {"CONNECT accounts.google.com:443 HTTP/1.1\r\nHost: evil.google.com:443\r\n\r\n", 0},
    {"CONNECT accounts.google.com:443 HTTP/1.1\r\nContent-Length: 0\r\n\r\n", 0},
    {"CONNECT accounts.google.com:443 HTTP/1.1\r\nProxy-Authorization: secret\r\n\r\n", 0},
    {"CONNECT accounts.google.com:443 HTTP/1.1\r\n Host: accounts.google.com:443\r\n\r\n", 0},
    {"GET accounts.google.com:443 HTTP/1.1\r\n\r\n", 0},
  };
  for (size_t index = 0; index < sizeof(requests) / sizeof(*requests); ++index) {
    struct request parsed = {0};
    if ((parse_request((const unsigned char *)requests[index].request,
                       strlen(requests[index].request), &parsed) == 0) !=
        requests[index].accepted) return -1;
  }
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "--unit") == 0) return unit_checks() ? 1 : 0;
  if (argc < 10) return 1;
  return run_proxy(argc, argv, 9, argv[8]);
}
