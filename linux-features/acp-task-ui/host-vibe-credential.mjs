// Project only the credential source selected by the host account observer.
// This module does not observe an account or authorize provider contact.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, rmdir, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const KEY = 'MISTRAL_API_KEY';
const SOURCES = new Map([
  ['vibe-home-env', null],
  ['vibe-keyring', 'ai.mistral.vibe'],
  ['vibe-legacy-keyring', 'vibe'],
]);
export const VIBE_CREDENTIAL_SOURCES = Object.freeze([...SOURCES.keys()]);
const HASH = /^[a-f0-9]{64}$/u;
const MAX_OUTPUT = 4096;
const MAX_ENV_FILE = 128 * 1024;
const READER_TIMEOUT_MS = 5_000;

function absolute(value) {
  return typeof value === 'string' && path.isAbsolute(value) && path.normalize(value) === value;
}

// Only used in host-owned account observations; never print or expose this
// credential-derived binding in a tool result or log.
export function vibeCredentialBinding(source, credential) {
  if (!SOURCES.has(source) || typeof credential !== 'string' ||
      !/^[\x21-\x7e]{1,4096}$/u.test(credential) || credential.includes('$')) {
    throw Error('VIBE_CREDENTIAL_INVALID');
  }
  return createHash('sha256').update('vibe-credential-v1\0').update(source)
    .update('\0').update(credential).digest('hex');
}

// Captured stdout is the credential. It is never included in exceptions,
// command arguments, telemetry or diagnostic output.
async function readHelper(executable, args, { home, cwd, input = 'ignore', busAddress, runtimeDir } = {}) {
  const env = { HOME: home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', NO_COLOR: '1',
    ...(busAddress ? { DBUS_SESSION_BUS_ADDRESS: busAddress } : {}),
    ...(runtimeDir ? { XDG_RUNTIME_DIR: runtimeDir } : {}) };
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(executable, args, { cwd, env, stdio: [input, 'pipe', 'pipe'] }); }
    catch { reject(Error('VIBE_CREDENTIAL_HELPER_UNAVAILABLE')); return; }
    const chunks = [];
    let bytes = 0, stderrBytes = 0, timedOut = false, excessive = false, spawnFailed = false;
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT + 2) { excessive = true; child.kill('SIGKILL'); return; }
      chunks.push(chunk);
    });
    child.stderr.on('data', chunk => { stderrBytes += chunk.length; });
    child.once('error', () => { spawnFailed = true; });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, READER_TIMEOUT_MS);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (spawnFailed || timedOut || excessive || signal ||
          (code !== 0 && !(code === 1 && stderrBytes === 0 && bytes === 0))) {
        reject(Error('VIBE_CREDENTIAL_HELPER_UNAVAILABLE')); return;
      }
      if (code === 1) { resolve(null); return; }
      const output = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/u, '');
      resolve(output || null);
    });
  });
}

async function openOwnerEnv(home) {
  const directory = path.join(home, '.vibe');
  let info;
  try { info = await lstat(directory, { bigint: true }); }
  catch (error) { if (error?.code === 'ENOENT') return null; throw Error('VIBE_CREDENTIAL_STORE_UNAVAILABLE'); }
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== BigInt(process.getuid()) || info.mode & 0o022n) {
    throw Error('VIBE_CREDENTIAL_STORE_UNSAFE');
  }
  let file;
  try { file = await open(path.join(directory, '.env'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (error?.code === 'ENOENT') return null; throw Error('VIBE_CREDENTIAL_STORE_UNAVAILABLE'); }
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || before.nlink !== 1n ||
        (before.mode & 0o077n) !== 0n || before.size > BigInt(MAX_ENV_FILE)) {
      throw Error('VIBE_CREDENTIAL_STORE_UNSAFE');
    }
    return { file, before, directory, directoryIdentity: info, filePath: path.join(directory, '.env') };
  } catch (error) { await file.close(); throw error; }
}

function unchanged(before, after) {
  return ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs']
    .every(key => before[key] === after[key]);
}

// Read exactly the selected Vibe source. The owner environment and another
// provider's key are never silently substituted for it.
async function readSelectedCredential({ home, closureRoot, source,
  busAddress = null, runtimeDir = null, oidcEnabled = false } = {}) {
  if (!absolute(home) || !absolute(closureRoot) || !SOURCES.has(source) ||
      typeof oidcEnabled !== 'boolean' ||
      (busAddress !== null && typeof busAddress !== 'string') ||
      (runtimeDir !== null && !absolute(runtimeDir))) throw Error('VIBE_CREDENTIAL_BINDING_REQUIRED');
  if (oidcEnabled) throw Error('VIBE_CREDENTIAL_OIDC_UNSUPPORTED');
  const ownerEnv = await openOwnerEnv(home);
  const command = { home, cwd: closureRoot, busAddress, runtimeDir };
  let credential = null;
  try {
    if (ownerEnv) {
      const dotenv = path.join(closureRoot, 'bin', 'dotenv');
      const get = name => readHelper(dotenv, ['--file', '/proc/self/fd/0', 'get', name],
        { ...command, input: ownerEnv.file.fd });
      const oidc = await get('VIBE_CLI_OIDC_ENABLED');
      if (/^(?:1|true)$/iu.test(oidc ?? '')) throw Error('VIBE_CREDENTIAL_OIDC_UNSUPPORTED');
      const envCredential = await get(KEY);
      if (source === 'vibe-home-env') credential = envCredential;
      else if (envCredential !== null) throw Error('VIBE_CREDENTIAL_SOURCE_CONFLICT');
      try {
        const currentDirectory = await lstat(ownerEnv.directory, { bigint: true });
        const currentFile = await lstat(ownerEnv.filePath, { bigint: true });
        if (!['dev', 'ino', 'uid', 'mode'].every(key => ownerEnv.directoryIdentity[key] === currentDirectory[key]) ||
            !unchanged(ownerEnv.before, currentFile) ||
            !unchanged(ownerEnv.before, await ownerEnv.file.stat({ bigint: true }))) throw Error();
      } catch { throw Error('VIBE_CREDENTIAL_STORE_CHANGED'); }
    }
    if (source !== 'vibe-home-env') {
      credential = await readHelper(path.join(closureRoot, 'bin', 'keyring'),
        ['get', SOURCES.get(source), KEY], command);
    }
  } finally { await ownerEnv?.file.close(); }
  if (credential === null) throw Error('VIBE_CREDENTIAL_NOT_CONFIGURED');
  // Validate the representation before any projection is created.
  vibeCredentialBinding(source, credential);
  return credential;
}

async function writeCredentialProjection(credential) {
  // Vibe 3.0.4 keys its model-catalog cache by the first 32 hex characters
  // of SHA-256(key). Keep that value inside the projection instead of exposing
  // a credential-derived identifier in a result or diagnostic.
  const catalogCacheKey = createHash('sha256').update(credential).digest('hex').slice(0, 32);
  const root = await mkdtemp(path.join(os.tmpdir(), 'vibe-auth-'));
  const file = path.join(root, '.env');
  let handle;
  try {
    const rootIdentity = await lstat(root, { bigint: true });
    handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const fileIdentity = await handle.stat({ bigint: true });
    let removed = false, fileRemoved = false;
    const projection = Object.freeze({ file,
      matchesCatalogCacheKey(value) { return value === catalogCacheKey; },
      async close() {
        if (removed) return true;
        try {
          const currentRoot = await lstat(root, { bigint: true });
          if (currentRoot.dev !== rootIdentity.dev || currentRoot.ino !== rootIdentity.ino) return false;
          if (!fileRemoved) {
            const currentFile = await lstat(file, { bigint: true });
            if (currentFile.dev !== fileIdentity.dev || currentFile.ino !== fileIdentity.ino) return false;
            await unlink(file);
            fileRemoved = true;
          }
          await rmdir(root);
          removed = true;
          return true;
        } catch { return false; }
      } });
    try {
      const escaped = credential.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
      await handle.writeFile(`${KEY}='${escaped}'\n`);
      await handle.sync();
      await handle.close(); handle = null;
      credential = null;
      return projection;
    } catch {
      try { await handle?.close(); } catch {}
      handle = null;
      const failure = Error('VIBE_CREDENTIAL_PROJECTION_FAILED');
      if (!await projection.close()) Object.defineProperty(failure, 'credentialCleanup', { value: projection });
      throw failure;
    }
  } catch (error) {
    if (error?.message === 'VIBE_CREDENTIAL_PROJECTION_FAILED') throw error;
    try { await handle?.close(); } catch {}
    try { await unlink(file); } catch {}
    try { await rmdir(root); } catch {}
    throw Error('VIBE_CREDENTIAL_PROJECTION_FAILED');
  }
}

// Production execution requires the binding supplied by a prior account
// observation. An unbound credential never becomes a session projection.
export async function projectVibeCredential(options = {}) {
  if (!HASH.test(options.expectedBinding ?? '')) throw Error('VIBE_CREDENTIAL_BINDING_REQUIRED');
  const credential = await readSelectedCredential(options);
  if (vibeCredentialBinding(options.source, credential) !== options.expectedBinding) {
    throw Error('VIBE_CREDENTIAL_BINDING_MISMATCH');
  }
  return writeCredentialProjection(credential);
}

// The account binding the confined catalogue carries. Both routes derive it here
// from the credential source and its private binding digest, so equal bindings
// mean the same owner credential, and no raw credential is involved.
export function vibeCredentialAccountBinding({ source, credentialBindingDigest } = {}) {
  return createHash('sha256').update(JSON.stringify(['vibe-credential', source, credentialBindingDigest])).digest('hex');
}

// The separately authorized initial observer needs to derive the binding from
// its exact selected source. It receives no raw credential; the digest stays
// private to the observation lane and is not an admission.
export async function projectVibeObservationCredential(options = {}) {
  const credential = await readSelectedCredential(options);
  const credentialBindingDigest = vibeCredentialBinding(options.source, credential);
  const projection = await writeCredentialProjection(credential);
  return { projection, credentialBindingDigest };
}

// Observation for the trusted-host route. The owner's credential is read in
// memory and only its source and binding digest are kept: nothing is projected
// to a file, and nothing returned carries the key itself. Sources are tried in
// the order the installed CLI resolves them: the home environment file, then the
// keyring service, then the legacy keyring service.
export async function observeVibeTrustedCredential({ home, closureRoot, busAddress = null, runtimeDir = null } = {}) {
  for (const source of SOURCES.keys()) {
    let credential;
    try {
      credential = await readSelectedCredential({ home, closureRoot, source, busAddress, runtimeDir, oidcEnabled: false });
    } catch (error) {
      if (error?.message === 'VIBE_CREDENTIAL_NOT_CONFIGURED') continue;
      throw error;
    }
    return Object.freeze({ source, credentialBindingDigest: vibeCredentialBinding(source, credential) });
  }
  throw Error('VIBE_CREDENTIAL_NOT_CONFIGURED');
}
