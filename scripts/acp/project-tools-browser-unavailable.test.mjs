// The shared browser is used only when the installed runtime's identity and
// its confinement can be proved. When they cannot, the refusal names the
// exact reason and adds one bounded sentence the owner can act on, instead of
// collapsing every failure into "the shared browser is unavailable".
//
// The first test drives the real MCP server over its private socket with a
// grant whose browser client runtime cannot be verified. No browser is
// launched. The second test proves the identity checks themselves.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyPlaywrightModules } from './browser-playwright.mjs';
import { piTreeDigest } from './pi-tree-digest.mjs';
import { inspectProjectToolDependencies, startProjectTools } from './project-tools.mjs';

const CORE = path.dirname(fileURLToPath(import.meta.url));
// Keep this base short: the project socket path must fit the 108-byte Unix limit.
const CACHE = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
  'codex-desktop-dev', 'pt');
fs.mkdirSync(CACHE, { recursive: true, mode: 0o700 });

const deps = await inspectProjectToolDependencies(process.env.ACP_PROJECT_TOOL_TEST_HOME ?? os.homedir());
const { Client } = deps.require('@modelcontextprotocol/sdk/client/index.js');

// Every reason the host may use when the shared runtime cannot be proved.
const VERIFICATION_CODES = new Set([
  'BROWSER_PLAYWRIGHT_INVALID',
  'BROWSER_PLAYWRIGHT_INTEGRITY',
  'BROWSER_EXECUTABLE_REFUSED',
  'BROWSER_PREREQUISITE_MISSING',
  'BROWSER_PREREQUISITES_UNAVAILABLE',
]);

async function connect(tools) {
  const socket = net.createConnection(tools.socketPath);
  let buffer = '';
  socket.setEncoding('utf8');
  const wire = {
    start: () => new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.once('connect', () => { socket.write(`${JSON.stringify({ token: tools.token })}\n`); resolve(); });
    }),
    send: async (frame) => { socket.write(`${JSON.stringify(frame)}\n`); },
    close: async () => socket.destroy(),
  };
  socket.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const end = buffer.indexOf('\n');
      if (end < 0) break;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      wire.onmessage?.(JSON.parse(line));
    }
  });
  socket.on('error', (error) => wire.onerror?.(error));
  socket.once('close', () => wire.onclose?.());
  const client = new Client({ name: 'project-tools-browser-unavailable-test', version: '1' });
  await client.connect(wire);
  return client;
}

test('an unverifiable shared runtime is refused with its own reason and one bounded detail',
  { timeout: 120_000 }, async (t) => {
    const workspace = fs.mkdtempSync(path.join(CACHE, 'workspace-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const missingRoot = path.join(CACHE, `absent-${crypto.randomBytes(4).toString('hex')}`);
    const tools = await startProjectTools({
      workspace, dependencies: deps, coreDir: CORE, temporaryRoot: CACHE,
      browserAccess: {
        sharedBrowser: true, assertCurrent: () => {},
        transport: { kind: 'playwright', modulesRoot: missingRoot, sha256: 'a'.repeat(64) },
      },
    });
    t.after(() => tools.close());
    tools.activate('session');
    const client = await connect(tools);
    t.after(() => client.close());

    const listed = (await client.listTools()).tools.find((tool) => tool.name === 'browser');
    assert.ok(listed, 'the granted session still lists the browser tool');
    const result = await client.callTool({ name: 'browser', arguments: { op: 'open', html: '<p>probe</p>' } });
    assert.equal(result.isError, true);
    const body = JSON.parse(result.content[0].text);
    assert.equal(VERIFICATION_CODES.has(body.reason), true,
      `the refusal names its own reason: ${JSON.stringify(body)}`);
    assert.notEqual(body.reason, 'BROWSER_UNAVAILABLE');
    assert.notEqual(body.error, 'The shared browser is unavailable on this host. No automatic retry.');
    assert.equal(typeof body.detail, 'string', 'the refusal carries one bounded detail');
    assert.ok(body.detail.length > 0 && body.detail.length <= 200, JSON.stringify(body));
    assert.match(body.detail, /^[A-Za-z0-9 /:._-]+$/u);
  });

test('the browser client identity is proved before the client runs', { timeout: 120_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(CACHE, 'client-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'tree'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tree', 'index.js'), 'module.exports = 1;\n');

  const absent = path.join(root, 'absent');
  await assert.rejects(verifyPlaywrightModules({ modulesRoot: absent, sha256: 'a'.repeat(64) }),
    (error) => error.code === 'BROWSER_PLAYWRIGHT_INVALID' &&
      /not present on this host/.test(error.message));

  const linked = path.join(root, 'linked');
  fs.symlinkSync(path.join(root, 'tree'), linked);
  await assert.rejects(verifyPlaywrightModules({ modulesRoot: linked, sha256: 'a'.repeat(64) }),
    (error) => error.code === 'BROWSER_PLAYWRIGHT_INVALID' && /must not be a symlink/.test(error.message));

  const digest = await piTreeDigest(path.join(root, 'tree'));
  const pinned = await verifyPlaywrightModules({ modulesRoot: path.join(root, 'tree'), sha256: digest });
  assert.equal(pinned.pinned, true);
  assert.equal(pinned.sha256, digest);

  await assert.rejects(verifyPlaywrightModules({ modulesRoot: path.join(root, 'tree'), sha256: 'b'.repeat(64) }),
    (error) => error.code === 'BROWSER_PLAYWRIGHT_INTEGRITY' && /does not match its pin/.test(error.message));

  // An unpinned tree is refused: the executor refuses it too, so the host
  // refuses it before the tree ever reaches the confinement.
  await assert.rejects(verifyPlaywrightModules({ modulesRoot: path.join(root, 'tree') }),
    (error) => error.code === 'BROWSER_PLAYWRIGHT_INTEGRITY' && /must be pinned with a sha256 digest/.test(error.message));

  await assert.rejects(verifyPlaywrightModules({ modulesRoot: 'relative/path', sha256: 'a'.repeat(64) }),
    (error) => error.code === 'BROWSER_PLAYWRIGHT_INVALID' && /must be absolute/.test(error.message));
});
