// One finite owner-Connect deadline shared by authentication, the host
// callback broker, the in-namespace relay, the CONNECT proxy, and the UI.
// Every stage draws its timeout from the same remaining budget, so no stage
// can outlive the owner's single 300-second window.

export const AGY_CONNECT_DEADLINE_MS = 300_000;
const MIN_STAGE_MS = 100;

function expiredError(reason) {
  const error = new Error(`AGY Connect deadline ended (${reason})`);
  error.agyConnectDeadlineReason = reason;
  return error;
}

// `reason` is one of: "elapsed", "cancelled", or an owner-supplied slug. It is
// deliberately coarse: it must never carry a URL, code, or state.
export function createAgyConnectDeadline({ totalMs = AGY_CONNECT_DEADLINE_MS,
  now = () => performance.now() } = {}) {
  if (!Number.isInteger(totalMs) || totalMs < 1_000 || totalMs > AGY_CONNECT_DEADLINE_MS) {
    throw new RangeError("AGY Connect deadline must be a finite window within 300 seconds");
  }
  if (typeof now !== "function") throw new TypeError("AGY Connect deadline needs a clock");
  const startedAt = now();
  const endsAt = startedAt + totalMs;
  let cancelReason = null;
  const waiters = new Set();

  function settledReason() {
    if (cancelReason !== null) return cancelReason;
    return now() >= endsAt ? "elapsed" : null;
  }

  function remaining() {
    if (settledReason() !== null) return 0;
    return Math.max(0, Math.floor(endsAt - now()));
  }

  // Fail closed: a stage that cannot get its minimum budget never starts.
  function budget(maxMs, minMs = MIN_STAGE_MS) {
    if (!Number.isInteger(maxMs) || maxMs < 1 || !Number.isInteger(minMs) || minMs < 1) {
      throw new RangeError("AGY Connect stage budget must be a positive integer");
    }
    const reason = settledReason();
    if (reason !== null) throw expiredError(reason);
    const available = remaining();
    if (available < minMs) throw expiredError("elapsed");
    return Math.min(maxMs, available);
  }

  function cancel(reason = "cancelled") {
    if (typeof reason !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(reason)) {
      throw new TypeError("AGY Connect cancel reason must be a short slug");
    }
    if (cancelReason === null && settledReason() === null) cancelReason = reason;
    const settled = settledReason();
    for (const waiter of waiters) waiter(settled);
    waiters.clear();
    return settled;
  }

  // Resolves with the settle reason, so a caller can race a stage against the
  // one deadline instead of installing an independent timer.
  function whenSettled() {
    const reason = settledReason();
    if (reason !== null) return Promise.resolve(reason);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiters.delete(resolve);
        resolve(settledReason() ?? "elapsed");
      }, remaining());
      timer.unref?.();
      waiters.add((settled) => { clearTimeout(timer); resolve(settled); });
    });
  }

  // Races one stage against the shared deadline, and optionally against a
  // tighter per-stage bound drawn from the same window, so one slow stage
  // cannot consume the whole owner budget. The stage promise is not abandoned
  // silently: the caller still owns its cleanup.
  async function guard(stage, maxMs = null) {
    if (!(stage instanceof Promise)) throw new TypeError("AGY Connect guard needs a promise");
    const limit = maxMs === null ? null : budget(maxMs);
    const settled = whenSettled().then((reason) => { throw expiredError(reason); });
    let timer = null;
    const bounded = limit === null ? null : new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(expiredError("stage-timeout")), limit);
      timer.unref?.();
    });
    try {
      return await Promise.race(bounded === null ? [stage, settled] : [stage, settled, bounded]);
    } finally {
      if (timer !== null) clearTimeout(timer);
      void settled.catch(() => {});
      if (bounded !== null) void bounded.catch(() => {});
    }
  }

  return Object.freeze({
    totalMs, remaining, budget, cancel, whenSettled, guard,
    get reason() { return settledReason(); },
    get expired() { return settledReason() !== null; },
    status() {
      return Object.freeze({ totalMs, remainingMs: remaining(),
        reason: settledReason(), expired: settledReason() !== null });
    },
  });
}
