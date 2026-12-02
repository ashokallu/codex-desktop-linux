#define AGY_NATIVE_HOST_IDENTITY_TEST
#include "host-identity.c"

int main(int argc, char **argv) {
  pid_t parent;
  uint64_t ticks;
  struct receipt identity = {0};
  if (argc != 5 || host_pid(argv[1], &parent) ||
      decimal(argv[2], &ticks) || !ticks ||
      collect_identity(parent, ticks, argv[3], argv[4], 0, &identity)) return 1;
  printf("%ld %llu %llu\n", (long)identity.agent_pid,
         (unsigned long long)identity.agent_ticks,
         (unsigned long long)identity.net_inode);
  return 0;
}
