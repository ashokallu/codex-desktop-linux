import assert from "node:assert/strict";
import test from "node:test";
import { createConnectBudget, incrementCounter, incrementBoundedKey } from "./connect-budget.mjs";

test("independent capacity refills past old lifetime ceilings without timers", () => {
  for (const burst of [96, 128]) {
    let now = 0;
    const budget = createConnectBudget({ connectBurst: burst, rejectBurst: 1, now: () => now });
    assert.equal(budget.reject(), true);
    for (let round = 0; round < 4; round++) {
      for (let i = 0; i < burst; i++) assert.equal(budget.connect(), true);
      assert.equal(budget.connect(), false);
      now += 60_000;
    }
    assert.equal(budget.reject(), true);
  }
});
test("clock regressions and invalid clocks cannot add tokens", () => {
  let now = 0;
  const b = createConnectBudget({ connectBurst: 1, now: () => now });
  assert.equal(b.connect(), true);
  now = -1000; assert.equal(b.connect(), false);
  now = NaN; assert.equal(b.connect(), false);
  now = 60_000; assert.equal(b.connect(), true);
});
test("malformed policies reject; diagnostics and counters stay bounded", () => {
  for (const options of [{ maxEvents: 128 }, { connectBurst: 0 }, { rejectBurst: Infinity },
    { refillMs: 0 }, { now: () => NaN }]) assert.throws(() => createConnectBudget(options));
  assert.equal(incrementCounter(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  const counts = Object.create(null);
  for (let i = 0; i < 1000; i++) incrementBoundedKey(counts, `host-${i}`);
  assert.equal(Object.keys(counts).length, 33);
  assert.equal(counts.other, 968);
});
