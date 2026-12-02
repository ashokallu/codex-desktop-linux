import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  MAX_TRUSTED_HOST_CONFIG_BYTES,
  TRUSTED_HOST_CONFIG_FILE,
  TRUSTED_HOST_CONFIG_SCHEMA_VERSION,
  createConfiguredTrustedHostRoutes,
  createTrustedHostRouteSet,
  parseTrustedHostConfig,
  readTrustedHostConfig,
  trustedHostConfigPath,
} from './host-trusted-host-config.mjs';
import {
  createCodexTrustedHostRuntimeDescriptor,
  isCodexTrustedHostRuntimeDescriptor,
} from './host-codex-runtime.mjs';
import { hostRetainedRuntimeDigest, mintTrustedHostRuntimeDescriptor } from './host-trusted-host-launch.mjs';
import { createTrustedHostSelection } from './host-trusted-host-access.mjs';

const HASH = 'a'.repeat(64);
const TREE = '644c502d8cad574ba47bcc9952e1a9997754284281be41c8b18993574d9e1a5f';
const NODE_SHA256 = '61ab14cd750fc24d5db53490ec5fc40f756e4b6e136b78cf7004265471d9bd1d';

function document(overrides = {}) {
  return {
    schemaVersion: TRUSTED_HOST_CONFIG_SCHEMA_VERSION,
    routeId: 'codex-acp-trusted-host',
    agentKind: 'codex-acp',
    ...overrides,
  };
}

async function configFixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-config-'));
  const configRoot = path.join(home, 'config');
  const acp = path.join(configRoot, 'codex-desktop', 'acp');
  await mkdir(acp, { recursive: true, mode: 0o700 });
  await chmod(acp, 0o700);
  t.after(() => rm(home, { recursive: true, force: true }));
  return { home, env: { XDG_CONFIG_HOME: configRoot }, acp,
    file: path.join(acp, TRUSTED_HOST_CONFIG_FILE) };
}

function descriptor(home) {
  const appRoot = path.join(home, 'app');
  return createCodexTrustedHostRuntimeDescriptor({
    proof: { prerequisitesVerified: true, sourceDigest: HASH, systemIdentityDigest: TREE,
      runtimeRevision: HASH,
      adapterVersion: '2.5.0', cliVersion: '0.166.0',
      nodeVersion: '24.22.1', nodeSha256: NODE_SHA256 },
    files: {
      root: path.join(home, 'runtime'),
      node: path.join(appRoot, 'resources', 'cua_node', 'bin', 'node'),
      adapter: path.join(home, 'runtime', 'adapter.mjs'),
      codex: path.join(home, 'runtime', 'codex'),
      adapterSha256: HASH,
      cliSha256: TREE,
    },
    home,
    systemEnv: { PATH: '/usr/bin:/bin' },
  });
}

test('one explicit owner route is registered as launch-ready', async t => {
  const manifest = JSON.parse(await readFile(new URL('./feature.json', import.meta.url), 'utf8'));
  assert.ok(manifest.resources.some((row) => row.source === 'host-trusted-host-config.mjs' &&
    row.target === '.codex-linux/features/acp-task-ui/host-trusted-host-config.mjs'));
  const f = await configFixture(t);
  assert.deepEqual(await readTrustedHostConfig({ env: f.env, home: f.home }), {
    ok: true, status: 'missing', present: false, path: f.file,
    revision: null, document: null, error: null,
  });

  const text = JSON.stringify(document());
  await writeFile(f.file, text, { mode: 0o600 });
  const configuration = await readTrustedHostConfig({ env: f.env, home: f.home });
  assert.equal(configuration.ok, true, configuration.error?.message);
  assert.equal(configuration.status, 'valid');
  assert.equal(configuration.revision,
    createHash('sha256').update(await readFile(f.file)).digest('hex'));

  const runtime = descriptor(f.home);
  assert.equal(isCodexTrustedHostRuntimeDescriptor(runtime), true);
  assert.equal(isCodexTrustedHostRuntimeDescriptor({ ...runtime }), false);
  assert.equal(runtime.agentKind, 'codex-acp');
  assert.equal(runtime.adapterVersion, '2.5.0');
  assert.equal(runtime.cliVersion, '0.166.0');
  assert.equal(runtime.nodeVersion, '24.22.1');
  assert.equal(runtime.command, path.join(f.home, 'app', 'resources', 'cua_node', 'bin', 'node'));
  assert.deepEqual(runtime.args, [path.join(f.home, 'runtime', 'adapter.mjs')]);
  assert.equal(runtime.env.PATH, '/usr/bin:/bin');
  assert.equal(runtime.runtimeBindingComplete, false);
  assert.equal(runtime.env.CODEX_PATH, path.join(f.home, 'runtime', 'codex'));
  assert.equal(runtime.env.INITIAL_AGENT_MODE, 'agent-full-access');
  // The descriptor carries no qualification label; readiness is the launch state.
  assert.equal(runtime.qualificationStatus, undefined);
  assert.equal(runtime.launchState, 'ready');
  assert.match(runtime.launchReason, /ordinary desktop user/u);
  assert.match(runtime.runtimeDigest, /^[a-f0-9]{64}$/u);
  assert.equal(runtime.runtimeDigest, hostRetainedRuntimeDigest(runtime));

  const configured = createConfiguredTrustedHostRoutes({ configuration,
    runtimeDescriptor: runtime, now: () => 1_700_000_000_000 });
  assert.equal(configured.ok, true, configured.reason);
  assert.equal(configured.status, 'configured-ready');
  const route = configured.routes.get('codex-acp-trusted-host');
  assert.equal(route.launchReady, true);
  assert.equal(route.runtimeDigest, runtime.runtimeDigest);
  assert.equal(configured.routes.runtime('codex-acp-trusted-host'), runtime);
  const forged = createConfiguredTrustedHostRoutes({ configuration,
    runtimeDescriptor: { ...runtime } });
  assert.equal(forged.ok, false);
  assert.deepEqual(forged.routes.list(), []);
});

test('unsafe, malformed, and unowned-only configuration cannot register a route', async t => {
  const f = await configFixture(t);
  assert.equal(parseTrustedHostConfig(JSON.stringify(document({ agentKind: 'pi' }))).ok, false);
  assert.equal(parseTrustedHostConfig(JSON.stringify(document({ extra: true }))).ok, false);
  assert.equal(parseTrustedHostConfig('{"schemaVersion":1,"schemaVersion":1}').ok, false);
  assert.equal(parseTrustedHostConfig('x'.repeat(MAX_TRUSTED_HOST_CONFIG_BYTES + 1)).ok, false);

  await writeFile(f.file, JSON.stringify(document()), { mode: 0o644 });
  await chmod(f.file, 0o644);
  const unsafe = await readTrustedHostConfig({ env: f.env, home: f.home });
  assert.equal(unsafe.ok, false);
  assert.equal(unsafe.error.code, 'TRUSTED_HOST_CONFIG_UNSAFE_FILE');

  const missing = {
    ok: true, status: 'missing', present: false,
    document: null, revision: null, error: null,
  };
  const absent = createConfiguredTrustedHostRoutes({ configuration: missing,
    runtimeDescriptor: descriptor(f.home) });
  assert.equal(absent.ok, true);
  assert.equal(absent.status, 'builtin-ready');
  assert.equal(absent.routes.get('codex-acp-trusted-host')?.launchReady, true);

  const invalid = createConfiguredTrustedHostRoutes({ configuration: unsafe,
    runtimeDescriptor: descriptor(f.home) });
  assert.equal(invalid.ok, false);
  assert.deepEqual(invalid.routes.list(), []);
  assert.equal(createCodexTrustedHostRuntimeDescriptor({
    proof: { prerequisitesVerified: false, sourceDigest: HASH, treeDigest: TREE,
      adapterVersion: '2.5.0', cliVersion: '0.166.0' },
    files: { root: path.join(f.home, 'runtime'), node: path.join(f.home, 'node'),
      adapter: path.join(f.home, 'adapter') },
    home: f.home,
  }), null);
});

test('one registry reports every harness as ready, held, unsupported or unregistered', async t => {
  const f = await configFixture(t);
  const bin = path.join(f.home, 'bin');
  await mkdir(bin, { mode: 0o755 });
  const script = '#!/bin/sh\nexit 0\n';
  const command = path.join(bin, 'harness');
  await writeFile(command, script, { mode: 0o755 });
  await chmod(command, 0o755);
  const sha = createHash('sha256').update(script).digest('hex');
  const mint = (agentKind, executableSha256 = sha) => {
    const minted = mintTrustedHostRuntimeDescriptor({ agentKind, command, args: ['--acp'], cwd: f.home,
      env: { PATH: '/usr/bin:/bin' }, executableSha256, dependencyClosureDigest: TREE });
    assert.equal(minted.ok, true, minted.reason);
    return minted.descriptor;
  };
  const deepseek = mint('deepseek');
  const set = await createTrustedHostRouteSet({
    configuration: { ok: true, status: 'missing', present: false, document: null, revision: null, error: null },
    codexRuntimeDescriptor: descriptor(f.home),
    harnessRuntimes: [
      { descriptor: deepseek },
      { descriptor: mint('mcode', HASH) },
      { descriptor: { ...deepseek } },
      { descriptor: mint('deepseek'), routeId: 'deepseek-second' },
    ],
    unsupported: [{ agentKind: 'pi', reason: 'Pi has no host launch path' }, { agentKind: 'deepseek' }],
  });
  const state = (kind) => set.matrix.find((row) => row.kind === kind);
  assert.equal(state('codex-acp').state, 'ready');
  assert.equal(state('deepseek').state, 'ready');
  assert.equal(state('deepseek').routeId, 'deepseek-trusted-host');
  assert.equal(set.routes.runtime('deepseek-trusted-host'), deepseek);
  // The retained executable does not match its descriptor, so the route is held
  // with the reason and cannot be selected.
  assert.equal(state('mcode').state, 'held');
  assert.equal(state('mcode').selectable, false);
  assert.match(state('mcode').reason, /command-digest-mismatch/u);
  assert.equal(state('pi').state, 'unsupported');
  assert.equal(state('pi').reason, 'Pi has no host launch path');
  assert.deepEqual(set.matrix.filter((row) => row.selectable).map((row) => row.kind).sort(),
    ['codex-acp', 'deepseek']);
  // A held route cannot mint an owner selection: no sandbox, no fallback.
  const held = createTrustedHostSelection({
    currentGrant: () => null, route: set.routes.get('mcode-trusted-host'),
    agentConfig: { kind: 'mcode', modelId: 'minimax/MiniMax-M3.1-Flash', effortId: 'max' },
    osUid: process.getuid(), bootId: 'boot-1' });
  assert.equal(held.ok, false);
  assert.equal(held.reason, 'route-unavailable');
  assert.deepEqual(set.harnesses.filter((row) => row.state === 'unregistered')
    .map((row) => row.reason).sort(), [
    'descriptor-not-host-minted',
    'harness-already-has-a-route',
    'harness already has a registered route',
  ].sort());
  assert.equal(set.routes.get('deepseek-second'), null);
});
