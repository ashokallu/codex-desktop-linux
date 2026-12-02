import { validateEnvelope } from "./protocol-v1.mjs";

// codex-acp emits an unowned private auth status push while initializing.
// It cannot be assigned to an ACP child job. No other notification is hidden.
export class CodexNotificationTransport {
  #transport;
  #authStatusUpdates = 0;

  constructor(transport) {
    if (!transport || ["send", "onMessage", "onClose", "close"].some(
      (name) => typeof transport[name] !== "function")) {
      throw new TypeError("Codex notification transport requires an ACP transport");
    }
    this.#transport = transport;
  }

  get authStatusUpdates() { return this.#authStatusUpdates; }
  send(frame) { this.#transport.send(frame); }
  onMessage(handler) {
    this.#transport.onMessage((frame) => {
      validateEnvelope(frame);
      if (frame.method === "_auth/status_update" && !Object.hasOwn(frame, "id")) {
        this.#authStatusUpdates += 1;
        return;
      }
      handler(frame);
    });
  }
  onClose(handler) { this.#transport.onClose(handler); }
  close(reason) { this.#transport.close(reason); }
}
