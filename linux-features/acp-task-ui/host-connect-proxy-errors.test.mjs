import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const cases = [
  ['pi-api-key', 'startPiApiKeyConnectProxy', 403],
  ['pi-api-key', 'startPiApiKeyConnectProxy', 502],
  ['pi-api-key', 'startPiApiKeyConnectProxy', 503],
  ['pi-meta', 'startPiMetaConnectProxy', 403],
  ['pi-xai', 'startPiXaiConnectProxy', 403],
  ['claude', 'startClaudeConnectProxy', 403],
  ['codex', 'startCodexConnectProxy', 403],
  ['agy', 'startAgyConnectProxy', 403],
  ...[403, 502, 503].flatMap(status => [
    ['grok-shared', 'startGrokConnectProxy', status, '../../scripts/acp/grok-connect-proxy.mjs'],
    ['pinned-shared', 'startPinnedConnectProxy', status, '../../scripts/acp/meta-connect-proxy.mjs'],
  ]),
];

for (const [kind, start, status, modulePath = `./host-${kind}-connect-proxy.mjs`] of cases) {
  test(`${kind} contains a late EPIPE while replying ${status}`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'proxy-epipe-'));
    // Isolate the unhandled-error reproduction from the test runner itself.
    const source = `
      import assert from 'node:assert/strict';
      import { Socket, connect } from 'node:net';
      import path from 'node:path';
      import { ${start} as start } from ${JSON.stringify(modulePath.startsWith('../../scripts/acp/') && process.env.PROXY_ERROR_TEST_CORE_DIR
        ? new URL(path.basename(modulePath), `file://${process.env.PROXY_ERROR_TEST_CORE_DIR}/`).href
        : new URL(modulePath, import.meta.url).href)};
      const root = ${JSON.stringify(root)};
      const socketPath = path.join(root, ${JSON.stringify(kind === 'agy' ? 'agy-connect.sock' : 'bridge.sock')});
      const options = { socketPath, bridgeRoot: root, providerId: 'deepseek',
        connectAuthority: 'api.deepseek.com:443', rejectBurst: ${status === 503 ? 1 : 64},
        authorities: ['cloudcode-pa.googleapis.com:443'],
        ${kind.endsWith('-shared') ? '' : `maxEvents: ${status === 503 ? 1 : 64},`}
        lookupUpstream: async () => [],
        connectUpstream() {
          if (${JSON.stringify(kind.endsWith('-shared'))}) {
            const peer = new Socket();
            queueMicrotask(() => peer.destroy(Object.assign(Error('provider-free dial failure'), { code: 'ECONNREFUSED' })));
            return peer;
          }
          throw Error('provider-free dial failure');
        } };
      const proxy = ${start === 'startGrokConnectProxy' ? 'await start(socketPath, options)' : 'await start(options)'};
      const originalEnd = Socket.prototype.end;
      let injected = 0;
      Socket.prototype.end = function(data, ...args) {
        if (typeof data === 'string' && data.startsWith('HTTP/1.1 ${status} ')) {
          injected++;
          this.destroy();
          queueMicrotask(() => this.emit('error', Object.assign(Error('write EPIPE'),
            { code: 'EPIPE', syscall: 'write' })));
          return this;
        }
        return originalEnd.call(this, data, ...args);
      };
      async function request(authority) {
        const socket = connect(socketPath);
        await new Promise((resolve, reject) => {
          socket.on('error', reject);
          socket.on('data', () => {});
          socket.once('close', resolve);
          socket.once('connect', () => socket.write('CONNECT ' + authority +
            ' HTTP/1.1\\r\\nHost: ' + authority + '\\r\\n\\r\\n'));
        });
      }
      try {
        if (${status} === 503) await request('denied.invalid:443');
        await request(${JSON.stringify(status === 502 ? kind === 'grok-shared' ? 'cli-chat-proxy.grok.com:443' : 'api.deepseek.com:443' : 'denied.invalid:443')});
        assert.equal(injected, 1);
        Socket.prototype.end = originalEnd;
        await request('denied.invalid:443');
      } finally {
        Socket.prototype.end = originalEnd;
        const closed = await proxy.close();
        assert.equal(closed.closed, true);
        assert.equal(closed.remainingPeers, 0);
        assert.equal(closed.socketRemoved, true);
      }
    `;
    try {
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', source],
        { encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024 });
      assert.equal(child.signal, null, child.error?.message);
      assert.equal(child.status, 0, child.stderr);
    } finally {
      await rm(root, { recursive: true });
    }
  });
}
