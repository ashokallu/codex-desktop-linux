import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startTrustedAssignmentMcpServer } from './host-assignment-launch.mjs';

const token = 'a'.repeat(64);

async function fixture(t, callTool = () => ({})) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-assignment-'));
  fs.chmodSync(directory, 0o700);
  const socketPath = path.join(directory, 'agy-connect.sock');
  const server = await startTrustedAssignmentMcpServer({
    socketPath,
    token,
    handlers: { listTools: () => ({ tools: [] }), callTool },
  });
  t.after(async () => {
    await server.close();
    fs.rmdirSync(directory);
  });
  return socketPath;
}

async function connect(socketPath) {
  const socket = net.createConnection(socketPath);
  socket.setTimeout(3000, () => socket.destroy(new Error('test peer timed out')));
  await once(socket, 'connect');
  return socket;
}

function handshake() {
  return JSON.stringify({ token }) + '\n';
}

test('malformed authenticated frames close only the peer', async t => {
  const socketPath = await fixture(t);
  for (const frame of ['null', '5', '"s"', 'true', '[]']) {
    const socket = await connect(socketPath);
    const closed = once(socket, 'close');
    socket.write(handshake() + frame + '\n');
    await closed;
  }
  const socket = await connect(socketPath);
  const data = once(socket, 'data');
  socket.write(handshake() + JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
  const [chunk] = await data;
  assert.deepEqual(JSON.parse(chunk.toString('utf8')).result, { tools: [] });
  socket.destroy();
});

test('pipelined UTF-8 survives a character split across socket reads', async t => {
  let received;
  const socketPath = await fixture(t, (_name, args) => {
    received = args.text;
    return { ok: true };
  });
  const socket = await connect(socketPath);
  const frame = Buffer.from(JSON.stringify({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'test', arguments: { text: 'before😀after' } },
  }) + '\n');
  const split = frame.indexOf(Buffer.from('😀')) + 2;
  const data = once(socket, 'data');
  socket.write(Buffer.concat([Buffer.from(handshake()), frame.subarray(0, split)]));
  await new Promise(resolve => setTimeout(resolve, 30));
  socket.write(frame.subarray(split));
  const [chunk] = await data;
  assert.equal(JSON.parse(chunk.toString('utf8')).result.ok, true);
  assert.equal(received, 'before😀after');
  socket.destroy();
});

test('an authenticated unfinished frame is bounded before a newline arrives', async t => {
  const socketPath = await fixture(t);
  const socket = await connect(socketPath);
  const closed = once(socket, 'close');
  socket.write(handshake() + 'x'.repeat(128 * 1024 + 1));
  await closed;
  const next = await connect(socketPath);
  const data = once(next, 'data');
  next.write(handshake() + JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) + '\n');
  const [chunk] = await data;
  assert.deepEqual(JSON.parse(chunk.toString('utf8')).result, { tools: [] });
  next.destroy();
});

test('an unfinished authentication line is bounded before a newline arrives', async t => {
  const socketPath = await fixture(t);
  const socket = await connect(socketPath);
  const closed = once(socket, 'close');
  socket.write('x'.repeat(128 * 1024 + 1));
  await closed;
});

test('retirePeers destroys peer sockets but keeps the listener (full retirement only)', async t => {
  // Per-job settlement must not call retirePeers: the real MCP client exits
  // when its socket closes. This raw-socket check covers full retirement,
  // where no follow-up is expected. Real-client follow-up survival is
  // covered in host-assignment-trusted.test.mjs.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-assignment-'));
  fs.chmodSync(directory, 0o700);
  const socketPath = path.join(directory, 'agy-connect.sock');
  const server = await startTrustedAssignmentMcpServer({
    socketPath,
    token,
    handlers: { listTools: () => ({ tools: [] }), callTool: () => ({}) },
  });
  t.after(async () => {
    await server.close();
    fs.rmdirSync(directory);
  });
  const peer = await connect(socketPath);
  const peerClosed = once(peer, 'close');
  peer.write(handshake());
  await new Promise(resolve => setTimeout(resolve, 50));
  server.retirePeers();
  await peerClosed;
  // The session listener still accepts a follow-up reconnect.
  const next = await connect(socketPath);
  const data = once(next, 'data');
  next.write(handshake() + JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }) + '\n');
  const [chunk] = await data;
  assert.deepEqual(JSON.parse(chunk.toString('utf8')).result, { tools: [] });
  next.destroy();
});
