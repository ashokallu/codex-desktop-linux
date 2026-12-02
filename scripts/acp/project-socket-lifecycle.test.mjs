// Provider-free regressions for the real project-tools and shell listeners.
// All sockets, alias directories and replacement files belong to this test's
// private roots. No provider, credential, build or installed runtime is used.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import { inspectProjectToolDependencies, startProjectTools } from './project-tools.mjs';

function removeFixtureRoot(root, expected) {
  let current;
  try { current = fs.lstatSync(root, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== expected.dev ||
      current.ino !== expected.ino || fs.realpathSync(root) !== root) {
    throw Error('fixture root changed; cleanup held');
  }
  fs.rmSync(root, { recursive: true });
}

function captureAliasLifecycle() {
  const originalMkdtemp = fs.mkdtempSync, originalOpen = fs.openSync, originalClose = fs.closeSync;
  const aliasDirs = [], aliasFds = [], closedFds = new Set();
  fs.mkdtempSync = (prefix, ...args) => {
    const result = originalMkdtemp(prefix, ...args);
    if (path.basename(prefix) === '.socket-alias-') aliasDirs.push(result);
    return result;
  };
  fs.openSync = (file, flags, ...rest) => {
    const fd = originalOpen(file, flags, ...rest);
    if (typeof file === 'string' && path.basename(file).startsWith('.socket-alias-') &&
        typeof flags === 'number' && (flags & fs.constants.O_DIRECTORY)) aliasFds.push({ path: file, fd });
    return fd;
  };
  fs.closeSync = fd => {
    if (aliasFds.some(row => row.fd === fd)) closedFds.add(fd);
    return originalClose(fd);
  };
  return {
    aliasDirs, aliasFds, closedFds,
    restore() { fs.mkdtempSync = originalMkdtemp; fs.openSync = originalOpen; fs.closeSync = originalClose; },
  };
}

function captureServers() {
  const originalListen = net.Server.prototype.listen, servers = [];
  net.Server.prototype.listen = function (...args) { servers.push(this); return originalListen.apply(this, args); };
  return { servers, restore() { net.Server.prototype.listen = originalListen; } };
}

test('project listeners publish through unlinked aliases, connect normally, and close descriptors',
  { timeout: 30000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'socket-alias-lifecycle-'));
    const rootIdentity = fs.lstatSync(root, { bigint: true });
    const workspace = path.join(root, 'workspace');
    fs.mkdirSync(workspace);
    const deps = await inspectProjectToolDependencies(process.env.ACP_PROJECT_TOOL_TEST_HOME ?? os.homedir());
    const capture = captureAliasLifecycle();
    let tools = null;
    t.after(async () => {
      try { if (tools) await tools.close(); }
      finally { capture.restore(); removeFixtureRoot(root, rootIdentity); }
    });

    tools = await startProjectTools({ workspace, dependencies: deps });
    assert.equal(capture.aliasDirs.length, 2, 'both listeners must create a private alias directory');
    assert.equal(capture.aliasFds.length, 2, 'both listeners must retain their alias directory descriptor');
    for (const aliasDir of capture.aliasDirs) {
      assert.equal(fs.existsSync(aliasDir), false, 'the private alias directory must be unlinked');
      assert.throws(() => fs.writeFileSync(path.join(aliasDir, 'socket'), 'recreated', { flag: 'wx' }),
        { code: 'ENOENT' }, 'an unlinked alias must not be repopulated');
    }
    for (const endpoint of [tools.socketPath, path.join(tools.root, 'shell')]) {
      const socket = net.createConnection(endpoint);
      await once(socket, 'connect');
      const closed = once(socket, 'close');
      socket.destroy();
      await closed;
    }

    const toolsRoot = tools.root;
    const closed = await tools.close();
    tools = null;
    assert.equal(closed.socketRemoved, true);
    assert.equal(fs.existsSync(toolsRoot), false, 'successful close removes the private root');
    assert.equal(capture.closedFds.size, capture.aliasFds.length, 'both alias directory descriptors must close');
    for (const { fd } of capture.aliasFds) assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
  });

for (const name of ['socket', 'shell']) {
  test(`project startup preserves a ${name} public collision and closes all listeners`,
    { timeout: 30000 }, async t => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'socket-public-collision-'));
      const rootIdentity = fs.lstatSync(root, { bigint: true });
      const workspace = path.join(root, 'workspace');
      fs.mkdirSync(workspace);
      const deps = await inspectProjectToolDependencies(process.env.ACP_PROJECT_TOOL_TEST_HOME ?? os.homedir());
      const originalLink = fs.linkSync, originalMkdtemp = fs.mkdtempSync, serverCapture = captureServers();
      const projectRoots = [];
      let replacement = null;
      t.after(() => {
        fs.linkSync = originalLink;
        fs.mkdtempSync = originalMkdtemp;
        serverCapture.restore();
        for (const projectRoot of projectRoots) fs.rmSync(projectRoot, { recursive: true, force: true });
        removeFixtureRoot(root, rootIdentity);
      });
      fs.mkdtempSync = (prefix, ...args) => {
        const result = originalMkdtemp(prefix, ...args);
        if (path.basename(prefix) === 'acp-project-tools-') projectRoots.push(result);
        return result;
      };
      fs.linkSync = (source, target) => {
        if (path.basename(target) === name && path.basename(path.dirname(target)).startsWith('acp-project-tools-')) {
          replacement = target;
          fs.writeFileSync(target, `test-owned ${name}`, { flag: 'wx' });
        }
        return originalLink(source, target);
      };

      await assert.rejects(startProjectTools({ workspace, dependencies: deps }),
        /ACP_PROJECT_TOOLS_STARTUP_CLEANUP_UNCONFIRMED/u);
      assert.ok(replacement, 'the fixture must reach the public publication step');
      assert.equal(fs.readFileSync(replacement, 'utf8'), `test-owned ${name}`);
      assert.equal(serverCapture.servers.filter(server => server.listening).length, 0,
        'no project or shell listener may remain after publication failure');
    });
}

for (const name of ['socket', 'shell']) {
  test(`project startup preserves a ${name} alias collision and closes all listeners`,
    { timeout: 30000 }, async t => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'socket-alias-collision-'));
      const rootIdentity = fs.lstatSync(root, { bigint: true });
      const workspace = path.join(root, 'workspace');
      fs.mkdirSync(workspace);
      const deps = await inspectProjectToolDependencies(process.env.ACP_PROJECT_TOOL_TEST_HOME ?? os.homedir());
      const originalMkdtemp = fs.mkdtempSync, serverCapture = captureServers();
      const projectRoots = [];
      let aliasCount = 0, replacement = null;
      t.after(() => {
        fs.mkdtempSync = originalMkdtemp;
        serverCapture.restore();
        for (const projectRoot of projectRoots) fs.rmSync(projectRoot, { recursive: true, force: true });
        removeFixtureRoot(root, rootIdentity);
      });
      fs.mkdtempSync = (prefix, ...args) => {
        const result = originalMkdtemp(prefix, ...args);
        if (path.basename(prefix) === 'acp-project-tools-') projectRoots.push(result);
        if (path.basename(prefix) === '.socket-alias-') {
          aliasCount += 1;
          if (aliasCount === (name === 'shell' ? 1 : 2)) {
            replacement = path.join(result, 'socket');
            fs.writeFileSync(replacement, `test-owned ${name} alias`, { flag: 'wx' });
          }
        }
        return result;
      };

      await assert.rejects(startProjectTools({ workspace, dependencies: deps }),
        /ACP_PROJECT_TOOLS_STARTUP_CLEANUP_UNCONFIRMED/u);
      assert.ok(replacement, 'the fixture must reach the alias publication step');
      assert.equal(fs.readFileSync(replacement, 'utf8'), `test-owned ${name} alias`);
      assert.equal(serverCapture.servers.filter(server => server.listening).length, 0,
        'no project or shell listener may remain after alias collision');
    });
}

for (const name of ['socket', 'shell']) {
  test(`project cleanup holds a replaced ${name} endpoint without deleting it`,
    { timeout: 30000 }, async t => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'socket-replacement-'));
      const rootIdentity = fs.lstatSync(root, { bigint: true });
      const workspace = path.join(root, 'workspace');
      fs.mkdirSync(workspace);
      const deps = await inspectProjectToolDependencies(process.env.ACP_PROJECT_TOOL_TEST_HOME ?? os.homedir());
      let tools = await startProjectTools({ workspace, dependencies: deps });
      const endpoint = path.join(tools.root, name);
      const original = path.join(tools.root, `${name}.original`);
      const preserved = path.join(root, `${name}.replacement`);
      t.after(async () => {
        if (tools) {
          if (fs.existsSync(original)) {
            if (fs.existsSync(endpoint)) fs.renameSync(endpoint, preserved);
            fs.renameSync(original, endpoint);
          }
          await tools.close();
        }
        removeFixtureRoot(root, rootIdentity);
      });
      fs.renameSync(endpoint, original);
      fs.writeFileSync(endpoint, 'task-owned replacement');
      await assert.rejects(tools.close(), name === 'socket' ? /ACP_TOOL_SOCKET_CHANGED/u : /OPENCODE_SHELL_SOCKET_CHANGED/u);
      assert.equal(fs.readFileSync(endpoint, 'utf8'), 'task-owned replacement');
      fs.renameSync(endpoint, preserved);
      fs.renameSync(original, endpoint);
      assert.equal((await tools.close()).socketRemoved, true);
      tools = null;
      assert.equal(fs.readFileSync(preserved, 'utf8'), 'task-owned replacement');
    });
}
