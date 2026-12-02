import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { inspectInstalledCommand } from './harness-updates.mjs';

test('version queries report installed system commands without requiring a particular version', async () => {
  const spec = { kind: 'fixture', command: 'fixture' };
  const options = { resolve: async () => '/example/fixture', runVersion: async () => 'fixture 9.8.7' };
  assert.deepEqual(await inspectInstalledCommand(spec, options), { kind: 'fixture', command: 'fixture',
    status: 'installed', installed: '9.8.7', executable: '/example/fixture' });
  assert.equal((await inspectInstalledCommand(spec, { ...options, runVersion: async () => { throw Error('no version'); } })).status,
    'version-unreported');
  assert.equal((await inspectInstalledCommand(spec, { ...options, resolve: async () => { throw Error('missing'); } })).status,
    'missing');
});

test('a server without a version subcommand is not started during inventory', async () => {
  const row = await inspectInstalledCommand({ kind: 'agy', command: 'agy_acp_server.par', versionCommand: false },
    { resolve: async () => '/example/agy_acp_server.par', runVersion: async () => { throw Error('unexpected launch'); } });
  assert.equal(row.status, 'version-unreported');
});

test('offline CLI reports system commands and does not report private runtime closures', () => {
  const result = spawnSync(process.execPath, [path.resolve('scripts/acp/harness-updates.mjs'), '--offline', '--json'],
    { encoding: 'utf8', timeout: 30_000, env: process.env });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.offline, true);
  assert.ok(output.rows.some(row => row.kind === 'codex'));
  assert.ok(output.rows.every(row => row.latest === null && !Object.hasOwn(row, 'closure')));
});
