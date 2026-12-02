#!/opt/node
// Agent-side MCP client for the trusted-full-host assignment channel.
// Mirrors host-owner-mcp-client.mjs: presents the host-owned token as the
// first line, then pipes MCP JSON-RPC over stdio. The token is the child
// identity (OS-level trust, not isolation); no PID proof is claimed.
import net from 'node:net';

const socketPath = process.env.ACP_ASSIGNMENT_MCP_SOCKET;
const token = process.env.ACP_ASSIGNMENT_MCP_TOKEN;

if (typeof socketPath !== 'string' || !socketPath.startsWith('/') ||
    /[\u0000-\u001f\u007f]/u.test(socketPath) ||
    typeof token !== 'string' || !/^[a-f0-9]{64}$/u.test(token)) {
  process.exit(64);
}

const socket = net.createConnection({ path: socketPath });
let connected = false;

socket.once('connect', () => {
  connected = true;
  socket.setNoDelay(true);
  socket.write(JSON.stringify({ token }) + '\n', (error) => {
    if (error) process.exit(73);
  });
  process.stdin.pipe(socket, { end: false });
  process.stdin.once('end', () => socket.end());
  socket.pipe(process.stdout, { end: false });
});

socket.on('error', () => {
  if (!connected) process.exit(72);
});

socket.on('close', () => {
  process.stdin.destroy();
  process.exitCode = 0;
});
