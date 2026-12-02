import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitForOpenCodeSessionConfig } from './opencode-adapter.mjs';

const job = { jobId: 'connection:job-1', sessionId: 'session-1', phase: 'BOUND', configSelections: [] };
const exact = { ...job, configSelections: [
  { id: 'mode', type: 'select', options: [{ value: 'readonly-contributor' }] },
  { id: 'model', type: 'select', options: [{ value: 'xai/grok-4.7' }] },
] };
const selection = { mode: 'readonly-contributor', model: 'xai/grok-4.7' };

test('OpenCode waits for the original job advertisement without a new session or request', async () => {
  let reads = 0;
  const core = { observe(id) { assert.equal(id, job.jobId); return ++reads < 3 ? job : exact; } };
  assert.equal(await waitForOpenCodeSessionConfig(core, job, selection), exact);
  assert.equal(reads, 3);
});

test('OpenCode configuration wait rejects a replaced session or terminal job immediately', async () => {
  for (const changed of [{ ...exact, sessionId: 'other' }, { ...exact, jobId: 'other' }, { ...exact, phase: 'TERMINAL' }])
    await assert.rejects(waitForOpenCodeSessionConfig({ observe: () => changed }, job, selection), /SESSION_CHANGED/);
});

test('OpenCode configuration absence and duplicate selectors expire without selecting a fallback', async () => {
  for (const current of [job, { ...exact, configSelections: [...exact.configSelections, exact.configSelections[0]] }])
    await assert.rejects(waitForOpenCodeSessionConfig({ observe: () => current }, job, { ...selection, timeoutMs: 10 }), /WAIT_EXPIRED/);
});

test('OpenCode configuration wait refuses an unbounded timeout and unrestricted mode', async () => {
  for (const options of [{ ...selection, timeoutMs: 10_001 }, { ...selection, mode: 'build' }])
    await assert.rejects(waitForOpenCodeSessionConfig({ observe: () => exact }, job, options), /WAIT_INVALID/);
});

test('OpenCode configuration wait admits build mode only for a trusted-host launch', async () => {
  const host = { ...exact, configSelections: [
    { id: 'mode', type: 'select', options: [{ value: 'build' }] }, exact.configSelections[1],
  ] };
  assert.equal(await waitForOpenCodeSessionConfig({ observe: () => host }, job,
    { ...selection, mode: 'build', trustedHost: true }), host);
});
