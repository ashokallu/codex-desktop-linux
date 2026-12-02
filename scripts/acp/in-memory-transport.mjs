class InMemoryTransport {
  #closed = false;
  #closeHandler = null;
  #messageHandler = null;
  #peer = null;

  attach(peer) {
    if (this.#peer) throw new Error("transport already attached");
    this.#peer = peer;
  }

  onMessage(handler) {
    if (typeof handler !== "function") throw new TypeError("message handler must be a function");
    this.#messageHandler = handler;
  }

  onClose(handler) {
    if (typeof handler !== "function") throw new TypeError("close handler must be a function");
    this.#closeHandler = handler;
  }

  send(frame) {
    if (this.#closed) throw new Error("transport is closed");
    const peer = this.#peer;
    if (!peer || peer.#closed) throw new Error("transport peer is closed");
    const copy = structuredClone(frame);
    queueMicrotask(() => peer.#messageHandler?.(copy));
  }

  close(reason = "closed") {
    if (this.#closed) return;
    this.#closed = true;
    const peer = this.#peer;
    if (peer && !peer.#closed) {
      peer.#closed = true;
      queueMicrotask(() => peer.#closeHandler?.({ reason }));
    }
  }

  get closed() {
    return this.#closed;
  }
}

export function createInMemoryTransportPair() {
  const client = new InMemoryTransport();
  const agent = new InMemoryTransport();
  client.attach(agent);
  agent.attach(client);
  return { client, agent };
}
