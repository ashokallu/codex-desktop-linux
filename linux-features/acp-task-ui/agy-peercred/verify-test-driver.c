/* Test-only driver: the production main receives the host-pinned bwrap path. */
#define main agy_peercred_production_main
#include "verify.c"
#undef main

int main(int argc, char **argv) {
  pid_t peer, ancestor;
  uint64_t peer_ticks, net, ancestor_ticks;
  if (argc != 9 || host_pid(argv[2], &peer) ||
      decimal(argv[3], &peer_ticks) || peer_ticks == 0 ||
      decimal(argv[4], &net) || net == 0 ||
      host_pid(argv[5], &ancestor) ||
      decimal(argv[6], &ancestor_ticks) || ancestor_ticks == 0 ||
      verify(argv[1], peer, peer_ticks, net, ancestor,
             ancestor_ticks, argv[8], argv[7])) return 1;
  printf("{\"pid\":%ld,\"startTicks\":\"%llu\",\"netNamespace\":\"net:[%llu]\"}\n",
         (long)peer, (unsigned long long)peer_ticks, (unsigned long long)net);
  return 0;
}
