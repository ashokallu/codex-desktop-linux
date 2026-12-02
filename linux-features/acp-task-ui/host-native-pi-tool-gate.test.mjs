// Real local socket, synthetic requests. No Pi model or provider is called.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createNativePiToolGate } from './host-native-pi-tool-gate.mjs';

test('Pi tool gate checks actual execution before and after a one-shot decision and removes its socket', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-pi-gate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const socketPath = path.join(root, 'tools.sock'), nonce = 'a'.repeat(64);
  const received = [], seen = new Set(); let inspections = 0;
  const gate = await createNativePiToolGate({ socketPath, nonce,
    assertExecution(pid) { inspections++; if (pid !== 42) throw Error('wrong execution'); },
    decide(row) { received.push(row); if (seen.has(row.callId)) return false; seen.add(row.callId); return row.input.command === 'fixed-command'; } });
  const request = row => new Promise(resolve => {
    const socket = net.createConnection(socketPath); let body = '';
    socket.on('connect', () => socket.write(JSON.stringify(row) + '\n'));
    socket.on('data', bytes => { body += bytes.toString('utf8'); });
    socket.on('close', () => resolve(body ? JSON.parse(body) : null)); socket.on('error', () => resolve(null));
  });
  const row = { nonce, pid: 42, callId: 'call', name: 'bash', input: { command: 'fixed-command' } };
  assert.equal((await request(row))?.allowed, true);
  assert.equal((await request(row))?.allowed, false);
  assert.equal(await request({ ...row, nonce: 'b'.repeat(64) }), null);
  assert.equal(await request({ ...row, pid: 43 }), null);
  assert.equal(received.length, 2); assert.equal(inspections, 5);
  assert.deepEqual(await gate.close(), { closed: true, socketRemoved: true });
  assert.equal(fs.existsSync(socketPath), false);
});
