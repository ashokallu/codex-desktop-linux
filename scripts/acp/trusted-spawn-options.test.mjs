import test from 'node:test';
import assert from 'node:assert/strict';
import { assertModeledTrustedHostSpawnOptions } from './stdio-transport.mjs';

test('trusted spawn proof refuses unmodelled spawn options', () => {
  const options = { cwd: '/', detached: true, env: {}, stdio: ['pipe', 'pipe', 'pipe'] };
  assert.doesNotThrow(() => assertModeledTrustedHostSpawnOptions(options));
  assert.throws(() => assertModeledTrustedHostSpawnOptions({ ...options, shell: true }),
    /ACP_REUSED_TRUSTED_HOST_SPAWN_OPTIONS_UNMODELED/);
});

// The allowlist is exact: a missing modelled key or a non-object is refused as
// well as an added one.
test('trusted spawn proof refuses a spawn configuration missing a modelled option', () => {
  const options = { cwd: '/', detached: true, env: {}, stdio: ['pipe', 'pipe', 'pipe'] };
  const missingEnv = { cwd: options.cwd, detached: options.detached, stdio: options.stdio };
  assert.throws(() => assertModeledTrustedHostSpawnOptions(missingEnv), /ACP_REUSED_TRUSTED_HOST_SPAWN_OPTIONS_UNMODELED/);
  assert.throws(() => assertModeledTrustedHostSpawnOptions(null), /ACP_REUSED_TRUSTED_HOST_SPAWN_OPTIONS_UNMODELED/);
});
