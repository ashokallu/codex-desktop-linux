import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

const resumeGuard = new AsyncLocalStorage();
const changed = () => Object.assign(Error('SESSION_HOME_CHANGED'), { code: 'SESSION_HOME_CHANGED' });
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

// Never let an environment-selected state directory redirect creation through
// a symlink. Resolve and create each component relative to an open parent.
async function openAbsoluteDirectory(directory, create) {
  if (!path.isAbsolute(directory) || path.normalize(directory) !== directory) throw changed();
  let current = await open('/', directoryFlags);
  try {
    for (const part of directory.split('/').filter(Boolean)) {
      const target = `/proc/self/fd/${current.fd}/${part}`;
      let next;
      try { next = await open(target, directoryFlags); }
      catch (error) {
        if (!create || error.code !== 'ENOENT') throw error;
        try { await mkdir(target, { mode: 0o700 }); }
        catch (mkdirError) { if (mkdirError.code !== 'EEXIST') throw mkdirError; }
        next = await open(target, directoryFlags);
      }
      await current.close();
      current = next;
    }
    const info = await current.stat(), named = await lstat(directory);
    if (named.isSymbolicLink() || named.dev !== info.dev || named.ino !== info.ino ||
        await realpath(directory) !== directory) throw changed();
    return current;
  } catch (error) {
    await current.close();
    throw error;
  }
}

export async function sessionHomeIdentity(homesRoot, sessionHome) {
  if (typeof homesRoot !== 'string' || !path.isAbsolute(homesRoot) ||
      typeof sessionHome !== 'string' || path.dirname(sessionHome) !== path.normalize(homesRoot) ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(path.basename(sessionHome))) throw changed();
  let root, home;
  try {
    root = await openAbsoluteDirectory(homesRoot, false);
    const rootInfo = await root.stat();
    home = await open(`/proc/self/fd/${root.fd}/${path.basename(sessionHome)}`, directoryFlags);
    const info = await home.stat(), named = await lstat(sessionHome);
    if (!rootInfo.isDirectory() || rootInfo.uid !== process.getuid() || (rootInfo.mode & 0o077) !== 0 ||
        !info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0 ||
        named.isSymbolicLink() || named.dev !== info.dev || named.ino !== info.ino ||
        await realpath(sessionHome) !== path.join(await realpath(homesRoot), path.basename(sessionHome))) throw changed();
    return `${info.dev}:${info.ino}`;
  } catch { throw changed(); }
  finally { await home?.close(); await root?.close(); }
}

export async function withResumeHomeGuard({ homesRoot, sessionHome, identity }, operation) {
  if (typeof operation !== 'function' || !/^[0-9]+:[0-9]+$/.test(identity ?? '') ||
      await sessionHomeIdentity(homesRoot, sessionHome) !== identity) throw changed();
  return resumeGuard.run({ homesRoot, sessionHome, identity }, operation);
}

// A successful provider-free discovery has no user session to retain. Remove
// only the unique probe home created for that launch, after its cleanup proof.
export async function removeDisposableProbeHome(homesRoot, sessionHome, identity) {
  if (!/^probe-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(path.basename(sessionHome))) return false;
  if (await sessionHomeIdentity(homesRoot, sessionHome) !== identity) return false;
  await rm(sessionHome, { recursive: true, force: false });
  return true;
}

// Session subdirectories can have been modified by a previous confined guest.
// Anchor each step to an open directory and refuse symlinks before creating a
// descendant, so a retained home cannot redirect host writes elsewhere.
export async function prepareSessionHome(homesRoot, sessionHome, directories, invalidCode) {
  if (typeof homesRoot !== 'string' || !path.isAbsolute(homesRoot) ||
      typeof sessionHome !== 'string' || !path.isAbsolute(sessionHome) ||
      path.normalize(sessionHome) !== sessionHome ||
      path.dirname(sessionHome) !== path.normalize(homesRoot) ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(path.basename(sessionHome))) {
    throw Error(invalidCode);
  }
  const guard = resumeGuard.getStore();
  if (guard && (guard.homesRoot !== homesRoot || guard.sessionHome !== sessionHome)) throw changed();
  const handles = [];
  async function openDirectory(target, create) {
    if (create) {
      try { await mkdir(target, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const handle = await open(target, directoryFlags);
    handles.push(handle);
    const info = await handle.stat();
    if (info.uid !== process.getuid()) throw guard ? changed() : Error(invalidCode);
    if ((info.mode & 0o777) !== 0o700) {
      if (guard) throw changed();
      await handle.chmod(0o700);
    }
    return handle;
  }
  try {
    const root = await openAbsoluteDirectory(homesRoot, !guard);
    handles.push(root);
    const rootInfo = await root.stat();
    if (rootInfo.uid !== process.getuid()) throw guard ? changed() : Error(invalidCode);
    if ((rootInfo.mode & 0o777) !== 0o700) {
      if (guard) throw changed();
      await root.chmod(0o700);
    }
    const home = await openDirectory(`/proc/self/fd/${root.fd}/${path.basename(sessionHome)}`, !guard);
    if (guard) {
      const info = await home.stat();
      if (`${info.dev}:${info.ino}` !== guard.identity || info.uid !== process.getuid()) throw changed();
    }
    for (const components of directories) {
      let parent = home;
      for (const part of components) {
        if (typeof part !== 'string' || !part || part === '.' || part === '..' || part.includes('/'))
          throw Error(invalidCode);
        parent = await openDirectory(`/proc/self/fd/${parent.fd}/${part}`, !guard);
      }
    }
    return sessionHome;
  } catch (error) {
    if (guard) throw changed();
    if (error.code === 'ELOOP' || error.code === 'ENOTDIR') throw Error(invalidCode, { cause: error });
    throw error;
  } finally {
    await Promise.all(handles.reverse().map(handle => handle.close()));
  }
}
