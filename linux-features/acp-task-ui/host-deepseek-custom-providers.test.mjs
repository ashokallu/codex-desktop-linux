import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { deepSeekCustomEndpoint, deepSeekGuestCustomProviders, deepSeekProviderDigest,
  normalizeDeepSeekProviderProfiles, readDeepSeekProviderProfiles } from './host-deepseek-custom-providers.mjs';
import { deepSeekProfilePatch, parseDeepSeekCredential, readDeepSeekApiKey } from './host-deepseek-runtime.mjs';

const provider = (api = 'openai-completions') => ({
  displayName: 'Example provider', api, baseURL: 'https://fixture.example/v1',
  compat: { supportsDeveloperRole: false },
  apiKeyEnv: 'FIXTURE_CUSTOM_KEY', headers: { 'x-fixture-auth': 'private-header' },
  models: [{ id: 'same-model', name: 'Example model', contextWindow: 1000 }],
});

test('custom provider catalog preserves model identity without placing secrets or endpoints in the guest', () => {
  const result = normalizeDeepSeekProviderProfiles({ 'fixture-one': provider(), 'fixture-two': provider('openai-responses') });
  assert.deepEqual(result.publicRows.map(row => row.id), ['fixture-one/same-model', 'fixture-two/same-model']);
  assert.equal(result.omitted, 0);
  assert.notEqual(deepSeekProviderDigest(result.providers['fixture-one']), deepSeekProviderDigest({ ...result.providers['fixture-one'], baseURL: 'https://other.example/v1' }));
  const guest = deepSeekGuestCustomProviders(result.providers, 'http://127.0.0.1:38127');
  assert.equal(guest['fixture-one'].baseURL, 'http://127.0.0.1:38127/custom/fixture-one');
  assert.equal(guest['fixture-two'].api, 'openai-responses');
  assert.equal(guest['fixture-one'].apiKeyEnv, 'DEEPSEEK_API_KEY');
  assert.equal(guest['fixture-one'].streamIdleTimeoutMs, 2_147_483_647);
  assert.equal(guest['fixture-one'].compat.supportsDeveloperRole, false);
  assert.equal(guest['fixture-one'].headers, undefined);
  for (const secret of ['private-header', 'FIXTURE_CUSTOM_KEY', 'fixture.example'])
    assert.equal(JSON.stringify(deepSeekProfilePatch({ customProviders: result.providers })).includes(secret), false);
});

test('an owner-specified custom provider stream timeout remains intact', () => {
  const guest = deepSeekGuestCustomProviders({ fixture: { ...provider(), streamIdleTimeoutMs: 360_000 } },
    'http://127.0.0.1:38127');
  assert.equal(guest.fixture.streamIdleTimeoutMs, 360_000);
});

test('unsupported or unsafe provider definitions do not enter the catalog', () => {
  const result = normalizeDeepSeekProviderProfiles({
    valid: provider(),
    insecure: { ...provider(), baseURL: 'http://remote.example/v1' },
    badheader: { ...provider(), headers: { Authorization: 'secret' } },
    badref: { ...provider(), apiKeyEnv: 'invalid ref' },
    unsupported: { ...provider(), api: 'unknown-api' },
    missingmodels: { ...provider(), models: [] },
  });
  assert.deepEqual(Object.keys(result.providers), ['valid']);
  assert.equal(result.omitted, 5);
  assert.equal(deepSeekCustomEndpoint('https://fixture.example/v1/', 'openai-completions'), 'https://fixture.example/v1/chat/completions');
  assert.equal(deepSeekCustomEndpoint('https://fixture.example/v1', 'openai-responses'), 'https://fixture.example/v1/responses');
  assert.equal(deepSeekCustomEndpoint('https://fixture.example/v1', 'anthropic-messages'), 'https://fixture.example/v1/messages');
  assert.equal(deepSeekCustomEndpoint('https://fixture.example', 'anthropic-messages'), 'https://fixture.example/v1/messages');
  assert.equal(deepSeekCustomEndpoint('https://user:pass@fixture.example/v1', 'openai-completions'), null);
});

test('web profile is read from an owner-controlled file and missing profiles are optional', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ds-profile-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const parse = async value => { assert.equal(value, 'fixture-profile'); return { fixture: provider() }; };
  assert.deepEqual((await readDeepSeekProviderProfiles({ home, parse })).publicRows, []);
  const dir = path.join(home, '.dsh/profiles/web');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'cordis.patch.yml');
  await writeFile(file, 'fixture-profile', { mode: 0o600 });
  const result = await readDeepSeekProviderProfiles({ home, parse });
  assert.equal(result.publicRows[0].id, 'fixture/same-model');
  assert.match(result.sourceDigest, /^[a-f0-9]{64}$/u);
  assert.equal(result.sourceBytes, undefined, 'profile bytes stay out of the ordinary catalog result');
  const source = await readDeepSeekProviderProfiles({ home, parse, includeSourceBytes: true });
  assert.equal(source.sourceBytes.toString(), 'fixture-profile');
  await chmod(file, 0o644);
  await assert.rejects(readDeepSeekProviderProfiles({ home, parse }), /private owner-controlled/u);
  await chmod(file, 0o666);
  await assert.rejects(readDeepSeekProviderProfiles({ home, parse }), /owner-controlled/u);
  await chmod(file, 0o600);
  await rm(file);
  await symlink('/dev/null', file);
  await assert.rejects(readDeepSeekProviderProfiles({ home, parse }), /could not be read/u);
});

test('credential lookup selects only the configured provider reference and permits an environment fallback', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ds-custom-key-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const credential = path.join(home, 'credentials.yml');
  await writeFile(credential, 'refs:\n  DEEPSEEK_API_KEY: official-fixture\n  FIXTURE_CUSTOM_KEY: custom-fixture\n', { mode: 0o600 });
  assert.equal(parseDeepSeekCredential(await (await import('node:fs/promises')).readFile(credential, 'utf8'), 'FIXTURE_CUSTOM_KEY'), 'custom-fixture');
  assert.equal(await readDeepSeekApiKey({ credential }, 'FIXTURE_CUSTOM_KEY', { FIXTURE_CUSTOM_KEY: 'fallback' }), 'custom-fixture');
  assert.equal(await readDeepSeekApiKey({ credential }, 'OTHER_KEY', { OTHER_KEY: 'fallback' }), 'fallback');
  await assert.rejects(readDeepSeekApiKey({ credential }, 'OTHER_KEY', {}), /selected provider API key/u);
});
