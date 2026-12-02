#!/usr/bin/env node

import { AcpControlCore } from "./core.mjs";
import { createInMemoryTransportPair } from "./in-memory-transport.mjs";
import { AGENT_METHODS, CLIENT_METHODS, rpcNotification, rpcResult } from "./protocol-v1.mjs";

const clock = {
  schedule(callback, delayMs) {
    return setTimeout(callback, delayMs);
  },
  cancel(token) {
    clearTimeout(token);
  },
};

const { client, agent } = createInMemoryTransportPair();
let sessionCounter = 0;
const sessions = new Set();

agent.onMessage((frame) => {
  if (frame.method === AGENT_METHODS.initialize) {
    agent.send(
      rpcResult(frame.id, {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: "codex-desktop-alpha-agent", version: "0.1.0" },
      }),
    );
    return;
  }
  if (frame.method === AGENT_METHODS.session_new) {
    const sessionId = `alpha-session-${++sessionCounter}`;
    sessions.add(sessionId);
    agent.send(rpcResult(frame.id, { sessionId }));
    return;
  }
  if (frame.method === AGENT_METHODS.session_prompt) {
    if (!sessions.has(frame.params.sessionId)) throw new Error("unknown demo session");
    agent.send(
      rpcNotification(CLIENT_METHODS.session_update, {
        sessionId: frame.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "alpha online" } },
      }),
    );
    agent.send(rpcResult(frame.id, { stopReason: "end_turn" }));
    return;
  }
  if (frame.method === AGENT_METHODS.session_close) {
    sessions.delete(frame.params.sessionId);
    agent.send(rpcResult(frame.id, {}));
    return;
  }
  throw new Error(`demo agent does not implement ${String(frame.method)}`);
});

const core = new AcpControlCore({
  transport: client,
  clock,
  connectionId: "alpha-connection",
  coreInstanceId: "alpha-connection:core-1",
  hostCapabilities: [
    "session.new",
    "session.prompt",
    "session.cancel",
    "session.update",
    "session.resume",
    "session.close",
  ],
});

const initialized = await core.initialize();
const job = await core.createSession({ cwd: process.cwd(), clientJobRef: "rapid-alpha" });
const terminal = await core.prompt(job.jobId, "Bring the provider-neutral ACP control core online.");
const released = await core.release(job.jobId);
core.shutdown();

process.stdout.write(`${JSON.stringify({ initialized, jobId: job.jobId, terminal, released: released.released }, null, 2)}\n`);
