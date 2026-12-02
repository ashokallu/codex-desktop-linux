// Feature-local mirror of scripts/acp/bubblewrap-argv.mjs. Feature modules that must decide
// synchronously import this copy; host-bwrap-argv.test.mjs fails when the two diverge.
// Canonical bubblewrap argv grammar: the one arity table and boundary rule that the
// ACP core, its launchers, and feature mirrors use. Staged with the core files.
import path from "node:path";

// bubblewrap 0.9.0 argv grammar, confirmed with `bwrap --help` and live probes:
// options come first and each consumes a fixed count of following values, which
// may be any string, including "--". The "--" separator is optional: the command
// begins at the first token that is not an option.
export const BWRAP_OPTION_ARITY = new Map(Object.entries({
  '--args': 1, '--argv0': 1, '--unshare-all': 0, '--share-net': 0, '--unshare-user': 0,
  '--unshare-user-try': 0, '--unshare-ipc': 0, '--unshare-pid': 0, '--unshare-net': 0,
  '--unshare-uts': 0, '--unshare-cgroup': 0, '--unshare-cgroup-try': 0, '--userns': 1,
  '--userns2': 1, '--disable-userns': 0, '--assert-userns-disabled': 0, '--pidns': 1,
  '--uid': 1, '--gid': 1, '--hostname': 1, '--chdir': 1, '--clearenv': 0, '--setenv': 2,
  '--unsetenv': 1, '--lock-file': 1, '--sync-fd': 1, '--bind': 2, '--bind-try': 2,
  '--dev-bind': 2, '--dev-bind-try': 2, '--ro-bind': 2, '--ro-bind-try': 2, '--bind-fd': 2,
  '--ro-bind-fd': 2, '--remount-ro': 1, '--exec-label': 1, '--file-label': 1, '--proc': 1,
  '--dev': 1, '--tmpfs': 1, '--mqueue': 1, '--dir': 1, '--file': 2, '--bind-data': 2,
  '--ro-bind-data': 2, '--symlink': 2, '--seccomp': 1, '--add-seccomp-fd': 1, '--block-fd': 1,
  '--userns-block-fd': 1, '--info-fd': 1, '--json-status-fd': 1, '--new-session': 0,
  '--die-with-parent': 0, '--as-pid-1': 0, '--cap-add': 1, '--cap-drop': 1, '--perms': 1,
  '--size': 1, '--chmod': 2,
}));
// Options that mount at their second value, mapped to whether the mount is writable.
export const BWRAP_MOUNT_OPTIONS = new Map([
  ['--bind', true], ['--bind-try', true], ['--dev-bind', true], ['--dev-bind-try', true],
  ['--bind-fd', true], ['--bind-data', true], ['--ro-bind', false], ['--ro-bind-try', false],
  ['--ro-bind-fd', false], ['--ro-bind-data', false],
]);

// Options that put an entry at their first value without binding a host path:
// a directory, a file, a symbolic link or a fresh filesystem. The sandbox
// creates them where it says, and no bind reproduces them.
const BWRAP_CREATE_OPTIONS = new Set(['--dir', '--file', '--symlink', '--tmpfs', '--proc', '--dev', '--mqueue']);

// Mount options that cannot be reproduced outside the sandbox that owns them:
// a device node, a descriptor or inline data. A table that needs one of them
// is refused rather than approximated.
const BWRAP_UNREPRODUCIBLE_MOUNTS = new Set([
  '--dev-bind', '--dev-bind-try', '--bind-fd', '--ro-bind-fd', '--bind-data', '--ro-bind-data',
]);

// The effective mount table over one subtree of a bubblewrap sandbox: the
// mounts the sandbox really has, in the order it applies them.
//
// The argument list is not the table. A later mount at a destination hides
// what was under it, and a --remount-ro seals the mount at its destination,
// which is the nearest mount above it. Both were proved against bubblewrap:
// "--remount-ro /" seals the root mount and leaves the mounts below it
// writable, and "--remount-ro /workspace/sub" seals that sub-mount.
//
// An entry the table cannot reproduce is refused, not dropped. A dropped
// overlay leaves the sandbox wider than the sandbox that owns it: a
// read-only overlay the table forgets becomes a writable directory.
export function bwrapMountTable(options, { root = '/' } = {}) {
  const normRoot = bwrapDestination(root);
  const prefix = normRoot.endsWith('/') ? normRoot : `${normRoot}/`;
  const inside = (dest) => typeof dest === 'string' && (dest === normRoot || dest.startsWith(prefix));
  // A mount at an ancestor of the subtree replaces the root and everything
  // under it. An ancestor after a mount inside the subtree hides that mount,
  // so the table would not describe the sandbox any more.
  const ancestorOfRoot = (dest) => typeof dest === 'string' && dest !== normRoot &&
    (dest === '/' || normRoot.startsWith(`${dest}/`));
  const effects = [];
  for (const option of options) {
    const { flag, values } = option;
    if (BWRAP_MOUNT_OPTIONS.has(flag)) {
      // An entry the sandbox cannot reproduce is refused before the subtree
      // filter: a data mount or descriptor mount outside the subtree can
      // still change the table, and a dropped one would widen the mirror.
      if (BWRAP_UNREPRODUCIBLE_MOUNTS.has(flag)) {
        throw new Error('ACP_BWRAP_WORKSPACE_MOUNT_UNREPRODUCIBLE');
      }
      const dest = bwrapDestination(values[1]);
      if (!inside(dest)) {
        if (ancestorOfRoot(dest) && effects.some((effect) => effect.kind !== 'seal' && inside(effect.dest))) {
          throw new Error('ACP_BWRAP_WORKSPACE_MOUNT_UNREPRODUCIBLE');
        }
        continue;
      }
      effects.push({
        kind: 'mount', dest, source: values[0],
        mode: BWRAP_MOUNT_OPTIONS.get(flag) ? 'rw' : 'ro',
        optional: flag.endsWith('-try'),
      });
      continue;
    }
    if (flag === '--remount-ro') {
      const dest = bwrapDestination(values[0]);
      if (inside(dest)) effects.push({ kind: 'seal', dest });
      continue;
    }
    if (BWRAP_CREATE_OPTIONS.has(flag)) {
      const rawDest = (flag === '--file' || flag === '--symlink') ? values[1] : values[0];
      const dest = bwrapDestination(rawDest);
      if (!inside(dest)) {
        // An ancestor filesystem or device mount after the workspace hides
        // the workspace itself; the mirror cannot describe that table.
        if (ancestorOfRoot(dest) && effects.some((effect) => effect.kind !== 'seal' && inside(effect.dest))) {
          throw new Error('ACP_BWRAP_WORKSPACE_MOUNT_UNREPRODUCIBLE');
        }
        continue;
      }
      effects.push({ kind: 'create', dest });
    }
  }
  // Apply the non-seal effects in order. An entry at a destination hides everything
  // the sandbox had under it, so the last one at a destination wins.
  const applied = [];
  for (const effect of effects) {
    if (effect.kind === 'seal') continue;
    for (let index = applied.length - 1; index >= 0; index -= 1) {
      const entry = applied[index];
      if (entry.dest === effect.dest || entry.dest.startsWith(`${effect.dest}/`)) applied.splice(index, 1);
    }
    applied.push(effect);
  }
  // Apply seals after all mounts have been processed, failing closed whether
  // the seal appeared before or after the bind.
  for (const effect of effects) {
    if (effect.kind !== 'seal') continue;
    let target = null;
    for (const entry of applied) {
      if (entry.kind !== 'mount') continue;
      const beneath = entry.dest === '/' ? '/' : `${entry.dest}/`;
      if (effect.dest !== entry.dest && !effect.dest.startsWith(beneath)) continue;
      if (target === null || entry.dest.length > target.dest.length) target = entry;
    }
    if (target !== null) target.mode = 'ro';
  }
  // An entry the sandbox created inside the tree has no bind that reproduces
  // it, so the table cannot be mirrored.
  if (applied.some((entry) => entry.kind === 'create')) {
    throw new Error('ACP_BWRAP_WORKSPACE_MOUNT_UNREPRODUCIBLE');
  }
  const base = applied.find((entry) => entry.kind === 'mount' && entry.dest === normRoot) ?? null;
  const overlays = applied
    .filter((entry) => entry.kind === 'mount' && entry.dest !== normRoot)
    .map((entry) => ({
      relative: entry.dest.slice(prefix.length),
      source: entry.source,
      mode: entry.mode,
      optional: entry.optional === true,
    }));
  return {
    base: base === null ? null : { source: base.source, mode: base.mode, optional: base.optional === true },
    overlays,
  };
}

// Returns the options with their values and the command boundary. An option the
// grammar does not know is an error: its arity, and so every mount after it, is unproven.
export function parseBwrapArgv(args) {
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw Error('ACP_BWRAP_ARGV_INVALID');
  const options = [];
  for (let index = 0; index < args.length;) {
    const token = args[index];
    if (token === '--') return { options, separator: index, commandStart: index + 1 };
    if (!token.startsWith('-')) return { options, separator: -1, commandStart: index };
    const arity = BWRAP_OPTION_ARITY.get(token);
    if (arity === undefined || index + arity >= args.length) throw Error('ACP_BWRAP_ARGV_INVALID');
    options.push({ flag: token, values: args.slice(index + 1, index + 1 + arity), index });
    index += 1 + arity;
  }
  throw Error('ACP_BWRAP_ARGV_INVALID');
}

export function bwrapGrammarOrNull(args) {
  try { return parseBwrapArgv(args); } catch { return null; }
}

// Index where the options end and the command begins: the explicit separator when
// present, else the first command token. With remountRo, an option "--remount-ro"
// before that boundary is returned instead, so a mount can be placed before sealing.
export function bwrapBoundaryIndex(args, { remountRo = false } = {}) {
  const grammar = parseBwrapArgv(args);
  const seal = remountRo ? grammar.options.find(option => option.flag === '--remount-ro')?.index ?? -1 : -1;
  if (seal >= 0) return seal;
  return grammar.separator >= 0 ? grammar.separator : grammar.commandStart;
}

// bubblewrap resolves a destination from the sandbox root, so "workspace" and
// "//workspace" are /workspace. A destination that climbs with ".." is refused.
export function bwrapDestination(value) {
  if (typeof value !== 'string' || value === '' || value.includes('\0') || value.split('/').includes('..')) {
    throw Error('ACP_BWRAP_ARGV_INVALID');
  }
  return path.posix.resolve('/', value);
}
