import { bwrapDestination, bwrapGrammarOrNull } from "./host-bwrap-argv.mjs";
import { lstat, mkdir, open, readdir, readlink, realpath, symlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { assertAssignedWorkspaceIdentity, validateProjectRoot } from './host-project-context.mjs';

// AGY 1.4 creates every configured skills directory at session/new, even for
// read-only projects. Supply absent directories in a lease-owned mount view;
// never create them in the source or hide existing project customizations.
export async function prepareAgyReadOnlyProjectView(projectRoot, bridgeRoot) {
  if (projectRoot == null) return null;
  await validateProjectRoot(projectRoot);
  const parent = await lstat(bridgeRoot);
  if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid() ||
      (parent.mode & 0o777) !== 0o700 || await realpath(bridgeRoot) !== bridgeRoot)
    throw Error('AGY_PROJECT_VIEW_PARENT_UNSAFE');
  const root = path.join(bridgeRoot, 'project-view'), mounts = [], handles = [], bindings = [], mountFds = [];
  await mkdir(root, { mode: 0o700 });
  let entries = 0;
  async function pin(source, directory) {
    const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK |
      (directory ? constants.O_DIRECTORY : 0));
    handles.push(handle);
    const info = await handle.stat();
    if (directory ? !info.isDirectory() : !info.isFile()) throw Error('AGY_PROJECT_VIEW_ENTRY_CHANGED');
    return handle;
  }
  async function close() {
    const closing = handles.splice(0);
    const results = await Promise.allSettled(closing.map(handle => handle.close()));
    if (results.some(result => result.status === 'rejected')) throw Error('AGY_PROJECT_VIEW_CLOSE_FAILED');
  }
  async function populate(sourceHandle, destination, relative = '') {
    const source = `/proc/self/fd/${sourceHandle.fd}`;
    const names = await readdir(source, { withFileTypes: true });
    for (const entry of names) {
      if (++entries > 4096) throw Error('AGY_PROJECT_VIEW_ENTRY_LIMIT');
      const from = path.join(source, entry.name), to = path.join(destination, entry.name);
      const inside = path.posix.join(relative, entry.name);
      if (relative === '' && ['.gemini', '.agents'].includes(entry.name)) {
        if (!entry.isDirectory()) throw Error('AGY_PROJECT_SKILLS_PARENT_NOT_DIRECTORY');
        await mkdir(to, { mode: 0o700 });
        await populate(await pin(from, true), to, inside);
      } else if (entry.isSymbolicLink()) {
        await symlink(await readlink(from), to);
      } else if (entry.isDirectory() || entry.isFile()) {
        if (entry.isDirectory()) await mkdir(to, { mode: 0o700 });
        else await writeFile(to, '', { flag: 'wx', mode: 0o600 });
        // Pin without following symlinks. A source rename must not redirect
        // bubblewrap's privileged mount setup outside the selected project.
        const handle = await pin(from, entry.isDirectory());
        mounts.push('--ro-bind-fd', String(3 + mountFds.length), '/workspace/' + inside);
        mountFds.push(handle.fd);
        bindings.push(Object.freeze({ source: path.join(projectRoot, inside), destination: '/workspace/' + inside }));
      } else throw Error('AGY_PROJECT_VIEW_SPECIAL_FILE');
    }
    if (relative === '') {
      for (const name of ['.gemini', '.agents']) {
        if (!names.some(entry => entry.name === name))
          await mkdir(path.join(destination, name, 'skills'), { recursive: true, mode: 0o700 });
      }
    } else if (!names.some(entry => entry.name === 'skills')) {
      await mkdir(path.join(destination, 'skills'), { mode: 0o700 });
    }
  }
  let sourceIdentity;
  try {
    const source = await pin(projectRoot, true);
    const info = await source.stat({ bigint: true });
    assertAssignedWorkspaceIdentity(projectRoot, info);
    sourceIdentity = Object.freeze({ dev: info.dev.toString(), ino: info.ino.toString() });
    await populate(source, root);
  }
  catch (error) { await close(); throw error; }
  return Object.freeze({ projectRoot, root, mounts: Object.freeze(mounts), bindings: Object.freeze(bindings),
    mountFds: Object.freeze(mountFds), sourceIdentity, close });
}

// Apply after the host tool service has captured the original project mount.
// Its shell still reads that exact project, not the view's empty mountpoints.
// True when a mount destination is the workspace, after bubblewrap's path rules.
function isWorkspaceDestination(value) {
  try { return bwrapDestination(value) === '/workspace'; } catch { return false; }
}

export function applyAgyReadOnlyProjectView(args, view) {
  if (!view) return args;
  // Only options before the command can be the workspace mount.
  const grammar = bwrapGrammarOrNull(args);
  const matches = grammar === null ? [] : grammar.options.flatMap(option =>
    ['--bind', '--ro-bind'].includes(option.flag) && isWorkspaceDestination(option.values[1]) ? [option.index] : []);
  if (matches.length !== 1 || args[matches[0]] !== '--ro-bind' || args[matches[0] + 1] !== view.projectRoot)
    throw Error('AGY_PROJECT_VIEW_MOUNT_MISMATCH');
  const result = [...args];
  result.splice(matches[0], 3);
  result.splice(matches[0], 0, '--ro-bind', view.root, '/workspace', ...view.mounts);
  return result;
}
