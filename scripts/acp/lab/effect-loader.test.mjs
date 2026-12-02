import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from './effect-loader.mjs';

test('Phase A policy imports cannot acquire a real filesystem capability', async () => {
  const parentURL = new URL('../muse-approval-policy.mjs', import.meta.url).href;
  const result = await resolve('node:fs/promises', { parentURL }, () => { throw Error('real filesystem resolver reached'); });
  assert.equal(result.shortCircuit, true);
  const denied = await import(result.url);
  for (const operation of [denied.lstat, denied.realpath])
    await assert.rejects(operation('/must-not-be-read'), { code: 'PHASE_A_EFFECT_BOUNDARY' });
  await assert.rejects(resolve('node:fs/promises', { parentURL: new URL('../core.mjs', import.meta.url).href },
    () => { throw Error('real filesystem resolver reached'); }), { code: 'PHASE_A_EFFECT_BOUNDARY' });
});
