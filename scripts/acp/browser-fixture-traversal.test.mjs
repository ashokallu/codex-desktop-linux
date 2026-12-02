// A workspace fixture is read by the host from the session's own workspace.
// The read must not depend on a pathname the agent can change: a directory the
// agent owns may be swapped for a symlink between any two checks.
//
// These tests cover the escape the fix removes and the race that could
// reintroduce it. The first test shows that a checked pathname can still be
// redirected before it is read, which is why the resolver no longer reads by
// pathname. The second runs the resolver against a workspace that is being
// swapped continuously and requires that the read never leaves the workspace.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BROWSER_FIXTURE_LIMIT_BYTES, pinWorkspaceRoot, readWorkspaceBytes, resolveFixture } from './browser-page.mjs';

const INSIDE = '<!doctype html><title>Inside</title>';
const OUTSIDE = '<!doctype html><title>Outside</title>';

// Swaps one workspace directory between a real directory and a symlink to a
// directory outside the workspace. The real directory holds the fixture; the
// symlink holds a file with different content, so a read that follows the
// name is visible in the result.
const SWAPPER = `
const fs = require('node:fs');
const workspace = process.env.FIXTURE_WORKSPACE;
const outside = process.env.FIXTURE_OUTSIDE;
const held = process.env.FIXTURE_HELD;
const cycles = Number(process.env.FIXTURE_CYCLES || 0);
for (let i = 0; i < cycles; i += 1) {
  try {
    fs.renameSync(workspace, held);
    fs.symlinkSync(outside, workspace);
    fs.unlinkSync(workspace);
    fs.renameSync(held, workspace);
  } catch {
    try { fs.renameSync(held, workspace); } catch { /* the parent already cleaned up */ }
  }
}
`;

function base(t, prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('a pathname that was checked can still be redirected before it is read', { timeout: 60_000 }, async (t) => {
  const directory = base(t, 'browser-fixture-hazard-');
  const root = path.join(directory, 'workspace');
  const outside = path.join(directory, 'outside.html');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'page.html'), INSIDE);
  fs.writeFileSync(outside, OUTSIDE);

  // The shape the resolver no longer uses: a pathname is resolved and
  // stat-checked, and then the same pathname is read. A workspace the agent
  // owns can change what that pathname names in between, and the read follows
  // it out of the workspace.
  const checked = fs.realpathSync(path.join(root, 'page.html'));
  assert.equal(fs.statSync(checked).isFile(), true);
  fs.unlinkSync(checked);
  fs.symlinkSync(outside, checked);
  assert.equal(fs.readFileSync(checked, 'utf8'), OUTSIDE,
    'a checked pathname can be redirected to a host file before it is read');

  // The resolver refuses that shape instead of reading it.
  assert.throws(() => resolveFixture({ workspaceRoot: root, fixture: 'page.html' }),
    /BROWSER_FIXTURE_INVALID/);
});

test('a fixture reached through a symlinked directory or file is refused', { timeout: 60_000 }, async (t) => {
  const directory = base(t, 'browser-fixture-escape-');
  const root = path.join(directory, 'workspace');
  const outside = path.join(directory, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'page.html'), OUTSIDE);
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'sub', 'page.html'), INSIDE);
  fs.symlinkSync(outside, path.join(root, 'linked'));
  fs.symlinkSync(path.join(outside, 'page.html'), path.join(root, 'escape.html'));

  assert.throws(() => resolveFixture({ workspaceRoot: root, fixture: 'linked/page.html' }),
    /BROWSER_FIXTURE_INVALID/, 'a symlinked directory component is refused');
  assert.throws(() => resolveFixture({ workspaceRoot: root, fixture: 'escape.html' }),
    /BROWSER_FIXTURE_INVALID/, 'a symlinked fixture is refused');
  assert.equal(resolveFixture({ workspaceRoot: root, fixture: 'sub/page.html' }), INSIDE,
    'the real fixture is still read');
});

test('a fixture above the size bound is refused', { timeout: 60_000 }, async (t) => {
  const directory = base(t, 'browser-fixture-bound-');
  const root = path.join(directory, 'workspace');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'page.html'), 'x'.repeat(BROWSER_FIXTURE_LIMIT_BYTES + 1));
  assert.throws(() => resolveFixture({ workspaceRoot: root, fixture: 'page.html' }),
    /BROWSER_FIXTURE_INVALID/);
});

test('a workspace directory swapped for a symlink cannot redirect the fixture read',
  { timeout: 120_000 }, async (t) => {
    const directory = base(t, 'browser-fixture-race-');
    const root = path.join(directory, 'workspace');
    const outside = path.join(directory, 'outside');
    const sub = path.join(root, 'sub');
    const held = path.join(directory, 'held');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'page.html'), INSIDE);
    fs.writeFileSync(path.join(outside, 'page.html'), OUTSIDE);

    const child = spawn(process.execPath, ['-e', SWAPPER], {
      env: { ...process.env, FIXTURE_WORKSPACE: sub, FIXTURE_OUTSIDE: outside,
        FIXTURE_HELD: held, FIXTURE_CYCLES: '200000' },
      stdio: 'ignore',
    });
    t.after(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } });
    let exited = false;
    child.on('exit', () => { exited = true; });

    let inside = 0;
    let refusals = 0;
    let escaped = null;
    let iterations = 0;
    while (!exited && iterations < 200000) {
      iterations += 1;
      try {
        const html = resolveFixture({ workspaceRoot: root, fixture: 'sub/page.html' });
        if (html === OUTSIDE) escaped = html;
        else inside += 1;
      } catch {
        refusals += 1;
      }
      // Yield often enough for the child's exit to be observed.
      if (iterations % 25 === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    }
    child.kill('SIGKILL');

    assert.equal(escaped, null, 'the fixture read never left the workspace');
    assert.ok(inside > 0, 'the fixture was read while the workspace was being swapped');
    assert.ok(refusals > 0, 'the swap was observed by the resolver');
    assert.ok(iterations > 500, `the race was exercised: ${iterations} iterations`);
  });

test('a workspace root swapped for a symlink during fixture read and site-asset read is refused and yields zero bytes from outside',
  { timeout: 120_000 }, async (t) => {
    const directory = base(t, 'browser-root-swap-');
    const root = path.join(directory, 'workspace');
    const outside = path.join(directory, 'outside');
    const held = path.join(directory, 'held');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(root, 'page.html'), INSIDE);
    fs.writeFileSync(path.join(outside, 'page.html'), OUTSIDE);

    const pinned = pinWorkspaceRoot(root);
    t.after(() => pinned.close());

    const child = spawn(process.execPath, ['-e', SWAPPER], {
      env: { ...process.env, FIXTURE_WORKSPACE: root, FIXTURE_OUTSIDE: outside,
        FIXTURE_HELD: held, FIXTURE_CYCLES: '200000' },
      stdio: 'ignore',
    });
    t.after(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } });
    let exited = false;
    child.on('exit', () => { exited = true; });

    let inside = 0;
    let refusals = 0;
    let escaped = null;
    let iterations = 0;
    while (!exited && iterations < 200000) {
      iterations += 1;
      try {
        const html = resolveFixture({ workspaceRoot: root, fixture: 'page.html', pinnedWorkspace: pinned });
        if (html === OUTSIDE) escaped = html;
        else inside += 1;
      } catch {
        refusals += 1;
      }
      try {
        const bytes = readWorkspaceBytes({ workspaceRoot: root, relative: 'page.html', limitBytes: 1024, pinnedWorkspace: pinned });
        if (bytes.toString('utf8') === OUTSIDE) escaped = bytes.toString('utf8');
      } catch {
        refusals += 1;
      }
      if (iterations % 25 === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    }
    child.kill('SIGKILL');

    assert.equal(escaped, null, 'the fixture read never left the workspace on root swap');
    assert.ok(refusals > 0, 'the swap was observed and refused');
    assert.ok(iterations > 100, `the race was exercised: ${iterations} iterations`);
  });
test('a symlinked workspace cannot be retargeted after it is pinned', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-pin-'));
  let pin;
  try {
    const first = path.join(parent, 'first');
    const second = path.join(parent, 'second');
    const link = path.join(parent, 'workspace');
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    fs.symlinkSync(first, link);
    pin = pinWorkspaceRoot(link);
    pin.assertCurrent();
    fs.unlinkSync(link);
    fs.symlinkSync(second, link);
    assert.throws(() => pin.assertCurrent(), /BROWSER_FIXTURE_INVALID/);
  } finally {
    pin?.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
