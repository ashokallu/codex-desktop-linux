// Separate, lazily refilled budgets for provider connections and rejection work.
// No timer, queue, retry, or per-authority limiter allocation is required.
export function createConnectBudget({ connectBurst = 128, rejectBurst = 128,
  refillMs = 60_000, now = () => performance.now(), maxEvents } = {}) {
  if (maxEvents !== undefined) throw new TypeError("Replace lifetime maxEvents with explicit connectBurst/rejectBurst/refillMs");
  if (![connectBurst, rejectBurst].every((n) => Number.isInteger(n) && n >= 1 && n <= 4096) ||
      !Number.isInteger(refillMs) || refillMs < 1000 || refillMs > 3_600_000 || typeof now !== "function")
    throw new TypeError("Invalid CONNECT rate policy");
  const bucket = (capacity) => {
    let tokens = capacity, last = now();
    if (!Number.isFinite(last)) throw new TypeError("Invalid CONNECT clock");
    return () => {
      const time = now();
      if (!Number.isFinite(time)) return false;
      tokens = Math.min(capacity, tokens + Math.max(0, time - last) * capacity / refillMs);
      last = Math.max(last, time);
      if (tokens < 1) return false;
      tokens -= 1;
      return true;
    };
  };
  return Object.freeze({ connect: bucket(connectBurst), reject: bucket(rejectBurst) });
}

export function incrementCounter(value) { return Math.min(Number.MAX_SAFE_INTEGER, value + 1); }

export function incrementBoundedKey(counts, key, limit = 32) {
  const truncated = !Object.hasOwn(counts, key) && Object.keys(counts).filter((name) => name !== "other").length >= limit;
  const target = truncated ? "other" : key;
  counts[target] = incrementCounter(counts[target] ?? 0);
  return truncated;
}
