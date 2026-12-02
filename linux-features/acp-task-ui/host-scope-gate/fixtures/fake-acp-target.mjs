// Provider-free fake ACP target for the P01 host-scope-gate feasibility chain.
// In gated cases it runs only after the helper execs it. It proves three things:
// the target executed (marker file), it can emit an ACP frame immediately on
// exec before any stdin byte (ready-frame stripping and early-frame delivery),
// and stdin handoff consumed exactly one gate byte (firstByte must be '{').
// It implements no ACP protocol beyond a JSON-RPC line echo and contacts no
// provider; the configured sandbox has no network namespace route anyway.
import fs from 'node:fs';

const marker = process.argv[2];
if (typeof marker !== 'string' || !marker.startsWith('/')) {
  process.stderr.write('usage: fake-acp-target.mjs <absolute-marker-path>\n');
  process.exit(64);
}

fs.writeFileSync(marker, 'executed');
const immediate = {
  jsonrpc: '2.0',
  method: 'fixture/immediate',
  params: { pid: process.pid, ns: fs.readlinkSync('/proc/self/ns/pid') },
};
process.stdout.write(JSON.stringify(immediate) + '\n');

let buffer = '';
let firstByte = null;
process.stdin.on('data', (chunk) => {
  if (firstByte === null && chunk.length > 0) firstByte = chunk[0];
  buffer += chunk.toString('utf8');
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.length === 0) continue;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: -1, error: { code: -32700, message: 'parse', firstByte },
      }) + '\n');
      continue;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: request.id, result: { echo: request.method, firstByte },
    }) + '\n');
  }
});
process.stdin.on('end', () => process.exit(0));
