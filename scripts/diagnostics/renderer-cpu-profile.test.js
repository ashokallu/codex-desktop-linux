import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeProfile } from './renderer-cpu-profile.mjs';

// A profile is a list of nodes, the sampled node ids and the delta since the
// previous sample. Self time is the sum of the deltas that point at a node.
function profileFixture() {
  return {
    nodes: [
      { id: 1, callFrame: { functionName: 'renderPage', url: 'app://bundle.js', lineNumber: 10 } },
      { id: 2, callFrame: { functionName: 'updateCard', url: 'app://bundle.js', lineNumber: 20 } },
      { id: 3, callFrame: { functionName: 'reactCommit', url: 'app://vendor.js', lineNumber: 30 } },
    ],
    samples: [1, 2, 3, 2],
    timeDeltas: [1000, 2000, 3000, 4000],
  };
}

test('the profile summary reports self time per function and names the functions this project owns', () => {
  const summary = summarizeProfile(profileFixture());
  // Every delta counts, including the first one, which measures the time from
  // the start of the profile to the first sample.
  assert.equal(summary.total, 10);
  assert.equal(summary.rows[0].functionName, 'updateCard');
  assert.equal(summary.rows[0].ms, 6);
  assert.equal(summary.rows[1].functionName, 'reactCommit');
  assert.equal(summary.rows[1].ms, 3);
  assert.equal(summary.acpMs, 7, 'renderPage and updateCard belong to this project');
  assert.deepEqual(summary.acp.map((row) => row.functionName), ['updateCard', 'renderPage']);
  assert.equal(summary.byScript[0].script, 'app://bundle.js');
  assert.equal(summary.byScript[0].ms, 7);
  assert.equal(summary.byScript[1].script, 'app://vendor.js');
  assert.equal(summary.byScript[1].ms, 3);
});

test('an empty profile reports no time and names no function', () => {
  const summary = summarizeProfile({});
  assert.equal(summary.total, 0);
  assert.deepEqual(summary.rows, []);
  assert.deepEqual(summary.acp, []);
});
