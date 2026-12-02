import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const script = path.resolve('scripts/acp/stage-adapters.mjs');

test('dry run plans only Desktop project tools without installing agent runtimes', t => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'acp-tool-stage-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [script, '--only', 'tools', '--dry-run', '--json'],
    { encoding: 'utf8', env: { ...process.env, HOME: home } });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.dryRun, true);
  assert.deepEqual(output.results.map(entry => entry.name), ['tools']);
  assert.equal(output.results[0].performed, false);
  assert.deepEqual(readdirSync(home), []);
});

test('old private-agent staging requests are refused without writes', t => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'acp-tool-stage-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const agent of ['claude', 'codex', 'pi', 'opencode', 'agy', 'muse']) {
    const result = spawnSync(process.execPath, [script, '--only', agent],
      { encoding: 'utf8', env: { ...process.env, HOME: home } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /system installations/);
  }
  assert.deepEqual(readdirSync(home), []);
});
