import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import https from 'node:https';
import { spawnSync } from 'node:child_process';
import { createMcodeUpstream } from './host-mcode-upstream.mjs';

test('Mcode provider forwarding uses its owned verified TLS connection', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-tls-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const key = path.join(root, 'key.pem'), cert = path.join(root, 'cert.pem');
  const generated = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=agent.minimax.io',
    '-addext', 'subjectAltName=DNS:agent.minimax.io'], { stdio: 'ignore' });
  assert.equal(generated.status, 0);
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) },
    (_request, response) => response.end('local reply'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const channel = await createMcodeUpstream({
    connectTcp(options) {
      assert.equal(options.host, 'agent.minimax.io');
      return net.connect({ host: '127.0.0.1', port: server.address().port });
    },
    connectTls(options) {
      assert.equal(options.servername, 'agent.minimax.io');
      assert.equal(options.rejectUnauthorized, true);
      return tls.connect({ ...options, ca: fs.readFileSync(cert) });
    },
  });
  t.after(() => channel.close());
  const signal = new AbortController();
  const response = await channel.fetchUpstream('https://agent.minimax.io/mavis/api/v1/llm/v1/messages',
    { method: 'POST', redirect: 'error', signal: signal.signal, headers: {}, body: '{}' });
  assert.equal(await new Response(response.body).text(), 'local reply');
  assert.equal((await channel.close()).confirmedEmpty, true);
});
