// A versioned Desktop-owned copy of the complete official MiniMax closure.
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MCODE_PRIVATE_CLI_VERSION = '0.7.6';
export const MCODE_PRIVATE_CLI_TREE_SHA256 = '1814b1123fa087477e07cae26c7cd021fecb4574a32cfcf225be36a9d7bf6fee';
const staged = new URL('./acp/pi-tree-digest.mjs', import.meta.url);
const { piTreeDigest } = await import(existsSync(fileURLToPath(staged)) ? staged.href : new URL('../../scripts/acp/pi-tree-digest.mjs', import.meta.url).href);
const run = promisify(execFile);

export function retainedMcodeRoot(home = os.homedir()) {
  return path.join(home, '.local/share/codex-desktop/acp-agents/mcode', MCODE_PRIVATE_CLI_VERSION);
}
async function validate(root) {
  const info = await fs.lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() || info.mode & 0o022 ||
      await fs.realpath(root) !== root || await piTreeDigest(root) !== MCODE_PRIVATE_CLI_TREE_SHA256)
    throw Error('MCODE_RETAINED_CLI_IDENTITY_INVALID');
  const visit = async directory => {
    for (const item of await fs.readdir(directory, { withFileTypes: true })) {
      const child = path.join(directory, item.name), st = await fs.lstat(child);
      if (st.uid !== process.getuid() || (!st.isSymbolicLink() && st.mode & 0o022) ||
          (!st.isDirectory() && !st.isSymbolicLink() && (!st.isFile() || st.nlink !== 1)))
        throw Error('MCODE_RETAINED_CLI_SHARED_DEPENDENCY');
      // piTreeDigest already proves every symlink resolves inside this tree.
      if (st.isDirectory()) await visit(child);
    }
  };
  await visit(root);
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  if (pkg.name !== '@minimax-ai/code' || pkg.version !== MCODE_PRIVATE_CLI_VERSION)
    throw Error('MCODE_RETAINED_CLI_PACKAGE_INVALID');
}
export async function verifyRetainedMcode(home = os.homedir()) {
  const root = retainedMcodeRoot(home); await validate(root);
  return { version: MCODE_PRIVATE_CLI_VERSION, sha256: MCODE_PRIVATE_CLI_TREE_SHA256, root };
}
// Source may be a reviewed vendor installation or a reproduced npm closure;
// runtime only executes the independent copy created here.
export async function provisionRetainedMcode({ home = os.homedir(), source = path.join(home, '.minimax-code/releases',
  MCODE_PRIVATE_CLI_VERSION, 'lib/node_modules/@minimax-ai/code') } = {}) {
  const root = retainedMcodeRoot(home);
  try { return { status: 'retained', ...await verifyRetainedMcode(home) }; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  await validate(source);
  const parent = path.dirname(root); await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(parent);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o022 || await fs.realpath(parent) !== parent)
    throw Error('MCODE_RETAINED_CLI_DIRECTORY_UNSAFE');
  const lock = path.join(parent, '.stage-' + MCODE_PRIVATE_CLI_VERSION), fd = await fs.open(lock, 'wx', 0o600);
  const temporary = path.join(parent, '.stage-' + randomUUID());
  try {
    try { return { status: 'retained', ...await verifyRetainedMcode(home) }; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await fs.cp(source, temporary, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
    await validate(temporary);
    try { await fs.lstat(root); throw Error('MCODE_RETAINED_CLI_TARGET_EXISTS'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await run('/usr/bin/mv', ['--no-clobber', '--no-target-directory', temporary, root]);
    try { await fs.lstat(temporary); throw Error('MCODE_RETAINED_CLI_TARGET_EXISTS'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const out = await fs.open(parent, 'r'); try { await out.sync(); } finally { await out.close(); }
    return { status: 'published', ...await verifyRetainedMcode(home) };
  } finally { await fs.rm(temporary, { recursive: true, force: true }); await fd.close(); await fs.unlink(lock); }
}
