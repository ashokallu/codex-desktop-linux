#define _GNU_SOURCE
#define main agy_peercred_verify_main
#include "verify.c"
#undef main

#include <arpa/inet.h>
#include <netdb.h>
#include <signal.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <time.h>

/* One owner-triggered proxy. No JS accepted-fd handoff or wildcard target. */
#define MAX_AUTHORITIES 16
#define MAX_ATTEMPTS 128
#define MAX_REQUEST 8192
#define MAX_ADDRESSES 16
#define MAX_TUNNEL_BYTES (16U * 1024U * 1024U)
#define BUFFER_SIZE 16384
#define LIFETIME_MS 300000
#define IDLE_MS 10000
#define DNS_MS 3000
#define DIAL_MS 3000

static volatile sig_atomic_t stopping;

static void stop_signal(int signal_number) {
  (void)signal_number;
  stopping = 1;
}

static int64_t now_ms(void) {
  struct timespec time;
  if (clock_gettime(CLOCK_MONOTONIC, &time)) return -1;
  return (int64_t)time.tv_sec * 1000 + time.tv_nsec / 1000000;
}

static int remaining(int64_t deadline) {
  int64_t now = now_ms();
  if (now < 0 || now >= deadline || stopping) return -1;
  int64_t value = deadline - now;
  return value > INT_MAX ? INT_MAX : (int)value;
}

static int phase_timeout(int64_t deadline, int maximum) {
  int value = remaining(deadline);
  return value < 0 ? -1 : value < maximum ? value : maximum;
}

static int wait_fd(int fd, short events, int64_t deadline, int maximum) {
  struct pollfd item = {.fd = fd, .events = events};
  int timeout = phase_timeout(deadline, maximum);
  if (timeout < 0) return -1;
  int result;
  do { result = poll(&item, 1, timeout); } while (result < 0 && errno == EINTR && !stopping);
  return result > 0 && !(item.revents & (POLLERR | POLLNVAL)) &&
    (item.revents & (events | POLLHUP)) ? 0 : -1;
}

static int exact_google_host(const char *host) {
  static const char *roots[] = {"google.com", "googleapis.com", "gstatic.com",
                                  "googleusercontent.com"};
  size_t size = strlen(host);
  if (size < 4 || size > 249 || host[0] == '.' || host[size - 1] == '.') return -1;
  size_t label = 0;
  for (size_t index = 0; index < size; ++index) {
    char c = host[index];
    if (c == '.') {
      if (label == 0 || label > 63 || host[index - 1] == '-') return -1;
      label = 0;
    } else {
      if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
            (c == '-' && label > 0))) return -1;
      ++label;
    }
  }
  if (label == 0 || label > 63 || host[size - 1] == '-') return -1;
  for (size_t index = 0; index < sizeof(roots) / sizeof(*roots); ++index) {
    size_t root_size = strlen(roots[index]);
    if (size == root_size && strcmp(host, roots[index]) == 0) return 0;
    if (size > root_size + 1 && host[size - root_size - 1] == '.' &&
        strcmp(host + size - root_size, roots[index]) == 0) return 0;
  }
  return -1;
}

static int exact_authority(const char *authority) {
  size_t size = strlen(authority);
  if (size < 8 || size > 253 || strcmp(authority + size - 4, ":443")) return -1;
  char host[254];
  memcpy(host, authority, size - 4);
  host[size - 4] = '\0';
  return exact_google_host(host);
}

static int allowed_authority(const char *authority, char **argv, int first, int argc) {
  if (exact_authority(authority)) return -1;
  for (int index = first; index < argc; ++index)
    if (strcmp(authority, argv[index]) == 0) return 0;
  return -1;
}

#define SOCKET_NAME "agy-connect.sock"

/* fd 3 is reserved for the already accepted stream checked by verify.c. */
static int clear_of_peer_fd(int fd) {
  if (fd != PEER_FD) return fd;
  int relocated = fcntl(fd, F_DUPFD_CLOEXEC, PEER_FD + 1);
  close(fd);
  return relocated;
}

/* Returns a descriptor pinning the private socket directory. Its properties
   are read from that descriptor, and later look-ups and removal of the socket
   are relative to it. Only this account (or root) can change a 0700 root. */
static int private_root(const char *socket_path) {
  char root[PATH_MAX];
  const char *slash = strrchr(socket_path, '/');
  if (!slash || strcmp(slash, "/" SOCKET_NAME) || slash == socket_path ||
      (size_t)(slash - socket_path) >= sizeof(root)) return -1;
  memcpy(root, socket_path, (size_t)(slash - socket_path));
  root[slash - socket_path] = '\0';
  int fd = open(root, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0) return -1;
  fd = clear_of_peer_fd(fd);
  if (fd < 0) return -1;
  struct stat info;
  char resolved[PATH_MAX];
  if (fstat(fd, &info) || !S_ISDIR(info.st_mode) || info.st_uid != geteuid() ||
      (info.st_mode & 0777) != 0700 || !realpath(root, resolved) ||
      strcmp(root, resolved)) {
    close(fd);
    return -1;
  }
  return fd;
}

static int socket_entry(int root, struct stat *info) {
  return fstatat(root, SOCKET_NAME, info, AT_SYMLINK_NOFOLLOW) == 0 &&
    S_ISSOCK(info->st_mode) && info->st_uid == geteuid();
}

static int owned_socket(int root, dev_t device, ino_t inode) {
  struct stat info;
  return socket_entry(root, &info) && info.st_dev == device && info.st_ino == inode;
}

/* Linux has no remove-by-inode call. The identity comparison keeps a different
   entry in place; the private root excludes other accounts from the interval
   between the comparison and the removal. */
static int remove_owned_socket(int root, dev_t device, ino_t inode) {
  return owned_socket(root, device, inode) && unlinkat(root, SOCKET_NAME, 0) == 0;
}

static int listener(int root, const char *path, dev_t *device, ino_t *inode) {
  struct sockaddr_un address = {.sun_family = AF_UNIX};
  if (strlen(path) >= sizeof(address.sun_path)) return -1;
  strcpy(address.sun_path, path);
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
  if (fd < 0) return -1;
  fd = clear_of_peer_fd(fd);
  if (fd < 0) return -1;
  /* The socket is 0600 from creation. bind() never replaces or follows an
     existing entry, so an occupied name fails here and is left alone. The
     address stays the full pathname because verify.c compares it exactly. */
  mode_t mask = umask(0177);
  int bound = bind(fd, (struct sockaddr *)&address,
                   (socklen_t)(offsetof(struct sockaddr_un, sun_path) + strlen(path) + 1));
  umask(mask);
  if (bound) { close(fd); return -1; }
  struct stat info;
  if (!socket_entry(root, &info)) {
    close(fd);
    return -1;
  }
  *device = info.st_dev;
  *inode = info.st_ino;
  if ((info.st_mode & 0777) != 0600 || listen(fd, 1) ||
      !owned_socket(root, *device, *inode)) {
    (void)remove_owned_socket(root, *device, *inode);
    close(fd);
    return -1;
  }
  return fd;
}

/* IPv4-only is intentional: unmapped IPv6, scope IDs and NAT64 cannot bypass
   the conservative special-use exclusion at this boundary. */
static int public_ipv4(uint32_t network_order) {
  uint32_t address = ntohl(network_order);
  struct range { uint32_t base; unsigned bits; };
  static const struct range excluded[] = {
    {0x00000000, 8}, {0x0a000000, 8}, {0x64400000, 10}, {0x7f000000, 8},
    {0xa9fe0000, 16}, {0xac100000, 12}, {0xc0000000, 24},
    {0xc0000200, 24}, {0xc0586300, 24}, {0xc0a80000, 16},
    {0xc6120000, 15}, {0xc6336400, 24}, {0xcb007100, 24},
    {0xe0000000, 4}, {0xf0000000, 4},
  };
  for (size_t index = 0; index < sizeof(excluded) / sizeof(*excluded); ++index) {
    uint32_t mask = UINT32_MAX << (32 - excluded[index].bits);
    if ((address & mask) == excluded[index].base) return 0;
  }
  return 1;
}

struct dns_reply { uint32_t count; uint32_t address[MAX_ADDRESSES]; };

#ifndef AGY_PROXY_NO_NETWORK
static void resolver_child(int output, const char *host) {
  struct addrinfo hints = {.ai_family = AF_INET, .ai_socktype = SOCK_STREAM};
  struct addrinfo *results = NULL;
  struct dns_reply reply = {0};
  if (getaddrinfo(host, "443", &hints, &results) == 0) {
    for (struct addrinfo *entry = results; entry; entry = entry->ai_next) {
      if (entry->ai_family != AF_INET || entry->ai_addrlen < sizeof(struct sockaddr_in) ||
          reply.count >= MAX_ADDRESSES) { reply.count = 0; break; }
      uint32_t address = ((struct sockaddr_in *)entry->ai_addr)->sin_addr.s_addr;
      if (!public_ipv4(address)) { reply.count = 0; break; }
      reply.address[reply.count++] = address;
    }
  }
  if (results) freeaddrinfo(results);
  if (reply.count) (void)write(output, &reply, sizeof(reply));
  close(output);
  _exit(reply.count ? 0 : 1);
}
#endif

static int resolve_public(const char *host, struct dns_reply *reply, int64_t deadline,
                          int server, int peer) {
#ifdef AGY_PROXY_NO_NETWORK
  (void)host; (void)reply; (void)deadline; (void)server; (void)peer;
  return -1;
#else
  int channel[2];
  if (pipe2(channel, O_CLOEXEC | O_NONBLOCK)) return -1;
  pid_t child = fork();
  if (child < 0) { close(channel[0]); close(channel[1]); return -1; }
  if (child == 0) {
    close(channel[0]);
    close(server);
    close(peer);
    if (peer != PEER_FD) close(PEER_FD);
    resolver_child(channel[1], host);
  }
  close(channel[1]);
  int child_fd = (int)syscall(SYS_pidfd_open, child, 0);
  int accepted = -1;
  if (child_fd >= 0 && !wait_fd(channel[0], POLLIN, deadline, DNS_MS)) {
    ssize_t bytes = read(channel[0], reply, sizeof(*reply));
    if (bytes == (ssize_t)sizeof(*reply) && reply->count > 0 &&
        reply->count <= MAX_ADDRESSES) accepted = 0;
  }
  close(channel[0]);
  if (child_fd >= 0) {
    /* Reap even a timed-out resolver. It is this proxy's exact fork child. */
    if (syscall(SYS_pidfd_send_signal, child_fd, SIGKILL, NULL, 0) < 0 &&
        errno != ESRCH) (void)kill(child, SIGKILL);
    close(child_fd);
  } else (void)kill(child, SIGKILL);
  int status;
  while (waitpid(child, &status, 0) < 0 && errno == EINTR) {}
  return accepted;
#endif
}

struct request {
  char authority[254];
  unsigned char head[MAX_REQUEST];
  size_t head_size;
};

static int header_name(const unsigned char *data, size_t size, const char *name) {
  size_t length = strlen(name);
  if (size < length + 1 || data[length] != ':') return 0;
  for (size_t index = 0; index < length; ++index) {
    unsigned char c = data[index];
    if ((c | 32) != (unsigned char)name[index]) return 0;
  }
  return 1;
}

static int parse_request(const unsigned char *data, size_t size, struct request *request) {
  const unsigned char *end = data + size;
  const unsigned char *line_end = memmem(data, size, "\r\n", 2);
  if (!line_end || line_end - data < 20 || line_end - data > 300 ||
      memcmp(data, "CONNECT ", 8)) return -1;
  const unsigned char *space = memchr(data + 8, ' ', (size_t)(line_end - data - 8));
  if (!space || (size_t)(line_end - space) != 9 || memcmp(space, " HTTP/1.1", 9)) return -1;
  size_t authority_size = (size_t)(space - data - 8);
  if (!authority_size || authority_size >= sizeof(request->authority)) return -1;
  memcpy(request->authority, data + 8, authority_size);
  request->authority[authority_size] = '\0';
  for (size_t index = 0; index < authority_size; ++index)
    if (request->authority[index] < 33 || request->authority[index] > 126) return -1;
  const unsigned char *cursor = line_end + 2;
  int count = 0, host_count = 0;
  while (cursor < end) {
    line_end = memmem(cursor, (size_t)(end - cursor), "\r\n", 2);
    if (!line_end) return -1;
    if (line_end == cursor) {
      cursor += 2;
      request->head_size = (size_t)(end - cursor);
      if (request->head_size) memcpy(request->head, cursor, request->head_size);
      return 0;
    }
    if (++count > 40 || line_end - cursor > 512 || cursor[0] == ' ' ||
        cursor[0] == '\t') return -1;
    const unsigned char *colon = memchr(cursor, ':', (size_t)(line_end - cursor));
    if (!colon || colon == cursor) return -1;
    for (const unsigned char *item = cursor; item < colon; ++item)
      if (!((*item >= 'a' && *item <= 'z') || (*item >= 'A' && *item <= 'Z') ||
            (*item >= '0' && *item <= '9') || *item == '-')) return -1;
    for (const unsigned char *item = colon + 1; item < line_end; ++item)
      if (*item < 32 || *item > 126) return -1;
    size_t line_size = (size_t)(line_end - cursor);
    if (header_name(cursor, line_size, "content-length") ||
        header_name(cursor, line_size, "transfer-encoding") ||
        header_name(cursor, line_size, "proxy-authorization")) return -1;
    if (header_name(cursor, line_size, "host")) {
      if (++host_count > 1) return -1;
      const unsigned char *value = colon + 1;
      while (value < line_end && *value == ' ') ++value;
      if ((size_t)(line_end - value) != authority_size ||
          memcmp(value, request->authority, authority_size)) return -1;
    }
    cursor = line_end + 2;
  }
  return -1;
}

static int read_request(int peer, struct request *request, int64_t deadline) {
  unsigned char data[MAX_REQUEST];
  size_t used = 0;
  while (used < sizeof(data) && !stopping) {
    if (wait_fd(peer, POLLIN, deadline, IDLE_MS)) return -1;
    ssize_t bytes = recv(peer, data + used, sizeof(data) - used, 0);
    if (bytes < 0 && (errno == EAGAIN || errno == EINTR)) continue;
    if (bytes <= 0) return -1;
    used += (size_t)bytes;
    if (memmem(data, used, "\r\n\r\n", 4)) return parse_request(data, used, request);
  }
  return -1;
}

static int peer_proven(int peer, const char *path, pid_t expected_peer,
                       uint64_t peer_ticks, uint64_t net_inode,
                       pid_t expected_bwrap, uint64_t bwrap_ticks,
                       const char *ancestor, const char *peer_exe) {
  int fd = peer == PEER_FD ? peer : dup3(peer, PEER_FD, 0);
  if (fd < 0) return -1;
  int result = verify(path, expected_peer, peer_ticks, net_inode,
                      expected_bwrap, bwrap_ticks, ancestor, peer_exe);
  if (peer != PEER_FD) close(PEER_FD);
  return result;
}

static int dial_public(struct dns_reply *reply, int64_t deadline) {
  for (uint32_t index = 0; index < reply->count && !stopping; ++index) {
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -1;
    struct sockaddr_in target = {.sin_family = AF_INET, .sin_port = htons(443),
                                 .sin_addr.s_addr = reply->address[index]};
    int result = connect(fd, (struct sockaddr *)&target, sizeof(target));
    if (result == 0 || (result < 0 && errno == EINPROGRESS &&
        !wait_fd(fd, POLLOUT, deadline, DIAL_MS))) {
      int error = 0;
      socklen_t length = sizeof(error);
      if (!getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &length) && error == 0)
        return fd;
    }
    close(fd);
  }
  return -1;
}

static int reply_status(int peer, const char *status, int64_t deadline) {
  char response[96];
  int success = strcmp(status, "200 Connection Established") == 0;
  int length = snprintf(response, sizeof(response), success ?
    "HTTP/1.1 %s\r\n\r\n" : "HTTP/1.1 %s\r\nConnection: close\r\n\r\n", status);
  if (length <= 0 || length >= (int)sizeof(response)) return -1;
  size_t sent = 0;
  while (sent < (size_t)length) {
    if (wait_fd(peer, POLLOUT, deadline, IDLE_MS)) return -1;
    ssize_t bytes = send(peer, response + sent, (size_t)length - sent, MSG_NOSIGNAL);
    if (bytes > 0) sent += (size_t)bytes;
    else if (bytes < 0 && (errno == EAGAIN || errno == EINTR)) continue;
    else return -1;
  }
  return 0;
}

struct direction {
  unsigned char data[BUFFER_SIZE];
  size_t used;
  size_t total;
  int eof;
};

static int tunnel(int peer, int upstream, const struct request *request,
                  int64_t deadline, pid_t expected_peer, uint64_t peer_ticks,
                  uint64_t net_inode, pid_t expected_bwrap,
                  uint64_t bwrap_ticks, const char *path, const char *ancestor,
                  const char *peer_exe) {
  struct direction to_upstream = {.used = request->head_size, .total = request->head_size};
  struct direction to_peer = {0};
  if (request->head_size) memcpy(to_upstream.data, request->head, request->head_size);
  int64_t idle_deadline = now_ms() + IDLE_MS;
  while (!stopping && remaining(deadline) >= 0) {
    if (peer_proven(peer, path, expected_peer, peer_ticks, net_inode,
                   expected_bwrap, bwrap_ticks, ancestor, peer_exe)) return -1;
    struct pollfd items[2] = {
      {.fd = peer, .events = (to_upstream.used == 0 && !to_upstream.eof ? POLLIN : 0) |
                             (to_peer.used ? POLLOUT : 0)},
      {.fd = upstream, .events = (to_peer.used == 0 && !to_peer.eof ? POLLIN : 0) |
                                 (to_upstream.used ? POLLOUT : 0)},
    };
    int timeout = phase_timeout(deadline, phase_timeout(idle_deadline, IDLE_MS));
    if (timeout < 0) return -1;
    int polled = poll(items, 2, timeout);
    if (polled < 0 && errno == EINTR) continue;
    if (polled <= 0 || (items[0].revents | items[1].revents) & (POLLERR | POLLNVAL)) return -1;
    int progressed = 0;
    if ((items[0].revents & (POLLIN | POLLHUP)) && !to_upstream.eof && !to_upstream.used) {
      ssize_t length = recv(peer, to_upstream.data, sizeof(to_upstream.data), 0);
      if (length == 0) to_upstream.eof = 1;
      else if (length > 0) {
        to_upstream.used = (size_t)length;
        to_upstream.total += (size_t)length;
        if (to_upstream.total > MAX_TUNNEL_BYTES) return -1;
        progressed = 1;
      } else if (errno != EAGAIN && errno != EINTR) return -1;
    }
    if ((items[1].revents & (POLLIN | POLLHUP)) && !to_peer.eof && !to_peer.used) {
      ssize_t length = recv(upstream, to_peer.data, sizeof(to_peer.data), 0);
      if (length == 0) to_peer.eof = 1;
      else if (length > 0) {
        to_peer.used = (size_t)length;
        to_peer.total += (size_t)length;
        if (to_peer.total > MAX_TUNNEL_BYTES) return -1;
        progressed = 1;
      } else if (errno != EAGAIN && errno != EINTR) return -1;
    }
    if ((items[1].revents & POLLOUT) && to_upstream.used) {
      ssize_t length = send(upstream, to_upstream.data, to_upstream.used, MSG_NOSIGNAL);
      if (length > 0) {
        memmove(to_upstream.data, to_upstream.data + length, to_upstream.used - (size_t)length);
        to_upstream.used -= (size_t)length;
        progressed = 1;
      } else if (length < 0 && errno != EAGAIN && errno != EINTR) return -1;
    }
    if ((items[0].revents & POLLOUT) && to_peer.used) {
      ssize_t length = send(peer, to_peer.data, to_peer.used, MSG_NOSIGNAL);
      if (length > 0) {
        memmove(to_peer.data, to_peer.data + length, to_peer.used - (size_t)length);
        to_peer.used -= (size_t)length;
        progressed = 1;
      } else if (length < 0 && errno != EAGAIN && errno != EINTR) return -1;
    }
    if (to_upstream.eof && !to_upstream.used) shutdown(upstream, SHUT_WR);
    if (to_peer.eof && !to_peer.used) shutdown(peer, SHUT_WR);
    if (to_upstream.eof && to_peer.eof && !to_upstream.used && !to_peer.used) return 0;
    if (progressed) idle_deadline = now_ms() + IDLE_MS;
  }
  return -1;
}

static int run_proxy(int argc, char **argv, int first_authority,
                     const char *ancestor) {
  pid_t expected_peer, expected_bwrap;
  uint64_t peer_ticks, net_inode, bwrap_ticks;
  if (argc < first_authority + 1 || argc > first_authority + MAX_AUTHORITIES ||
      host_pid(argv[2], &expected_peer) || decimal(argv[3], &peer_ticks) || !peer_ticks ||
      decimal(argv[4], &net_inode) || !net_inode ||
      host_pid(argv[5], &expected_bwrap) || expected_peer == expected_bwrap ||
      decimal(argv[6], &bwrap_ticks) || !bwrap_ticks) return 1;
  if (!argv[7] || argv[7][0] != '/' || strlen(argv[7]) >= PATH_MAX) return 1;
  for (int index = first_authority; index < argc; ++index) {
    if (exact_authority(argv[index])) return 1;
    for (int other = first_authority; other < index; ++other)
      if (!strcmp(argv[index], argv[other])) return 1;
  }
  int root = private_root(argv[1]);
  if (root < 0) return 1;
  struct sigaction action = {.sa_handler = stop_signal};
  sigemptyset(&action.sa_mask);
  if (sigaction(SIGTERM, &action, NULL) || sigaction(SIGINT, &action, NULL)) {
    close(root);
    return 1;
  }
  int64_t deadline = now_ms() + LIFETIME_MS;
  dev_t device = 0;
  ino_t inode = 0;
  int server = listener(root, argv[1], &device, &inode);
  if (server < 0) {
    close(root);
    return 1;
  }
  int attempts = 0;
  while (!stopping && attempts < MAX_ATTEMPTS && remaining(deadline) >= 0) {
    if (wait_fd(server, POLLIN, deadline, phase_timeout(deadline, LIFETIME_MS))) break;
    int peer = accept4(server, NULL, NULL, SOCK_CLOEXEC | SOCK_NONBLOCK);
    if (peer < 0) { if (errno == EAGAIN || errno == EINTR) continue; break; }
    ++attempts;
    /* One active peer. The kernel queue is bounded by listen backlog 1. */
    if (peer_proven(peer, argv[1], expected_peer, peer_ticks, net_inode,
                    expected_bwrap, bwrap_ticks, ancestor, argv[7])) {
      close(peer);
      continue;
    }
    struct request request = {0};
    if (read_request(peer, &request, deadline) ||
        allowed_authority(request.authority, argv, first_authority, argc)) {
      (void)reply_status(peer, "403 Forbidden", deadline);
      close(peer);
      continue;
    }
    char host[254];
    size_t authority_size = strlen(request.authority);
    memcpy(host, request.authority, authority_size - 4);
    host[authority_size - 4] = '\0';
    struct dns_reply reply = {0};
    if (resolve_public(host, &reply, deadline, server, peer)) {
      (void)reply_status(peer, "502 Bad Gateway", deadline);
      close(peer);
      continue;
    }
    /* A transferred socket cannot keep a vanished original peer authorized. */
    if (peer_proven(peer, argv[1], expected_peer, peer_ticks, net_inode,
                    expected_bwrap, bwrap_ticks, ancestor, argv[7])) { close(peer); continue; }
    int upstream = dial_public(&reply, deadline);
    if (upstream < 0) {
      (void)reply_status(peer, "502 Bad Gateway", deadline);
      close(peer);
      continue;
    }
    if (reply_status(peer, "200 Connection Established", deadline)) {
      close(upstream);
      close(peer);
      continue;
    }
    (void)tunnel(peer, upstream, &request, deadline, expected_peer, peer_ticks,
                 net_inode, expected_bwrap, bwrap_ticks, argv[1], ancestor, argv[7]);
    close(upstream);
    close(peer);
  }
  /* Remove while the listener still holds the socket inode, so its identity
     cannot have been reused by a later entry. */
  int removed = remove_owned_socket(root, device, inode);
  close(server);
  close(root);
  return removed ? 0 : 1;
}

#ifndef AGY_NATIVE_PROXY_TEST
int main(int argc, char **argv) {
  int result = run_proxy(argc, argv, 8, "/usr/bin/bwrap");
  if (result) fputs("AGY native CONNECT proxy unavailable\n", stderr);
  return result;
}
#endif
