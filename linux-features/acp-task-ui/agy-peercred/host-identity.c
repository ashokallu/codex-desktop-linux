#define _GNU_SOURCE
#define AGY_PEERCRED_HELPER_ONLY
#include "verify.c"

#include <dirent.h>

/* Source-only host issuer. It never starts AGY, bwrap, OAuth, or egress. */
#define MAX_SCANNED_PIDS 8192

static int safe_path(const char *value) {
  if (!value || value[0] != '/' || strlen(value) >= PATH_MAX) return -1;
  for (const unsigned char *part = (const unsigned char *)value; *part; ++part)
    if (!((*part >= 'a' && *part <= 'z') ||
          (*part >= 'A' && *part <= 'Z') ||
          (*part >= '0' && *part <= '9') ||
          *part == '/' || *part == '_' || *part == '-' ||
          *part == '.' || *part == '+')) return -1;
  return 0;
}

struct receipt {
  pid_t agent_pid;
  uint64_t agent_ticks;
  uint64_t net_inode;
};

static void close_lineage(struct process *lineage, size_t count) {
  for (size_t index = 0; index < count; ++index) close(lineage[index].pidfd);
}

static int inspect_candidate(pid_t pid, pid_t bwrap_pid, uint64_t bwrap_ticks,
                             const char *agent_exe, const char *bwrap_exe,
                             uint64_t host_net, struct receipt *receipt) {
  struct process lineage[MAX_LINEAGE] = {0};
  size_t count = 0;
  uint64_t agent_net;
  int accepted = -1;
  if (open_process(pid, &lineage[0])) return -1;
  count = 1;
  if (read_stat(&lineage[0]) || exact_executable(pid, agent_exe) ||
      net_namespace(pid, &agent_net) || agent_net == host_net) goto done;
  for (size_t depth = 1; depth < MAX_LINEAGE; ++depth) {
    pid_t parent = lineage[depth - 1].parent;
    if (parent <= 1 || open_process(parent, &lineage[depth])) goto done;
    count = depth + 1;
    if (read_stat(&lineage[depth])) goto done;
    if (parent != bwrap_pid) continue;
    if (lineage[depth].start_ticks != bwrap_ticks ||
        exact_executable(parent, bwrap_exe)) goto done;
    for (size_t index = 0; index < count; ++index) {
      struct process reread = lineage[index];
      if (pidfd_alive(reread.pidfd) || read_stat(&reread) ||
          reread.start_ticks != lineage[index].start_ticks ||
          reread.parent != lineage[index].parent) goto done;
    }
    if (exact_executable(pid, agent_exe) ||
        exact_executable(parent, bwrap_exe) ||
        net_namespace(pid, &agent_net) || agent_net == host_net) goto done;
    receipt->agent_pid = pid;
    receipt->agent_ticks = lineage[0].start_ticks;
    receipt->net_inode = agent_net;
    accepted = 0;
    goto done;
  }
done:
  close_lineage(lineage, count);
  return accepted;
}

static int collect_identity(pid_t bwrap_pid, uint64_t bwrap_ticks,
                            const char *agent_exe, const char *bwrap_exe,
                            int require_other_net, struct receipt *result) {
  struct process bwrap = {0};
  if (safe_path(agent_exe) || safe_path(bwrap_exe) ||
      bwrap_pid <= 1 || !bwrap_ticks || open_process(bwrap_pid, &bwrap)) return -1;
  int valid_bwrap = !read_stat(&bwrap) &&
    bwrap.start_ticks == bwrap_ticks &&
    !exact_executable(bwrap_pid, bwrap_exe);
  close(bwrap.pidfd);
  if (!valid_bwrap) return -1;
  uint64_t host_net = 0;
  if (require_other_net && net_namespace(getpid(), &host_net)) return -1;
  DIR *proc = opendir("/proc");
  if (!proc) return -1;
  size_t scanned = 0, found = 0;
  struct dirent *entry;
  while ((entry = readdir(proc)) != NULL) {
    pid_t pid;
    if (host_pid(entry->d_name, &pid)) continue;
    if (++scanned > MAX_SCANNED_PIDS) { found = 0; break; }
    struct receipt candidate = {0};
    if (!inspect_candidate(pid, bwrap_pid, bwrap_ticks,
                           agent_exe, bwrap_exe, host_net, &candidate)) {
      if (++found != 1) { found = 0; break; }
      *result = candidate;
    }
  }
  closedir(proc);
  if (found != 1) return -1;
  /* A process can exit or exec after the scan. The listener rechecks it on
     every accepted connection and before every dial; this issuer does not
     grant egress on its own. */
  struct receipt confirm = {0};
  return inspect_candidate(result->agent_pid, bwrap_pid, bwrap_ticks,
                           agent_exe, bwrap_exe, host_net, &confirm) ||
    confirm.agent_ticks != result->agent_ticks ||
    confirm.net_inode != result->net_inode ? -1 : 0;
}

#ifndef AGY_NATIVE_HOST_IDENTITY_TEST
int main(int argc, char **argv) {
  pid_t bwrap_pid;
  uint64_t bwrap_ticks;
  struct receipt identity = {0};
  const char *suffix = "/antigravity-acp/1.1.1/agy_acp_server.par";
  size_t suffix_size = strlen(suffix);
  if (argc != 4 || !argv[3] || strlen(argv[3]) <= suffix_size ||
      strcmp(argv[3] + strlen(argv[3]) - suffix_size, suffix) ||
      host_pid(argv[1], &bwrap_pid) ||
      decimal(argv[2], &bwrap_ticks) || !bwrap_ticks ||
      collect_identity(bwrap_pid, bwrap_ticks, argv[3], "/usr/bin/bwrap",
                       1, &identity)) {
    fputs("AGY host identity denied\n", stderr);
    return 1;
  }
  printf("{\"kind\":\"agy-host-pidfd-lineage-v1\",\"confirmed\":true,"
         "\"pidSource\":\"host-kernel\",\"hostAgentPid\":%ld,"
         "\"hostAgentStartTicks\":\"%llu\","
         "\"hostAgentNetNamespace\":\"net:[%llu]\","
         "\"hostAgentExecutable\":\"%s\",\"hostBwrapPid\":%ld,"
         "\"hostBwrapStartTicks\":\"%llu\","
         "\"hostBwrapExecutable\":\"/usr/bin/bwrap\"}\n",
         (long)identity.agent_pid, (unsigned long long)identity.agent_ticks,
         (unsigned long long)identity.net_inode, argv[3], (long)bwrap_pid,
         (unsigned long long)bwrap_ticks);
  return 0;
}
#endif
