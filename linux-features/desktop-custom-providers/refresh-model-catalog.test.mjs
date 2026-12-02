import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { refreshCatalog, freshNative, prepareCatalog } from './refresh-model-catalog.mjs';

const now = Date.now();
const native = { models: [
  { slug: 'gpt-6.1-sol', context_window: 500000, max_context_window: 872000,
    effective_context_window_percent: 95, base_instructions: 'native instructions', service_tiers: ['priority'] },
  { slug: 'new-native-model', context_window: 500000 },
] };
const custom = { slug: 'custom-family-model', context_window: 1048576, tools: { freeform: true }, unknown_future_field: ['preserve'] };
const base = { owner_field: 'preserve', models: [
  { slug: 'gpt-6.1-sol', context_window: 272000 }, { slug: 'retired-native-model', context_window: 272000 }, custom,
] };
const routing = { model_providers: { [custom.slug]: 'custom-provider' } };
const cache = () => ({ ...native, fetched_at: new Date(now).toISOString(), identity: 'account-cache-identity', client_version: '0.164.0' });

test('native refresh replaces complete OpenAI metadata, adds and retires models, preserves custom objects', () => {
  const result = refreshCatalog(base, native, routing);
  assert.equal(result.owner_field, base.owner_field);
  assert.equal(result.models[0], native.models[0]);
  assert.equal(result.models[0].context_window * result.models[0].effective_context_window_percent / 100, 475000);
  assert.deepEqual(result.models.map(m => m.slug), ['gpt-6.1-sol', 'new-native-model', custom.slug]);
  assert.equal(result.models.at(-1), custom);
  assert.equal(base.models[0].context_window, 272000);
});

test('reject duplicate, incomplete, conflicting or empty refreshed metadata', () => {
  for (const value of [{ models: [] }, {}, { models: [native.models[0], native.models[0]] },
    { models: [{ slug: custom.slug, context_window: 10 }] }, { models: [{ slug: 'broken' }] }]) {
    assert.throws(() => refreshCatalog(base, value, routing));
  }
  assert.throws(() => refreshCatalog(base, native, { model_providers: { missing: 'custom' } }));
  assert.throws(() => refreshCatalog(base, native, { model_providers: { custom: null } }));
});

test('only fresh native-cache metadata can replace the snapshot; filled instructions are accepted', () => {
  const value = cache(); value.models = structuredClone(value.models); value.models[0].base_instructions = null;
  assert.equal(freshNative(native, value, now).models, native.models);
  for (const change of [{ fetched_at: new Date(now - 300001).toISOString() },
    { fetched_at: new Date(now + 60001).toISOString() }, { fetched_at: 'invalid' }, { identity: undefined },
    { models: [{ slug: 'gpt-6.1-sol', context_window: 272000 }] }]) {
    assert.throws(() => freshNative(native, { ...cache(), ...change }, now));
  }
});

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'catalog-refresh-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const catalog = path.join(home, 'desktop-models.json');
  const write = (name, value) => fs.writeFile(path.join(home, name), JSON.stringify(value), { mode: 0o600 });
  await write('desktop-models.json', base); await write('desktop-model-providers.json', routing); await write('models_cache.json', cache());
  const warnings = [], calls = [];
  const options = { home, catalog, cli: path.join(home, 'codex'), now: () => now, warn: message => warnings.push(message),
    run: async (cli, args, limits) => { calls.push({ cli, args, limits }); return { stdout: JSON.stringify(native) }; } };
  return { home, catalog, write, warnings, calls, options };
}

test('launch generates an owner-only atomic catalog without changing source catalog, routing or auth', async t => {
  const h = await fixture(t);
  await fs.chmod(path.join(h.home, 'models_cache.json'), 0o664); // Native CLI honors the owner's umask.
  await h.write('auth.json', { fixture: 'do-not-touch' });
  const originals = await Promise.all(['desktop-models.json', 'desktop-model-providers.json', 'auth.json'].map(f => fs.readFile(path.join(h.home, f))));
  const output = await prepareCatalog(h.options);
  assert.equal(output, path.join(h.home, 'desktop-model-catalog/models.json'));
  assert.deepEqual(JSON.parse(await fs.readFile(output)), refreshCatalog(base, native, routing));
  assert.equal((await fs.stat(output)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.dirname(output))).mode & 0o777, 0o700);
  assert.deepEqual(await Promise.all(['desktop-models.json', 'desktop-model-providers.json', 'auth.json'].map(f => fs.readFile(path.join(h.home, f)))), originals);
  assert.deepEqual(h.calls[0].args, ['-c', 'model_provider="openai"', 'debug', 'models']);
  assert.equal(h.calls[0].limits.timeout, 15000);
  assert.equal(h.calls.length, 1); assert.equal(h.warnings.length, 0);
  assert.deepEqual((await fs.readdir(path.dirname(output))).sort(), ['models.json', 'openai.json']);
});

test('offline launch retains the last verified native snapshot and merges current custom edits', async t => {
  const h = await fixture(t); await prepareCatalog(h.options);
  const changed = structuredClone(base); changed.models.at(-1).context_window = 999999;
  await h.write('desktop-models.json', changed);
  h.options.run = async () => { throw Error('network diagnostic containing SECRET'); };
  const output = await prepareCatalog(h.options); const result = JSON.parse(await fs.readFile(output));
  assert.equal(result.models[0].context_window, 500000);
  assert.equal(result.models.at(-1).context_window, 999999);
  assert.match(h.warnings[0], /last-known/); assert.doesNotMatch(h.warnings.join(), /SECRET/);
});

test('a cold offline or malformed refresh preserves the owner catalog with a sanitized warning', async t => {
  const h = await fixture(t);
  for (const stdout of ['not-json SECRET', JSON.stringify({ models: [] }), JSON.stringify(base)]) {
    h.options.run = async () => ({ stdout });
    assert.equal(await prepareCatalog(h.options), h.catalog);
  }
  assert.equal(JSON.parse(await fs.readFile(h.catalog)).models[0].context_window, 272000);
  assert.equal(h.warnings.length, 3); assert.doesNotMatch(h.warnings.join(), /SECRET/);
});

test('untrusted catalog, cache-directory and output symlinks cannot be followed or overwritten', async t => {
  const h = await fixture(t);
  const target = path.join(h.home, 'untouched'); await fs.writeFile(target, 'canary');
  const directory = path.join(h.home, 'desktop-model-catalog');
  await fs.symlink(h.home, directory);
  await assert.rejects(prepareCatalog(h.options));
  await fs.unlink(directory); await fs.mkdir(directory, { mode: 0o700 });
  await fs.symlink(target, path.join(directory, 'models.json'));
  await assert.rejects(prepareCatalog(h.options));
  assert.equal(await fs.readFile(target, 'utf8'), 'canary');
  await fs.unlink(h.catalog); await fs.symlink(target, h.catalog);
  await assert.rejects(prepareCatalog(h.options));
  assert.equal(await fs.readFile(target, 'utf8'), 'canary');
});

test('actual headless metadata command is bounded, refreshes on each launch and never invokes inference', async t => {
  const h = await fixture(t);
  const marker = path.join(h.home, 'metadata-only.calls');
  await fs.writeFile(h.options.cli, `#!${process.execPath}\nimport fs from 'node:fs';\n` +
    `if(JSON.stringify(process.argv.slice(2))!==${JSON.stringify(JSON.stringify(['-c', 'model_provider="openai"', 'debug', 'models']))})process.exit(99);\n` +
    `fs.appendFileSync(${JSON.stringify(marker)},'metadata\\n');console.log(${JSON.stringify(JSON.stringify(native))});\n`, { mode: 0o700 });
  // Extensionless scripts run as CommonJS unless the fixture uses explicit module syntax.
  let source = await fs.readFile(h.options.cli, 'utf8'); source = source.replace("import fs from 'node:fs';", "const fs=require('node:fs');");
  await fs.writeFile(h.options.cli, source);
  delete h.options.run;
  await prepareCatalog(h.options); await prepareCatalog(h.options);
  assert.equal(await fs.readFile(marker, 'utf8'), 'metadata\nmetadata\n');
  await fs.writeFile(h.options.cli, `#!${process.execPath}\nsetInterval(()=>{},1000);\n`);
  const start = Date.now();
  assert.equal(await prepareCatalog({ ...h.options, timeout: 100 }), path.join(h.home, 'desktop-model-catalog/models.json'));
  assert(Date.now() - start < 2000); assert.equal(h.warnings.length, 1);
});

test('the packaged wrapper passes the refreshed catalog after all native app-server flags', async t => {
  const h = await fixture(t);
  const app = path.join(h.home, 'app');
  const feature = path.join(app, '.codex-linux/features/desktop-custom-providers');
  const bin = path.join(app, 'resources/cua_node/bin');
  await fs.mkdir(feature, { recursive: true }); await fs.mkdir(bin, { recursive: true });
  await fs.symlink(process.execPath, path.join(bin, 'node'));
  for (const file of ['refresh-model-catalog.mjs', 'desktop-cli-launch.mjs', 'session-cache-profiles.js', 'codex-desktop-provider.sh']) {
    await fs.copyFile(new URL(file, import.meta.url), path.join(feature, file));
  }
  await h.write('desktop-model-providers.json', { ...routing, providers: [] });
  const cli = path.join(app, 'resources/codex');
  await fs.writeFile(cli, `#!${process.execPath}\nconst args=process.argv.slice(2);\n` +
    `console.log(args.includes('debug')?${JSON.stringify(JSON.stringify(native))}:JSON.stringify(args));\n`, { mode: 0o700 });
  const args = ['app-server', '--listen', 'stdio://', '-c', 'features.code_mode_host=true'];
  const result = await promisify(execFile)('bash', [path.join(feature, 'codex-desktop-provider.sh'), ...args], {
    env: { ...process.env, CODEX_HOME: h.home, CODEX_LINUX_APP_DIR: app, XDG_CONFIG_HOME: path.join(h.home, 'config') },
  });
  assert.equal(result.stderr, '');
  const output = path.join(h.home, 'desktop-model-catalog/models.json');
  assert.deepEqual(JSON.parse(result.stdout), [...args, '-c', `model_catalog_json=${JSON.stringify(output)}`]);
  const actual = JSON.parse(await fs.readFile(output));
  assert.equal(actual.models[0].context_window, 500000);
  assert.deepEqual(actual.models.at(-1), custom);
});
