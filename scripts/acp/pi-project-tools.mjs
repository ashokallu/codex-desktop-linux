import net from 'node:net';
import { createRequire } from 'node:module';
const require = createRequire('/opt/acp-tool-deps/package.json');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
async function call(name, args, signal) {
  if (signal?.aborted) throw Error('Project tool cancelled');
  const socket = net.createConnection('/opt/acp-project-tools/socket'); let buffer = '';
  const transport = { start: () => new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.once('connect', () => { socket.write(JSON.stringify({ token: process.env.ACP_PROJECT_TOOLS_TOKEN }) + '\n'); resolve(); });
  }), send: async frame => { socket.write(JSON.stringify(frame) + '\n'); }, close: async () => socket.destroy() };
  socket.on('data', chunk => {
    buffer += chunk; if (buffer.length > 65536) return socket.destroy();
    for (;;) {
      const end = buffer.indexOf('\n'); if (end < 0) break;
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      try { transport.onmessage?.(JSON.parse(line)); } catch { socket.destroy(); }
    }
  });
  socket.on('error', error => transport.onerror?.(error));
  socket.once('close', () => transport.onclose?.());
  const client = new Client({ name: 'pi-project-tools', version: '1' });
  const stop = () => socket.destroy(); signal?.addEventListener('abort', stop, { once: true });
  try {
    await client.connect(transport);
    return await client.callTool({ name, arguments: args }, undefined, { signal, timeout: 125000 });
  } finally { signal?.removeEventListener('abort', stop); await client.close(); socket.destroy(); }
}
export default function projectTools(pi) {
  if (process.env.ACP_PROJECT_TOOLS_ENABLED !== '1') return;
  // A project-free session carries the bounded memory tools and nothing else.
  // The host server refuses every other project tool, so the bridge must not
  // advertise a shell or a web search the agent can never run.
  const memoryOnly = process.env.ACP_PROJECT_MEMORY_ONLY === '1';
  const definitions = [
    ...(memoryOnly ? [] : [
    { name: 'shell', label: 'Project Shell', description: 'Run a command in the host-owned credential-free project sandbox. No network; repository writes follow the session mode.',
      parameters: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string' }, timeout_ms: { type: 'integer' } }, required: ['command'], additionalProperties: false } },
    { name: 'web_search', label: 'Web Search', description: 'Search the public web or retrieve a public HTTPS page by supplying its URL as the query.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false } },
    ]),
    ...(!memoryOnly && process.env.ACP_PROJECT_DIAGNOSTICS_ENABLED === '1' ? [{
      name: 'host_diagnostics', label: 'Host Diagnostics',
      description: 'Read-only host evidence for owner-selected categories. Use this tool when the task requests the granted diagnostics; summarize relevant findings without exposing secrets or session identifiers. Filters: process-inventory: pids, limit; lifecycle-timing: key, detail (summary or stages); diagnostic-events: component, since_ms, limit. host-resource-summary and network-health take no filters. Select detail:summary for a content-free current phase and elapsed time. Denials include a reason.',
      parameters: { type: 'object', properties: {
        operation: { type: 'string', enum: ['host-resource-summary', 'process-inventory', 'lifecycle-timing', 'diagnostic-events', 'network-health'] },
        filters: { type: 'object', properties: {
          pids: { type: 'array', items: { type: 'integer' } }, limit: { type: 'integer' }, key: { type: 'string' }, detail: { type: 'string', enum: ['summary', 'stages'] },
          component: { type: 'string' }, since_ms: { type: 'integer' } }, additionalProperties: false },
      }, required: ['operation'], additionalProperties: false },
    }] : []),
    ...(!memoryOnly && process.env.ACP_PROJECT_BROWSER_ENABLED === '1' ? [{
      name: 'browser', label: 'Shared Browser',
      description: 'Run one fixed offline operation in the host-owned shared browser: open (offline HTML), text, title, screenshot or close.',
      parameters: { type: 'object', properties: {
        op: { type: 'string', enum: ['open', 'text', 'title', 'screenshot', 'close'] },
        html: { type: 'string' } },
        required: ['op'], additionalProperties: false },
    }] : []),
    ...(process.env.ACP_PROJECT_MEMORY_TOOLS?.split(',').includes('memory_search') ? [{
      name: 'memory_search', label: 'Memory Search', description: 'Search bounded, read-only saved memory for relevant context.',
      parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 8 } },
        required: ['query'], additionalProperties: false },
    }] : []),
    ...(process.env.ACP_PROJECT_MEMORY_TOOLS?.split(',').includes('memory_read') ? [{
      name: 'memory_read', label: 'Memory Read', description: 'Read a bounded saved-memory excerpt and follow its continuation.',
      parameters: { type: 'object', properties: { file: { type: 'string' }, start_line: { type: 'integer', minimum: 1 },
        char_offset: { type: 'integer', minimum: 0 }, max_lines: { type: 'integer', minimum: 1, maximum: 100 } },
        required: ['file'], additionalProperties: false },
    }] : []),
  ];
  for (const definition of definitions) pi.registerTool({ ...definition,
    async execute(_callId, args, signal) {
      const result = await call(definition.name, args, signal);
      if (result.isError === true) {
        // The host may include a bounded denial reason. Preserve it so Pi can
        // distinguish a missing grant from a failed collector.
        let reason = null;
        try {
          const text = result.content?.find(item => item.type === 'text')?.text;
          const parsed = JSON.parse(text);
          if (typeof parsed?.reason === 'string' && /^[a-z][a-z0-9-]{0,63}$/u.test(parsed.reason)) reason = parsed.reason;
        } catch { /* No machine-readable reason was supplied. */ }
        throw Error(`Host project tool failed${reason ? `: ${reason}` : ''}; no automatic retry.`);
      }
      return { content: result.content, details: {} };
    } });
}
