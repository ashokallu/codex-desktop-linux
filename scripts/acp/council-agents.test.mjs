import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configureProjectAgents, AGENT_EXECUTABLES } from './council-agents.mjs';
import { parseAgentConfig } from '../../linux-features/acp-task-ui/host-agent-config.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'council-agents-'));
  await mkdir(path.join(root, '.codex-council'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const resolver = installed => async name => {
  if (!installed.includes(name)) throw Error('missing');
  return `/fixture/${name}`;
};

test('detects unspecified commands and preserves existing project choices', async t => {
  const root = await fixture(t), file = path.join(root, '.codex-council/agents.json');
  await writeFile(file, JSON.stringify({ schemaVersion: 1, agents: { muse: 'paused', mimo: 'enabled', 'qwen-code': 'disabled' } }));
  const result = await configureProjectAgents({ projectRoot: root, parseAgentConfig,
    resolveExecutable: resolver(['muse', 'qwen', 'cursor-agent']) });
  assert.equal(result.agents.muse, 'paused');
  assert.equal(result.agents.mimo, 'enabled');
  assert.equal(result.agents['qwen-code'], 'disabled');
  assert.equal(result.agents.cursor, 'enabled');
  assert.equal(result.agents.agy, 'disabled');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).agents, result.agents);
  assert.deepEqual(Object.keys(result.agents), Object.keys(AGENT_EXECUTABLES));
});

test('an agent requiring an ACP adapter is detected only when both commands exist', async t => {
  const root = await fixture(t);
  const result = await configureProjectAgents({ projectRoot: root, parseAgentConfig,
    resolveExecutable: resolver(['pi', 'claude', 'claude-agent-acp', 'codex', 'codex-acp']) });
  assert.equal(result.agents.pi, 'disabled');
  assert.equal(result.agents['claude-code'], 'enabled');
  assert.equal(result.agents['codex-acp'], 'enabled');
});

test('does not overwrite a config changed while discovery runs', async t => {
  const root = await fixture(t), file = path.join(root, '.codex-council/agents.json');
  const before = JSON.stringify({ schemaVersion: 1, agents: {} });
  const after = JSON.stringify({ schemaVersion: 1, agents: { pi: 'paused' } });
  await writeFile(file, before);
  let changed = false;
  await assert.rejects(configureProjectAgents({ projectRoot: root, parseAgentConfig,
    resolveExecutable: async () => { if (!changed) { changed = true; await writeFile(file, after); } throw Error('missing'); } }), /changed while detecting/);
  assert.equal(await readFile(file, 'utf8'), after);
});

test('rejects symlink targets and invalid owner configuration', async t => {
  const root = await fixture(t), file = path.join(root, '.codex-council/agents.json');
  const outside = path.join(root, 'outside'); await writeFile(outside, 'keep');
  await symlink(outside, file);
  await assert.rejects(configureProjectAgents({ projectRoot: root, parseAgentConfig, resolveExecutable: resolver([]) }));
  assert.equal(await readFile(outside, 'utf8'), 'keep');
  await rm(file); await writeFile(file, '{ malformed');
  await assert.rejects(configureProjectAgents({ projectRoot: root, parseAgentConfig, resolveExecutable: resolver([]) }), /not valid JSON/);
  assert.equal(await readFile(file, 'utf8'), '{ malformed');
});
