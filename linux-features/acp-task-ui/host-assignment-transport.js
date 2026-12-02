// Production transport for the ACP task-assignment channel.
//
// The progress-only handlers (host-assignment-mcp.mjs over the
// host-assignment-lane.mjs scope) are fully implemented. The production
// transport is the composition of:
// - host-assignment-peer.mjs (kernel verifier wrapper: `SO_PEERCRED`
//   + pidfd lineage to the trusted sandbox ancestor, rechecked on
//   every lease use), and
// - host-assignment-launch.mjs (Unix-socket MCP server bound to one
//   exact job, witness-ledger retire on `close()`).
//
// `createAssignmentTransport()` with no verifier stays unavailable and
// is never a qualified path. `createAssignmentTransport({ verifierPath,
// ... })` returns the real server once Main supplies the packaged
// verifier binary and the per-job trusted expectations; see
// `host-assignment-peer.test.mjs` for the always-run qualification
// (compiled test driver, real AF_UNIX sockets, real child peer). The
// offline Qwen fixtures prove the same composition through a full
// sandbox + fake model and remain separate probes, not production
// proof.
//
// Remaining packaging step for Main: compile
// `agy-peercred/verify.c` (the host pins the selected Bubblewrap executable) into
// the staged feature directory via `agy-peercred/build-verifier.mjs`,
// and supply per-job expectations from the trusted launcher. The
// verifier pins the socket name `*/agy-connect.sock`; the descriptor
// handoff uses `socket._handle.fd` (no stable public Node API exists).
// A TCP-to-Unix forwarder changes `SO_PEERCRED` to the forwarder's PID
// and cannot satisfy the gate.
//
// This module never accepts a model-supplied ID as authority, and the
// server exposes no shell, filesystem-write, sibling-task, or
// parent-mutation tools.
import { startAssignmentMcpServer } from './host-assignment-launch.mjs';
import { createPeerAuthenticator } from './host-assignment-peer.mjs';

const MISSING = Object.freeze([
  "packaged verifier binary (Main builds agy-peercred/verify.c into the staged dir)",
  "per-job trusted expectations (peer PID/start-ticks/net-namespace/executables from the launcher)",
]);

export const ASSIGNMENT_TRANSPORT_STATUS = Object.freeze({
  // True only when Main can supply a verifier + trusted expectations;
  // the server itself (startAssignmentMcpServer) is implemented and
  // qualified. The flag reports the packaging step, not the logic.
  available: false,
  reason: "production_peer_witness_packaging_pending",
  missing: MISSING,
});

export function createAssignmentTransport({ verifierPath, getCandidate, handlers, retireJob, socketPath } = {}) {
  if (typeof verifierPath !== 'string' || !verifierPath.startsWith('/'))
    return Promise.reject(Object.assign(
      new Error("assignment transport unavailable: production peer witness not qualified"),
      { code: "assignment_transport_unavailable", missing: [...MISSING] },
    ));
  if (!handlers || typeof getCandidate !== 'function' || typeof socketPath !== 'string')
    return Promise.reject(Object.assign(
      new Error("assignment transport unavailable: job binding incomplete"),
      { code: "assignment_transport_unavailable", missing: [...MISSING] },
    ));
  const authenticatePeer = createPeerAuthenticator({ verifierPath, getCandidate });
  return startAssignmentMcpServer({ socketPath, handlers, authenticatePeer, retireJob });
}
