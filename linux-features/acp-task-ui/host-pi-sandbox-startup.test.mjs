import test from 'node:test';
import assert from 'node:assert/strict';
import { waitForPiSandboxNode } from './host-pi-runtime.mjs';

test('Pi sandbox startup bounds process scans while the guest is missing', async () => {
  let time = 0;
  let scans = 0;
  const result = await waitForPiSandboxNode({
    timeoutMs: 10_000,
    now: () => time,
    sleep: async ms => { time += ms; },
    listMembers: async () => { scans++; return []; },
  });
  assert.equal(result, null);
  assert.equal(time, 10_000);
  assert.ok(scans <= 60, 'a stalled sandbox should not repeatedly scan /proc at full speed');
});

test('Pi sandbox startup detects a guest promptly after backing off', async () => {
  let time = 0;
  let scans = 0;
  const result = await waitForPiSandboxNode({
    now: () => time,
    sleep: async ms => { time += ms; },
    listMembers: async () => { scans++; return time >= 400 ? [1] : []; },
    readExe: async () => '/opt/node-bin/node',
    readNet: async () => 'isolated-network',
    readWorkspace: async () => [],
  });
  assert.ok(result);
  assert.ok(time <= 600, 'the next probe should not noticeably delay a ready sandbox');
  assert.ok(scans <= 8, 'the checks should back off while the guest starts');
});
