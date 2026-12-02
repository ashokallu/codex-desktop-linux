import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAcpMemoryAccess, isCurrentMemoryGrant, loadStagedMemoryReader, withAcpMemoryAccess } from './host-memory-access.mjs';

const config = { kind: 'agent', modelId: 'model', effortId: 'high', targetMode: 'read-only' };
function selection() {
  return { enabled: true, pending: false, policyCurrent: true, projectRoot: '/project', config,
    grant: { revoked: false, projectRoot: '/project', agentKinds: new Set(['agent']),
      agentConfigs: new Map([[JSON.stringify(['agent', 'model', 'high']), config]]) } };
}

test('memory access requires the exact currently selected tuple and project', () => {
  const current = selection();
  assert.equal(isCurrentMemoryGrant(current), true);
  // A project-free agent has no project root on either side of the comparison.
  const free = { ...current, projectRoot: null, grant: { ...current.grant, projectRoot: null } };
  assert.equal(isCurrentMemoryGrant(free), true);
  for (const changed of [
    { enabled: false }, { pending: true }, { policyCurrent: false }, { projectRoot: '/other' },
    { config: { ...config, effortId: 'low' } }, { grant: { ...current.grant, revoked: true } },
    { grant: { ...current.grant, agentConfigs: new Map() } },
    { grant: { ...current.grant, agentKinds: new Set() } },
  ]) assert.equal(isCurrentMemoryGrant({ ...current, ...changed }), false);
  assert.equal(isCurrentMemoryGrant({ ...current, grant: free.grant }), false);
  assert.equal(isCurrentMemoryGrant({ ...free, grant: current.grant }), false);
});

test('memory results are withheld if the grant or tool lease retires during a read', async () => {
  let granted = true, lease = true, release;
  const reader = { tools: [], async call(_name, _args, check) {
    check(); await new Promise(resolve => { release = resolve; }); check(); return { content: 'private' };
  } };
  const access = createAcpMemoryAccess({ reader, isGranted: () => granted });
  const call = access.call('memory_read', {}, () => lease);
  granted = false; release();
  await assert.rejects(call, /ACP_MEMORY_GRANT_UNAVAILABLE/);
  granted = true;
  const second = access.call('memory_read', {}, () => lease);
  lease = false; release();
  await assert.rejects(second, /ACP_MEMORY_LEASE_RETIRED/);
});

test('the broker sees the captured capability only within its launch context', async () => {
  const capability = { marker: true }, context = process[Symbol.for('codex-desktop.acp.memory-access.v1')];
  assert.equal(context.getStore(), undefined);
  await withAcpMemoryAccess(capability, async () => {
    await Promise.resolve();
    assert.equal(context.getStore(), capability);
    await withAcpMemoryAccess(null, async () => assert.equal(context.getStore(), null));
    assert.equal(context.getStore(), capability);
  });
  assert.equal(context.getStore(), undefined);
});

test('ACP loads memory only from the staged feature and the selected profile', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-memory-stage-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const features = path.join(root, '.codex-linux', 'features');
  const acp = path.join(features, 'acp-task-ui'), memory = path.join(features, 'memory-access');
  await fs.mkdir(acp, { recursive: true });
  assert.equal(await loadStagedMemoryReader({ featureDir: acp }), null);
  assert.equal(await loadStagedMemoryReader({ featureDir: path.join(root, 'source') }), null);
  await fs.mkdir(memory);
  const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../memory-access');
  for (const file of ['memory-reader.js', 'contracts.js']) await fs.copyFile(path.join(source, file), path.join(memory, file));
  const codexRoot = path.join(root, 'profile');
  await fs.mkdir(path.join(codexRoot, 'memories'), { recursive: true });
  await fs.writeFile(path.join(codexRoot, 'memories', 'MEMORY.md'), 'staged memory fixture\n');
  const reader = await loadStagedMemoryReader({ featureDir: acp, env: { CODEX_HOME: codexRoot } });
  const result = await reader.call('desktop_memory_read', { file: 'MEMORY.md' }, () => true);
  assert.equal(result.content, 'staged memory fixture\n');
});

test('every route shares one bounded argument contract', () => {
  const access = createAcpMemoryAccess({ reader: { tools: [], call: async () => ({}) }, isGranted: () => true });
  assert.equal(access.validateArgs('memory_search', { query: 'topic', limit: 8 }), true);
  assert.equal(access.validateArgs('memory_search', { query: 'topic', limit: 9 }), false);
  assert.equal(access.validateArgs('memory_search', { query: '   ' }), false);
  assert.equal(access.validateArgs('memory_search', { query: 'topic', extra: true }), false);
  assert.equal(access.validateArgs('memory_read', { file: 'MEMORY.md', start_line: 1, max_lines: 20 }), true);
  assert.equal(access.validateArgs('memory_read', { file: 'MEMORY.md', max_lines: 101 }), false);
  assert.equal(access.validateArgs('memory_read', { file: 'MEMORY.md', char_offset: 1048577 }), false);
  assert.equal(access.validateArgs('shell', { command: 'id' }), false);
});
