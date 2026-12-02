// Opt-in public-network integration. This calls no model or authenticated API.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { startProjectTools, inspectProjectToolDependencies } from '../project-tools.mjs';

test('the leased MCP web-search tool returns bounded public results', {
  skip: process.env.CODEX_PROJECT_SEARCH_LIVE_TEST !== '1', timeout: 30000,
}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'research-test-'));
  let tools, client, closed;
  try {
    const workspace = path.join(root, 'workspace'); await fs.mkdir(workspace);
    const deps = await inspectProjectToolDependencies();
    const { Client } = deps.require('@modelcontextprotocol/sdk/client/index.js');
    tools = await startProjectTools({ workspace, dependencies: deps, node: process.execPath,
      coreDir: path.dirname(fileURLToPath(import.meta.url)) });
    const socket = net.createConnection(tools.socketPath); let buffer = '';
    const wire = { start: () => new Promise((resolve, reject) => {
      socket.once('error', reject); socket.once('connect', () => { socket.write(JSON.stringify({ token: tools.token }) + '\n'); resolve(); });
    }), send: async frame => socket.write(JSON.stringify(frame) + '\n'), close: async () => socket.destroy() };
    socket.on('data', chunk => {
      buffer += chunk;
      for (;;) { const end = buffer.indexOf('\n'); if (end < 0) break;
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); wire.onmessage?.(JSON.parse(line)); }
    });
    socket.on('error', error => wire.onerror?.(error)); socket.once('close', () => wire.onclose?.());
    client = new Client({ name: 'public-search-test', version: '1' }); await client.connect(wire);
    tools.activate('public-search-test');
    const reply = await client.callTool({ name: 'web_search', arguments: { query: 'Node.js runtime' } });
    assert.notEqual(reply.isError, true);
    const result = JSON.parse(reply.content[0].text);
    assert.ok(['DuckDuckGo', 'Wikipedia (fallback)'].includes(result.engine));
    assert.ok(result.results.length > 0 && result.results.length <= 8);
    assert.ok(result.results.every(row => ['http:', 'https:'].includes(new URL(row.url).protocol)));
    await tools.revoke();
  } finally {
    if (client) await client.close();
    if (tools) closed = await tools.close();
    if (!tools || closed?.closed && closed?.socketRemoved && !closed.workers && !closed.peers)
      await fs.rm(root, { recursive: true, force: false });
    if (tools) assert.ok(closed?.closed && closed?.socketRemoved && !closed.workers && !closed.peers);
  }
});
