import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export const STANDARD_WAIT_SECONDS = 600;
export const SLOW_WAIT_SECONDS = 1800;
const MAX_ENTRIES = 256, MAX_BYTES = 128 * 1024;
const validKind = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value);
const validModel = value => typeof value === 'string' && value.length > 0 && value.length <= 256 &&
  value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);

// This preference affects observation timing only; it grants no ACP access.
export function createModelWaitPreferences(rootDir, ownerUid = process.getuid()) {
  if (!path.isAbsolute(rootDir ?? '')) throw Error('Model wait preference root is invalid');
  const directory = path.join(path.resolve(rootDir), 'model-wait-preferences');
  const file = path.join(directory, 'slow-models.json');
  function checkedDirectory(create = false) {
    if (!existsSync(directory)) {
      if (!create) return false;
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== ownerUid ||
        (info.mode & 0o077) !== 0 || realpathSync(directory) !== directory)
      throw Error('Model wait preference directory is unsafe');
    return true;
  }
  function read() {
    if (!checkedDirectory()) return [];
    let info;
    try { info = lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== ownerUid || info.nlink !== 1 ||
        (info.mode & 0o077) !== 0 || info.size > MAX_BYTES) throw Error('Model wait preferences are unsafe');
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    let bytes;
    try {
      const opened = fstatSync(fd);
      if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size)
        throw Error('Model wait preferences changed while reading');
      bytes = readFileSync(fd);
      const after = fstatSync(fd);
      if (bytes.length > MAX_BYTES || after.size !== info.size || after.mtimeMs !== info.mtimeMs)
        throw Error('Model wait preferences changed while reading');
    } finally { closeSync(fd); }
    const record = JSON.parse(bytes.toString('utf8'));
    if (!record || record.version !== 1 || !Array.isArray(record.models) || record.models.length > MAX_ENTRIES ||
        record.models.some(item => !validKind(item?.kind) || !validModel(item?.modelId)) ||
        new Set(record.models.map(item => JSON.stringify([item.kind, item.modelId]))).size !== record.models.length)
      throw Error('Model wait preferences are invalid');
    return record.models.map(({ kind, modelId }) => ({ kind, modelId }));
  }
  function set(kind, modelId, slow) {
    if (!validKind(kind) || !validModel(modelId) || typeof slow !== 'boolean')
      throw Error('Choose an exact agent and model');
    checkedDirectory(true);
    const models = read().filter(item => item.kind !== kind || item.modelId !== modelId);
    if (slow) models.push({ kind, modelId });
    if (models.length > MAX_ENTRIES) throw Error('Too many slow models');
    const data = Buffer.from(JSON.stringify({ version: 1, models }) + '\n');
    if (data.length > MAX_BYTES) throw Error('Model wait preferences are too large');
    const temporary = path.join(directory, `.pending-${process.pid}-${randomUUID()}`);
    let fd = null, renamed = false;
    try {
      fd = openSync(temporary, 'wx', 0o600);
      writeFileSync(fd, data); fsyncSync(fd); closeSync(fd); fd = null;
      renameSync(temporary, file); renamed = true;
      const directoryFd = openSync(directory, 'r');
      try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
      return read();
    } finally {
      if (fd !== null) closeSync(fd);
      if (!renamed) try { unlinkSync(temporary); } catch {}
    }
  }
  function recommended(kind, modelId) {
    try { return read().some(item => item.kind === kind && item.modelId === modelId)
      ? SLOW_WAIT_SECONDS : STANDARD_WAIT_SECONDS; }
    catch { return STANDARD_WAIT_SECONDS; }
  }
  return Object.freeze({ read, set, recommended });
}
