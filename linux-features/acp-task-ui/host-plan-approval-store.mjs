// Durable, task-scoped owner opt-ins for automatic ACP round-plan approval.
// A surviving host marker means an unclean shutdown or overlapping host. In
// either case old opt-ins are not used until a sole host durably clears them.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const TASK = /^[A-Za-z0-9:._-]{1,256}$/;
const MARKER = /^\.active-([1-9][0-9]*)-([a-f0-9-]{36})$/;
const MAX_BYTES = 128 * 1024;
const MAX_TASKS = 512;
const MAX_REVISIONS = 1024;

export function createPlanApprovalStore({ rootDir, ownerUid = process.getuid() } = {}) {
  if (!path.isAbsolute(rootDir ?? '') || path.normalize(rootDir) !== rootDir)
    throw Error('ACP_PLAN_APPROVAL_ROOT_INVALID');
  const dir = path.join(rootDir, 'plan-auto-approval');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== ownerUid ||
      (stat.mode & 0o077) !== 0 || fs.realpathSync(dir) !== dir)
    throw Error('ACP_PLAN_APPROVAL_DIRECTORY_UNSAFE');
  const syncDir = () => { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } };
  const listMarkers = () => fs.readdirSync(dir).filter(name => MARKER.test(name));
  const before = listMarkers();
  if (before.length > 128) throw Error('ACP_PLAN_APPROVAL_MARKER_LIMIT');
  const name = `.active-${process.pid}-${randomUUID()}`, marker = path.join(dir, name);
  const markerBytes = Buffer.from(name + '\n');
  const fd = fs.openSync(marker, 'wx', 0o600);
  try { fs.writeFileSync(fd, markerBytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  syncDir();
  const file = path.join(dir, 'tasks.json');
  const overlapFile = path.join(dir, '.overlap');
  let available = false, unclean = false, closed = false, enabled = new Set(), recoveryGeneration = 0;
  let authorityGeneration = randomUUID();
  // Revisions belong to this live store, not the durable preference. An old
  // renderer request must never re-enable a task after a later disable, even
  // when the transport reports failure before delivery has settled.
  const revisions = new Map();
  function rotate(taskId, enableOperation = null) {
    const revision = randomUUID();
    revisions.delete(taskId);
    revisions.set(taskId, { revision, enableOperation });
    while (revisions.size > MAX_REVISIONS) revisions.delete(revisions.keys().next().value);
    return revision;
  }
  const after = listMarkers();
  const sole = () => { const entries = listMarkers(); return entries.length === 1 && entries[0] === name; };
  function checkedFile() {
    try {
      const info = fs.lstatSync(file);
      if (!info.isFile() || info.isSymbolicLink() || info.uid !== ownerUid || info.nlink !== 1 ||
          (info.mode & 0o077) !== 0 || info.size > MAX_BYTES || fs.realpathSync(file) !== file)
        throw Error('ACP_PLAN_APPROVAL_FILE_UNSAFE');
      const readFd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const opened = fs.fstatSync(readFd);
        if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size || opened.nlink !== 1)
          throw Error('ACP_PLAN_APPROVAL_FILE_CHANGED');
        return fs.readFileSync(readFd);
      } finally { fs.closeSync(readFd); }
    } catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
  }
  function write(tasks) {
    checkedFile();
    const data = Buffer.from(JSON.stringify({ schemaVersion: 1, enabled: [...tasks].sort() }) + '\n');
    if (data.length > MAX_BYTES) throw Error('ACP_PLAN_APPROVAL_FILE_LIMIT');
    const tmp = path.join(dir, `.pending-${process.pid}-${randomUUID()}`);
    const out = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeFileSync(out, data); fs.fsyncSync(out); } finally { fs.closeSync(out); }
    try { fs.renameSync(tmp, file); syncDir(); }
    catch (error) { try { fs.unlinkSync(tmp); } catch {} throw error; }
  }
  function checkOverlapFile() {
    try {
      const info = fs.lstatSync(overlapFile);
      if (!info.isFile() || info.isSymbolicLink() || info.uid !== ownerUid || info.nlink !== 1 ||
          (info.mode & 0o077) !== 0 || fs.realpathSync(overlapFile) !== overlapFile)
        throw Error('ACP_PLAN_APPROVAL_OVERLAP_UNSAFE');
      return true;
    } catch (error) { if (error?.code === 'ENOENT') return false; throw error; }
  }
  function markOverlap() {
    try {
      const out = fs.openSync(overlapFile, 'wx', 0o600);
      try { fs.writeFileSync(out, 'overlap\n'); fs.fsyncSync(out); } finally { fs.closeSync(out); }
      syncDir();
    } catch (error) { if (error?.code !== 'EEXIST' || !checkOverlapFile()) throw error; }
  }
  try {
    if (before.length > 0 || after.length > 1) markOverlap();
    if (before.length === 0 && after.length === 1 && after[0] === name) {
      const bytes = checkedFile();
      if (bytes) {
        const value = JSON.parse(bytes);
        if (value?.schemaVersion !== 1 || !Array.isArray(value.enabled) || value.enabled.length > MAX_TASKS ||
            value.enabled.some(id => typeof id !== 'string' || !TASK.test(id)) || new Set(value.enabled).size !== value.enabled.length)
          throw Error('ACP_PLAN_APPROVAL_FILE_INVALID');
        enabled = new Set(value.enabled);
      }
      available = true;
    } else if (before.length && after.length === before.length + 1 && after.includes(name) && before.every(item => after.includes(item))) {
      const dead = [];
      for (const old of before) {
        const pid = Number(MARKER.exec(old)[1]), oldFile = path.join(dir, old);
        if (!Number.isSafeInteger(pid) || pid === process.pid) break;
        try { process.kill(pid, 0); break; } catch (error) { if (error?.code !== 'ESRCH') break; }
        const info = fs.lstatSync(oldFile);
        if (!info.isFile() || info.isSymbolicLink() || info.uid !== ownerUid || info.nlink !== 1 ||
            (info.mode & 0o077) !== 0 || fs.realpathSync(oldFile) !== oldFile) break;
        dead.push(oldFile);
      }
      if (dead.length === before.length) {
        // Clear stale permissions before deleting the markers that prevent reuse.
        write(new Set());
        for (const old of dead) fs.unlinkSync(old);
        syncDir(); available = true;
      }
    }
  } catch { unclean = true; }
  function recoverDeadPeers() {
    const markers = listMarkers();
    if (markers.length > 128 || !markers.includes(name)) return false;
    const dead = [];
    for (const peer of markers.filter(item => item !== name)) {
      const pid = Number(MARKER.exec(peer)[1]), peerFile = path.join(dir, peer);
      if (!Number.isSafeInteger(pid) || pid === process.pid) return false;
      try { process.kill(pid, 0); return false; }
      catch (error) { if (error?.code !== 'ESRCH') return false; }
      const info = fs.lstatSync(peerFile);
      if (!info.isFile() || info.isSymbolicLink() || info.uid !== ownerUid || info.nlink !== 1 ||
          (info.mode & 0o077) !== 0 || fs.realpathSync(peerFile) !== peerFile) return false;
      dead.push({ file: peerFile, dev: info.dev, ino: info.ino });
    }
    if (!dead.length) return false;
    // Persist revocation before removing any stale marker, then verify each
    // exact file again so a changed marker is never removed by this recovery.
    write(new Set()); enabled.clear(); revisions.clear(); recoveryGeneration++; authorityGeneration = randomUUID();
    for (const peer of dead) {
      const info = fs.lstatSync(peer.file);
      if (!info.isFile() || info.isSymbolicLink() || info.uid !== ownerUid || info.nlink !== 1 ||
          (info.mode & 0o077) !== 0 || info.dev !== peer.dev || info.ino !== peer.ino || fs.realpathSync(peer.file) !== peer.file)
        throw Error('ACP_PLAN_APPROVAL_MARKER_CHANGED');
      fs.unlinkSync(peer.file);
    }
    syncDir();
    return sole();
  }
  const usable = () => {
    try {
      if (unclean || closed || !sole() && !recoverDeadPeers()) return false;
      if (checkOverlapFile()) {
        // An overlapping host may have closed before this host next ran.
        // Persist the revocation before allowing a fresh owner choice.
        write(new Set()); enabled.clear(); revisions.clear(); recoveryGeneration++; authorityGeneration = randomUUID();
        if (!sole()) return false;
        fs.unlinkSync(overlapFile); syncDir();
        if (!sole()) { markOverlap(); return false; }
        available = true;
      }
      return available;
    } catch { unclean = true; enabled.clear(); return false; }
  };
  function writeChoice(taskId, value) {
    const generation = recoveryGeneration;
    const next = new Set(enabled);
    if (value) next.add(taskId); else next.delete(taskId);
    if (next.size > MAX_TASKS) return false;
    if (!value) enabled = next; // Revoke in memory even if the disk write fails.
    try {
      write(next);
      if (!usable()) { enabled.clear(); return false; }
      // Recovery may have cleared the durable state during this write. Never
      // restore the pre-overlap snapshot in memory after that clear.
      if (generation !== recoveryGeneration) return false;
      enabled = next; return true;
    }
    catch { unclean = true; enabled.clear(); return false; }
  }
  return Object.freeze({
    get(taskId) { return TASK.test(taskId ?? '') && usable() ? enabled.has(taskId) : false; },
    isAvailable: usable,
    generation() { return usable() ? authorityGeneration : null; },
    snapshot(taskId) {
      if (!TASK.test(taskId ?? '') || !usable()) return null;
      // These values must come from one recovery check. Separate get and
      // generation calls can straddle overlap recovery and combine old
      // consent with a new authority generation.
      return { enabled: enabled.has(taskId), revision: revisions.get(taskId)?.revision ?? rotate(taskId),
        generation: authorityGeneration };
    },
    revision(taskId) {
      if (!TASK.test(taskId ?? '') || !usable()) return null;
      return revisions.get(taskId)?.revision ?? rotate(taskId);
    },
    set(taskId, value, expectedRevision, operationId) {
      if (!TASK.test(taskId ?? '') || typeof value !== 'boolean' || !usable()) return false;
      // An evicted, pre-restart, duplicate or pre-disable enable fails closed.
      // Disable always rotates before touching disk or in-memory permissions.
      if (value && (typeof expectedRevision !== 'string' || revisions.get(taskId)?.revision !== expectedRevision ||
          typeof operationId !== 'string' || !/^[0-9a-f]{32}$/.test(operationId))) return false;
      rotate(taskId, value ? operationId : null);
      return writeChoice(taskId, value);
    },
    disable(taskId, expectedRevision, relatedOperationId) {
      if (!TASK.test(taskId ?? '') || !usable()) return null;
      const current = revisions.get(taskId);
      if (!current || (current.revision !== expectedRevision &&
          (!relatedOperationId || current.enableOperation !== relatedOperationId))) {
        return { conflict: true, revision: current?.revision ?? null, enabled: enabled.has(taskId) };
      }
      const revision = rotate(taskId);
      return writeChoice(taskId, false) ? { disabled: true, revision } : null;
    },
    close() {
      if (unclean || closed) return false;
      try {
        const info = fs.lstatSync(marker);
        if (!info.isFile() || info.isSymbolicLink() || info.uid !== ownerUid || info.nlink !== 1 ||
            (info.mode & 0o077) !== 0 || !fs.readFileSync(marker).equals(markerBytes)) return false;
        fs.unlinkSync(marker); syncDir(); closed = true; return true;
      } catch { return false; }
    },
  });
}
