import { AGENT_METHODS, rpcNotification, rpcResult } from "../protocol-v1.mjs";

export class ScriptedAgent {
  #capabilities;
  #handlers;
  #nextSession = 1;
  #sessions = new Set();
  #transport;

  constructor(transport, options = {}) {
    this.#transport = transport;
    this.#capabilities = options.capabilities ?? { resume: {}, close: {} };
    this.#handlers = options.handlers ?? {};
    this.received = [];
    this.responses = [];
    this.errors = [];
    transport.onMessage((frame) => this.#dispatch(frame));
  }

  sendResult(id, result) {
    this.#transport.send(rpcResult(id, result));
  }

  sendNotification(method, params) {
    this.#transport.send(rpcNotification(method, params));
  }

  sendRaw(frame) {
    this.#transport.send(frame);
  }

  close(reason = "scripted loss") {
    this.#transport.close(reason);
  }

  assertHealthy() {
    if (this.errors.length > 0) throw this.errors[0];
  }

  #dispatch(frame) {
    this.received.push(structuredClone(frame));
    if (typeof frame?.method !== "string") {
      this.responses.push(structuredClone(frame));
      return;
    }
    try {
      const override = this.#handlers[frame.method];
      if (override) {
        override(frame, this);
        return;
      }
      this.#default(frame);
    } catch (error) {
      this.errors.push(error);
      this.close("scripted agent error");
    }
  }

  #default(frame) {
    if (frame.method === AGENT_METHODS.initialize) {
      this.sendResult(frame.id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: this.#capabilities },
        agentInfo: { name: "provider-free-scripted-agent", version: "phase-a" },
      });
      return;
    }
    if (frame.method === AGENT_METHODS.session_new) {
      const sessionId = `session-${this.#nextSession++}`;
      this.#sessions.add(sessionId);
      this.sendResult(frame.id, { sessionId });
      return;
    }
    if (frame.method === AGENT_METHODS.session_resume) {
      this.#sessions.add(frame.params.sessionId);
      this.sendResult(frame.id, {});
      return;
    }
    if (frame.method === AGENT_METHODS.session_load) {
      this.#sessions.add(frame.params.sessionId);
      this.sendResult(frame.id, {});
      return;
    }
    if (frame.method === AGENT_METHODS.session_prompt) {
      if (!this.#sessions.has(frame.params.sessionId)) throw new Error("prompt referenced unknown scripted session");
      this.sendResult(frame.id, { stopReason: "end_turn" });
      return;
    }
    if (frame.method === AGENT_METHODS.session_close) {
      this.#sessions.delete(frame.params.sessionId);
      this.sendResult(frame.id, {});
      return;
    }
    if (frame.method === AGENT_METHODS.session_cancel) return;
    throw new Error(`scripted agent does not implement ${frame.method}`);
  }
}
