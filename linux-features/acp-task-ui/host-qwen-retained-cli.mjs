// Qwen's pin is separate from other harnesses so a Qwen release does not
// change the source identity of otherwise unchanged Claude, Muse or Pi routes.
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const QWEN_PRIVATE_CLI_VERSION = '0.26.3';
export const QWEN_PRIVATE_CLI_TREE_SHA256 = 'd06d047b8236330aeb6d73580bef5859ad76a2a91f98f3cd904595c5c5a7496e';
export const QWEN_PRIVATE_RELEASE_SHA256 = '224947917e63bba9b7e415c35632d17a5d4e503dcc410b28c3e5b17344d3f812';
export const QWEN_PRIVATE_NODE_SHA256 = 'fde6a4bf8d0562f7751d1a2d6cb9b417c4cfe107bbcb0aa3e9a24e125e348f48';
const staged = new URL('./acp/pi-tree-digest.mjs', import.meta.url);
const { piTreeDigest } = await import(existsSync(fileURLToPath(staged)) ? staged.href : new URL('../../scripts/acp/pi-tree-digest.mjs', import.meta.url).href);
const run = promisify(execFile);

export function retainedQwenRoot(home = os.homedir()) {
  return path.join(home, '.local/share/codex-desktop/acp-agents/qwen-code', QWEN_PRIVATE_CLI_VERSION);
}
async function validate(root) {
  const info = await fs.lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() || info.mode & 0o022 ||
      await fs.realpath(root) !== root || await piTreeDigest(root) !== QWEN_PRIVATE_CLI_TREE_SHA256)
    throw Error('QWEN_RETAINED_CLI_IDENTITY_INVALID');
  const visit = async directory => {
    for (const item of await fs.readdir(directory, { withFileTypes: true })) {
      const child = path.join(directory, item.name), st = await fs.lstat(child);
      if (st.uid !== process.getuid() || st.mode & 0o022 || st.isSymbolicLink() ||
          (!st.isDirectory() && (!st.isFile() || st.nlink !== 1))) throw Error('QWEN_RETAINED_CLI_SHARED_DEPENDENCY');
      if (st.isDirectory()) await visit(child);
    }
  };
  await visit(root);
  const entry = await fs.lstat(path.join(root, 'bin/qwen'));
  if (!entry.isFile() || !(entry.mode & 0o111)) throw Error('QWEN_RETAINED_CLI_ENTRY_INVALID');
}
export async function verifyRetainedQwen(home = os.homedir()) {
  const root = retainedQwenRoot(home); await validate(root);
  return { version: QWEN_PRIVATE_CLI_VERSION, sha256: QWEN_PRIVATE_CLI_TREE_SHA256, cli: path.join(root, 'bin/qwen'), root };
}
// The source is separately acquired and verified against the official release.
// An existing retained version is never overwritten, even if it is invalid.
export async function provisionRetainedQwen({ home = os.homedir(), source = path.join(home, '.local/lib/qwen-code') } = {}) {
  const root = retainedQwenRoot(home);
  try { return { status: 'retained', ...await verifyRetainedQwen(home) }; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  await validate(source);
  const parent = path.dirname(root); await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(parent);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o022 || await fs.realpath(parent) !== parent)
    throw Error('QWEN_RETAINED_CLI_DIRECTORY_UNSAFE');
  const lock = path.join(parent, '.stage-' + QWEN_PRIVATE_CLI_VERSION), fd = await fs.open(lock, 'wx', 0o600);
  const temporary = path.join(parent, '.stage-' + randomUUID());
  try {
    try { return { status: 'retained', ...await verifyRetainedQwen(home) }; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await fs.cp(source, temporary, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
    await validate(temporary);
    try { await fs.lstat(root); throw Error('QWEN_RETAINED_CLI_TARGET_EXISTS'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await run('/usr/bin/mv', ['--no-clobber', '--no-target-directory', temporary, root]);
    try { await fs.lstat(temporary); throw Error('QWEN_RETAINED_CLI_TARGET_EXISTS'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const out = await fs.open(parent, 'r'); try { await out.sync(); } finally { await out.close(); }
    return { status: 'published', ...await verifyRetainedQwen(home) };
  } finally { await fs.rm(temporary, { recursive: true, force: true }); await fd.close(); await fs.unlink(lock); }
}
