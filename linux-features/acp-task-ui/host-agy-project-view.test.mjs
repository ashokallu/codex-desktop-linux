import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, readlink, rename, rm, symlink, writeFile, lstat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { prepareAgyReadOnlyProjectView, applyAgyReadOnlyProjectView } from './host-agy-project-view.mjs';
import { attestProjectMount, projectReadOnlyMount, withAssignedReadOnlyWorkspace } from './host-project-context.mjs';
import { assignedFolderMountArgs, validateAssignedFolder } from './host-assigned-folder.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-project-view-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project'), lease = path.join(root, 'lease');
  await mkdir(project, { mode: 0o700 }); await mkdir(lease, { mode: 0o700 });
  await writeFile(path.join(project, 'AGENTS.md'), 'project-instructions');
  return { root, project, lease };
}

test('missing AGY skills paths exist only in the private read-only view', async t => {
  const { project, lease } = await fixture(t);
  await symlink('AGENTS.md', path.join(project, 'instructions-link'));
  const view = await prepareAgyReadOnlyProjectView(project, lease);
  t.after(() => view.close());
  for (const name of ['.gemini', '.agents']) {
    assert.equal((await lstat(path.join(view.root, name, 'skills'))).isDirectory(), true);
    await assert.rejects(lstat(path.join(project, name)), { code: 'ENOENT' });
  }
  assert.equal(await readlink(path.join(view.root, 'instructions-link')), 'AGENTS.md');
  assert.deepEqual(view.bindings, [{ source: path.join(project, 'AGENTS.md'), destination: '/workspace/AGENTS.md' }]);
  assert.equal(view.mounts[0], '--ro-bind-fd');
  assert.equal(view.mounts[1], '3');
  assert.equal(await readFile(path.join(view.root, 'AGENTS.md'), 'utf8'), '');
  await assert.rejects(prepareAgyReadOnlyProjectView(project, lease), { code: 'EEXIST' });
  assert.equal(await prepareAgyReadOnlyProjectView(null, lease), null);
});

test('existing project skills and configuration are preserved as read-only source mounts', async t => {
  const { project, lease } = await fixture(t);
  await mkdir(path.join(project, '.agents', 'skills'), { recursive: true });
  await writeFile(path.join(project, '.agents', 'skills', 'SKILL.md'), 'existing-skill');
  await mkdir(path.join(project, '.gemini'));
  await writeFile(path.join(project, '.gemini', 'settings.json'), '{}');
  const view = await prepareAgyReadOnlyProjectView(project, lease);
  t.after(() => view.close());
  for (const name of ['.agents/skills', '.gemini/settings.json'])
    assert.ok(view.bindings.some(item => item.source === path.join(project, name) && item.destination === '/workspace/' + name));
  assert.equal((await lstat(path.join(view.root, '.gemini', 'skills'))).isDirectory(), true);
});

test('a symlinked customization parent or unsafe lease is refused', async t => {
  const { root, project, lease } = await fixture(t);
  await symlink(root, path.join(project, '.gemini'));
  await assert.rejects(prepareAgyReadOnlyProjectView(project, lease), /SKILLS_PARENT_NOT_DIRECTORY/);
  const alias = path.join(root, 'alias'); await symlink(lease, alias);
  await assert.rejects(prepareAgyReadOnlyProjectView(project, alias), /PARENT_UNSAFE/);
});

test('a source path replaced by an outside symlink cannot redirect a pinned mount', async t => {
  const { root, project, lease } = await fixture(t);
  const view = await prepareAgyReadOnlyProjectView(project, lease);
  t.after(() => view.close());
  const outside = path.join(root, 'outside'); await writeFile(outside, 'outside-secret-fixture');
  await rename(path.join(project, 'AGENTS.md'), path.join(project, 'old'));
  await symlink(outside, path.join(project, 'AGENTS.md'));
  assert.equal(await readFile(`/proc/self/fd/${view.mountFds[0]}`, 'utf8'), 'project-instructions');
});

test('view substitution cannot accept writable, different, duplicate or command-side mounts', () => {
  const view = { projectRoot: '/project', root: '/lease/view', mounts: [] };
  assert.deepEqual(applyAgyReadOnlyProjectView(['--proc', '/proc', '--ro-bind', '/project', '/workspace', '--', 'node'], view),
    ['--proc', '/proc', '--ro-bind', '/lease/view', '/workspace', '--', 'node']);
  for (const args of [
    ['--bind', '/project', '/workspace', '--', 'node'],
    ['--ro-bind', '/other', '/workspace', '--', 'node'],
    ['--', 'node', '--ro-bind', '/project', '/workspace'],
    ['--ro-bind', '/project', '/workspace', '--ro-bind', '/other', '/workspace', '--', 'node'],
  ]) assert.throws(() => applyAgyReadOnlyProjectView(args, view), /MOUNT_MISMATCH/);
});

test('kernel view reads original files and skills, satisfies mkdir, and rejects all project writes', async t => {
  const { project, lease } = await fixture(t);
  await mkdir(path.join(project, '.agents', 'skills'), { recursive: true });
  await writeFile(path.join(project, '.agents', 'skills', 'SKILL.md'), 'existing-skill');
  await symlink('AGENTS.md', path.join(project, 'instructions-link'));
  const view = await prepareAgyReadOnlyProjectView(project, lease);
  t.after(() => view.close());
  const script = 'set -eu; cat AGENTS.md instructions-link .agents/skills/SKILL.md; ' +
    'for fd in /proc/self/fd/*; do if [ -e "$fd" ]; then case "$fd" in */0|*/1|*/2) ;; *) exit 45 ;; esac; fi; done; ' +
    'mkdir -p .gemini/skills .agents/skills; ' +
    'for f in AGENTS.md new-file .gemini/skills/new-skill .agents/skills/SKILL.md; do ' +
    'if (echo forbidden > "$f") 2>/dev/null; then exit 42; fi; done; echo READY; read finish';
  const args = applyAgyReadOnlyProjectView(['--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-net',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--ro-bind', project, '/workspace', '--chdir', '/workspace', '--', '/bin/sh', '-c', script], view);
  const child = spawn('/usr/bin/bwrap', args, { stdio: ['pipe', 'pipe', 'pipe', ...view.mountFds] });
  const done = once(child, 'exit'); let output = '', errors = '';
  child.stdout.on('data', bytes => { output += bytes; });
  child.stderr.on('data', bytes => { errors += bytes; });
  t.after(() => { child.stdin.end(); if (child.exitCode === null) child.kill(); });
  try { await attestProjectMount(child.pid, view.root); }
  catch (error) { throw Error(error.message + ': ' + errors); }
  for (let n = 0; n < 100 && !output.includes('READY'); n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(output, /project-instructionsproject-instructionsexisting-skillREADY/s, errors);
  child.stdin.end('done\n'); assert.equal((await done)[0], 0, errors);
  assert.equal(await readFile(path.join(project, 'AGENTS.md'), 'utf8'), 'project-instructions');
  await assert.rejects(lstat(path.join(project, '.gemini')), { code: 'ENOENT' });
});

test('an assigned read-only folder retains its identity through the AGY project view', async t => {
  const { project, lease } = await fixture(t);
  const binding = await validateAssignedFolder({ path: project, access: 'read-only' });
  const scoped = action => withAssignedReadOnlyWorkspace(binding, assignedFolderMountArgs, action);
  const view = await scoped(() => prepareAgyReadOnlyProjectView(project, lease));
  t.after(() => view.close());
  const args = applyAgyReadOnlyProjectView(['--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-net',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    ...scoped(() => projectReadOnlyMount(project)), '--chdir', '/workspace', '--', '/bin/sh', '-c', 'read finish'], view);
  const child = spawn('/usr/bin/bwrap', args, { stdio: ['pipe', 'ignore', 'pipe', ...view.mountFds] });
  const done = once(child, 'exit');
  t.after(() => { child.stdin.end(); if (child.exitCode === null) child.kill(); });
  await scoped(() => attestProjectMount(child.pid, view.root, { projectView: view }));
  child.stdin.end('done\n'); assert.equal((await done)[0], 0);
});
