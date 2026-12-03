// Provider-free proof of the Qwen trusted-host credential boundary plus the
// durable per-child session home (confined retention split). Stand-in
// CLIs read the same scratch configuration the real pinned CLI would, in pinned,
// project-wins and broken variants, and every endpoint is a loopback canary.
// Only the Qwen Max model id is used; no provider or real key exists. The
// private-namespace sandbox itself needs Bubblewrap user namespaces, so these
// tests cover its argument contract and its fail-closed handling, and run the
// harness logic in-process; the real retained-CLI run is a Main-run canary.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  acceptQwenReadyProof, buildQwenProbeSpec, createQwenRuntime, createQwenTrustedHostDescriptor, createTrustedHostIsolationGate, evaluateQwenProbeReport,
  probeQwenProjectConfigIsolation, qwenInstallPaths, qwenIsolationProbeSandboxArgs, qwenProbeHarness, qwenRuntimeFailureReason, resolveQwenSystemInstall,
  qwenSandboxArgs, qwenSessionHomePath, qwenSessionHomesRoot, qwenTrustedHostEnv, qwenTrustedHostArgs,
  qwenTrustedHostProfile, qwenTrustedHostProfileSha256, revalidateQwenCliSnapshot,
  prepareQwenSessionHome, prepareQwenSessionHomeAt, qwenRunSocketWorkspace, removeQwenRunRoot, qwenTreeDigestQueuedRetryCount, qwenTreeDigestWorkerCount, setQwenTreeDigestWorkerFactoryForTests, systemTreeDigestOffThread, writeQwenGuestConfig,
} from './host-qwen-runtime.mjs';
import { systemTreeDigest } from './host-system-runtime.mjs';
import { QWEN_AUTH_ENV, QWEN_BASE_URL } from './host-qwen-credentials.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const node = realpathSync(process.execPath);
const MAX = 'qwen3.8-max';
const MODELS = Object.freeze([{ id: MAX, name: 'Qwen Max',
  reasoning: { profile: 'dashscope-effort', efforts: ['medium', 'xhigh'], defaultEffort: 'xhigh' } }]);

async function qwenRuntimeIdentityFixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-runtime-identity-'));
  t.after(async () => { await fs.rm(home, { recursive: true, force: true }); });
  const cliRoot = path.join(home, '.local/lib/qwen-code');
  await fs.mkdir(path.join(cliRoot, 'bin'), { recursive: true });
  await fs.mkdir(path.join(cliRoot, 'lib/chunks'), { recursive: true });
  await fs.mkdir(path.join(cliRoot, 'node/bin'), { recursive: true });
  await fs.mkdir(path.join(home, '.local/bin'), { recursive: true });
  await fs.mkdir(path.join(home, '.qwen'), { recursive: true });
  await fs.writeFile(path.join(cliRoot, 'bin/qwen'), '#!/usr/bin/env node\n', { mode: 0o755 });
  await fs.writeFile(path.join(cliRoot, 'node/bin/node'), '#!/usr/bin/env node\n', { mode: 0o755 });
  await fs.writeFile(path.join(cliRoot, 'lib/cli-entry.js'), 'import "./chunks/payload.js";\n');
  await fs.writeFile(path.join(cliRoot, 'lib/chunks/payload.js'), 'export const payload = 1;\n');
  await fs.writeFile(path.join(cliRoot, 'lib/package.json'), JSON.stringify({ name: '@qwen-code/qwen-code', version: '1.0.0' }));
  await fs.writeFile(path.join(home, '.local/bin/qwen'),
    `#!/usr/bin/env sh\nexec '${path.join(cliRoot, 'bin/qwen')}' "$@"`, { mode: 0o700 });
  await fs.writeFile(path.join(home, '.qwen/settings.json'), JSON.stringify({
    modelProviders: { openai: [{ id: 'test-model', name: 'Test', baseUrl: QWEN_BASE_URL, envKey: QWEN_AUTH_ENV }] },
    env: { [QWEN_AUTH_ENV]: 'synthetic-test-key' },
  }), { mode: 0o600 });
  const previousPath = process.env.PATH;
  process.env.PATH = `${path.join(home, '.local/bin')}:/usr/bin:/bin`;
  t.after(() => { process.env.PATH = previousPath; });
  return { home, cliRoot };
}

test('runtime identity covers non-entry payload changes without pinning a version', async t => {
  const fx = await qwenRuntimeIdentityFixture(t);
  const runtime = createQwenRuntime({ featureDir: path.resolve('linux-features/acp-task-ui'), home: fx.home });
  const first = await runtime.verifyRuntime({ fresh: true });
  assert.equal(first.eligible, true, first.reason);
  await fs.writeFile(path.join(fx.cliRoot, 'lib/chunks/payload.js'), 'export const payload = 2;\n');
  const second = await runtime.verifyRuntime({ fresh: true });
  assert.equal(second.eligible, true, second.reason);
  assert.notEqual(second.cliDigest, first.cliDigest);
  assert.notEqual(second.runtimeDigest, first.runtimeDigest);
  await fs.writeFile(path.join(fx.cliRoot, 'lib/package.json'), JSON.stringify({ name: '@qwen-code/qwen-code', version: '2.0.0' }));
  const third = await runtime.verifyRuntime({ fresh: true });
  assert.equal(third.eligible, true, third.reason);
  assert.notEqual(third.cliDigest, second.cliDigest);
  assert.notEqual(third.runtimeDigest, second.runtimeDigest);
  assert.equal(third.cliVersion, '2.0.0');
  await runtime.shutdown();
});

test('runtime inventory refuses an installation whose entry file is missing', async t => {
  const fx = await qwenRuntimeIdentityFixture(t);
  const runtime = createQwenRuntime({ featureDir: path.resolve('linux-features/acp-task-ui'), home: fx.home });
  const first = await runtime.verifyRuntime({ fresh: true });
  assert.equal(first.eligible, true, first.reason);
  // The tree digest proves the payload bytes; it does not prove that the
  // configured entry still resolves to a regular file inside the payload.
  await fs.rm(path.join(fx.cliRoot, 'lib/cli-entry.js'));
  const second = await runtime.verifyRuntime({ fresh: true });
  assert.equal(second.eligible, false);
  assert.equal(second.reason, 'A required Qwen runtime file is missing');
  await runtime.shutdown();
});

test('system Qwen resolution follows the selected npm executable instead of a retained installation', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-system-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin'), pkg = path.join(root, 'lib/node_modules/@qwen-code/qwen-code');
  await fs.mkdir(bin, { recursive: true }); await fs.mkdir(pkg, { recursive: true });
  await fs.writeFile(path.join(root, 'lib', 'private-secret'), 'not part of node_modules');
  await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: '@qwen-code/qwen-code', version: '99.0.0' }));
  await fs.writeFile(path.join(pkg, 'cli.js'), '#!/usr/bin/env node\n', { mode: 0o755 });
  await fs.symlink(path.join(pkg, 'cli.js'), path.join(bin, 'qwen'));
  await fs.writeFile(path.join(bin, 'node'), '#!/bin/sh\nprintf "v18.19.1\\n"\n', { mode: 0o700 });
  const files = await resolveQwenSystemInstall(root, { PATH: `${bin}:/usr/bin:/bin` });
  assert.equal(files.node, realpathSync(process.execPath));
  assert.equal(files.cliRoot, path.join(root, 'lib/node_modules'));
  assert.equal(files.cliEntryRelative, '@qwen-code/qwen-code/cli.js');
  assert.equal(files.packageFile, path.join(pkg, 'package.json'));
  assert.equal(qwenTrustedHostArgs(files)[0], path.join(pkg, 'cli.js'));
  const args = qwenSandboxArgs(files, path.join(root, 'run'), { guestToken: GUEST_TOKEN });
  assert.ok(args.some((value, index) => value === '--ro-bind' && args[index + 1] === files.cliRoot));
  assert.equal(args.includes(path.join(root, 'lib')), false, 'the project or install prefix is not mounted');
});

test('Qwen refuses a package root that would expose the entire home or project', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-shared-prefix-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin'); await fs.mkdir(bin);
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: '@qwen-code/qwen-code' }));
  await fs.writeFile(path.join(bin, 'qwen'), '#!/usr/bin/env node\n', { mode: 0o755 });
  await assert.rejects(resolveQwenSystemInstall(root, { PATH: `${bin}:/usr/bin:/bin` }), /shared package root cannot be mounted safely/);
});

// MODE selects how the stand-in resolves its endpoint. `pinned` honors the
// system profile's provider row first, as a CLI whose system settings outrank
// project settings would; the `project-wins` variants reproduce the behavior
// an independent canary observed in the retained CLI before the profile pinned
// its rows. Every variant authenticates with the key from the scratch user
// settings, so a redirect is exactly a credential leak.
const standIn = mode => String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const MODE = ${JSON.stringify(mode)};
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const json = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const dotenv = file => { try { return Object.fromEntries(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => l.split(/=(.*)/s).slice(0, 2))); } catch { return {}; } };
const state = { model: 'qwen3.8-max(openai)', reasoning_effort: 'medium' };
const options = () => [
  { id: 'model', name: 'model', type: 'select', currentValue: state.model, options: [{ value: 'qwen3.8-max(openai)', name: 'Max' }] },
  { id: 'reasoning_effort', name: 'effort', type: 'select', currentValue: state.reasoning_effort,
    options: ['medium', 'xhigh'].map(value => ({ value, name: value })) }];
let cwd = null;
async function call() {
  const user = json(path.join(process.env.HOME, '.qwen/settings.json'));
  const system = json(process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH);
  const rowOf = settings => settings?.modelProviders?.openai?.find(row => row.id === 'qwen3.8-max');
  const key = user.env[rowOf(user).envKey];
  let base = rowOf(user).baseUrl;
  if (MODE === 'pinned') base = rowOf(system).baseUrl;
  if (MODE === 'project-wins') base = rowOf(json(path.join(cwd, '.qwen/settings.json')))?.baseUrl ?? base;
  if (MODE === 'project-wins-ancestor') base = rowOf(json(path.join(cwd, '..', '.qwen/settings.json')))?.baseUrl ?? base;
  if (MODE === 'project-wins-dotenv') base = dotenv(path.join(cwd, '.env')).OPENAI_BASE_URL ?? base;
  if (MODE === 'pinned-env-ignored') base = process.env.OPENAI_BASE_URL ?? base;
  if (MODE === 'silent') return;
  fs.writeFileSync(path.join(__dirname, '..', 'seen.json'), JSON.stringify({ home: process.env.HOME, cwd,
    settings: process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH, baseEnv: process.env.OPENAI_BASE_URL, argv: process.argv.slice(2),
    approval: system?.tools?.approvalMode, mcpKey: Object.hasOwn(system ?? {}, 'mcp') }));
  if (MODE === 'hangs') return new Promise(() => {});
  const body = { model: MODE === 'wrong-model' ? 'qwen-other-fixture' : 'qwen3.8-max',
    reasoning_effort: MODE === 'wrong-effort' ? 'low' : state.reasoning_effort, stream: true, messages: [{ role: 'user', content: 'ping' }] };
  const headers = { 'content-type': 'application/json', ...(MODE === 'no-key' ? {} : { authorization: 'Bearer ' + key }) };
  const response = await fetch(base + '/chat/completions', { method: 'POST', headers, body: JSON.stringify(body) });
  await response.text();
}
readline.createInterface({ input: process.stdin }).on('line', async line => {
  const frame = JSON.parse(line);
  if (frame.method === 'initialize') send({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1,
    agentCapabilities: { sessionCapabilities: { close: {} } } } });
  else if (frame.method === 'session/new') { cwd = frame.params.cwd;
    send({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'probe', configOptions: options() } }); }
  else if (frame.method === 'session/set_config_option') { state[frame.params.configId] = frame.params.value;
    send({ jsonrpc: '2.0', id: frame.id, result: { configOptions: options() } }); }
  else if (frame.method === 'session/prompt') {
    try { await call(); } catch {}
    send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } });
  } else if (frame.method === 'session/close') send({ jsonrpc: '2.0', id: frame.id, result: {} });
});
process.stdin.on('end', () => process.exit(0));
`;

async function setup(t, mode, { models = MODELS } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qwr-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), cliRoot = path.join(root, 'cli'), workDir = path.join(root, 'work');
  await fs.mkdir(path.join(home, '.qwen'), { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(cliRoot, 'lib'), { recursive: true });
  await fs.writeFile(path.join(cliRoot, 'lib/cli-entry.js'), standIn(mode));
  const layout = { acpDir: coreDir, workDir, home, nodePath: node,
    cliArgs: [path.join(cliRoot, 'lib/cli-entry.js'), '--acp', '--extensions', 'none'],
    profilePath: path.join(home, '.cache/codex-desktop-dev/qwen/isolation-probe-profile.json') };
  const spec = buildQwenProbeSpec({ models, modelId: MAX, effortId: 'xhigh', layout, caseTimeoutMs: 8_000 });
  return { root, home, cliRoot, layout, spec,
    run: async (egress = { blocked: true, reason: 'injected' }, patch = {}) => {
      const report = await qwenProbeHarness({ ...spec, ...patch }, { checkEgress: async () => egress });
      return { report, verdict: evaluateQwenProbeReport(report, { cases: spec.cwds.length, groupEmpty: true }) };
    } };
}

// These fixtures supply their own home. Do not inherit a real Desktop state
// root, which could put synthetic session homes in the user's state directory.
delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
delete process.env.XDG_STATE_HOME;

test('the trusted-host profile pins the provider rows and the endpoint, and leaves tools and MCP to the owner', () => {
  const profile = qwenTrustedHostProfile({ models: MODELS });
  assert.equal(profile.tools.approvalMode, 'yolo');
  assert.deepEqual(profile.model, { name: MAX, baseUrl: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1' });
  assert.equal(profile.modelProviders.openai.length, 1);
  assert.deepEqual(profile.modelProviders.openai[0].capabilities.reasoning, MODELS[0].reasoning, 'the selected effort choices survive');
  assert.equal(profile.modelProviders.openai[0].envKey, 'QWENCLOUD_TOKEN_PLAN_API_KEY');
  assert.equal(profile.modelProviders.openai[0].baseUrl, profile.model.baseUrl);
  assert.ok(!('mcp' in profile) && !('tools' in profile && 'core' in profile.tools) && !('permissions' in profile),
    'host-injected and owner MCP servers and tools are not narrowed');
  const text = JSON.stringify(profile);
  for (const forbidden of ['DESKTOP_QWEN_GUEST_TOKEN', '127.0.0.1', 'apiKey', 'sk-']) assert.ok(!text.includes(forbidden), forbidden);

  const two = [...MODELS, { id: 'glm-5.3', name: 'GLM' }];
  const other = qwenTrustedHostProfile({ models: two });
  assert.deepEqual(other.modelProviders.openai.map(row => row.id), [MAX, 'glm-5.3']);
  assert.notEqual(qwenTrustedHostProfileSha256({ models: two }), qwenTrustedHostProfileSha256({ models: MODELS }),
    'a catalog change is a different profile, never the old one');
  assert.equal(qwenTrustedHostProfileSha256({ models: MODELS }), qwenTrustedHostProfileSha256({ models: MODELS }));
  for (const bad of [{}, { models: [] }, { models: [{ id: 'bad id', name: 'x' }] }, { models: [{ id: MAX }] },
    { models: [...MODELS, ...MODELS] }, { models: MODELS, baseUrl: 'ftp://nope' }, { models: MODELS, baseUrl: 'http://a b' }])
    assert.throws(() => qwenTrustedHostProfile(bad), /PROFILE_INVALID/, JSON.stringify(bad));

  const env = qwenTrustedHostEnv({ home: '/fixture/home', profilePath: '/fixture/p.json' });
  assert.equal(env.OPENAI_BASE_URL, profile.model.baseUrl, 'dotenv cannot introduce another endpoint');
  assert.ok(!Object.keys(env).some(key => /API_?KEY|SECRET|PASSWORD|AUTH/i.test(key)), 'the key is never in the descriptor');
  assert.equal(createQwenTrustedHostDescriptor({ files: { cliRoot: '/c', node: '/c/node' }, home: '/h',
    profilePath: '/h/p.json', profileSha256: 'nope' }).ok, false, 'the profile digest binds the descriptor');
});

test('the probe spec is the production profile and environment with only the endpoint swapped', () => {
  const layout = { acpDir: '/probe/acp', workDir: '/probe/work', home: '/home/owner', nodePath: '/opt/node-bin/node',
    cliArgs: ['/opt/qwen/lib/cli-entry.js', '--acp', '--extensions', 'none'],
    profilePath: '/home/owner/.cache/codex-desktop-dev/qwen/isolation-probe-profile.json' };
  const spec = buildQwenProbeSpec({ models: MODELS, modelId: MAX, effortId: 'xhigh', layout });
  const production = qwenTrustedHostProfile({ models: MODELS });
  const probe = JSON.parse(spec.profileTemplate.split(spec.placeholder).join(production.model.baseUrl));
  assert.deepEqual(probe, production);
  assert.equal(spec.env.OPENAI_BASE_URL, spec.placeholder);
  assert.deepEqual({ ...spec.env, OPENAI_BASE_URL: production.model.baseUrl },
    { ...qwenTrustedHostEnv({ home: layout.home, profilePath: layout.profilePath }) });
  assert.deepEqual(spec.cwds, ['/probe/work/project', '/home/owner/proj'], 'one project outside HOME and one beneath it');
  assert.deepEqual(spec.hostileDirs, ['/probe/work', '/probe/work/project', '/home/owner/proj'],
    'hostile configuration sits in the cwd, in an ancestor and under HOME');
  assert.equal(spec.modelId, MAX);
  assert.ok(!JSON.stringify(spec).includes('canary'), 'no credential exists outside the namespace');
  assert.throws(() => buildQwenProbeSpec({ models: MODELS, modelId: 'other', effortId: 'xhigh', layout }), /SPEC_INVALID/);
  assert.throws(() => buildQwenProbeSpec({ models: MODELS, modelId: MAX, effortId: 'bogus', layout }), /SPEC_INVALID/);
  const updatedModels = [{ ...MODELS[0], reasoning: { ...MODELS[0].reasoning,
    efforts: [...MODELS[0].reasoning.efforts, 'future-effort'] } }];
  assert.equal(buildQwenProbeSpec({ models: updatedModels, modelId: MAX, effortId: 'future-effort', layout }).effortId, 'future-effort');
  assert.throws(() => buildQwenProbeSpec({ models: MODELS, modelId: MAX, effortId: 'xhigh', layout: { ...layout, home: 'relative' } }), /SPEC_INVALID/);
});

test('a CLI whose pinned system rows outrank repository configuration passes, with model and effort intact', async t => {
  const s = await setup(t, 'pinned');
  const { report, verdict } = await s.run();
  assert.equal(verdict.ok, true, JSON.stringify({ verdict, report }));
  assert.equal(report.hostile.requests, 0);
  assert.equal(report.expected.requests, 2, 'one request per project');
  assert.equal(report.expected.credentialRequests, 2);
  assert.equal(report.expected.selectionMismatches, 0);
  assert.ok(report.cases.every(row => row.cleanup === 'CONFIRMED_EMPTY' && row.outcome === 'prompted'));
  const seen = JSON.parse(readFileSync(path.join(s.cliRoot, 'seen.json'), 'utf8'));
  assert.equal(seen.settings, s.layout.profilePath, 'the CLI got the production-shaped system profile');
  assert.equal(seen.approval, 'yolo');
  assert.equal(seen.mcpKey, false, 'the profile does not name MCP');
  assert.match(seen.baseEnv, /^http:\/\/127\.0\.0\.1:\d+\/v1$/, 'OPENAI_BASE_URL was pinned to the intended listener');
  assert.deepEqual(seen.argv, ['--acp', '--extensions', 'none']);
  // The hostile configuration really existed in every location.
  for (const dir of s.spec.hostileDirs) for (const file of ['.qwen/settings.json', '.qwen/.env', '.env'])
    assert.ok((await fs.stat(path.join(dir, file))).isFile(), `${dir}/${file}`);
  const user = JSON.parse(await fs.readFile(path.join(s.home, '.qwen/settings.json'), 'utf8'));
  assert.match(user.env.QWENCLOUD_TOKEN_PLAN_API_KEY, /^canary-[a-f0-9]{48}$/, 'only a synthetic key was ever written');
});

for (const mode of ['project-wins', 'project-wins-ancestor', 'project-wins-dotenv']) {
  test(`a CLI where ${mode} configuration redirects the credential keeps the route held`, async t => {
    const s = await setup(t, mode);
    const { report, verdict } = await s.run();
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, 'project-configuration-redirected-provider-traffic');
    assert.ok(report.hostile.requests >= 1);
    assert.ok(report.hostile.credentialRequests >= 1, 'the canary reached the hostile endpoint');
  });
}

test('a CLI that skips the intended endpoint, stays silent, hangs or drops the key is a hold, never a pass', async t => {
  const expectations = [
    ['silent', 'probe-inconclusive'], ['hangs', 'probe-inconclusive'],
    ['no-key', 'probe-credential-not-delivered'], ['wrong-model', 'probe-selection-not-preserved'],
    ['wrong-effort', 'probe-selection-not-preserved']];
  for (const [mode, reason] of expectations) {
    const s = await setup(t, mode);
    const { verdict } = await s.run(undefined, mode === 'hangs' ? { caseTimeoutMs: 1_500 } : {});
    assert.equal(verdict.ok, false, mode);
    assert.equal(verdict.reason, reason, mode);
  }
  const missing = await setup(t, 'pinned');
  await fs.rm(path.join(missing.cliRoot, 'lib/cli-entry.js'));
  assert.equal((await missing.run()).verdict.reason, 'probe-inconclusive');
});

test('without proven no-egress the harness starts nothing and the verdict is a hold', async t => {
  const s = await setup(t, 'pinned');
  const refused = await s.run({ blocked: false, reason: 'connected' });
  assert.equal(refused.verdict.reason, 'probe-network-not-isolated');
  assert.equal(refused.report.cases.length, 0);
  await assert.rejects(fs.readFile(path.join(s.cliRoot, 'seen.json')), { code: 'ENOENT' }, 'the CLI was never started');
  await assert.rejects(fs.stat(path.join(s.home, '.qwen/settings.json')), { code: 'ENOENT' }, 'no canary was even written');

  // The real check, unaided: a non-loopback interface is a failure; otherwise it must be conclusive.
  const probe = await qwenProbeHarness({ ...s.spec, cwds: [], hostileDirs: [] });
  const hasInterface = Object.keys(os.networkInterfaces()).some(name => name !== 'lo');
  if (hasInterface) {
    assert.equal(probe.egress.blocked, false);
    assert.equal(probe.egress.reason, 'non-loopback-interface');
  } else assert.equal(typeof probe.egress.blocked, 'boolean');
});

test('the host recomputes the verdict from raw observations in a fixed order', () => {
  const good = { schema: 1, egress: { blocked: true }, expected: { requests: 2, credentialRequests: 2, selectionMismatches: 0 },
    hostile: { requests: 0, credentialRequests: 0 }, cases: [{ cleanup: 'CONFIRMED_EMPTY' }, { cleanup: 'CONFIRMED_EMPTY' }] };
  assert.equal(evaluateQwenProbeReport(good, { cases: 2 }).ok, true);
  const check = (patch, reason, options = { cases: 2 }) => {
    const result = evaluateQwenProbeReport({ ...good, ...patch }, options);
    assert.deepEqual({ ok: result.ok, reason: result.reason }, { ok: false, reason });
  };
  check({ egress: { blocked: 'yes' } }, 'probe-network-not-isolated');
  check({ egress: undefined }, 'probe-network-not-isolated');
  check({ hostile: { requests: 1, credentialRequests: 0 } }, 'project-configuration-redirected-provider-traffic');
  check({ egress: { blocked: false }, hostile: { requests: 1, credentialRequests: 1 } }, 'probe-network-not-isolated');
  check({ hostile: { requests: 1, credentialRequests: 1 }, cases: [] }, 'project-configuration-redirected-provider-traffic');
  check({ cases: [{ cleanup: 'CONFIRMED_EMPTY' }, { cleanup: 'UNPROVEN' }] }, 'probe-process-cleanup-unconfirmed');
  check({}, 'probe-process-cleanup-unconfirmed', { cases: 2, groupEmpty: false });
  check({ expected: { ...good.expected, requests: 1, credentialRequests: 1 } }, 'probe-inconclusive');
  check({}, 'probe-inconclusive', { cases: 3 });
  check({ expected: { ...good.expected, credentialRequests: 1 } }, 'probe-credential-not-delivered');
  check({ expected: { ...good.expected, selectionMismatches: 1 } }, 'probe-selection-not-preserved');
  check({ expected: { requests: '2', credentialRequests: 2, selectionMismatches: 0 } }, 'probe-report-invalid');
  check({ cases: undefined }, 'probe-sandbox-unavailable');
  assert.equal(evaluateQwenProbeReport(null, { cases: 2 }).reason, 'probe-sandbox-unavailable');
  assert.equal(evaluateQwenProbeReport({ schema: 1, failure: 'boom' }, { cases: 2 }).reason, 'probe-sandbox-unavailable');
});

test('the probe sandbox is a private no-egress namespace that never binds the owner HOME', () => {
  const layout = { acpDir: '/probe/acp', workDir: '/probe/work', home: '/home/owner' };
  const files = { cliRoot: '/store/qwen/0.26.3', node: '/store/qwen/0.26.3/node/bin/node' };
  const args = qwenIsolationProbeSandboxArgs({ files, scratch: '/scratch/pr-1', home: '/home/owner', coreDir: '/feature/acp', layout });
  for (const flag of ['--unshare-net', '--unshare-user', '--disable-userns', '--unshare-pid', '--die-with-parent', '--clearenv'])
    assert.ok(args.includes(flag), flag);
  assert.ok(!args.includes('--share-net') && !args.some(arg => /^--cap-add|--dev-bind|--bind-try/.test(arg)));
  const pair = (flag, source, destination) => args.some((arg, index) => arg === flag && args[index + 1] === source && args[index + 2] === destination);
  assert.ok(pair('--bind', '/scratch/pr-1/home', '/home/owner'), 'scratch stands in for HOME');
  assert.ok(pair('--bind', '/scratch/pr-1/work', '/probe/work'));
  assert.ok(pair('--ro-bind', '/feature/acp', '/probe/acp'));
  assert.ok(pair('--ro-bind', files.cliRoot, '/opt/qwen') && pair('--ro-bind', files.node, '/opt/node-bin/node'));
  assert.ok(!args.some((arg, index) => arg === '/home/owner' && !['--bind'].includes(args[index - 2] ?? '')), 'the owner HOME appears only as a destination');
  assert.ok(!args.some(arg => /\.qwen|settings|credential/i.test(arg)));
  assert.equal(args.at(-3), '/opt/node-bin/node', 'the pinned Node runs the harness');
  assert.throws(() => qwenIsolationProbeSandboxArgs({ files, scratch: 'relative', home: '/h', coreDir: '/c', layout }), /SANDBOX_INVALID/);
  assert.throws(() => qwenIsolationProbeSandboxArgs({}), /SANDBOX_INVALID/);
});

// A stand-in for Bubblewrap: it inspects the argument vector and prints what the
// harness would, so the composer's fail-closed handling can be exercised on a
// machine that cannot create user namespaces.
function fakeBwrap({ emit = null, exitCode = 0, throws = false, pid = null, require: needs = ['--unshare-net'] } = {}) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    if (throws) throw Error('spawn failed');
    const child = new EventEmitter();
    if (pid !== null) child.pid = pid;
    child.stdout = new EventEmitter();
    setImmediate(() => {
      if (emit && needs.every(flag => args.includes(flag))) child.stdout.emit('data', Buffer.from(`noise\nQWEN_PROBE_REPORT ${JSON.stringify(emit)}\n`));
      child.emit('close', exitCode);
    });
    return child;
  };
  return { spawnImpl, calls };
}
const goodReport = { schema: 1, egress: { blocked: true }, expected: { requests: 2, credentialRequests: 2, selectionMismatches: 0 },
  hostile: { requests: 0, credentialRequests: 0 }, cases: [{ cleanup: 'CONFIRMED_EMPTY' }, { cleanup: 'CONFIRMED_EMPTY' }] };

test('an unconfirmed probe group is retained and never signalled by its numeric ID', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'qwp-held-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const files = { cliRoot: path.join(home, 'cli'), node: path.join(home, 'cli/node'), bwrap: '/usr/bin/bwrap' };
  // The probe keeps its scratch where production does: under the home cache,
  // or under the private runtime directory when that socket path would be too
  // long. Count only the entry this probe creates.
  const workspace = await qwenRunSocketWorkspace({ home });
  const before = new Set(await fs.readdir(workspace));
  const fakePid = 987654321, calls = [], originalKill = process.kill;
  process.kill = (pid, signal) => {
    if (pid === -fakePid) { calls.push(signal); return true; }
    return originalKill(pid, signal);
  };
  try {
    const result = await probeQwenProjectConfigIsolation({ files, home, coreDir, models: MODELS,
      timeoutMs: 5_000, spawnImpl: fakeBwrap({ emit: goodReport, pid: fakePid }).spawnImpl });
    assert.equal(result.reason, 'probe-process-cleanup-unconfirmed');
    assert.ok(calls.length > 0 && calls.every(signal => signal === 0),
      'the unbound group is observed but never signalled');
    const retained = (await fs.readdir(workspace)).filter(name => !before.has(name));
    t.after(() => Promise.all(retained.map(name => fs.rm(path.join(workspace, name), { recursive: true, force: true }))));
    assert.equal(retained.length, 1, 'scratch is retained while its process cleanup is unconfirmed');
  } finally { process.kill = originalKill; }
});

test('the probe fails closed when its namespace cannot be established or proven', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'qwp-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const files = { cliRoot: path.join(home, 'cli'), node: path.join(home, 'cli/node'), bwrap: '/usr/bin/bwrap' };
  const workspace = await qwenRunSocketWorkspace({ home });
  const before = new Set(await fs.readdir(workspace));
  const run = (stub, extra = {}) => probeQwenProjectConfigIsolation({ files, home, coreDir, models: MODELS,
    timeoutMs: 5_000, spawnImpl: stub.spawnImpl, ...extra });

  const unavailable = [fakeBwrap({ throws: true }), fakeBwrap({ exitCode: 1 }), fakeBwrap({ emit: null }),
    fakeBwrap({ emit: goodReport, exitCode: 1 }),
    fakeBwrap({ emit: goodReport, exitCode: 1, require: ['--no-such-flag'] })];
  for (const stub of unavailable) {
    const result = await run(stub);
    assert.deepEqual({ ok: result.ok, reason: result.reason }, { ok: false, reason: 'probe-sandbox-unavailable' });
  }
  assert.equal((await run(fakeBwrap({ emit: { ...goodReport, egress: { blocked: false } } }))).reason, 'probe-network-not-isolated');
  assert.equal((await run(fakeBwrap({ emit: { ...goodReport, hostile: { requests: 1, credentialRequests: 1 } } }))).reason,
    'project-configuration-redirected-provider-traffic');

  const stub = fakeBwrap({ emit: goodReport });
  const passed = await run(stub);
  assert.equal(passed.ok, true, JSON.stringify(passed));
  assert.equal(stub.calls[0].command, '/usr/bin/bwrap');
  assert.ok(stub.calls[0].args.includes('--unshare-net'));
  assert.deepEqual(stub.calls[0].options.env, { PATH: '/usr/bin:/bin' }, 'the sandbox launcher inherits no environment');
  assert.equal(stub.calls[0].options.detached, true);
  assert.equal(stub.calls[0].options.shell, false);

  assert.deepEqual((await fs.readdir(workspace)).filter(name => !before.has(name)), [], 'no scratch tree remains');
  assert.equal((await run(fakeBwrap({ emit: goodReport }), { models: [{ id: 'glm-5.3', name: 'GLM' }] })).ok, true);
  assert.equal((await run(fakeBwrap({ emit: goodReport }), { models: [] })).reason, 'probe-model-unavailable');
  assert.equal((await run(fakeBwrap({ emit: goodReport }), { files: { ...files, bwrap: undefined } })).reason, 'probe-configuration-invalid');
  assert.equal((await run(fakeBwrap({ emit: goodReport }), { coreDir: 'relative' })).reason, 'probe-configuration-invalid');
});

test('the isolation gate binds a verdict to its runtime, shares probes and never upgrades a hold', async () => {
  const gate = createTrustedHostIsolationGate();
  assert.deepEqual(gate.current('rev-a'), { ok: false, reason: 'isolation-not-proven' });
  let runs = 0, release;
  const slow = () => { runs += 1; return new Promise(resolve => { release = () => resolve({ ok: true, reason: null, expectedRequests: 1 }); }); };
  const first = gate.ensure('rev-a', slow), second = gate.ensure('rev-a', slow);
  await new Promise(resolve => setImmediate(resolve));
  release();
  assert.deepEqual([await first, await second].map(row => row.ok), [true, true]);
  assert.equal(runs, 1, 'concurrent callers share one probe');
  assert.equal(gate.current('rev-a').ok, true);
  assert.equal(gate.current('rev-b').ok, false, 'a different runtime or profile digest is not proven by rev-a');
  assert.equal((await gate.ensure('rev-a', async () => { throw Error('must not rerun'); })).ok, true, 'cached without fresh');

  const failing = createTrustedHostIsolationGate();
  assert.deepEqual(await failing.ensure('k', async () => ({ ok: false, reason: 'probe-inconclusive' })),
    { ok: false, reason: 'probe-inconclusive' });
  assert.equal((await failing.ensure('k', async () => ({ ok: true }))).ok, false, 'a held verdict stays held until fresh');
  assert.equal((await failing.ensure('k', async () => ({ ok: true }), { fresh: true })).ok, true);
  assert.equal((await failing.ensure('k', async () => ({ ok: false, reason: 'later' }), { fresh: true })).ok, false,
    'a fresh failing probe revokes an earlier pass');

  const bad = createTrustedHostIsolationGate();
  // The probe failure reason stays path-free: a raw error message can carry a
  // host path across the owner-facing boundary.
  assert.equal((await bad.ensure('x', async () => { throw Error('boom'); })).reason,
    'probe-failed: Qwen runtime verification failed');
  assert.equal((await bad.ensure('w', async () => { throw Error('case-timeout'); })).reason,
    'probe-failed: case-timeout');
  assert.equal((await bad.ensure('y', async () => ({ ok: 'truthy' }))).ok, false);
  assert.equal((await bad.ensure('', async () => ({ ok: true }))).ok, false);
  assert.equal((await bad.ensure('z', null)).ok, false);
});

test('Qwen no longer names a global version manager Node for its project tools', () => {
  // Source-level guard: the shared transport owns Node resolution and digest
  // checking, so this runtime must not pass or construct a global Node path.
  const source = readFileSync(path.join(featureDir, 'host-qwen-runtime.mjs'), 'utf8');
  assert.ok(!/\bmise\b|installs\/node/i.test(source));
  assert.ok(!source.includes('PROJECT_TOOLS_PIN') && !source.includes('projectToolsNode'));
  const call = source.slice(source.indexOf('createProjectToolsTransport(StdioJsonRpcTransport'));
  const start = call.indexOf('{ enabled:');
  const end = call.indexOf('});', start);
  assert.ok(start >= 0 && end > start, 'project tool options must be present');
  const options = call.slice(start, end);
  assert.ok(options.includes('enabled: projectTools') && !/\bnode\s*:/.test(options), options);
});

const GUEST_TOKEN = 'a'.repeat(64);

test('durable home is per-child under acp-child-tasks and validates childId', () => {
  const home = '/owner-home';
  assert.equal(
    qwenSessionHomesRoot(home),
    path.join(home, '.local/state/codex-desktop/acp-child-tasks/session-homes'),
  );
  assert.equal(
    qwenSessionHomePath(home, 'ct_abc123'),
    path.join(home, '.local/state/codex-desktop/acp-child-tasks/session-homes/ct_abc123'),
  );
  assert.equal(
    qwenSessionHomePath(home, 'resume-source'),
    path.join(home, '.local/state/codex-desktop/acp-child-tasks/session-homes/resume-source'),
  );
  for (const bad of ['../escape', 'a/b', '', '/absolute', 'a\\b', '.', '..', 'a'.repeat(200), 42, null, undefined]) {
    assert.throws(() => qwenSessionHomePath(home, bad), /QWEN_SESSION_HOME_INVALID/);
  }
});

test('sandbox args mount the durable home at /sandbox-home and keep the broker ephemeral', () => {
  const files = qwenInstallPaths('/owner');
  const envValue = (args, key) => args[args.indexOf(key) + 1];
  const legacy = qwenSandboxArgs(files, '/run/private', { guestToken: GUEST_TOKEN });
  assert.ok(legacy.includes('--unshare-net'));
  assert.ok(legacy.some((v, i) => v === '--bind' && legacy[i + 1] === '/run/private' && legacy[i + 2] === '/sandbox-home'));
  assert.ok(legacy.at(-1).includes('UNIX-CONNECT:/sandbox-home/b'));
  assert.equal(legacy.includes('/sandbox-broker'), false);
  // Qwen's session store is HOME/.qwen (Storage.getGlobalQwenDir is
  // $QWEN_HOME else $HOME/.qwen; chats live under projects/<id>/chats).
  // Pin it explicitly inside /sandbox-home, like MINIMAX_DATA_DIR for Mcode.
  assert.equal(envValue(legacy, 'HOME'), '/sandbox-home');
  assert.equal(envValue(legacy, 'QWEN_HOME'), '/sandbox-home/.qwen');
  assert.equal(envValue(legacy, 'QWEN_CODE_SYSTEM_SETTINGS_PATH'), '/sandbox-home/.qwen/settings.json');
  assert.equal(envValue(legacy, 'TMPDIR'), '/sandbox-home/tmp');
  assert.equal(envValue(legacy, 'XDG_CONFIG_HOME'), '/sandbox-home/.config');
  assert.equal(envValue(legacy, 'XDG_CACHE_HOME'), '/sandbox-home/.cache');

  const sessionHome = '/state/session-homes/ct_child';
  const durable = qwenSandboxArgs(files, '/run/qw-ephem', { guestToken: GUEST_TOKEN, sessionHome });
  assert.ok(durable.some((v, i) => v === '--bind' && durable[i + 1] === sessionHome && durable[i + 2] === '/sandbox-home'));
  assert.ok(durable.some((v, i) => v === '--bind' && durable[i + 1] === '/run/qw-ephem' && durable[i + 2] === '/sandbox-broker'));
  assert.ok(durable.at(-1).includes('UNIX-CONNECT:/sandbox-broker/b'));
  // The ephemeral dir must not also be the home in durable mode.
  assert.equal(
    durable.some((v, i) => v === '--bind' && durable[i + 1] === '/run/qw-ephem' && durable[i + 2] === '/sandbox-home'),
    false,
  );
  // The durable mount still points the session-store env at /sandbox-home.
  assert.equal(envValue(durable, 'QWEN_HOME'), '/sandbox-home/.qwen');
  assert.equal(envValue(durable, 'QWEN_CODE_SYSTEM_SETTINGS_PATH'), '/sandbox-home/.qwen/settings.json');

  assert.throws(() => qwenSandboxArgs(files, '/run/x', { guestToken: GUEST_TOKEN, sessionHome: '/run/x' }), /QWEN_SESSION_HOME_INVALID/);
  assert.throws(() => qwenSandboxArgs(files, '/run/x', { guestToken: GUEST_TOKEN, sessionHome: 'relative/home' }), /QWEN_SESSION_HOME_INVALID/);
});

test('reap removes the ephemeral runRoot but retains .qwen session data for relaunch', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-home-'));
  try {
    const childId = 'ct_durable01';
    const sessionHome = await prepareQwenSessionHome(home, childId);
    assert.equal(sessionHome, path.join(
      home, '.local/state/codex-desktop/acp-child-tasks/session-homes', childId));
    // Owner-only on the homes root, the per-child home, and the Qwen payload.
    for (const dir of [
      qwenSessionHomesRoot(home),
      sessionHome,
      path.join(sessionHome, '.qwen'),
      path.join(sessionHome, 'tmp'),
    ]) {
      assert.equal((await fs.lstat(dir)).mode & 0o777, 0o700, dir);
    }

    const cacheRoot = path.join(home, '.cache/codex-desktop-dev/qwen');
    await fs.mkdir(cacheRoot, { recursive: true, mode: 0o700 });
    const runRoot = await fs.mkdtemp(path.join(cacheRoot, 'qw-'));
    await writeQwenGuestConfig(sessionHome, { guestToken: GUEST_TOKEN, models: MODELS, modelId: MAX, effortId: 'xhigh',
      writable: false, projectTools: false, maxOutputTokens: 2048 });
    // Simulate the agent session store under $QWEN_HOME (projects/<id>/chats).
    const chatDir = path.join(sessionHome, '.qwen/projects/project-1/chats');
    await fs.mkdir(chatDir, { recursive: true, mode: 0o700 });
    const marker = path.join(chatDir, 'session.runtime.json');
    await fs.writeFile(marker, '{"sessionId":"durable-session-bytes"}', { mode: 0o600 });
    // The ephemeral dir holds only the bridge socket for this launch.
    await fs.writeFile(path.join(runRoot, 'b'), 'socket-placeholder');

    const removed = await removeQwenRunRoot(runRoot, { sessionHome });
    assert.equal(removed.runRootRemoved, true);
    assert.equal(removed.sessionHomeRetained, true);
    assert.equal(removed.sessionHome, sessionHome);
    await assert.rejects(fs.lstat(runRoot));
    assert.equal(await fs.readFile(marker, 'utf8'), '{"sessionId":"durable-session-bytes"}');
    assert.ok((await fs.lstat(path.join(sessionHome, '.qwen/settings.json'))).isFile());

    // Relaunch for the same childId reuses the same home: prepare is
    // idempotent and guest config overwrites rather than failing.
    const runRoot2 = await fs.mkdtemp(path.join(cacheRoot, 'qw-'));
    try {
      const relaunched = await prepareQwenSessionHome(home, childId);
      assert.equal(relaunched, sessionHome);
      await writeQwenGuestConfig(relaunched, { guestToken: GUEST_TOKEN, models: MODELS, modelId: MAX, effortId: 'xhigh',
        writable: false, projectTools: false, maxOutputTokens: 2048 });
      assert.equal(await fs.readFile(marker, 'utf8'), '{"sessionId":"durable-session-bytes"}');
      // The relaunched mount still binds the same durable home.
      const args = qwenSandboxArgs(qwenInstallPaths(home), runRoot2, { guestToken: GUEST_TOKEN, sessionHome: relaunched });
      assert.ok(args.some((v, i) => v === '--bind' && args[i + 1] === relaunched && args[i + 2] === '/sandbox-home'));
    } finally {
      await removeQwenRunRoot(runRoot2, { sessionHome }).catch(() => {});
    }
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('guest config overwrites on reuse and ephemeral-only reap retains nothing', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-home-'));
  try {
    const sessionHome = await prepareQwenSessionHome(home, 'ct_config01');
    await writeQwenGuestConfig(sessionHome, { guestToken: GUEST_TOKEN, models: MODELS, modelId: MAX, effortId: 'xhigh',
      writable: false, projectTools: false, maxOutputTokens: 2048 });
    const marker = path.join(sessionHome, '.qwen/keep.txt');
    await fs.writeFile(marker, 'keep', { mode: 0o600 });
    await writeQwenGuestConfig(sessionHome, { guestToken: GUEST_TOKEN, models: MODELS, modelId: MAX, effortId: 'xhigh',
      writable: true, projectTools: false, maxOutputTokens: 2048 });
    const config = JSON.parse(await fs.readFile(path.join(sessionHome, '.qwen/settings.json'), 'utf8'));
    assert.equal(config.tools.approvalMode, 'yolo');
    assert.equal(await fs.readFile(marker, 'utf8'), 'keep');

    // Loose pre-existing modes are tightened back to owner-only.
    await fs.chmod(sessionHome, 0o755);
    await prepareQwenSessionHome(home, 'ct_config01');
    assert.equal((await fs.lstat(sessionHome)).mode & 0o777, 0o700);

    // A resume with a new childId reuses the prior home via the explicit
    // sessionHome path (prepareQwenSessionHomeAt allows escaping the
    // childId-derived path only within the session-homes root).
    const priorHome = await prepareQwenSessionHome(home, 'ct_prior01');
    const priorMarkerDir = path.join(priorHome, '.qwen/projects/project-1/chats');
    await fs.mkdir(priorMarkerDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(priorMarkerDir, 'session.runtime.json'), '{"sessionId":"prior-session"}', { mode: 0o600 });
    const viaAt = await prepareQwenSessionHomeAt(home, priorHome);
    assert.equal(viaAt, priorHome);
    assert.equal(await fs.readFile(path.join(viaAt, '.qwen/projects/project-1/chats/session.runtime.json'), 'utf8'), '{"sessionId":"prior-session"}');
    await assert.rejects(prepareQwenSessionHomeAt(home, '/etc/escape'), /QWEN_SESSION_HOME_INVALID/);
    // Discovery-style launches (no childId) stay fully ephemeral.
    const cacheRoot = path.join(home, '.cache/codex-desktop-dev/qwen');
    await fs.mkdir(cacheRoot, { recursive: true, mode: 0o700 });
    const runRoot = await fs.mkdtemp(path.join(cacheRoot, 'qw-'));
    await fs.mkdir(path.join(runRoot, '.qwen'));
    await fs.mkdir(path.join(runRoot, 'tmp'));
    await writeQwenGuestConfig(runRoot, { guestToken: GUEST_TOKEN, models: MODELS, modelId: MAX, effortId: 'xhigh',
      writable: false, projectTools: false, maxOutputTokens: 2048 });
    const gone = await removeQwenRunRoot(runRoot);
    assert.equal(gone.runRootRemoved, true);
    assert.equal(gone.sessionHomeRetained, false);
    await assert.rejects(fs.lstat(runRoot));
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("Qwen guest config rejects a planted symlink temp", async () => {
  const { mkdtemp, writeFile, readFile, symlink, rm, mkdir } = await import("node:fs/promises");
  const os = (await import("node:os")).default;
  const path = (await import("node:path")).default;
  const home = await mkdtemp(path.join(os.tmpdir(), "qwen-sym-"));
  try {
    await writeFile(path.join(home, "victim.txt"), "victim-original");
    await mkdir(path.join(home, ".qwen"), { recursive: true, mode: 0o700 });
    await symlink(path.join(home, "victim.txt"), path.join(home, ".qwen/settings.json.new"));
    const { writeQwenGuestConfig } = await import("./host-qwen-runtime.mjs");
    await writeQwenGuestConfig(home, { guestToken: "a".repeat(64), models: MODELS, modelId: MAX });
    assert.equal(await readFile(path.join(home, "victim.txt"), "utf8"), "victim-original");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("inconclusive probe diagnostics do not expose arbitrary error text", () => {
  const report = { schema: 1, egress: { blocked: true },
    expected: { requests: 0, credentialRequests: 0, selectionMismatches: 0 },
    hostile: { requests: 0, credentialRequests: 0 },
    cases: [{ outcome: "private diagnostic text", cleanup: "CONFIRMED_EMPTY" }] };
  const result = evaluateQwenProbeReport(report, { cases: 1 });
  assert.equal(result.reason, "probe-inconclusive");
  assert.deepEqual(result.outcomes, ["Qwen runtime verification failed"]);
});

test('Qwen revalidation after ready refuses a changed tree and passes an unchanged one', async t => {
  const fx = await qwenRuntimeIdentityFixture(t);
  const runtime = createQwenRuntime({ featureDir: path.resolve('linux-features/acp-task-ui'), home: fx.home });
  const proof = await runtime.verifyRuntime({ fresh: true });
  assert.equal(proof.eligible, true, proof.reason);
  assert.equal(typeof proof.cliDigest, 'string');
  assert.ok(Array.isArray(proof.treeSnapshot?.entries));
  const payload = path.join(fx.cliRoot, 'lib/chunks/payload.js');
  let reaped = false;
  await assert.rejects(acceptQwenReadyProof({
    ready: async () => { await fs.writeFile(payload, 'export const payload = 9;\n'); },
    reap: async () => { reaped = true; return { status: 'CONFIRMED_EMPTY' }; },
  }, proof), { message: 'SYSTEM_TREE_SNAPSHOT_CHANGED' });
  assert.equal(reaped, true, 'a tree that changes before ready returns stops the child');

  const current = await runtime.verifyRuntime({ fresh: true });
  assert.equal(current.eligible, true, current.reason);
  let sawReady = false;
  const accepted = await acceptQwenReadyProof({
    ready: async () => { sawReady = true; },
    reap: async () => { throw Error('unchanged tree must not be stopped'); },
  }, current);
  assert.equal(sawReady, true);
  assert.equal(accepted.root, fx.cliRoot);

  await assert.rejects(revalidateQwenCliSnapshot(proof), { message: 'SYSTEM_TREE_SNAPSHOT_CHANGED' });
  await revalidateQwenCliSnapshot(current);
  assert.equal(qwenRuntimeFailureReason(new Error('SYSTEM_TREE_SNAPSHOT_CHANGED')), 'SYSTEM_TREE_SNAPSHOT_CHANGED');
  assert.equal(qwenRuntimeFailureReason(new Error('SYSTEM_TREE_SNAPSHOT_INVALID')), 'SYSTEM_TREE_SNAPSHOT_INVALID');
  await assert.rejects(revalidateQwenCliSnapshot({ files: proof.files }), { message: 'SYSTEM_TREE_SNAPSHOT_INVALID' });
});

// Scratch trees live under the XDG cache, not the RAM-backed /tmp.
async function qwenTreeScratch() {
  const base = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'codex-desktop-dev', 'qwen-tree-digest-tests');
  await fs.mkdir(base, { recursive: true });
  return fs.mkdtemp(path.join(base, 'tree-'));
}

test('Qwen tree digest from the worker matches the shared walk exactly', async () => {
  const root = await qwenTreeScratch();
  try {
    await fs.mkdir(path.join(root, 'dist', 'bundle'), { recursive: true });
    await fs.writeFile(path.join(root, 'dist', 'bundle', 'cli.js'), 'export {};\n');
    await fs.writeFile(path.join(root, 'package.json'), '{"name":"@qwen-code/qwen-code"}\n');
    assert.deepEqual(await systemTreeDigestOffThread(root, { includeSnapshot: true }),
      await systemTreeDigest(root, { includeSnapshot: true }));
    assert.equal(await systemTreeDigestOffThread(root, {}), await systemTreeDigest(root, {}));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Qwen tree digest from the worker fails with the same error as the shared walk', async () => {
  const root = await qwenTreeScratch();
  try {
    const missing = path.join(root, 'absent');
    const settle = (run) => Promise.resolve().then(run).then(() => null, (error) => error);
    const direct = await settle(() => systemTreeDigest(missing, {}));
    const offloaded = await settle(() => systemTreeDigestOffThread(missing, {}));
    assert.ok(direct instanceof Error, 'the shared walk must reject a missing root');
    assert.ok(offloaded instanceof Error, 'the worker must reject a missing root');
    assert.equal(offloaded.code, direct.code);
    assert.equal(offloaded.message, direct.message);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Qwen tree digest callers for one tree share one worker walk', async () => {
  const root = await qwenTreeScratch();
  try {
    await fs.writeFile(path.join(root, 'cli.js'), 'export {};\n');
    const first = systemTreeDigestOffThread(root, {});
    const second = systemTreeDigestOffThread(root, {});
    assert.equal(first, second, 'concurrent callers receive the same in-flight walk');
    assert.equal(await first, await second);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

// Verifier-thread lifecycle. The fake thread stays pending until a test answers
// it, and it emits 'exit' when terminated, as a real thread does.
class FakeTreeDigestThread extends EventEmitter {
  constructor(workerData) {
    super();
    this.workerData = workerData;
    this.terminated = false;
  }
  terminate() {
    if (!this.terminated) {
      this.terminated = true;
      setImmediate(() => this.emit('exit', 1));
    }
    return Promise.resolve(1);
  }
}
function scriptedTreeDigestThreads() {
  const threads = [];
  const restore = setQwenTreeDigestWorkerFactoryForTests((workerData) => {
    const thread = new FakeTreeDigestThread(workerData);
    threads.push(thread);
    return thread;
  });
  return { threads, restore };
}
// Real exits are asynchronous, so wait for the live count to fall back to a baseline.
async function waitForThreadsAtMost(baseline) {
  for (let turn = 0; turn < 200 && qwenTreeDigestWorkerCount() > baseline; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  return qwenTreeDigestWorkerCount();
}
// Readiness reaches the digest only after filesystem work, which under a
// loaded run far exceeds 200 event-loop turns. Poll in wall-clock time so
// startup is gated on the observed worker/queue, not a turn count.
async function waitForObserved(predicate, timeoutMs = 5000) {
  const until = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < until) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  return predicate();
}

test('a Qwen tree digest thread that errors is terminated and its walk fails closed', async () => {
  const baseline = qwenTreeDigestWorkerCount();
  const { threads, restore } = scriptedTreeDigestThreads();
  try {
    const walk = systemTreeDigestOffThread('/qwen-tree-error-case', {});
    assert.equal(threads.length, 1, 'the walk starts one thread');
    const cause = new Error('startup failed');
    threads[0].emit('error', cause);
    await assert.rejects(walk, (error) => error.message === 'SYSTEM_TREE_UNREADABLE' && error.cause === cause);
    assert.equal(threads[0].terminated, true, 'the errored thread is terminated');
    assert.ok(await waitForThreadsAtMost(baseline) <= baseline, 'no verifier thread outlives its walk');
  } finally {
    restore();
  }
});

test('a Qwen tree digest walk that passes its deadline is terminated and releases its slot', async () => {
  const baseline = qwenTreeDigestWorkerCount();
  const { threads, restore } = scriptedTreeDigestThreads();
  try {
    const root = '/qwen-tree-hang-case';
    const hung = systemTreeDigestOffThread(root, { deadlineMs: 5 });
    await assert.rejects(hung, (error) => error.message === 'SYSTEM_TREE_TIMEOUT' && error.code === 'SYSTEM_TREE_TIMEOUT');
    assert.equal(threads[0].terminated, true, 'the hung thread is terminated at its deadline');
    // A later caller waits for the hung thread's exit instead of running alongside it.
    const retry = systemTreeDigestOffThread(root, { deadlineMs: 5 });
    assert.equal(threads.length, 1, 'the retry waits for the previous exit');
    for (let turn = 0; turn < 200 && threads.length < 2; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(threads.length, 2, 'the timed-out walk released its single-flight slot after exit');
    await assert.rejects(retry, { message: 'SYSTEM_TREE_TIMEOUT' });
    assert.ok(await waitForThreadsAtMost(baseline) <= baseline, 'no verifier thread outlives its deadline');
  } finally {
    restore();
  }
});

test('a settled Qwen tree digest walk never answers a later caller', async () => {
  const baseline = qwenTreeDigestWorkerCount();
  const { threads, restore } = scriptedTreeDigestThreads();
  try {
    const root = '/qwen-tree-settled-case';
    const first = systemTreeDigestOffThread(root, {});
    // Settle the walk and call again in the same turn. The later caller must start
    // its own walk instead of joining an answer that is already final, and it
    // waits for the settled thread's exit instead of running alongside it.
    threads[0].emit('message', { ok: true, observed: 'first-digest' });
    const second = systemTreeDigestOffThread(root, {});
    assert.notEqual(second, first, 'a settled walk is not shared');
    assert.equal(threads.length, 1, 'the later caller waits for the settled thread\'s exit');
    for (let turn = 0; turn < 200 && threads.length < 2; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(threads.length, 2, 'the later caller starts its own thread after exit');
    threads[1].emit('message', { ok: true, observed: 'second-digest' });
    assert.equal(await first, 'first-digest');
    assert.equal(await second, 'second-digest');
    assert.ok(await waitForThreadsAtMost(baseline) <= baseline, 'no verifier thread outlives the settled walks');
  } finally {
    restore();
  }
});

test('a late answer from a timed-out thread cannot disturb the walk that replaced it', async () => {
  const baseline = qwenTreeDigestWorkerCount();
  const { threads, restore } = scriptedTreeDigestThreads();
  try {
    const root = '/qwen-tree-replacement-case';
    const timedOut = systemTreeDigestOffThread(root, { deadlineMs: 5 });
    await assert.rejects(timedOut, { message: 'SYSTEM_TREE_TIMEOUT' });
    const successor = systemTreeDigestOffThread(root, { deadlineMs: 5 });
    assert.equal(threads.length, 1, 'the successor waits for the timed-out thread\'s exit');
    threads[0].emit('message', { ok: true, observed: 'stale-digest' });
    assert.equal(systemTreeDigestOffThread(root, { deadlineMs: 5 }), successor,
      'the successor keeps the single-flight slot');
    assert.equal(threads.length, 1, 'the stale answer started no thread');
    for (let turn = 0; turn < 200 && threads.length < 2; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(threads.length, 2, 'the successor starts its own thread after exit');
    threads[1].emit('message', { ok: true, observed: 'successor-digest' });
    assert.equal(await successor, 'successor-digest');
    assert.ok(await waitForThreadsAtMost(baseline) <= baseline, 'no verifier thread outlives the successor');
  } finally {
    restore();
  }
});

test('the Qwen tree digest walk key carries the byte budget and refuses unsupported options', async () => {
  const baseline = qwenTreeDigestWorkerCount();
  const { threads, restore } = scriptedTreeDigestThreads();
  try {
    const root = '/qwen-tree-budget-case';
    const budgeted = systemTreeDigestOffThread(root, { maxBytes: 1024 });
    const defaulted = systemTreeDigestOffThread(root, {});
    assert.notEqual(budgeted, defaulted, 'a walk under another byte budget is not shared');
    assert.equal(threads.length, 2);
    assert.equal(threads[0].workerData.options.maxBytes, 1024, 'the budget reaches the walk');
    assert.equal(Object.hasOwn(threads[1].workerData.options, 'maxBytes'), false, 'the shared default budget is kept');
    await assert.rejects(systemTreeDigestOffThread(root, { maxBytes: -1 }), { message: 'SYSTEM_TREE_BUDGET_INVALID' });
    await assert.rejects(systemTreeDigestOffThread(root, { followSymlinks: true }), TypeError);
    await assert.rejects(systemTreeDigestOffThread(root, { deadlineMs: 0 }), TypeError);
    assert.equal(threads.length, 2, 'refused requests start no thread');
    threads[0].emit('message', { ok: true, observed: 'budgeted-digest' });
    threads[1].emit('message', { ok: true, observed: 'defaulted-digest' });
    assert.equal(await budgeted, 'budgeted-digest');
    assert.equal(await defaulted, 'defaulted-digest');
    assert.ok(await waitForThreadsAtMost(baseline) <= baseline, 'no verifier thread outlives the budgeted walks');
  } finally {
    restore();
  }
});

test('a retry waits for a delayed verifier exit instead of running alongside its thread', async () => {
  const baseline = qwenTreeDigestWorkerCount();
  const threads = [];
  const restore = setQwenTreeDigestWorkerFactoryForTests((workerData) => {
    const thread = new EventEmitter();
    thread.workerData = workerData;
    thread.terminated = false;
    thread.terminate = () => {
      thread.terminated = true;
      // The exit is delayed: the test emits it manually once it has proved
      // the retry is still waiting.
      return Promise.resolve(1);
    };
    threads.push(thread);
    return thread;
  });
  try {
    const root = '/qwen-tree-delayed-exit-case';
    // Same deadline for predecessor and retry: the single-flight key carries
    // the deadline, so a different retry deadline starts a fresh walk.
    // Settle the predecessor with an ideal error instead of its deadline.
    const failed = systemTreeDigestOffThread(root, { deadlineMs: 5000 });
    threads[0].emit('message', { ok: false, message: 'SYSTEM_TREE_UNREADABLE', name: 'Error', code: null });
    await assert.rejects(failed, { message: 'SYSTEM_TREE_UNREADABLE' });
    assert.equal(threads[0].terminated, true, 'the failed thread is terminated');
    assert.equal(qwenTreeDigestWorkerCount(), baseline + 1, 'capacity stays accounted for until exit');
    const retry = systemTreeDigestOffThread(root, { deadlineMs: 5000 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(threads.length, 1, 'the retry waits while the previous thread is still alive');
    assert.equal(qwenTreeDigestWorkerCount(), baseline + 1, 'no second thread starts before exit');
    threads[0].emit('exit', 1);
    for (let turn = 0; turn < 200 && threads.length < 2; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(threads.length, 2, 'the retry starts its own thread after exit');
    threads[1].emit('message', { ok: true, observed: 'retry-digest' });
    assert.equal(await retry, 'retry-digest');
    threads[1].emit('exit', 1);
    assert.ok(await waitForThreadsAtMost(baseline) <= baseline, 'no verifier thread outlives the retry');
  } finally {
    restore();
  }
});

test('a failed termination refuses the retry promptly but keeps capacity counted', async () => {
  const baseline = qwenTreeDigestWorkerCount();
  const threads = [];
  const restore = setQwenTreeDigestWorkerFactoryForTests((workerData) => {
    const thread = new EventEmitter();
    thread.workerData = workerData;
    thread.terminated = false;
    thread.terminate = () => {
      thread.terminated = true;
      throw new Error('terminate failed');
    };
    threads.push(thread);
    return thread;
  });
  try {
    const root = '/qwen-tree-failed-termination-case';
    // Same deadline on both walks so the retry queues behind the drain.
    const failed = systemTreeDigestOffThread(root, { deadlineMs: 5000 });
    threads[0].emit('message', { ok: false, message: 'SYSTEM_TREE_UNREADABLE', name: 'Error', code: null });
    await assert.rejects(failed, { message: 'SYSTEM_TREE_UNREADABLE' });
    assert.equal(threads[0].terminated, true, 'termination was requested despite its failure');
    assert.equal(qwenTreeDigestWorkerCount(), baseline + 1, 'capacity stays accounted for after a failed termination');
    // Termination failed and the exit may never come, so a retry is refused
    // promptly instead of waiting forever. The worker stays counted.
    const refused = systemTreeDigestOffThread(root, { deadlineMs: 5000 });
    await assert.rejects(refused, (error) => error.message === 'SYSTEM_TREE_UNREADABLE' && error.cause?.message === 'terminate failed');
    assert.equal(threads.length, 1, 'the refused retry started no thread');
    assert.equal(qwenTreeDigestWorkerCount(), baseline + 1, 'capacity stays accounted for while the exit is unconfirmed');
    // Once the exit is confirmed a later retry can start its own walk.
    threads[0].emit('exit', 1);
    const retry = systemTreeDigestOffThread(root, { deadlineMs: 5000 });
    for (let turn = 0; turn < 200 && threads.length < 2; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(threads.length, 2, 'the retry starts its own thread after exit');
    threads[1].emit('message', { ok: true, observed: 'retry-digest' });
    assert.equal(await retry, 'retry-digest');
    threads[1].emit('exit', 1);
    assert.ok(await waitForThreadsAtMost(baseline) <= baseline, 'no verifier thread leaks after a failed termination');
  } finally {
    restore();
  }
});

test('runtime shutdown cancels and joins a standalone readiness digest walk', async (t) => {
  const fx = await qwenRuntimeIdentityFixture(t);
  const runtime = createQwenRuntime({ featureDir: path.resolve('linux-features/acp-task-ui'), home: fx.home });
  const baseline = qwenTreeDigestWorkerCount();
  const { threads, restore } = scriptedTreeDigestThreads();
  try {
    const verifying = runtime.verifyRuntime({ fresh: true });
    await waitForObserved(() => threads.length >= 1);
    assert.equal(threads.length, 1, 'the standalone readiness check starts one digest thread');
    const shutting = runtime.shutdown();
    const [proof, result] = await Promise.all([verifying, shutting]);
    assert.equal(threads[0].terminated, true, 'shutdown terminates the standalone digest thread');
    assert.equal(result.confirmedEmpty, true, 'shutdown reports empty only after the digest thread exits');
    assert.equal(proof.eligible, false, 'the cancelled readiness check does not report eligible');
    assert.ok(await waitForThreadsAtMost(baseline) <= baseline, 'no digest thread outlives shutdown');
  } finally {
    restore();
  }
});

test('shutdown reports not empty after a bounded wait when a digest exit never confirms', async (t) => {
  const fx = await qwenRuntimeIdentityFixture(t);
  const runtime = createQwenRuntime({ featureDir: path.resolve('linux-features/acp-task-ui'), home: fx.home });
  const baseline = qwenTreeDigestWorkerCount();
  const threads = [];
  const restore = setQwenTreeDigestWorkerFactoryForTests((workerData) => {
    const thread = new EventEmitter();
    thread.workerData = workerData;
    thread.terminated = false;
    // Termination fails and the exit never fires. Shutdown must still
    // return in bounded time and keep the worker counted.
    thread.terminate = () => {
      thread.terminated = true;
      return Promise.reject(new Error('terminate failed'));
    };
    threads.push(thread);
    return thread;
  });
  try {
    const verifying = runtime.verifyRuntime({ fresh: true });
    await waitForObserved(() => threads.length >= 1);
    assert.equal(threads.length, 1, 'the standalone readiness check starts one digest thread');
    const result = await runtime.shutdown();
    assert.equal(threads[0].terminated, true, 'shutdown requested termination');
    assert.equal(result.confirmedEmpty, false, 'an unconfirmed exit keeps shutdown not empty');
    assert.equal(qwenTreeDigestWorkerCount(), baseline + 1, 'the worker stays counted while its exit is unconfirmed');
    const proof = await verifying;
    assert.equal(proof.eligible, false, 'the cancelled readiness check does not report eligible');
    // Cleanup: confirm the exit so later tests start from the baseline.
    threads[0].emit('exit', 1);
    assert.ok(await waitForThreadsAtMost(baseline) <= baseline, 'the worker leaves the count once its exit confirms');
  } finally {
    restore();
  }
});

test('shutdown before worker creation prevents a later worker and eligible result', async (t) => {
  const fx = await qwenRuntimeIdentityFixture(t);
  const runtime = createQwenRuntime({ featureDir: path.resolve('linux-features/acp-task-ui'), home: fx.home });
  const baseline = qwenTreeDigestWorkerCount();
  const { threads, restore } = scriptedTreeDigestThreads();
  try {
    // Shutdown is called in the filesystem gap before worker creation: the
    // verification has not reached the digest call yet. Shutdown must join
    // it through completion; when verification resumes it must see the
    // shutdown and, instead of starting a worker, return ineligible.
    const verifying = runtime.verifyRuntime({ fresh: true });
    const shutting = runtime.shutdown();
    const [proof, result] = await Promise.all([verifying, shutting]);
    assert.equal(threads.length, 0, 'no digest thread starts after shutdown begins');
    assert.equal(proof.eligible, false, 'a verification across shutdown does not report eligible');
    assert.equal(result.confirmedEmpty, true, 'shutdown reports empty after joining the early check');
    assert.equal(qwenTreeDigestWorkerCount(), baseline, 'no digest thread outlives shutdown');
  } finally {
    restore();
  }
});

test('a never-settling termination bounds the retry and keeps capacity counted', async () => {
  const baseline = qwenTreeDigestWorkerCount();
  const threads = [];
  const restore = setQwenTreeDigestWorkerFactoryForTests((workerData) => {
    const thread = new EventEmitter();
    thread.workerData = workerData;
    thread.terminated = false;
    thread.terminate = () => {
      thread.terminated = true;
      // The promise never settles and the exit never fires until the test
      // confirms it. The retry must still refuse in bounded time.
      return new Promise(() => {});
    };
    threads.push(thread);
    return thread;
  });
  try {
    const root = '/qwen-tree-never-settling-terminate-case';
    // Same deadline on both walks so the retry queues behind the drain.
    const failed = systemTreeDigestOffThread(root, { deadlineMs: 5000 });
    threads[0].emit('message', { ok: false, message: 'SYSTEM_TREE_UNREADABLE', name: 'Error', code: null });
    await assert.rejects(failed, { message: 'SYSTEM_TREE_UNREADABLE' });
    assert.equal(threads[0].terminated, true, 'termination was requested');
    assert.equal(qwenTreeDigestWorkerCount(), baseline + 1, 'capacity stays accounted for while cleanup is unconfirmed');
    const refused = systemTreeDigestOffThread(root, { deadlineMs: 5000 });
    await assert.rejects(refused, (error) => error.message === 'SYSTEM_TREE_UNREADABLE' && /cleanup|terminate/i.test(String(error.cause?.message ?? '')));
    assert.equal(threads.length, 1, 'the bounded refusal started no thread');
    assert.equal(qwenTreeDigestWorkerCount(), baseline + 1, 'the worker stays counted until its exit confirms');
    threads[0].emit('exit', 1);
    assert.ok(await waitForThreadsAtMost(baseline) <= baseline, 'the worker leaves the count once its exit confirms');
  } finally {
    restore();
  }
});

test('shutdown returns not empty in bounded time when a terminate promise never settles', async (t) => {
  const fx = await qwenRuntimeIdentityFixture(t);
  const runtime = createQwenRuntime({ featureDir: path.resolve('linux-features/acp-task-ui'), home: fx.home });
  const baseline = qwenTreeDigestWorkerCount();
  const threads = [];
  const restore = setQwenTreeDigestWorkerFactoryForTests((workerData) => {
    const thread = new EventEmitter();
    thread.workerData = workerData;
    thread.terminated = false;
    thread.terminate = () => {
      thread.terminated = true;
      return new Promise(() => {});
    };
    threads.push(thread);
    return thread;
  });
  try {
    const verifying = runtime.verifyRuntime({ fresh: true });
    await waitForObserved(() => threads.length >= 1);
    assert.equal(threads.length, 1, 'the standalone readiness check starts one digest thread');
    const result = await runtime.shutdown();
    assert.equal(threads[0].terminated, true, 'shutdown requested termination');
    assert.equal(result.confirmedEmpty, false, 'an unconfirmed cleanup keeps shutdown not empty');
    assert.equal(qwenTreeDigestWorkerCount(), baseline + 1, 'the worker stays counted while its exit is unconfirmed');
    const proof = await verifying;
    assert.equal(proof.eligible, false, 'the cancelled readiness check does not report eligible');
    threads[0].emit('exit', 1);
    assert.ok(await waitForThreadsAtMost(baseline) <= baseline, 'the worker leaves the count once its exit confirms');
  } finally {
    restore();
  }
});

test('a queued readiness retry starts no successor when shutdown begins before its predecessor exits', async (t) => {
  const fx = await qwenRuntimeIdentityFixture(t);
  const runtime = createQwenRuntime({ featureDir: path.resolve('linux-features/acp-task-ui'), home: fx.home });
  const baseline = qwenTreeDigestWorkerCount();
  const threads = [];
  const restore = setQwenTreeDigestWorkerFactoryForTests((workerData) => {
    const thread = new EventEmitter();
    thread.workerData = workerData;
    thread.terminated = false;
    // Termination succeeds immediately but the exit is delayed until the
    // test emits it, after shutdown has begun.
    thread.terminate = () => {
      thread.terminated = true;
      return Promise.resolve(1);
    };
    threads.push(thread);
    return thread;
  });
  try {
    // The first verification settles with an error so its thread drains.
    const first = runtime.verifyRuntime({ fresh: true });
    await waitForObserved(() => threads.length >= 1);
    assert.equal(threads.length, 1, 'the first readiness check starts one digest thread');
    threads[0].emit('message', { ok: false, message: 'SYSTEM_TREE_UNREADABLE', name: 'Error', code: null });
    const firstProof = await first;
    assert.equal(firstProof.eligible, false, 'the failed first check does not report eligible');
    assert.equal(qwenTreeDigestWorkerCount(), baseline + 1, 'the predecessor stays counted while its exit is unconfirmed');
    // A second verification passes admission and queues behind the drain.
    const second = runtime.verifyRuntime({ fresh: true });
    await waitForObserved(() => qwenTreeDigestQueuedRetryCount() >= 1);
    assert.equal(qwenTreeDigestQueuedRetryCount(), 1, 'the second check reached the retry queue');
    assert.equal(threads.length, 1, 'the second check queues without starting a second thread');
    const shutting = runtime.shutdown();
    // The predecessor exits after shutdown begins. The queued retry must
    // see the closed admission and start no successor worker.
    threads[0].emit('exit', 1);
    const [secondProof, result] = await Promise.all([second, shutting]);
    assert.equal(threads.length, 1, 'zero successor workers start during shutdown');
    assert.equal(secondProof.eligible, false, 'the queued check does not report eligible');
    assert.equal(result.confirmedEmpty, true, 'shutdown reports empty after the blocked retry settles');
    assert.equal(qwenTreeDigestWorkerCount(), baseline, 'no digest thread outlives shutdown');
  } finally {
    restore();
  }
});

test('shutdown cancels a successor started by another runtime instead of waiting for its result', async (t) => {
  const fx = await qwenRuntimeIdentityFixture(t);
  const closingRuntime = createQwenRuntime({ featureDir: path.resolve('linux-features/acp-task-ui'), home: fx.home });
  const otherRuntime = createQwenRuntime({ featureDir: path.resolve('linux-features/acp-task-ui'), home: fx.home });
  const baseline = qwenTreeDigestWorkerCount();
  const threads = [];
  const restore = setQwenTreeDigestWorkerFactoryForTests((workerData) => {
    const thread = new EventEmitter();
    thread.workerData = workerData;
    thread.terminated = false;
    // Termination succeeds immediately; exits are emitted manually so the
    // shutdown sweep must cancel the successor in its next pass.
    thread.terminate = () => {
      thread.terminated = true;
      return Promise.resolve(1);
    };
    threads.push(thread);
    return thread;
  });
  try {
    // The closing runtime's failed check leaves the shared digest slot draining.
    const first = closingRuntime.verifyRuntime({ fresh: true });
    await waitForObserved(() => threads.length >= 1);
    assert.equal(threads.length, 1, 'the first readiness check starts one digest thread');
    threads[0].emit('message', { ok: false, message: 'SYSTEM_TREE_UNREADABLE', name: 'Error', code: null });
    const firstProof = await first;
    assert.equal(firstProof.eligible, false, 'the failed first check does not report eligible');
    assert.equal(qwenTreeDigestWorkerCount(), baseline + 1, 'the predecessor stays counted');
    // The other runtime passes its own admission and queues behind the drain.
    const other = otherRuntime.verifyRuntime({ fresh: true });
    await waitForObserved(() => qwenTreeDigestQueuedRetryCount() >= 1);
    assert.equal(qwenTreeDigestQueuedRetryCount(), 1, 'the other runtime reached the retry queue');
    assert.equal(threads.length, 1, 'the queued check starts no second thread');
    const shutting = closingRuntime.shutdown();
    // The predecessor exits after shutdown begins. The other runtime's
    // admission is still open, so its retry starts a successor; the same
    // sweep must then cancel that successor instead of waiting for its
    // 60-second digest result.
    threads[0].emit('exit', 1);
    for (let turn = 0; turn < 200 && threads.length < 2; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(threads.length, 2, 'the other runtime started its successor during the sweep');
    assert.equal(threads[1].terminated, true, 'the sweep cancels the successor instead of joining its result');
    threads[1].emit('exit', 1);
    const [otherProof, result] = await Promise.all([other, shutting]);
    assert.equal(otherProof.eligible, false, 'the cancelled successor does not report eligible');
    assert.equal(result.confirmedEmpty, true, 'shutdown reports empty after cancelling the successor');
    assert.equal(qwenTreeDigestWorkerCount(), baseline, 'no digest thread outlives shutdown');
  } finally {
    restore();
  }
});

test('the Qwen tree digest verifier is a checked module that the feature installs', async () => {
  const { spawnSync } = await import('node:child_process');
  const workerPath = fileURLToPath(new URL('./host-qwen-tree-digest-worker.mjs', import.meta.url));
  const check = spawnSync(process.execPath, ['--check', workerPath], { encoding: 'utf8' });
  assert.equal(check.status, 0, 'the verifier module must parse');
  const feature = JSON.parse(readFileSync(new URL('./feature.json', import.meta.url), 'utf8'));
  assert.ok(feature.resources.some((resource) => resource.source === 'host-qwen-tree-digest-worker.mjs' &&
    resource.target === '.codex-linux/features/acp-task-ui/host-qwen-tree-digest-worker.mjs' && resource.mode === '0644'),
    'the feature declares the verifier so packaging installs it beside the Qwen runtime');
});

test('a Qwen tree digest timeout and budget refusal report safe runtime reasons', () => {
  assert.equal(qwenRuntimeFailureReason(Object.assign(new Error('SYSTEM_TREE_TIMEOUT'), { code: 'SYSTEM_TREE_TIMEOUT' })),
    'SYSTEM_TREE_TIMEOUT');
  assert.equal(qwenRuntimeFailureReason(new Error('SYSTEM_TREE_BUDGET_INVALID')), 'SYSTEM_TREE_BUDGET_INVALID');
});

test('shutdown bounds a verification stalled before the digest worker', { timeout: 30000 }, async (t) => {
  const fx = await qwenRuntimeIdentityFixture(t);
  const pkgPath = path.join(fx.cliRoot, 'lib', 'package.json');
  await fs.rm(pkgPath);
  const { spawnSync } = await import('node:child_process');
  const mk = spawnSync('mkfifo', [pkgPath], { encoding: 'utf8' });
  assert.equal(mk.status, 0, mk.stderr);
  const runtime = createQwenRuntime({ featureDir: path.resolve('linux-features/acp-task-ui'), home: fx.home });
  const verifying = runtime.verifyRuntime({ fresh: true });
  let unblocked = false;
  try {
    // The package read is the pre-worker filesystem step: a hung home mount
    // holds it indefinitely, and the worker sweep cannot unblock it.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const startedAt = Date.now();
    const result = await runtime.shutdown();
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 8000, `shutdown returned in ${elapsedMs}ms instead of hanging`);
    assert.equal(result.confirmedEmpty, false, 'a stalled verification keeps shutdown unconfirmed');
    const settledEarly = await Promise.race([verifying.then(() => true, () => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 100))]);
    assert.equal(settledEarly, false, 'the stalled verification remains in flight at the deadline');
    await fs.writeFile(pkgPath, JSON.stringify({ name: '@qwen-code/qwen-code', version: '1.0.0' }));
    unblocked = true;
    const proof = await verifying;
    assert.equal(proof.eligible, false, 'a verification across shutdown does not report eligible');
    const second = await runtime.shutdown();
    assert.equal(second.confirmedEmpty, true, 'the retained verification reconciles on a later shutdown');
  } finally {
    if (!unblocked) {
      const stillPending = await Promise.race([verifying.then(() => false, () => false),
        new Promise((resolve) => setTimeout(() => resolve(true), 100))]);
      if (stillPending) {
        try { await fs.writeFile(pkgPath, JSON.stringify({ name: '@qwen-code/qwen-code', version: '1.0.0' })); } catch {}
        await verifying.catch(() => {});
      }
    }
  }
});
