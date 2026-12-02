// Pi ACP 0.0.33 advertises terminal-login metadata that Desktop does not
// support. Remove only that exact known method from initialize; all other
// wire traffic stays byte-for-byte semantically unchanged. Credentials are
// projected privately before connection, never requested via terminal auth.

export class PiCompatTransport {
  #wire;
  #initializeId = null;

  constructor(wire) {
    if (typeof wire?.send !== "function" || typeof wire?.onMessage !== "function" ||
        typeof wire?.onClose !== "function" || typeof wire?.reap !== "function") {
      throw new TypeError("Pi compatibility transport requires an owned ACP wire");
    }
    this.#wire = wire;
  }

  get identity() { return this.#wire.identity; }
  get diagnostics() { return this.#wire.diagnostics; }
  get closed() { return this.#wire.closed; }
  close() { this.#wire.close(); }
  reap(options) { return this.#wire.reap(options); }
  onClose(handler) { this.#wire.onClose(handler); }
  onLocalWrite(handler) { this.#wire.onLocalWrite(handler); }

  send(frame) {
    if (frame?.method === "initialize") {
      if (this.#initializeId !== null) throw new Error("Pi ACP initialize was sent twice");
      this.#initializeId = frame.id;
    }
    this.#wire.send(frame);
  }

  onMessage(handler) {
    this.#wire.onMessage((frame) => {
      if (this.#initializeId !== null && frame?.id === this.#initializeId && frame.result) {
        const auth = frame.result.authMethods;
        if (!Array.isArray(auth) || auth.length !== 1 || auth[0]?.id !== "pi_terminal_login" ||
            auth[0]?.type !== "terminal" || auth[0]?.name !== "Launch pi in the terminal" ||
            !Array.isArray(auth[0]?.args) || auth[0].args.length !== 1 ||
            auth[0].args[0] !== "--terminal-login") {
          throw new Error("Pi ACP terminal authentication advertisement changed");
        }
        this.#initializeId = null;
        handler({ ...frame, result: { ...frame.result, authMethods: [] } });
        return;
      }
      handler(frame);
    });
  }
}
