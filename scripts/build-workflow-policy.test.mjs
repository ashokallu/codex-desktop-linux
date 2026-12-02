import test from 'node:test';
import assert from 'node:assert/strict';
import { decideCustomBuild, scriptedBuildGateCurrent, scriptedBuildFixtureInput } from './workflow-policy.mjs';

const base = { ...scriptedBuildFixtureInput, contract: 'build-preflight', triggered: true, authorized: true,
  mode: 'strict-final', statePacketCurrent: true, strictBaselineCurrent: true, helperReady: true, guardReady: true };
test('unrecorded, stale and boolean-only pre-build checks are held by workflow routing', () => {
  for (const change of [{ scriptedGate: undefined }, { scriptedGate: true }, { sourceCommit: 'c'.repeat(40) },
    { planSha256: 'd'.repeat(64) }, { scriptedGate: { ...base.scriptedGate, fullChainPassed: false } }]) {
    assert.equal(decideCustomBuild({ ...base, ...change }).exitProof, 'scripted-build-gate-gap');
  }
  assert.equal(scriptedBuildGateCurrent(base), true);
});
const acp = { ...base, scriptedGate: { ...base.scriptedGate, acpEnabled: true } };
test('ACP builds retain source and package checks without per-model admission records', () => {
  assert.equal(scriptedBuildGateCurrent(acp), true);
  assert.equal(scriptedBuildGateCurrent({ ...acp, scriptedGate: { ...acp.scriptedGate, signedInputVerified: false } }), false);
});
test('packaging still requires the scripted preflight and an explicit feature state', () => {
  const input = { contract: 'build-package', triggered: true, authorized: true, mode: 'strict-final',
    preflightComplete: true, packageInputsCurrent: true, guardReady: true, artifactKind: 'installable-package', sourceCleanCommitted: true };
  assert.equal(decideCustomBuild(input).exitProof, 'scripted-build-gate-gap');
  assert.equal(scriptedBuildGateCurrent({ ...base, scriptedGate: { ...base.scriptedGate, acpEnabled: undefined } }), false);
});
