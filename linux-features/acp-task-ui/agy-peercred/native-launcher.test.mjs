import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AGY_CONNECT_OWNER_ACTION } from "../host-agy-runtime.mjs";
import { evaluateAgyNativeProxyLaunchGates,
  prepareAgyNativeProxyLaunch } from "./native-launcher.mjs";

const hostReceipt = Object.freeze({ kind: "agy-host-pidfd-lineage-v1",
  confirmed: true, pidSource: "host-kernel", hostAgentPid: 23456,
  hostAgentStartTicks: "123456789", hostAgentNetNamespace: "net:[4026532999]",
  hostAgentExecutable: path.join(os.homedir(), ".local", "bin", "agy_acp_server.par"),
  hostBwrapPid: 23450, hostBwrapStartTicks: "123456780",
  hostBwrapExecutable: "/usr/bin/bwrap" });
const reaperReceipt = Object.freeze({ kind: "agy-native-pidfd-supervisor-v1",
  confirmed: true, stopAndReap: async () => ({ status: "CONFIRMED_EMPTY" }),
  verifyTerminalEmpty: async () => ({ confirmedEmpty: true }) });
const binaryReceipt = Object.freeze({ kind: "agy-packaged-native-proxy-v1",
  confirmed: true, path: "/opt/codex-desktop/agy-native-proxy",
  sha256: "a".repeat(64) });
const authorizationBinding = Object.freeze({
  authorizationAuthority: "accounts.google.com:443",
  callbackOrigin: "http://127.0.0.1:38945",
});

function preparation(overrides = {}) {
  const home = overrides.home ?? os.homedir();
  const expectedAgentExecutable = path.join(home, '.local', 'bin', 'agy_acp_server.par');
  return { ownerAction: AGY_CONNECT_OWNER_ACTION,
    proveHostPidfdLineage: async () => ({ ...hostReceipt,
      hostAgentExecutable: expectedAgentExecutable }), expectedAgentExecutable,
    pidfdReaperReceipt: reaperReceipt, packagedBinaryReceipt: binaryReceipt,
    authorizationBinding, observedAuthorities: ["oauth2.googleapis.com:443"],
    ...overrides };
}

test("missing production boundaries keep AGY native launch closed without spawning", () => {
  assert.deepEqual(evaluateAgyNativeProxyLaunchGates().missingBoundaries,
    ["owner-action", "host-pidfd-lineage", "pidfd-reap-authority",
      "packaged-native-helper"]);
  assert.equal(evaluateAgyNativeProxyLaunchGates().selectable, false);
});

test("namespace-relative AGY PID is not a host kernel identity receipt", async () => {
  let called = 0;
  await assert.rejects(prepareAgyNativeProxyLaunch(preparation({
    proveHostPidfdLineage: async () => {
      called += 1;
      return { ...hostReceipt, pidSource: "sandbox-namespace", namespacePid: 17 };
    },
  })), { agyNativeLaunchBoundary: "host-pidfd-lineage" });
  assert.equal(called, 1);
});

test("outer bwrap identity cannot stand in for the inner AGY process", async () => {
  await assert.rejects(prepareAgyNativeProxyLaunch(preparation({
    proveHostPidfdLineage: async () => ({ ...hostReceipt,
      hostAgentPid: hostReceipt.hostBwrapPid }),
  })), { agyNativeLaunchBoundary: "host-pidfd-lineage" });
});

test("a process occupying the pinned PID with another executable is denied", async () => {
  await assert.rejects(prepareAgyNativeProxyLaunch(preparation({
    proveHostPidfdLineage: async () => ({ ...hostReceipt,
      hostAgentExecutable: "/usr/bin/node" }),
  })), { agyNativeLaunchBoundary: "host-pidfd-lineage" });
});

test("ordinary Node integer-PID signaling is not pidfd reap authority", async () => {
  let identityCalls = 0;
  await assert.rejects(prepareAgyNativeProxyLaunch(preparation({
    pidfdReaperReceipt: { pid: 23450, kill: () => true },
    proveHostPidfdLineage: async () => { identityCalls += 1; return hostReceipt; },
  })), { agyNativeLaunchBoundary: "pidfd-reap-authority" });
  assert.equal(identityCalls, 0, "reject before reading identity or touching a bridge");
});

test("only exact host identity, private bridge and observed authorities yield source argv", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-native-launcher-"));
  t.after(async () => { await rm(home, { recursive: true, force: true }); });
  // Bridge roots live under a short runtime parent so their sockets fit the
  // 107-byte Unix path cap; the old credential-tree location overran it.
  const bridgeRoot = path.join(home, "run", "agy-connect-20260915");
  await mkdir(bridgeRoot, { recursive: true, mode: 0o700 });
  await chmod(bridgeRoot, 0o700);
  const prepared = await prepareAgyNativeProxyLaunch(preparation({ bridgeRoot, home,
    bridgeParent: path.dirname(bridgeRoot) }));
  assert.equal(prepared.status, "SOURCE_PREPARED_NOT_LAUNCHED");
  assert.equal(prepared.selectable, false);
  assert.deepEqual(prepared.argv, [path.join(bridgeRoot, "agy-connect.sock"),
    "23456", "123456789", "4026532999", "23450", "123456780",
    path.join(home, ".local", "bin", "agy_acp_server.par"),
    // accounts.google.com is the browser's authority on the host, never the
    // sandbox's; the guard no longer appends it to the CONNECT allowlist.
    "oauth2.googleapis.com:443"]);
  assert.strictEqual(prepared.reaper, reaperReceipt);
});

test("unobserved or non-Google CONNECT destinations cannot enter proxy argv", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-native-launcher-"));
  t.after(async () => { await rm(home, { recursive: true, force: true }); });
  const bridgeRoot = path.join(home, "run", "agy-connect-20260915");
  await mkdir(bridgeRoot, { recursive: true, mode: 0o700 });
  await chmod(bridgeRoot, 0o700);
  await assert.rejects(prepareAgyNativeProxyLaunch(preparation({ bridgeRoot, home,
    bridgeParent: path.dirname(bridgeRoot), observedAuthorities: ["evil.example:443"] })),
  /AGY personal OAuth handoff did not match/);
});
