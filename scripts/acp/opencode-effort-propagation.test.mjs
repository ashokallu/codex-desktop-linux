// Opt-in integration against an installed CLI, with only a synthetic provider
// inside an isolated network namespace. No provider credentials are read.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolveSystemExecutable } from '../../linux-features/acp-task-ui/host-system-runtime.mjs';

const run = promisify(execFile);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const cases = [
  { provider: 'opencode-go', model: 'opencode-go/deepseek-v4.1-flash', npm: '@ai-sdk/openai-compatible', efforts: ['low', 'max'] },
  { provider: 'openrouter', model: 'openrouter/deepseek/deepseek-v4.1-flash', npm: '@openrouter/ai-sdk-provider', efforts: ['low', 'max'] },
  { provider: 'opencode-go', model: 'opencode-go/future-reasoner-probe', npm: '@ai-sdk/openai-compatible', efforts: ['low', 'high'] },
];

test('installed OpenCode sends selected ACP efforts and keeps auxiliary requests on the selected model', { timeout: 90000 }, async t => {
  const requestedBinary = process.env.CODEX_TEST_OPENCODE_BIN;
  if (!requestedBinary) return t.skip('set CODEX_TEST_OPENCODE_BIN to test an installed OpenCode CLI');
  const binary = await realpath(requestedBinary);
  const bwrap = await resolveSystemExecutable('bwrap');
  const node = await realpath(process.execPath);
  const parentNetns = await readlink('/proc/self/ns/net');
  const root = await mkdtemp(path.join(os.tmpdir(), 'opencode-effort-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [index, row] of cases.entries()) {
    const dir = path.join(root, String(index));
    await mkdir(path.join(dir, 'cache/opencode'), { recursive: true });
    for (const name of ['home', 'data', 'state']) await mkdir(path.join(dir, name));
    const id = row.model.slice(row.provider.length + 1);
    const catalog = { [row.provider]: { id: row.provider, name: row.provider, npm: row.npm,
      api: 'https://invalid.example/v1', env: [], models: { [id]: { id, name: id,
        reasoning: true, reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
        tool_call: true, modalities: { input: ['text'], output: ['text'] },
        limit: { context: 131072, output: 16384 }, cost: { input: 0, output: 0 } } } } };
    await writeFile(path.join(dir, 'cache/opencode/models.json'), JSON.stringify(catalog));
    const args = ['--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-net',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/opt',
      ...['/usr', '/bin', '/lib', '/lib64'].flatMap(p => ['--ro-bind', p, p]),
      '--ro-bind', node, '/opt/node', '--ro-bind', binary, '/opt/opencode',
      '--ro-bind', repo, '/repo', '--bind', dir, '/test',
      '--setenv', 'HOME', '/test/home', '--setenv', 'PATH', '/usr/bin:/bin',
      '--setenv', 'PROBE_PARENT_NETNS', parentNetns, '--setenv', 'PROBE_PROVIDER', row.provider,
      '--setenv', 'PROBE_MODEL', row.model, '--setenv', 'PROBE_EFFORTS', row.efforts.join(','),
      '--chdir', '/test', '--', '/opt/node', '/repo/scripts/acp/test-fixtures/opencode-effort-probe.mjs'];
    const { stdout } = await run(bwrap, args, { timeout: 30000, maxBuffer: 65536,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
    const report = JSON.parse(stdout.trim());
    assert.equal(report.providerId, row.provider);
    assert.equal(report.model, row.model);
    assert.deepEqual(report.evidence.map(entry => entry.selected), row.efforts);
  }
});
