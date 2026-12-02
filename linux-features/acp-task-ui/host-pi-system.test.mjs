import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { piAdapterDependencyArgs, piAdapterDependencyMounts, systemPiIdentityDigest } from './host-pi-system.mjs';
import { systemCodexAdapterTreeDigest } from './host-codex-system.mjs';
import { PI_ROLES, sandboxArgs } from './host-pi-runtime.mjs';
import { piApiKeySandboxArgs } from './host-pi-api-key-runtime.mjs';

for (const layout of ['nested', 'hoisted']) test(`Pi ${layout} adapter dependencies reach both confined launch routes`, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-dependency-layout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nodeModules = path.join(root, 'node_modules'), adapter = path.join(nodeModules, 'pi-acp');
  const dependency = path.join(layout === 'nested' ? path.join(adapter, 'node_modules') : nodeModules, '@fixture', 'sdk');
  const transitive = path.join(nodeModules, 'fixture-transitive');
  const unrelated = path.join(nodeModules, 'unrelated');
  await Promise.all([adapter, dependency, transitive, unrelated].map(directory => mkdir(directory, { recursive: true })));
  const manifest = (directory, data) => writeFile(path.join(directory, 'package.json'), JSON.stringify(data));
  await Promise.all([
    manifest(adapter, { name: 'pi-acp', type: 'module', dependencies: { '@fixture/sdk': '*' } }),
    manifest(dependency, { name: '@fixture/sdk', type: 'module', main: 'index.js', dependencies: { 'fixture-transitive': '*' } }),
    manifest(transitive, { name: 'fixture-transitive', type: 'module', main: 'index.js' }),
    writeFile(path.join(adapter, 'index.js'), "import {value} from '@fixture/sdk'; console.log(value);\n"),
    writeFile(path.join(dependency, 'index.js'), "export {value} from 'fixture-transitive';\n"),
    writeFile(path.join(transitive, 'index.js'), "export const value='dependencies-ready';\n"),
    writeFile(path.join(unrelated, 'private.txt'), 'must not be mounted'),
  ]);
  const mounts = await piAdapterDependencyMounts(adapter), args = piAdapterDependencyArgs(mounts);
  assert.deepEqual(mounts.map(item => item.name), layout === 'nested'
    ? ['fixture-transitive'] : ['@fixture/sdk', 'fixture-transitive']);
  assert.equal(args.includes(unrelated), false);
  const files = { adapterRoot: root, adapterDependencyMounts: mounts, piRoot: '/pi', node: '/node',
    socat: '/socat', launcher: '/launcher/pi-rpc-launcher.mjs' };
  for (const launch of [sandboxArgs(files, '/run', PI_ROLES.xai), piApiKeySandboxArgs(files, '/run', { socketName: 'proxy.sock' })])
    for (const mount of mounts) assert.ok(launch.includes(mount.source), `${mount.name} is mounted`);

  const probe = spawnSync('/usr/bin/bwrap', ['--unshare-user', '--unshare-pid', '--unshare-net',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--', '/usr/bin/true'], { encoding: 'utf8', timeout: 5000 });
  if (probe.status !== 0) { t.skip('Bubblewrap user namespaces are unavailable on this host'); return; }
  const result = spawnSync('/usr/bin/bwrap', ['--unshare-user', '--unshare-pid', '--unshare-net',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--dir', '/opt', '--dir', '/opt/pi-acp', '--dir', '/opt/pi-acp/node_modules',
    '--ro-bind', adapter, '/opt/pi-acp/node_modules/pi-acp', ...args,
    '--', '/usr/bin/node', '/opt/pi-acp/node_modules/pi-acp/index.js'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /dependencies-ready/);
});

test('Pi rejects a dependency that resolves to the owners home', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-home-dependency-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), modules = path.join(root, 'node_modules'), adapter = path.join(modules, 'pi-acp');
  await mkdir(home); await mkdir(adapter, { recursive: true });
  await writeFile(path.join(home, 'package.json'), JSON.stringify({ name: 'home-link' }));
  await writeFile(path.join(adapter, 'package.json'), JSON.stringify({ name: 'pi-acp', dependencies: { 'home-link': '*' } }));
  await symlink(home, path.join(modules, 'home-link'));
  await assert.rejects(piAdapterDependencyMounts(adapter, { home }), /contains the home directory/);
});

test('Pi keeps nested dependency versions in their parent mounts and observes edits', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-dependency-conflict-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const modules = path.join(root, 'node_modules'), adapter = path.join(modules, 'pi-acp');
  await mkdir(adapter, { recursive: true });
  await writeFile(path.join(adapter, 'package.json'), JSON.stringify({ name: 'pi-acp', type: 'module', dependencies: { one: '*', two: '*' } }));
  await writeFile(path.join(adapter, 'index.js'), "import one from 'one'; import two from 'two'; console.log(one + ',' + two);\n");
  for (const name of ['one', 'two']) {
    const pkg = path.join(modules, name), nested = path.join(pkg, 'node_modules/shared');
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name, type: 'module', main: 'index.js', dependencies: { shared: '*' } }));
    await writeFile(path.join(pkg, 'index.js'), "export {default} from 'shared';\n");
    await writeFile(path.join(nested, 'package.json'), JSON.stringify({ name: 'shared', type: 'module', main: 'index.js' }));
    await writeFile(path.join(nested, 'index.js'), `export default '${name}';`);
  }
  const mounts = await piAdapterDependencyMounts(adapter);
  assert.deepEqual(mounts.map(mount => mount.name).sort(), ['one', 'two']);
  assert.ok(mounts.every(mount => !mount.name.includes('shared')));
  const probe = spawnSync('/usr/bin/bwrap', ['--unshare-user', '--unshare-pid', '--unshare-net',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--', '/usr/bin/true'], { encoding: 'utf8', timeout: 5000 });
  if (probe.status === 0) {
  const execution = spawnSync('/usr/bin/bwrap', ['--unshare-user', '--unshare-pid', '--unshare-net',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--dir', '/opt', '--dir', '/opt/pi-acp', '--dir', '/opt/pi-acp/node_modules',
    '--ro-bind', adapter, '/opt/pi-acp/node_modules/pi-acp', ...piAdapterDependencyArgs(mounts),
    '--', '/usr/bin/node', '/opt/pi-acp/node_modules/pi-acp/index.js'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(execution.status, 0, execution.stderr);
  assert.equal(execution.stdout.trim(), 'one,two');
  } else t.diagnostic('Bubblewrap user namespaces unavailable; nested layout was inspected only');
  const digest = async () => systemPiIdentityDigest({ adapterTreeSha256: await systemCodexAdapterTreeDigest(adapter) });
  const before = await digest();
  await writeFile(path.join(modules, 'one/node_modules/shared/index.js'), "export default 'changed';");
  assert.notEqual(await digest(), before);
});
