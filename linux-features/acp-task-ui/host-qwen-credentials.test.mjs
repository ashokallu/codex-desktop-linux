import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readQwenCredential, readQwenModels, QWEN_AUTH_ENV, QWEN_BASE_URL } from './host-qwen-credentials.mjs';
const QWEN_MODEL_ID = 'fixture-qwen-model';

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-credential-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.mkdir(path.join(home, '.qwen'), { mode: 0o700 });
  const file = path.join(home, '.qwen/settings.json');
  const data = { env: { [QWEN_AUTH_ENV]: 'FAKE_QUALIFICATION_KEY', OTHER_SECRET: 'UNRELATED' },
    model: { name: 'another-model' }, modelProviders: { openai: [{ id: QWEN_MODEL_ID,
      baseUrl: QWEN_BASE_URL, envKey: QWEN_AUTH_ENV }] } };
  const save = () => fs.writeFile(file, JSON.stringify(data), { mode: 0o600 });
  await save(); return { home, file, data, save };
}
test('only the approved Qwen model/endpoint key is projected; interactive model changes do not redirect Desktop', async t => {
  const f = await fixture(t), result = await readQwenCredential(f.home);
  assert.deepEqual(Object.keys(result).sort(), ['endpoint','key','source']);
  assert.equal(result.key, 'FAKE_QUALIFICATION_KEY'); assert.equal(result.endpoint, QWEN_BASE_URL);
  assert(!JSON.stringify(result).includes('UNRELATED'));
});
test('public stores, aliases, ambiguous routes and header injection fail closed', async t => {
  const f = await fixture(t);
  await fs.chmod(f.file, 0o644); await assert.rejects(readQwenCredential(f.home), /STORE_UNSAFE/);
  await fs.chmod(f.file, 0o600);
  f.data.modelProviders.openai.push({ ...f.data.modelProviders.openai[0] }); await f.save();
  await assert.rejects(readQwenCredential(f.home), /ROUTE_NOT_CONFIGURED/);
  f.data.modelProviders.openai.pop(); f.data.env[QWEN_AUTH_ENV] = 'bad\r\nheader'; await f.save();
  await assert.rejects(readQwenCredential(f.home), /ROUTE_NOT_CONFIGURED/);
  await fs.rename(f.file, f.file + '.saved'); await fs.symlink(f.file + '.saved', f.file);
  await assert.rejects(readQwenCredential(f.home), /STORE_UNSAFE/);
});
test('a different endpoint never becomes an automatic regional fallback', async t => {
  const f = await fixture(t); f.data.modelProviders.openai[0].baseUrl = 'https://other.example/v1'; await f.save();
  await assert.rejects(readQwenCredential(f.home), /ROUTE_NOT_CONFIGURED/);
});
test('configured models are projected without credentials and keep their individual efforts', async t => {
  const f = await fixture(t);
  f.data.modelProviders.openai.push({ id: 'deepseek-v4.1-flash', name: '[Token plan] DeepSeek Flash',
    baseUrl: QWEN_BASE_URL, envKey: QWEN_AUTH_ENV,
    capabilities: { reasoning: { efforts: ['low', 'high', 'max', 'future-effort', 'bad\nvalue'], defaultEffort: 'high' } } });
  await f.save();
  const models = await readQwenModels(f.home);
  assert.deepEqual(models.map(model => model.id), [QWEN_MODEL_ID, 'deepseek-v4.1-flash']);
  assert.deepEqual(models[1].reasoning.efforts, ['low', 'high', 'max', 'future-effort']);
  assert.equal(models[1].name, 'DeepSeek Flash');
  assert(!JSON.stringify(models).includes('FAKE_QUALIFICATION_KEY'));
  assert.equal((await readQwenCredential(f.home, 'deepseek-v4.1-flash')).endpoint, QWEN_BASE_URL);
  await assert.rejects(readQwenCredential(f.home, 'not-configured'), /ROUTE_NOT_CONFIGURED/);
});
