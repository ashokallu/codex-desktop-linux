// Explicit offline test using disposable homes and the already staged trees.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { retainedMcodeRoot, provisionRetainedMcode, verifyRetainedMcode } from './host-mcode-retained-cli.mjs';
import { retainedQwenRoot, provisionRetainedQwen, verifyRetainedQwen } from './host-qwen-retained-cli.mjs';

for (const [label, retainedRoot, provision, verify, globalRelative, entry] of [
  ['MiniMax', retainedMcodeRoot, provisionRetainedMcode, verifyRetainedMcode, '.minimax-code/releases', 'cli.js'],
  ['Qwen', retainedQwenRoot, provisionRetainedQwen, verifyRetainedQwen, '.local/lib/qwen-code', 'lib/cli.js'],
]) test(label + ' private runtime survives fake global changes and refuses a tampered private copy', {
  skip: process.env.CODEX_RETAINED_CLI_TEST !== '1', timeout: 120000,
}, async () => {
  const tmp = process.env.TMPDIR;
  assert.ok(path.isAbsolute(tmp ?? '') && Buffer.byteLength(tmp) <= 50);
  const root = await fs.mkdtemp(path.join(tmp, 'retained-'));
  const home = path.join(root, 'home'), fakeGlobal = path.join(home, globalRelative);
  try {
    await fs.mkdir(home, { mode: 0o700 });
    await fs.mkdir(fakeGlobal, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(fakeGlobal, 'global-marker'), 'old');
    const staged = await provision({ home, source: retainedRoot(os.homedir()) });
    assert.equal(staged.status, 'published');
    assert.equal(staged.root, retainedRoot(home));
    await fs.writeFile(path.join(fakeGlobal, 'global-marker'), 'upgraded');
    assert.equal((await verify(home)).sha256, staged.sha256);
    await fs.rm(fakeGlobal, { recursive: true });
    const other = path.join(root, 'other'); await fs.mkdir(other); await fs.symlink(other, fakeGlobal);
    assert.equal((await verify(home)).sha256, staged.sha256);
    await fs.unlink(fakeGlobal);
    assert.equal((await verify(home)).sha256, staged.sha256);
    await fs.appendFile(path.join(staged.root, entry), '\n// tampered\n');
    await assert.rejects(verify(home), /IDENTITY_INVALID/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
