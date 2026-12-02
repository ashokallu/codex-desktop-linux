import assert from 'node:assert/strict';
import { mkdtemp, mkdir, lstat, rename, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { prepareAgySessionHome, prepareAgySessionHomeAt } from './host-agy-runtime.mjs';
import { prepareClaudeSessionHome, prepareClaudeSessionHomeAt } from './host-claude-runtime.mjs';
import { prepareCodexSessionHome, prepareCodexSessionHomeAt } from './host-codex-runtime.mjs';
import { preparePiSessionHome, preparePiSessionHomeAt } from './host-pi-runtime.mjs';
import { preparePiApiKeySessionHome, preparePiApiKeySessionHomeAt } from './host-pi-api-key-runtime.mjs';
import { prepareOpenCodeSessionHome, prepareOpenCodeSessionHomeAt } from './host-opencode-runtime.mjs';
import { prepareOpenCodeSessionHome as prepareOAuthHome, prepareOpenCodeSessionHomeAt as prepareOAuthHomeAt } from './host-opencode-oauth-runtime.mjs';
import { prepareMcodeSessionHome } from './host-mcode-runtime.mjs';
import { prepareQwenSessionHome } from './host-qwen-runtime.mjs';
import { prepareDeepSeekSessionHome } from './host-deepseek-runtime.mjs';
import { prepareGrokSessionHome } from './host-grok-runtime.mjs';
import { prepareVibeSessionHome } from './host-vibe-runtime.mjs';
import { sessionHomeIdentity, withResumeHomeGuard, removeDisposableProbeHome } from './host-session-home.mjs';

test('environment-selected session roots cannot redirect directory creation through a symlink', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-session-root-'));
  const previousRoot = process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
  const outside = path.join(root, 'outside');
  await mkdir(outside);
  await symlink(outside, path.join(root, 'redirect'));
  process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = path.join(root, 'redirect', 'state');
  t.after(async () => {
    if (previousRoot === undefined) delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    else process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  });
  for (const prepare of [prepareAgySessionHome, prepareClaudeSessionHome, prepareCodexSessionHome,
    preparePiSessionHome, preparePiApiKeySessionHome, prepareOpenCodeSessionHome, prepareOAuthHome,
    prepareMcodeSessionHome, prepareQwenSessionHome, prepareDeepSeekSessionHome, prepareGrokSessionHome,
    prepareVibeSessionHome]) {
    await assert.rejects(prepare(root, 'test-child'), /SESSION_HOME_INVALID|SESSION_HOME_CHANGED/);
  }
  await assert.rejects(lstat(path.join(outside, 'state')), { code: 'ENOENT' });
});

test('retained session homes reject symlinked parents before creating descendants', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-session-home-test-'));
  const previousRoot = process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
  process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = path.join(root, 'state');
  t.after(async () => {
    if (previousRoot === undefined) delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    else process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  });
  const cases = [
    ['agy', prepareAgySessionHome, prepareAgySessionHomeAt, 'gemini', 'antigravity-acp'],
    ['claude', prepareClaudeSessionHome, prepareClaudeSessionHomeAt, '.claude', 'projects'],
    ['codex', prepareCodexSessionHome, prepareCodexSessionHomeAt, '.codex', 'sessions'],
    ['pi', preparePiSessionHome, preparePiSessionHomeAt, '.pi', 'agent'],
    ['pi-key', preparePiApiKeySessionHome, preparePiApiKeySessionHomeAt, '.pi', 'agent'],
    ['opencode', prepareOpenCodeSessionHome, prepareOpenCodeSessionHomeAt, 'data', 'opencode'],
    ['opencode-oauth', prepareOAuthHome, prepareOAuthHomeAt, 'data', 'opencode'],
  ];
  for (const [id, prepare, prepareAt, parent, child] of cases) {
    const session = path.join(root, 'state', 'session-homes', id);
    const outside = path.join(root, `outside-${id}`);
    await mkdir(session, { recursive: true });
    await mkdir(outside);
    await symlink(outside, path.join(session, parent));
    await assert.rejects(prepare(root, id), /SESSION_HOME_INVALID/, id);
    await assert.rejects(lstat(path.join(outside, child)), { code: 'ENOENT' }, id);
    await assert.rejects(prepareAt(root, `${session}/../${id}`), /SESSION_HOME_INVALID/, id);
    await rm(path.join(session, parent));
    assert.equal(await prepare(root, id), session);
    assert.equal((await lstat(path.join(session, parent, child))).mode & 0o777, 0o700);
    assert.equal(await prepareAt(root, session), session);
  }
});

test('resume preparation retains the original home and never recreates missing state', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-session-home-guard-'));
  const previousRoot = process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
  process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = path.join(root, 'state');
  t.after(async () => {
    if (previousRoot === undefined) delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    else process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  });
  const homesRoot = path.join(root, 'state', 'session-homes');
  const cases = [
    ['agy', prepareAgySessionHome, 'gemini'], ['claude', prepareClaudeSessionHome, '.claude'],
    ['codex', prepareCodexSessionHome, '.codex'], ['pi', preparePiSessionHome, '.pi'],
    ['pi-key', preparePiApiKeySessionHome, '.pi'], ['opencode', prepareOpenCodeSessionHome, 'data'],
    ['opencode-oauth', prepareOAuthHome, 'data'], ['mcode', prepareMcodeSessionHome, 'data'],
    ['qwen', prepareQwenSessionHome, '.qwen'], ['deepseek', prepareDeepSeekSessionHome, 'data'],
    ['grok', prepareGrokSessionHome, 'data'], ['vibe', prepareVibeSessionHome, '.vibe'],
  ];
  for (const [id, prepare, child] of cases) {
    const home = await prepare(root, id);
    const identity = await sessionHomeIdentity(homesRoot, home);
    const guard = { homesRoot, sessionHome: home, identity };
    assert.equal(await withResumeHomeGuard(guard, () => prepare(root, id)), home, id);
    await rm(path.join(home, child), { recursive: true });
    await assert.rejects(withResumeHomeGuard(guard, () => prepare(root, id)),
      { code: 'SESSION_HOME_CHANGED' }, id);
    await assert.rejects(lstat(path.join(home, child)), { code: 'ENOENT' }, id);
    await rename(home, home + '-moved');
    await mkdir(home, { mode: 0o700 });
    await assert.rejects(withResumeHomeGuard(guard, () => prepare(root, id)),
      { code: 'SESSION_HOME_CHANGED' }, id);
  }
});

test('disposable probe cleanup preserves replaced or non-probe homes', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-probe-home-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homesRoot = path.join(root, 'session-homes');
  const home = path.join(homesRoot, 'probe-12345678-1234-1234-1234-123456789abc');
  await mkdir(home, { recursive: true, mode: 0o700 });
  const identity = await sessionHomeIdentity(homesRoot, home);
  await rename(home, home + '-original');
  await mkdir(home, { mode: 0o700 });
  assert.equal(await removeDisposableProbeHome(homesRoot, home, identity), false);
  assert.equal((await lstat(home)).isDirectory(), true);
  assert.equal(await removeDisposableProbeHome(homesRoot, home + '-original', identity), false);
});
