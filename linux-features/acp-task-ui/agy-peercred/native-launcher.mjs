// Preparation seam for the source-only native AGY CONNECT listener. This file
// cannot launch a proxy: the production host-PID receipt, packaged binary, and
// pidfd-bound supervisor/reaper have not been wired. A fabricated receipt must
// not be mistaken for a live admission or a provider call.

import path from "node:path";
import { collectAgyObservedAuthorities } from "../host-agy-connect-guard.mjs";
import { AGY_CONNECT_OWNER_ACTION,
  verifyAgyConnectBridgeRoot } from "../host-agy-runtime.mjs";

const HOST_RECEIPT = "agy-host-pidfd-lineage-v1";
const REAPER_RECEIPT = "agy-native-pidfd-supervisor-v1";
const BINARY_RECEIPT = "agy-packaged-native-proxy-v1";

function unavailable(boundary) {
  // A coarse boundary label is all the caller should expose. Never include
  // OAuth URLs, auth state, process argv, or the private bridge path.
  const error = new Error("AGY native proxy launch is unavailable");
  error.agyNativeLaunchBoundary = boundary;
  throw error;
}

function decimal(value) {
  return typeof value === "string" && value.length <= 20 &&
    /^[1-9][0-9]*$/.test(value) &&
    BigInt(value) <= 18446744073709551615n;
}

function hostPid(value) {
  return Number.isSafeInteger(value) && value > 1 && value <= 2147483647;
}

function exactKeys(value, names) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join(",") === [...names].sort().join(",");
}

function requireHostReceipt(receipt, expectedAgentExecutable) {
  const keys = ["kind", "confirmed", "pidSource", "hostAgentPid",
    "hostAgentStartTicks", "hostAgentNetNamespace", "hostAgentExecutable", "hostBwrapPid",
    "hostBwrapStartTicks", "hostBwrapExecutable"];
  if (!exactKeys(receipt, keys) || receipt.kind !== HOST_RECEIPT ||
      typeof expectedAgentExecutable !== 'string' || !path.isAbsolute(expectedAgentExecutable) ||
      path.basename(expectedAgentExecutable) !== 'agy_acp_server.par' ||
      receipt.confirmed !== true || receipt.pidSource !== "host-kernel" ||
      !hostPid(receipt.hostAgentPid) || !hostPid(receipt.hostBwrapPid) ||
      receipt.hostAgentPid === receipt.hostBwrapPid ||
      !decimal(receipt.hostAgentStartTicks) ||
      !decimal(receipt.hostBwrapStartTicks) ||
      receipt.hostBwrapExecutable !== "/usr/bin/bwrap" ||
      receipt.hostAgentExecutable !== expectedAgentExecutable ||
      typeof receipt.hostAgentNetNamespace !== "string" ||
      receipt.hostAgentNetNamespace.length > 26 ||
      !/^net:\[[1-9][0-9]*\]$/.test(receipt.hostAgentNetNamespace) ||
      !decimal(receipt.hostAgentNetNamespace.slice(5, -1))) {
    unavailable("host-pidfd-lineage");
  }
  return receipt;
}

function requireReaperReceipt(receipt) {
  const keys = ["kind", "confirmed", "stopAndReap", "verifyTerminalEmpty"];
  if (!exactKeys(receipt, keys) || receipt.kind !== REAPER_RECEIPT ||
      receipt.confirmed !== true || typeof receipt.stopAndReap !== "function" ||
      typeof receipt.verifyTerminalEmpty !== "function") {
    unavailable("pidfd-reap-authority");
  }
  return receipt;
}

function requireBinaryReceipt(receipt) {
  const keys = ["kind", "confirmed", "path", "sha256"];
  if (!exactKeys(receipt, keys) || receipt.kind !== BINARY_RECEIPT ||
      receipt.confirmed !== true || typeof receipt.path !== "string" ||
      !path.isAbsolute(receipt.path) || path.basename(receipt.path) !== "agy-native-proxy" ||
      typeof receipt.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(receipt.sha256)) {
    unavailable("packaged-native-helper");
  }
  return receipt;
}

export function evaluateAgyNativeProxyLaunchGates({ ownerAction,
  proveHostPidfdLineage, pidfdReaperReceipt, packagedBinaryReceipt } = {}) {
  const missing = [];
  if (ownerAction !== AGY_CONNECT_OWNER_ACTION) missing.push("owner-action");
  if (typeof proveHostPidfdLineage !== "function") missing.push("host-pidfd-lineage");
  if (!pidfdReaperReceipt) missing.push("pidfd-reap-authority");
  if (!packagedBinaryReceipt) missing.push("packaged-native-helper");
  return Object.freeze({ readyToPrepare: missing.length === 0,
    missingBoundaries: Object.freeze(missing), selectable: false });
}

// `proveHostPidfdLineage` must be implemented by a trusted native host helper
// that resolves the inner AGY process to its HOST PID, pidfd-before-procfs
// start ticks, network namespace, and exact bwrap ancestor. An in-namespace
// supervisor PID or the outer `transport.identity` is not such a receipt.
// `pidfdReaperReceipt` must come from a fixed native supervisor able to stop
// this exact proxy and prove its terminal exit/socket removal. A Node child
// process handle and integer-PID `kill()` are not accepted as cleanup proof.
// This method deliberately only returns argv; no process is started here.
export async function prepareAgyNativeProxyLaunch({ ownerAction, bridgeRoot,
  authorizationBinding, observedAuthorities, proveHostPidfdLineage,
  pidfdReaperReceipt, packagedBinaryReceipt, expectedAgentExecutable, bridgeParent } = {}) {
  const gates = evaluateAgyNativeProxyLaunchGates({ ownerAction,
    proveHostPidfdLineage, pidfdReaperReceipt, packagedBinaryReceipt });
  if (!gates.readyToPrepare) unavailable(gates.missingBoundaries[0]);
  const reaper = requireReaperReceipt(pidfdReaperReceipt);
  const binary = requireBinaryReceipt(packagedBinaryReceipt);
  // The caller must bind this path to the system server verified for the
  // launch. This source-only seam is not selectable in production.
  const host = requireHostReceipt(await proveHostPidfdLineage(), expectedAgentExecutable);
  // Bridge roots moved out of the credential tree so their sockets fit the
  // Unix path cap; the parent is explicit here as everywhere else.
  await verifyAgyConnectBridgeRoot(bridgeRoot, bridgeParent);
  const authorities = collectAgyObservedAuthorities(
    authorizationBinding, observedAuthorities).authorities;
  return Object.freeze({ status: "SOURCE_PREPARED_NOT_LAUNCHED", selectable: false,
    binaryPath: binary.path, binarySha256: binary.sha256,
    argv: Object.freeze([path.join(bridgeRoot, "agy-connect.sock"),
      String(host.hostAgentPid), host.hostAgentStartTicks,
      host.hostAgentNetNamespace.slice(5, -1), String(host.hostBwrapPid),
      host.hostBwrapStartTicks, host.hostAgentExecutable, ...authorities]),
    // Opaque source-side authority. The eventual process owner, not this
    // preparer, must invoke it and validate a terminal EMPTY readback.
    reaper });
}
