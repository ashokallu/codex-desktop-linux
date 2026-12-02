import test from 'node:test';
import assert from 'node:assert/strict';
import { inventoryPassed, recheckTimedOutReadiness } from './installed-inventory-probe.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const expected = [
  { kind: 'codex-acp', modelId: 'gpt-6-luna', effortId: 'max' },
  { kind: 'claude-code', modelId: 'opus', effortId: 'high' },
];

test('timeout recovery cannot substitute another kind or an unverified or failed result', async () => {
  const original = { kind: 'deepseek', eligible: false, status: 'readiness-check-timed-out', reason: 'timeout' };
  for (const response of [
    { ok: false, json: { refreshed: true, agent: { kind: 'deepseek', eligible: true, status: 'ready' } } },
    { ok: true, json: { refreshed: false, agent: { kind: 'deepseek', eligible: true, status: 'ready' } } },
    { ok: true, json: { refreshed: true, agent: { kind: 'pi', eligible: true, status: 'ready' } } },
    { ok: true, json: { refreshed: true, agent: { kind: 'deepseek', eligible: false, status: 'ready' } } },
    { ok: true, json: { refreshed: true, agent: { kind: 'deepseek', eligible: true, status: 'not-ready' } } },
  ]) {
    const result = await recheckTimedOutReadiness({ route: async () => response }, [original], ['deepseek']);
    assert.equal(result.agents[0], original);
    assert.notEqual(result.rechecks[0].outcome, 'recovered');
  }
  const rejected = await recheckTimedOutReadiness({ route: async () => { throw Error('failed'); } }, [original], ['deepseek']);
  assert.equal(rejected.agents[0], original); assert.equal(rejected.rechecks[0].outcome, 'refresh-failed');
});

test('a hanging recheck is bounded and a late reply cannot change the returned inventory', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const original = { kind: 'deepseek', eligible: false, status: 'readiness-check-timed-out' };
  const result = await recheckTimedOutReadiness({ route: () => pending }, [original], ['deepseek'], { timeoutMs: 10 });
  assert.equal(result.rechecks[0].outcome, 'refresh-timed-out');
  assert.equal(result.agents[0], original);
  finish({ ok: true, json: { refreshed: true, agent: { kind: 'deepseek', eligible: true, status: 'ready' } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result.agents[0], original);
});
