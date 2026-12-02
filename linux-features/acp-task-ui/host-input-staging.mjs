// Freeze exact input bytes before contact. Descriptor-relative traversal keeps
// source and staging I/O anchored; mutable working copies are never sealed evidence.
import { constants as C, promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { digest, publishFile, readFileBounded, safeDirectory, journalError } from './child-task-journal.mjs';
import { INPUT_LIMITS } from './host-release-contracts.mjs';
const SEND_INPUT_LIMITS = { entryBytes: INPUT_LIMITS.maxEntryBytes };
const PATH_FLAGS = C.O_RDONLY | C.O_NOFOLLOW | C.O_CLOEXEC;
const HASH = /^[a-f0-9]{64}$/;
function safeRelative(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 &&
    !value.includes('\\') && !value.includes('\0') && !path.posix.isAbsolute(value) &&
    value.split('/').every(p => p && p !== '.' && p !== '..' && p.toLowerCase() !== '.git');
}
function refusal(reason, extra = {}) { return { ok: false, beforeContact: true, reason, ...extra }; }
function ioReason(error) {
  if (error.code === 'ENOENT') return 'missing';
  if (['ELOOP','ENOTDIR'].includes(error.code)) return 'symlink';
  return error.code === 'INPUT_LIMIT' ? 'oversize' : error.code === 'SOURCE_CHANGED' ? 'source-changed' : 'input-io';
}
async function openRoot(root) {
  if (!path.isAbsolute(root)) throw journalError('INVALID_ROOT', 'Input source root must be absolute');
  const info = await fs.lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink() || await fs.realpath(root) !== root)
    throw journalError('SOURCE_IDENTITY', 'Input source root must be a canonical real directory');
  const handle = await fs.open(root, PATH_FLAGS | C.O_DIRECTORY);
  const opened = await handle.stat({ bigint: true });
  if (opened.dev !== BigInt(info.dev) || opened.ino !== BigInt(info.ino)) {
    await handle.close(); throw journalError('SOURCE_CHANGED', 'Input source root changed while opening');
  }
  return { handle, identity: `${opened.dev}:${opened.ino}` };
}

// Resolve every component relative to an already-open directory descriptor.
// /proc/self/fd keeps path traversal anchored if a parent name is swapped.
async function openRelative(rootHandle, name, { directory = false } = {}) {
  const parts = name.split('/'); let parent = rootHandle; const held = [];
  try {
    for (let index = 0; index < parts.length; index++) {
      const last = index === parts.length - 1;
      const flags = PATH_FLAGS | (!last || directory ? C.O_DIRECTORY : C.O_NONBLOCK);
      const target = `/proc/self/fd/${parent.fd}/${parts[index]}`;
      const next = await fs.open(target, flags);
      if (!last) { held.push(next); parent = next; }
      else return { handle: next, parents: held };
    }
  } catch (error) { for (const handle of held) await handle.close().catch(() => {}); throw error; }
  throw journalError('INVALID_INPUT', 'Empty relative path');
}

async function readOpenedFile(rootHandle, name) {
  const opened = await openRelative(rootHandle, name);
  try {
    const before = await opened.handle.stat({ bigint: true });
    if (!before.isFile()) throw journalError('INPUT_SPECIAL_FILE', `Input is not a regular file: ${name}`);
    if (before.size > BigInt(SEND_INPUT_LIMITS.entryBytes))
      throw journalError('INPUT_LIMIT', `Input exceeds ${SEND_INPUT_LIMITS.entryBytes} bytes: ${name}`);
    const bytes = Buffer.alloc(Number(before.size)); let offset = 0;
    while (offset < bytes.length) {
      const result = await opened.handle.read(bytes, offset, bytes.length - offset, offset);
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    const extra = Buffer.alloc(1); const tail = await opened.handle.read(extra, 0, 1, offset);
    const after = await opened.handle.stat({ bigint: true });
    if (offset !== bytes.length || tail.bytesRead !== 0 || before.dev !== after.dev || before.ino !== after.ino ||
        before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
      throw journalError('SOURCE_CHANGED', `Input changed while it was being frozen: ${name}`);
    return { bytes, mode: Number(before.mode & 0o777n), identity: `${before.dev}:${before.ino}:${before.size}:${before.mtimeNs}:${before.ctimeNs}` };
  } finally {
    await opened.handle.close(); for (const handle of opened.parents) await handle.close();
  }
}

async function ensureSubdir(parent, name) {
  const target = `/proc/self/fd/${parent.fd}/${name}`;
  try { await fs.mkdir(target, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const handle = await fs.open(target, PATH_FLAGS | C.O_DIRECTORY);
  return handle;
}


async function rootStillMatches(root, opened) {
  const current = await openRoot(root);
  try { return current.identity === opened.identity; } finally { await current.handle.close(); }
}
async function publishImmutable(custodyRoot, hash, bytes) {
  await safeDirectory(custodyRoot);
  const file = path.join(custodyRoot, hash);
  try { await publishFile(file, bytes); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const existing = await readFileBounded(file, Math.max(INPUT_LIMITS.maxEntryBytes, 128 * 1024));
    if (!existing.equals(bytes)) throw journalError('STORE_CORRUPT', 'Frozen input artifact identity mismatch');
  }
}
export async function freezeInputs({ sourceRoot, entries, custodyRoot = null, readArtifact } = {}) {
  if (!Array.isArray(entries)) return refusal('entries');
  if (entries.length > INPUT_LIMITS.maxEntries) return refusal('too-many-entries', { count: entries.length, limit: INPUT_LIMITS.maxEntries });
  const names = [], declarations = [];
  for (const e of entries) {
    if (!e || typeof e !== 'object' || Array.isArray(e) || !safeRelative(e.destination)) return refusal('escape');
    if (e.artifactSha256 && (e.source != null || typeof e.artifactChildId !== 'string' || !e.artifactChildId)) return refusal('source');
    if (!['evidence','working-baseline'].includes(e.purpose)) return refusal('purpose', { path:e.destination });
    if (e.purpose === 'evidence') return refusal('sealed-evidence-unsupported', { held:true, path:e.destination,
      limitation:'This route has no qualified read-only evidence mount; a writable copy cannot satisfy sealed evidence. Keep the evidence held and carry it in the prompt or a supported artifact handoff.' });
    if (names.some(n => n === e.destination || n.startsWith(e.destination + '/') || e.destination.startsWith(n + '/'))) return refusal('overlap', { path:e.destination });
    names.push(e.destination);
    if (e.artifactSha256) {
      if (!HASH.test(e.artifactSha256) || !Number.isSafeInteger(e.artifactBytes) || e.artifactBytes < 1 || e.artifactBytes > INPUT_LIMITS.maxEntryBytes) return refusal('source', { path:e.destination });
    } else if (typeof e.source !== 'string' || e.source.length === 0 || e.source.length > 4096 || e.source.includes('\0') ||
      (!path.isAbsolute(e.source) && !safeRelative(e.source))) return refusal('source-escape', { path:typeof e.source === 'string' ? e.source : null });
    if ((e.expectedSha256 ?? e.sha256) !== undefined && !HASH.test(e.expectedSha256 ?? e.sha256)) return refusal('digest');
    declarations.push(e);
  }
  let source;
  try { source = await openRoot(sourceRoot); } catch (error) { return refusal(ioReason(error)); }
  try {
    // An absolute source is accepted only when it names a file inside the
    // source checkout. It is then read through the same anchored relative
    // traversal, so it grants no authority the relative form does not have.
    // A path outside the checkout stays unread on this route.
    const planned = [];
    for (const e of declarations) {
      let name = null;
      if (!e.artifactSha256) {
        name = e.source;
        if (path.isAbsolute(name)) {
          const relative = path.relative(sourceRoot, path.resolve(name));
          if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return refusal('source-absolute', { path:e.source });
          if (!safeRelative(relative)) return refusal('source-escape', { path:e.source });
          name = relative;
        }
      }
      planned.push({ entry:e, name });
    }
    const result = [], contents = new Map(); let total = 0;
    for (const { entry:e, name } of [...planned].sort((a,b) => a.entry.destination < b.entry.destination ? -1 : a.entry.destination > b.entry.destination ? 1 : 0)) {
      let opened;
      if (e.artifactSha256) {
        if (typeof readArtifact !== 'function') return refusal('artifact-unavailable', { path:e.destination });
        const bytes = await readArtifact(e);
        if (!Buffer.isBuffer(bytes) || bytes.length !== e.artifactBytes || digest(bytes) !== e.artifactSha256) return refusal('artifact-integrity', { path:e.destination });
        opened = { bytes, identity:null, mode:0o644 };
      } else {
        try { opened = await readOpenedFile(source.handle, name); }
        catch (error) { return refusal(ioReason(error), { path:e.source }); }
      }
      if (opened.bytes.length > INPUT_LIMITS.maxEntryBytes) return refusal('oversize', { path:e.destination, bytes:opened.bytes.length, limit:INPUT_LIMITS.maxEntryBytes });
      total += opened.bytes.length;
      if (total > INPUT_LIMITS.maxTotalBytes) return refusal('oversize-total', { bytes:total, limit:INPUT_LIMITS.maxTotalBytes });
      const hash = digest(opened.bytes);
      if ((e.expectedSha256 ?? e.sha256) && (e.expectedSha256 ?? e.sha256) !== hash) return refusal('digest-mismatch', { path:e.destination });
      result.push({ source:name ?? null, artifactChildId:e.artifactChildId ?? null,
        destination:e.destination,purpose:e.purpose,sha256:hash,bytes:opened.bytes.length,
        sourceIdentity:opened.identity,mode:opened.mode ?? 0o644 });
      contents.set(e.destination,opened.bytes);
    }
    if (!await rootStillMatches(sourceRoot,source)) return refusal('source-changed');
    const identity = { schema:1, sourceRoot, sourceIdentity:source.identity, entries:result, totalBytes:total, sealedClaim:false, sealedMount:false };
    const inputsDigest = digest(JSON.stringify(identity));
    const manifest = { ...identity, inputsDigest };
    const encoded = Buffer.from(JSON.stringify(manifest));
    if (encoded.length > INPUT_LIMITS.maxManifestBytes) return refusal('manifest-oversize');
    if (custodyRoot) {
      for (const e of result) await publishImmutable(custodyRoot,e.sha256,contents.get(e.destination));
      await publishImmutable(custodyRoot,inputsDigest,encoded);
    }
    return { ok:true,manifest,contents,inputsDigest };
  } catch(error) { return refusal(ioReason(error), { code:error.code }); }
  finally { await source.handle.close(); }
}
export async function loadFrozenInputs({ custodyRoot, manifest }) {
  if (!manifest || manifest.schema !== 1 || !Array.isArray(manifest.entries) || manifest.entries.length > INPUT_LIMITS.maxEntries) return refusal('manifest');
  const { inputsDigest, ...identity } = manifest;
  if (!HASH.test(inputsDigest ?? '') || digest(JSON.stringify(identity)) !== inputsDigest) return refusal('manifest-integrity');
  const contents = new Map(); let total = 0;
  for (const e of manifest.entries) {
    if (!safeRelative(e.destination) || !HASH.test(e.sha256 ?? '') || !Number.isSafeInteger(e.bytes) || e.bytes < 0 || e.bytes > INPUT_LIMITS.maxEntryBytes) return refusal('manifest');
    const bytes = await readFileBounded(path.join(custodyRoot,e.sha256),INPUT_LIMITS.maxEntryBytes);
    if (bytes.length !== e.bytes || digest(bytes) !== e.sha256) return refusal('artifact-integrity');
    total += bytes.length; if (total > INPUT_LIMITS.maxTotalBytes) return refusal('oversize-total');
    contents.set(e.destination,bytes);
  }
  return { ok:true,manifest,contents,inputsDigest };
}
export async function verifyFrozenSources({ manifest, contents }) {
  const source = await openRoot(manifest.sourceRoot);
  try {
    if (source.identity !== manifest.sourceIdentity) return refusal('source-changed');
    for (const e of manifest.entries) {
      if (!e.source) continue;
      const opened = await readOpenedFile(source.handle,e.source);
      if (opened.identity !== e.sourceIdentity || digest(opened.bytes) !== e.sha256 || opened.bytes.length !== e.bytes) return refusal('source-changed', {path:e.source});
    }
    return { ok:true };
  } catch(error) { return refusal(ioReason(error)); }
  finally { await source.handle.close(); }
}
export async function stageFrozenInputs({ targetRoot, manifest, contents, overlayBaseline = {} }) {
  const target = await openRoot(targetRoot); const staged = [];
  try {
    for (const e of manifest.entries) {
      if (!safeRelative(e.destination) || e.purpose !== 'working-baseline') return refusal('destination');
      const bytes = contents.get(e.destination);
      if (!Buffer.isBuffer(bytes) || bytes.length !== e.bytes || digest(bytes) !== e.sha256) return refusal('digest-mismatch');
      const parts=e.destination.split('/'); let parent=target.handle; const held=[];
      let temporary=null;
      try {
        for (const part of parts.slice(0,-1)) { parent=await ensureSubdir(parent,part); held.push(parent); }
        const file=parts.at(-1), destination=`/proc/self/fd/${parent.fd}/${file}`;
        let existing=null;
        try { existing=await readOpenedFile(parent,file); } catch(error) { if(error.code !== 'ENOENT') return refusal(ioReason(error),{path:e.destination}); }
        const allowed=overlayBaseline[e.destination];
        if(existing && (!allowed || digest(existing.bytes) !== allowed.sha256)) return refusal('destination-exists',{path:e.destination});
        temporary=`/proc/self/fd/${parent.fd}/.acp-stage-${randomUUID()}`;
        const handle=await fs.open(temporary,C.O_CREAT|C.O_EXCL|C.O_WRONLY|C.O_NOFOLLOW|C.O_CLOEXEC,e.mode ?? 0o600);
        try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
        if(existing) {
          const current=await readOpenedFile(parent,file);
          if(current.identity !== existing.identity) return refusal('destination-changed',{path:e.destination});
          await fs.rename(temporary,destination); temporary=null;
        } else { await fs.link(temporary,destination); await fs.unlink(temporary); temporary=null; }
        const check=await readOpenedFile(parent,file);
        if(digest(check.bytes) !== e.sha256) return refusal('mutated',{path:e.destination});
        const stat=await fs.lstat(destination);
        staged.push({...e,dev:String(stat.dev),ino:String(stat.ino)});
      } finally {
        if(temporary) await fs.unlink(temporary).catch(error=>{if(error.code !== 'ENOENT') throw error;});
        for(const h of held.reverse()) await h.close();
      }
    }
    if(!await rootStillMatches(targetRoot,target)) return refusal('target-changed');
    return {ok:true,staged,inputsDigest:manifest.inputsDigest};
  } catch(error) { return refusal(ioReason(error),{code:error.code}); }
  finally { await target.handle.close(); }
}
export async function verifyHarnessView({ sourceRoot,targetRoot,guestRoot=null,manifest,staged }) {
  const target=await openRoot(targetRoot);
  let guestHandle;
  try {
    if (guestRoot) {
      guestHandle=await fs.open(guestRoot, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
      const guest=await guestHandle.stat(),host=await target.handle.stat();
      if(guest.dev!==host.dev || guest.ino!==host.ino)return refusal('guest-mount');
    }
    if (!manifest || staged.length!==manifest.entries.length) return refusal('manifest');
    for(const e of staged) {
      const declared=manifest.entries.find(row=>row.destination===e.destination);
      if(!declared || declared.sha256!==e.sha256)return refusal('manifest');
      const opened=await readOpenedFile(target.handle,e.destination);
      const stat=await fs.lstat(`/proc/self/fd/${target.handle.fd}/${e.destination}`);
      if(String(stat.dev) !== e.dev || String(stat.ino) !== e.ino) return refusal('identity-changed',{path:e.destination});
      if(digest(opened.bytes) !== e.sha256) return refusal('mutated',{path:e.destination});
      if(guestHandle) {
        const actual=await readOpenedFile(guestHandle,e.destination);
        if(actual.identity!==opened.identity || digest(actual.bytes)!==e.sha256 || actual.mode!==opened.mode)
          return refusal('guest-input',{path:e.destination});
      }
    }
    if(guestRoot) {
      const guest=await fs.lstat(guestRoot), host=await target.handle.stat();
      if(guest.dev !== host.dev || guest.ino !== host.ino) return refusal('guest-mount');
    }
    return {ok:true,sourceReal:sourceRoot,targetReal:targetRoot,guestReal:guestRoot,
      guestVerified:guestRoot !== null,inputsDigest:manifest.inputsDigest};
  } catch(error) {return refusal(ioReason(error));}
  finally {await guestHandle?.close();await target.handle.close();}
}

export { openRoot as openVerifiedRoot, openRelative as openVerifiedRelative };

// The prepared-input route owns this extra check. Ordinary mount attestation
// stays in its existing module so unrelated read routes retain their exact code.
export async function attestPreparedInputView(pid,targetRoot,preparedInputs) {
  if(!Number.isSafeInteger(pid)||pid<=1)throw new Error('prepared inputs need an owned transport');
  const identity=async id=>{const text=await fs.readFile(`/proc/${id}/stat`,'utf8');const fields=text.slice(text.lastIndexOf(')')+2).split(' ');return {pid:id,parent:Number(fields[1]),born:fields[19]};};
  const leader=await identity(pid),root=await fs.lstat(targetRoot),git=await fs.lstat(path.join(targetRoot,'.git'));
  if(!git.isDirectory()||git.isSymbolicLink())throw new Error('prepared target Git identity is invalid');
  for(let attempt=0;attempt<40;attempt++) {
    const queue=[{pid,chain:[]}];let count=0;
    while(queue.length&&count++<128){
      const item=queue.shift();
      try {
        const current=await identity(item.pid);
        if(item.chain.length&&current.parent!==item.chain.at(-1).pid)continue;
        const chain=[...item.chain,current];if(chain[0].born!==leader.born)throw new Error('prepared transport identity changed');
        if(chain.length<8){const children=await fs.readFile(`/proc/${item.pid}/task/${item.pid}/children`,'utf8');for(const child of children.trim().split(/\s+/).filter(Boolean))queue.push({pid:Number(child),chain});}
        const guestRoot=`/proc/${item.pid}/root/workspace`,mounted=await fs.lstat(guestRoot),metadata=await fs.lstat(guestRoot+'/.git');
        if(mounted.dev!==root.dev||mounted.ino!==root.ino||metadata.dev!==git.dev||metadata.ino!==git.ino)continue;
        const table=(await fs.readFile(`/proc/${item.pid}/mountinfo`,'utf8')).trim().split('\n').map(line=>line.split(' '));
        if(!table.some(row=>row[4]==='/workspace'&&row[5].split(',').includes('rw')) || !table.some(row=>row[4]==='/workspace/.git'&&row[5].split(',').includes('ro')))continue;
        const view=await verifyHarnessView({targetRoot,guestRoot,...preparedInputs});
        if(!view.ok||!view.guestVerified)throw new Error(`prepared guest input verification failed: ${view.reason}`);
        for(const prior of chain){const after=await identity(prior.pid);if(after.parent!==prior.parent||after.born!==prior.born)throw new Error('prepared guest process changed');}
        return view;
      } catch(error){if(!['ENOENT','ESRCH'].includes(error.code))throw error;}
    }
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  throw new Error('prepared input guest namespace was not proved');
}
