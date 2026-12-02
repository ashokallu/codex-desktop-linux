import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultMuseAuthFile, loadMuseCredential, loadMuseMetaApiKey } from './muse-credential.mjs';

const API_KEY = 'a'.repeat(48);
const ACCESS_TOKEN = 't'.repeat(280);

function stageAuthFile(meta) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-credential-test-'));
  const file = path.join(dir, 'auth.json');
  fs.writeFileSync(file, JSON.stringify({ schema_version: 1, providers: { meta } }), { mode: 0o600 });
  return file;
}

test('Muse login session prefers the OAuth access token over a lingering API key', async () => {
  const file = stageAuthFile({ api_key: API_KEY, access_token: ACCESS_TOKEN, mechanism: 'oauth' });
  try {
    assert.deepEqual(await loadMuseCredential(file), { credential: ACCESS_TOKEN, mechanism: 'oauth' });
  } finally { fs.rmSync(path.dirname(file), { recursive: true }); }
});

test('Muse credential without a login session keeps the API-key behavior', async () => {
  for (const meta of [{ api_key: API_KEY }, { api_key: API_KEY, mechanism: 'api-key' },
      { api_key: API_KEY, mechanism: 'other', access_token: ACCESS_TOKEN }]) {
    const file = stageAuthFile(meta);
    try {
      assert.deepEqual(await loadMuseCredential(file), { credential: API_KEY, mechanism: 'api-key' });
    } finally { fs.rmSync(path.dirname(file), { recursive: true }); }
  }
});

test('Muse OAuth session without a usable access token fails closed, never falls back', async () => {
  for (const meta of [{ mechanism: 'oauth', api_key: API_KEY },
      { mechanism: 'oauth', api_key: API_KEY, access_token: 'short' },
      { mechanism: 'oauth', api_key: API_KEY, access_token: 'has space inside the token body' }]) {
    const file = stageAuthFile(meta);
    try {
      await assert.rejects(loadMuseCredential(file), /no usable access token/);
    } finally { fs.rmSync(path.dirname(file), { recursive: true }); }
  }
});

test('Muse credential errors name the owner recovery', async () => {
  const missing = stageAuthFile({});
  try {
    await assert.rejects(loadMuseCredential(missing), /Muse Meta API key is missing/);
    await assert.rejects(loadMuseMetaApiKey(missing), /Muse Meta API key is missing/);
  } finally { fs.rmSync(path.dirname(missing), { recursive: true }); }
});

test('Muse API-key loader stays directly reusable beside the selector', async () => {
  const file = stageAuthFile({ api_key: API_KEY, access_token: ACCESS_TOKEN, mechanism: 'oauth' });
  try {
    assert.equal(await loadMuseMetaApiKey(file), API_KEY);
  } finally { fs.rmSync(path.dirname(file), { recursive: true }); }
});

test('Muse credential refuses a group-readable auth file', async () => {
  const file = stageAuthFile({ api_key: API_KEY });
  try {
    fs.chmodSync(file, 0o640);
    await assert.rejects(loadMuseCredential(file), /private owner-only/);
    await assert.rejects(loadMuseMetaApiKey(file), /private owner-only/);
  } finally { fs.rmSync(path.dirname(file), { recursive: true }); }
});

test('Muse default auth file follows XDG config home', () => {
  assert.equal(defaultMuseAuthFile({ XDG_CONFIG_HOME: '/tmp/xdg' }), '/tmp/xdg/muse/auth.json');
  assert.equal(defaultMuseAuthFile({}), path.join(os.homedir(), '.config/muse/auth.json'));
});
