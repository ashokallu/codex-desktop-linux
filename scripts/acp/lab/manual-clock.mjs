export class ManualClock {
  #nextToken = 1;
  #now = 0;
  #scheduled = new Map();

  schedule(callback, delayMs) {
    if (typeof callback !== "function" || !Number.isFinite(delayMs) || delayMs < 0) {
      throw new TypeError("manual clock requires a callback and non-negative delay");
    }
    const token = this.#nextToken++;
    this.#scheduled.set(token, { callback, due: this.#now + delayMs });
    return token;
  }

  cancel(token) {
    this.#scheduled.delete(token);
  }

  advance(delayMs) {
    if (!Number.isFinite(delayMs) || delayMs < 0) throw new TypeError("advance delay must be non-negative");
    const end = this.#now + delayMs;
    while (true) {
      const next = [...this.#scheduled.entries()]
        .filter(([, entry]) => entry.due <= end)
        .sort(([leftToken, left], [rightToken, right]) => left.due - right.due || leftToken - rightToken)[0];
      if (!next) break;
      const [token, entry] = next;
      this.#scheduled.delete(token);
      this.#now = entry.due;
      entry.callback();
    }
    this.#now = end;
  }

  get pendingCount() {
    return this.#scheduled.size;
  }
}
