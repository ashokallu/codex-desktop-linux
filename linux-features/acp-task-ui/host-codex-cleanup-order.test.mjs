import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { attachCodexCleanupLease } from './host-codex-runtime.mjs';
import { startCodexConnectProxy } from './host-codex-connect-proxy.mjs';

async function waitFor(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw Error('CODEX_CLEANUP_TEST_TIMEOUT');
    await delay(5);
  }
}

test('Codex closes provider forwarding before closing the process transport', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'cx-close-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bridge = path.join(root, 'bridge');
  await mkdir(bridge);
  await writeFile(path.join(bridge, 'adapter.mjs'), '', { mode: 0o400 });
  await writeFile(path.join(bridge, 'config.toml'), 'project_doc_max_bytes = 65536\n', { mode: 0o400 });
  let peer;
  const server = createServer(socket => { peer = socket; socket.on('error', () => {}); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { peer?.destroy(); await new Promise(resolve => server.close(resolve)); });
  const proxy = await startCodexConnectProxy({ socketPath: path.join(bridge, 'proxy.sock'),
    dial: () => connect({ host: '127.0.0.1', port: server.address().port }) });
  t.after(() => proxy.close());
  const client = connect(path.join(bridge, 'proxy.sock'));
  let received = '';
  client.on('error', () => {}); client.on('data', data => { received += data.toString(); });
  t.after(() => client.destroy());
  await new Promise(resolve => client.once('connect', resolve));
  client.write('CONNECT chatgpt.com:443 HTTP/1.1\r\nHost: chatgpt.com:443\r\n\r\n');
  await waitFor(() => peer != null);
  peer.write('before-close');
  await waitFor(() => received.includes('before-close'));
  const transport = {
    identity: { pid: 2147483647, processGroupId: 2147483647 },
    close() { peer.write('late-bytes'); },
    async reap() { return { status: 'CONFIRMED_EMPTY', remainingMembers: 0, escalated: false }; },
  };
  attachCodexCleanupLease(transport, proxy, bridge);
  transport.close();
  assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
  await assert.rejects(lstat(bridge), { code: 'ENOENT' });
});
