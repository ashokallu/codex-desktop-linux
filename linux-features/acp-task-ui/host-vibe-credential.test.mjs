import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { projectVibeCredential, projectVibeObservationCredential, vibeCredentialBinding } from './host-vibe-credential.mjs';

const ENV_KEY = 'synthetic-env-key';
const KEYRING_KEY = 'synthetic-keyring-key';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vibe-credential-test-'));
  const home = path.join(root, 'home'), closureRoot = path.join(root, 'closure');
  await mkdir(path.join(home, '.vibe'), { recursive: true, mode: 0o700 });
  await mkdir(path.join(closureRoot, 'bin'), { recursive: true, mode: 0o700 });
  // Synthetic executables never consult the owner's home or a real keyring.
  const dotenv = `#!${process.execPath}\nconst fs = require('node:fs');\n` +
    `const values = Object.fromEntries(fs.readFileSync('/proc/self/fd/0', 'utf8').split('\\n')` +
    `.filter(x => x.includes('=')).map(x => [x.slice(0,x.indexOf('=')),x.slice(x.indexOf('=')+1)]));\n` +
    `const value = values[process.argv.at(-1)]; if (!value) process.exit(1); process.stdout.write(value+'\\n');\n`;
  const keyring = `#!${process.execPath}\nif (process.argv[3] !== 'ai.mistral.vibe') process.exit(1);\n` +
    `process.stdout.write(${JSON.stringify(KEYRING_KEY)}+'\\n');\n`;
  await writeFile(path.join(closureRoot, 'bin', 'dotenv'), dotenv, { mode: 0o700 });
  await writeFile(path.join(closureRoot, 'bin', 'keyring'), keyring, { mode: 0o700 });
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, home, closureRoot, envFile: path.join(home, '.vibe', '.env') };
}

test('projects only the observed Vibe home credential and removes the private copy', async t => {
  const f = await fixture(t);
  await writeFile(f.envFile, `MISTRAL_API_KEY=${ENV_KEY}\n`, { mode: 0o600 });
  const source = 'vibe-home-env';
  const projected = await projectVibeCredential({ home: f.home, closureRoot: f.closureRoot,
    source, expectedBinding: vibeCredentialBinding(source, ENV_KEY) });
  assert.equal((await stat(projected.file)).mode & 0o777, 0o600);
  assert.equal(await readFile(projected.file, 'utf8'), `MISTRAL_API_KEY='${ENV_KEY}'\n`);
  assert.equal(projected.matchesCatalogCacheKey(createHash('sha256').update(ENV_KEY).digest('hex').slice(0, 32)), true);
  assert.equal(projected.matchesCatalogCacheKey('0'.repeat(32)), false);
  assert.equal(await projected.close(), true);
  assert.equal(await projected.close(), true);
  await assert.rejects(stat(projected.file), { code: 'ENOENT' });
});

test('the initial observation obtains a private binding from the selected synthetic source', async t => {
  const f = await fixture(t);
  await writeFile(f.envFile, `MISTRAL_API_KEY=${ENV_KEY}\n`, { mode: 0o600 });
  const result = await projectVibeObservationCredential({ home: f.home, closureRoot: f.closureRoot,
    source: 'vibe-home-env' });
  assert.equal(result.credentialBindingDigest, vibeCredentialBinding('vibe-home-env', ENV_KEY));
  assert.equal(JSON.stringify(result).includes(ENV_KEY), false);
  assert.equal(await result.projection.close(), true);
});

test('uses only the selected keyring source and refuses a different credential', async t => {
  const f = await fixture(t);
  const source = 'vibe-keyring';
  const projected = await projectVibeCredential({ home: f.home, closureRoot: f.closureRoot,
    source, expectedBinding: vibeCredentialBinding(source, KEYRING_KEY) });
  assert.equal(await readFile(projected.file, 'utf8'), `MISTRAL_API_KEY='${KEYRING_KEY}'\n`);
  assert.equal(await projected.close(), true);
  await assert.rejects(projectVibeCredential({ home: f.home, closureRoot: f.closureRoot,
    source, expectedBinding: vibeCredentialBinding(source, 'different-synthetic-key') }),
  /VIBE_CREDENTIAL_BINDING_MISMATCH/u);
  await assert.rejects(projectVibeCredential({ home: f.home, closureRoot: f.closureRoot,
    source: 'vibe-home-env', expectedBinding: vibeCredentialBinding('vibe-home-env', ENV_KEY) }),
  /VIBE_CREDENTIAL_NOT_CONFIGURED/u);
});

test('refuses OIDC and an environment file that conflicts with a selected keyring', async t => {
  const f = await fixture(t);
  const source = 'vibe-keyring';
  const request = { home: f.home, closureRoot: f.closureRoot, source,
    expectedBinding: vibeCredentialBinding(source, KEYRING_KEY) };
  await assert.rejects(projectVibeCredential({ ...request, oidcEnabled: true }), /VIBE_CREDENTIAL_OIDC_UNSUPPORTED/u);
  await writeFile(f.envFile, 'VIBE_CLI_OIDC_ENABLED=true\n', { mode: 0o600 });
  await assert.rejects(projectVibeCredential(request), /VIBE_CREDENTIAL_OIDC_UNSUPPORTED/u);
  await writeFile(f.envFile, `MISTRAL_API_KEY=${ENV_KEY}\n`, { mode: 0o600 });
  await assert.rejects(projectVibeCredential(request), /VIBE_CREDENTIAL_SOURCE_CONFLICT/u);
});

test('refuses a credential file readable by other users', async t => {
  const f = await fixture(t);
  await writeFile(f.envFile, `MISTRAL_API_KEY=${ENV_KEY}\n`, { mode: 0o644 });
  await chmod(f.envFile, 0o644);
  const source = 'vibe-home-env';
  await assert.rejects(projectVibeCredential({ home: f.home, closureRoot: f.closureRoot,
    source, expectedBinding: vibeCredentialBinding(source, ENV_KEY) }), /VIBE_CREDENTIAL_STORE_UNSAFE/u);
});

test('does not project an old credential after its Vibe environment file is replaced', async t => {
  const f = await fixture(t);
  await writeFile(f.envFile, `MISTRAL_API_KEY=${ENV_KEY}\n`, { mode: 0o600 });
  const dotenv = `#!${process.execPath}\nconst fs = require('node:fs'), path = require('node:path');\n` +
    `if (process.argv.at(-1) !== 'MISTRAL_API_KEY') process.exit(1);\n` +
    `const value = fs.readFileSync('/proc/self/fd/0', 'utf8').trim().split('=')[1];\n` +
    `const file = path.join(process.env.HOME,'.vibe','.env'); fs.renameSync(file,file+'.old');\n` +
    `fs.writeFileSync(file,'MISTRAL_API_KEY=new-synthetic-key\\n',{mode:0o600}); process.stdout.write(value+'\\n');\n`;
  await writeFile(path.join(f.closureRoot, 'bin', 'dotenv'), dotenv, { mode: 0o700 });
  const source = 'vibe-home-env';
  await assert.rejects(projectVibeCredential({ home: f.home, closureRoot: f.closureRoot,
    source, expectedBinding: vibeCredentialBinding(source, ENV_KEY) }), /VIBE_CREDENTIAL_STORE_CHANGED/u);
});
