// Durable, non-secret cleanup obligations for projected login copies.
// A record is written before staging. After a crash, deletion is allowed only
// if no process could have spawned, cleanup was confirmed, or the host rebooted.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { withJournalLock } from './child-task-journal.mjs';

const phases = new Set(['prepared', 'spawn-possible', 'confirmed-empty']);
const idOf = stat => `${stat.dev}:${stat.ino}`;

async function privateDir(dir) {
  const info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() ||
      (info.mode & 0o077) !== 0 || await realpath(dir) !== dir) throw Error('CREDENTIAL_CLEANUP_DIRECTORY_UNSAFE');
  return idOf(info);
}

async function syncDir(dir) {
  const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

async function bootId() {
  const value = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  if (!/^[a-f0-9-]{36}$/i.test(value)) throw Error('CREDENTIAL_CLEANUP_BOOT_UNKNOWN');
  return value;
}

async function processStart(pid) {
  try {
    const line = await readFile(`/proc/${pid}/stat`, 'utf8');
    const end = line.lastIndexOf(')');
    const value = end < 0 ? null : line.slice(end + 2).trim().split(/\s+/)[19];
    if (!/^[0-9]+$/.test(value ?? '')) throw Error('CREDENTIAL_CLEANUP_PROCESS_UNKNOWN');
    return value;
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ESRCH') return null;
    throw error;
  }
}

export function createCredentialCleanupObligations({ homesRoot, profile, runParent = null, removeDatabaseCredential = null,
  readBootId = bootId, readProcessStart = processStart } = {}) {
  const profiles = {
    grok: { directory: 'grok-cleanup-obligations', credentialParts: ['grok-home'],
      credentialNames: ['auth.json', 'auth.json.host.tmp'],
      validRun: value => path.basename(value).startsWith('codex-desktop-acp-grok-') },
    agy: { directory: 'agy-cleanup-obligations', credentialParts: ['gemini', 'antigravity-acp'],
      credentialNames: ['acp_token.json', 'settings.json', 'antigravity-oauth-token'],
      validRun: value => path.isAbsolute(value) && path.normalize(value) === value &&
        /^lease-[a-f0-9]{16}$/.test(path.basename(value)),
      validNewRun: value => typeof runParent === 'string' && path.isAbsolute(runParent) && path.dirname(value) === runParent },
    opencode: { directory: 'opencode-cleanup-obligations', credentialParts: ['data', 'opencode'],
      credentialNames: ['provider-api-key'],
      validRun: value => path.basename(value).startsWith('codex-desktop-acp-opencode-') },
  };
  if (!Object.hasOwn(profiles, profile)) throw Error('CREDENTIAL_CLEANUP_PROFILE_INVALID');
  const selected = profiles[profile];
  const credentialDir = home => path.join(home, ...selected.credentialParts);
  if (typeof homesRoot !== 'string' || !path.isAbsolute(homesRoot)) throw Error('CREDENTIAL_CLEANUP_ROOT_INVALID');
  const directory = path.join(path.dirname(homesRoot), selected.directory);
  const fileFor = home => path.join(directory, createHash('sha256').update(home).digest('hex') + '.json');
  const withFileLock = (file, fn) => withJournalLock(path.join(directory, '.locks', path.basename(file, '.json')), fn);
  const sameGeneration = (a, b) => ['sessionHome', 'runRoot', 'homeIdentity', 'credentialDirIdentity',
    'runIdentity', 'ownerPid', 'ownerStart', 'bootId'].every(key => a[key] === b[key]);
  async function ensureDirectory() {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await privateDir(directory);
  }
  async function readRecord(file) {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() || info.nlink !== 1 ||
        (info.mode & 0o077) !== 0 || info.size > 4096) throw Error('CREDENTIAL_CLEANUP_RECORD_UNSAFE');
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    let data;
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.nlink !== 1)
        throw Error('CREDENTIAL_CLEANUP_RECORD_CHANGED');
      data = JSON.parse(await handle.readFile('utf8'));
    } finally { await handle.close(); }
    const keys = data && typeof data === 'object' && !Array.isArray(data) ? Object.keys(data).sort().join(',') : '';
    const oldGrok = profile === 'grok' && keys ===
      'bootId,grokHomeIdentity,homeIdentity,ownerPid,ownerStart,phase,runIdentity,runRoot,schema,sessionHome';
    const legacy = profile !== 'opencode' && keys ===
      'bootId,credentialDirIdentity,homeIdentity,ownerPid,ownerStart,phase,runIdentity,runRoot,schema,sessionHome';
    if (oldGrok) { data.credentialDirIdentity = data.grokHomeIdentity; delete data.grokHomeIdentity; data.database = null; }
    if (legacy) data.database = null;
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        (!legacy && !oldGrok && keys !== 'bootId,credentialDirIdentity,database,homeIdentity,ownerPid,ownerStart,phase,runIdentity,runRoot,schema,sessionHome') ||
        data.schema !== 1 || !phases.has(data.phase) || !Number.isSafeInteger(data.ownerPid) || data.ownerPid < 1 ||
        !/^[0-9]+$/.test(data.ownerStart ?? '') || !/^[a-f0-9-]{36}$/i.test(data.bootId ?? '') ||
        !['homeIdentity', 'credentialDirIdentity', 'runIdentity'].every(key => /^[0-9]+:[0-9]+$/.test(data[key] ?? '')) ||
        !(data.database === null || profile === 'opencode' && data.database &&
          Object.keys(data.database).sort().join(',') === 'dev,id,ino' &&
          /^[0-9a-f-]{36}$/i.test(data.database.id ?? '') &&
          Number.isSafeInteger(data.database.dev) && data.database.dev >= 0 &&
          Number.isSafeInteger(data.database.ino) && data.database.ino > 0) ||
        typeof data.sessionHome !== 'string' || path.dirname(data.sessionHome) !== homesRoot ||
        typeof data.runRoot !== 'string' || !path.isAbsolute(data.runRoot) ||
        !selected.validRun(data.runRoot) || fileFor(data.sessionHome) !== file)
      throw Error('CREDENTIAL_CLEANUP_RECORD_INVALID');
    return data;
  }
  async function writeRecord(file, data, exclusive = false) {
    const destination = exclusive ? file : `${file}.${randomUUID()}.tmp`;
    const handle = await open(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const persisted = { ...data };
    if (profile !== 'opencode') delete persisted.database;
    if (profile === 'grok') {
      persisted.grokHomeIdentity = persisted.credentialDirIdentity;
      delete persisted.credentialDirIdentity;
    }
    try { await handle.writeFile(JSON.stringify(persisted)); await handle.sync(); } finally { await handle.close(); }
    try { if (!exclusive) await rename(destination, file); await syncDir(directory); }
    catch (error) { if (!exclusive) await rm(destination, { force: true }).catch(() => {}); throw error; }
  }
  async function removeCredentials(home) {
    const credentialHome = credentialDir(home);
    for (const name of selected.credentialNames) {
      try { await rm(path.join(credentialHome, name), { force: true }); } catch { return false; }
      try { await lstat(path.join(credentialHome, name)); return false; }
      catch (error) { if (error?.code !== 'ENOENT') return false; }
    }
    return true;
  }
  async function removeDatabase(record) {
    if (record.database === null) return true;
    if (typeof removeDatabaseCredential !== 'function') return false;
    try { return await removeDatabaseCredential(record.sessionHome, record.database.id,
      { dev: record.database.dev, ino: record.database.ino }) === true; }
    catch { return false; }
  }
  async function recoverFile(file) {
    let record;
    try { record = await readRecord(file); } catch (error) { return error?.code === 'ENOENT'; }
    try {
      const currentBoot = await readBootId();
      const owner = currentBoot === record.bootId ? await readProcessStart(record.ownerPid) : null;
      if (currentBoot === record.bootId && owner === record.ownerStart) return false;
      if (currentBoot === record.bootId && record.phase === 'spawn-possible') return false;
      if (await privateDir(record.sessionHome) !== record.homeIdentity ||
          await privateDir(credentialDir(record.sessionHome)) !== record.credentialDirIdentity) return false;
      try {
        if (await privateDir(record.runRoot) !== record.runIdentity) return false;
        await rm(record.runRoot, { recursive: true });
      } catch (error) { if (error?.code !== 'ENOENT') return false; }
      if (!await removeCredentials(record.sessionHome) || !await removeDatabase(record)) return false;
      await unlink(file); await syncDir(directory);
      return true;
    } catch { return false; }
  }
  async function recoverAll({ excludeCurrentOwner = false } = {}) {
    try { await privateDir(directory); }
    catch (error) { if (error?.code === 'ENOENT') return { pending: 0 }; throw error; }
    const entries = (await readdir(directory)).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
    let pending = 0;
    for (const name of entries) {
      const file = path.join(directory, name);
      const settled = await withFileLock(file, async () => {
        if (await recoverFile(file)) return true;
        if (excludeCurrentOwner) {
          try {
            const record = await readRecord(file);
            if (record.ownerPid === process.pid && record.bootId === await readBootId() &&
                record.ownerStart === await readProcessStart(process.pid)) return true;
          } catch { /* A malformed or unreadable obligation remains pending. */ }
        }
        return false;
      });
      if (!settled) pending++;
    }
    return { pending };
  }
  async function begin(sessionHome, runRoot) {
    await ensureDirectory();
    const file = fileFor(sessionHome);
    return withFileLock(file, async () => {
      try { await lstat(file); if (!await recoverFile(file)) throw Error('CREDENTIAL_CLEANUP_PREVIOUS_UNCONFIRMED'); }
      catch (error) { if (error?.code !== 'ENOENT') throw error; }
      if (path.dirname(sessionHome) !== homesRoot || !path.isAbsolute(runRoot) || !selected.validRun(runRoot) ||
          selected.validNewRun && !selected.validNewRun(runRoot)) throw Error('CREDENTIAL_CLEANUP_HOME_INVALID');
      const record = { schema: 1, phase: 'prepared', sessionHome, runRoot, database: null,
        homeIdentity: await privateDir(sessionHome), credentialDirIdentity: await privateDir(credentialDir(sessionHome)),
        runIdentity: await privateDir(runRoot), bootId: await readBootId(), ownerPid: process.pid,
        ownerStart: await readProcessStart(process.pid) };
      if (record.ownerStart === null) throw Error('CREDENTIAL_CLEANUP_OWNER_UNKNOWN');
      await writeRecord(file, record, true);
      let closed = false;
      return Object.freeze({
        async recordDatabase(id, identity) {
          if (closed || profile !== 'opencode' || !/^[0-9a-f-]{36}$/i.test(id ?? '') ||
              !Number.isSafeInteger(identity?.dev) || identity.dev < 0 ||
              !Number.isSafeInteger(identity?.ino) || identity.ino < 1) throw Error('CREDENTIAL_CLEANUP_DATABASE_INVALID');
          return withFileLock(file, async () => {
            const current = await readRecord(file);
            if (!sameGeneration(current, record) || current.database !== null) throw Error('CREDENTIAL_CLEANUP_OWNER_CHANGED');
            record.database = { id, dev: identity.dev, ino: identity.ino };
            await writeRecord(file, record);
          });
        },
        async advance(phase) {
          if (closed || !phases.has(phase)) throw Error('CREDENTIAL_CLEANUP_STATE_INVALID');
          return withFileLock(file, async () => {
            const current = await readRecord(file);
            if (!sameGeneration(current, record)) throw Error('CREDENTIAL_CLEANUP_OWNER_CHANGED');
            if (phase === 'spawn-possible' && current.phase !== 'prepared') throw Error('CREDENTIAL_CLEANUP_STATE_INVALID');
            record.phase = phase;
            await writeRecord(file, record);
          });
        },
        async settle() {
          if (closed) return;
          return withFileLock(file, async () => {
            const current = await readRecord(file);
            if (!sameGeneration(current, record) || current.phase !== 'confirmed-empty') throw Error('CREDENTIAL_CLEANUP_NOT_PROVEN');
            if (await privateDir(record.sessionHome) !== record.homeIdentity ||
                await privateDir(credentialDir(record.sessionHome)) !== record.credentialDirIdentity)
              throw Error('CREDENTIAL_CLEANUP_HOME_CHANGED');
            for (const target of [record.runRoot, ...selected.credentialNames.map(name => path.join(credentialDir(record.sessionHome), name))]) {
              try { await lstat(target); throw Error('CREDENTIAL_CLEANUP_FILES_REMAIN'); }
              catch (error) { if (error?.code !== 'ENOENT') throw error; }
            }
            if (!await removeDatabase(current)) throw Error('CREDENTIAL_CLEANUP_DATABASE_REMAINS');
            await unlink(file); await syncDir(directory); closed = true;
          });
        },
      });
    });
  }
  return Object.freeze({ begin, recoverAll });
}
