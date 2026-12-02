import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { inspectCurrentCheckout } from '../../linux-features/acp-task-ui/host-current-checkout-target.mjs';
import { buildOpenCodeWorktreeSandboxArgs, createSyntheticReadonlyGitWorkspace,
  inspectOpenCodeCurrentCheckout, startOpenCodeExactHostWriter, validateOpenCodeWorktree } from './opencode-adapter.mjs';

test('OpenCode current-checkout inspection binds the host proof and hides normal and linked Git metadata', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-current-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), linked = path.join(root, 'linked');
  fs.mkdirSync(source);
  const git = (...args) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(source, 'tracked'), 'committed\n');
  git('add', 'tracked');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  git('worktree', 'add', '-q', '-b', 'linked', linked);
  const head = git('rev-parse', 'HEAD');
  for (const [name, checkout] of [['ordinary', source], ['linked', linked]]) {
    fs.writeFileSync(path.join(checkout, 'tracked'), 'pre-existing dirty work\n');
    const proof = await inspectCurrentCheckout({ checkoutPath: checkout, headCommit: head, writerId: 'fixture' });
    const input = { target: checkout, projectRoot: checkout, checkoutWriterProof: proof,
      verifyCurrentCheckout: async () => proof };
    await assert.rejects(startOpenCodeExactHostWriter({ ...input, targetMode: 'current-branch', childId: 'fixture-child',
      modelId: 'deepseek/deepseek-v4-flash', effortId: 'low' }), /HOST_AUTHORIZATION_UNPROVEN/,
      'a copied checkout proof and caller-supplied verifier cannot start a host writer');
    await assert.rejects(inspectOpenCodeCurrentCheckout({ ...input, verifyCurrentCheckout: null }), /AUTHORIZATION_UNAVAILABLE/);
    await assert.rejects(inspectOpenCodeCurrentCheckout({ ...input, verifyCurrentCheckout: async () => ({ ...proof, headCommit: 'b'.repeat(40) }) }), /AUTHORIZATION_UNAVAILABLE/);
    assert.throws(() => validateOpenCodeWorktree({ worktree: checkout, wholeWorkingTree: true }), /metadata|independent clone/);
    const worktree = await inspectOpenCodeCurrentCheckout(input);
    assert.equal(worktree.currentCheckout, true);
    assert.equal(worktree.gitMetadataDirectory, name === 'ordinary');
    const run = path.join(root, 'run-' + name);
    for (const entry of ['config', 'data', 'cache', 'state', 'bridge']) fs.mkdirSync(path.join(run, entry), { recursive: true });
    const placeholder = path.join(run, 'workspace-git-placeholder');
    if (worktree.gitMetadataDirectory) createSyntheticReadonlyGitWorkspace(placeholder);
    else fs.writeFileSync(placeholder, '', { mode: 0o400 });
    const args = buildOpenCodeWorktreeSandboxArgs({ binary: '/usr/bin/true', runRoot: run, worktree });
    const protectedPath = worktree.gitMetadataDirectory ? '/workspace/.git/config' : '/workspace/.git';
    args.splice(args.indexOf('--') + 1, args.length, '/bin/sh', '-c',
      `test "$(cat /workspace/tracked)" = "pre-existing dirty work"; printf new > /workspace/new; if printf changed > ${protectedPath} 2>/dev/null; then exit 12; fi`);
    execFileSync('/usr/bin/bwrap', args, { timeout: 10000, stdio: 'pipe' });
    assert.equal(fs.readFileSync(path.join(checkout, 'tracked'), 'utf8'), 'pre-existing dirty work\n');
    assert.equal(fs.readFileSync(path.join(checkout, 'new'), 'utf8'), 'new');
    assert.equal((await inspectCurrentCheckout({ checkoutPath: checkout, headCommit: head, writerId: 'fixture' })).gitEntryIdentity,
      proof.gitEntryIdentity);
  }
});
