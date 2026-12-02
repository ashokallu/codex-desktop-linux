import assert from 'node:assert/strict';
import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import fs from 'node:fs';
const fsExistsSync = (p) => fs.existsSync(p);
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveDesktopProjectToolsNode } from './project-tools.mjs';

test('project tools resolve only the Node belonging to their staged Desktop app', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'project-tools-desktop-node-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = path.join(root, 'candidate'), core = path.join(app, '.codex-linux/features/acp-task-ui/acp');
  const node = path.join(app, 'resources/cua_node/bin/node'), manifest = path.join(app, 'resources/cua_node/manifest.json');
  await mkdir(core, { recursive: true }); await mkdir(path.dirname(node), { recursive: true });
  await writeFile(node, 'fixture executable', { mode: 0o755 });
  const record = { platform: 'linux', arch: process.arch, node_binary_version: '24.22.1', node_path: 'bin/node' };
  await writeFile(manifest, JSON.stringify(record), { mode: 0o644 });
  assert.equal(resolveDesktopProjectToolsNode(core, '/opt/other/resources/cua_node/bin/node').path, node,
    'a staged candidate never borrows the installed app runtime');
  assert.equal(resolveDesktopProjectToolsNode('/source/scripts/acp', node).path, node,
    'source tests may use their packaged Desktop runtime');
  // Pinned fallback: digest-pinned bits at the user mise path (24.22.1 or 24.18.0)
  // are accepted only for the exact pinned version/arch.
  const miseRoot = path.join(os.homedir(), '.local/share/mise/installs/node');
  for (const version of ['24.22.1', '24.18.0']) {
    const fallback = path.join(miseRoot, `${version}/bin/node`);
    if (!fsExistsSync(fallback)) continue;
    const expected = resolveDesktopProjectToolsNode('/source/scripts/acp', fallback, process.arch);
    assert.equal(expected.path, fallback);
    assert.equal(expected.version, version);
    if (process.arch === 'x64') assert.throws(() => resolveDesktopProjectToolsNode('/source/scripts/acp', fallback, 'arm64'),
      /ACP_TOOLS_DESKTOP_NODE_UNAVAILABLE/);
  }
  assert.throws(() => resolveDesktopProjectToolsNode('/source/scripts/acp', path.join(miseRoot, '99.0.0/bin/node')),
    /ACP_TOOLS_DESKTOP_NODE_UNAVAILABLE/);
  await writeFile(manifest, JSON.stringify({ ...record, arch: 'arm64' }));
  const arm = resolveDesktopProjectToolsNode(core, node, 'arm64');
  assert.equal(arm.sha256, '7ccbfb95bef5fc5ecc1d9dca7aff4d355176ea6eb7419c0c99193ea8b1274391');
  assert.throws(() => resolveDesktopProjectToolsNode(core, node, 'x64'), /ACP_TOOLS_DESKTOP_NODE_UNAVAILABLE/);
  await writeFile(manifest, JSON.stringify(record));
  assert.throws(() => resolveDesktopProjectToolsNode('/source/scripts/acp', '/home/user/.local/share/mise/installs/node/24/bin/node'),
    /ACP_TOOLS_DESKTOP_NODE_UNAVAILABLE/);
  await writeFile(manifest, JSON.stringify({ ...record, node_binary_version: '99.0.0' }));
  // A broken staged candidate must never borrow either a Desktop or a
  // digest-pinned development runtime from the caller.
  const fallbackPath = path.join(os.homedir(), '.local/share/mise/installs/node/24.18.0/bin/node');
  assert.throws(() => resolveDesktopProjectToolsNode(core, fallbackPath), /ACP_TOOLS_DESKTOP_NODE_UNAVAILABLE/);
  assert.throws(() => resolveDesktopProjectToolsNode(core, node), /ACP_TOOLS_DESKTOP_NODE_UNAVAILABLE/);
  assert.throws(() => resolveDesktopProjectToolsNode(core), /ACP_TOOLS_DESKTOP_NODE_UNAVAILABLE/);
  assert.throws(() => resolveDesktopProjectToolsNode(core, '/non-pinned/node'), /ACP_TOOLS_DESKTOP_NODE_UNAVAILABLE/);
  await writeFile(manifest, JSON.stringify(record));
  await chmod(node, 0o777);
  assert.throws(() => resolveDesktopProjectToolsNode(core), /ACP_TOOLS_DESKTOP_NODE_UNAVAILABLE/);
  assert.throws(() => resolveDesktopProjectToolsNode(core, '/non-pinned/node'), /ACP_TOOLS_DESKTOP_NODE_UNAVAILABLE/);
  await chmod(node, 0o755);
  const other = path.join(root, 'other-node');
  await link(node, other);
  assert.throws(() => resolveDesktopProjectToolsNode(core), /ACP_TOOLS_DESKTOP_NODE_UNAVAILABLE/);
  await rm(other); await rm(node); await symlink('/usr/bin/node', node);
  assert.throws(() => resolveDesktopProjectToolsNode(core), /ACP_TOOLS_DESKTOP_NODE_UNAVAILABLE/);
});
