import net from 'node:net';
import { chmod, lstat, unlink } from 'node:fs/promises';

export async function createNativePiToolGate({ socketPath, nonce, assertExecution, decide, onDiagnostic = () => {} } = {}) {
  if (typeof socketPath !== 'string' || !socketPath.startsWith('/') || !/^[a-f0-9]{64}$/.test(nonce ?? '') ||
      typeof assertExecution !== 'function' || typeof decide !== 'function' || typeof onDiagnostic !== 'function') throw Error('NATIVE_PI_GATE_UNBOUND');
  const sockets = new Set(); let closed = false, count = 0;
  const server = net.createServer(socket => {
    let request = null, reported = false;
    const report = (result, code = null) => {
      if (reported) return;
      reported = true;
      onDiagnostic({ result, callId: request?.callId ?? null,
        tool: request?.name ?? null, code: /^(?:NATIVE|QUALIFICATION|SUBSCRIPTION|BACKEND)_[A-Z0-9_]{1,100}$/.test(code ?? '') ? code : null });
    };
    sockets.add(socket); socket.setTimeout(3000, () => {
      try { report('timeout'); } catch {} finally { socket.destroy(); }
    });
    socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
    if (closed || sockets.size > 8 || ++count > 256) { socket.destroy(); return; }
    let body = '', handled = false;
    socket.on('data', async bytes => {
      if (handled) { socket.destroy(); return; }
      body += bytes.toString('utf8');
      if (Buffer.byteLength(body) > 16384) { socket.destroy(); return; }
      if (!body.endsWith('\n')) return;
      handled = true;
      try {
        const row = JSON.parse(body);
        if (Object.keys(row).sort().join(',') !== 'callId,input,name,nonce,pid' || row.nonce !== nonce ||
            !Number.isSafeInteger(row.pid) || row.pid < 1 || typeof row.callId !== 'string' || !row.callId || row.callId.length > 256 ||
            !['read', 'ls', 'write', 'edit', 'bash'].includes(row.name) ||
            !row.input || typeof row.input !== 'object' || Array.isArray(row.input)) throw Error('NATIVE_PI_GATE_REQUEST_INVALID');
        request = { callId: row.callId, name: row.name };
        assertExecution(row.pid);
        const allowed = await decide(row) === true;
        assertExecution(row.pid);
        report(allowed ? 'approved' : 'denied');
        if (!closed) socket.end(JSON.stringify({ nonce, callId: row.callId, allowed }) + '\n');
        else socket.destroy();
      } catch (error) {
        try { report('failed', error?.message); } catch {} finally { socket.destroy(); }
      }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  await chmod(socketPath, 0o600); const identity = await lstat(socketPath);
  return Object.freeze({ async close() {
    closed = true; for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    try {
      const current = await lstat(socketPath);
      if (!current.isSocket() || current.dev !== identity.dev || current.ino !== identity.ino) throw Error('NATIVE_PI_GATE_SOCKET_CHANGED');
      await unlink(socketPath);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return { closed: true, socketRemoved: true };
  } });
}
