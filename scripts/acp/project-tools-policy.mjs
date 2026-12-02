import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

export const PROJECT_TOOL_SERVER = 'codex-project-tools';
export const PROJECT_TOOL_NAMES = Object.freeze(['shell', 'web_search', 'host_diagnostics']);
export const MEMORY_TOOL_NAMES = Object.freeze(['memory_search', 'memory_read']);
export function museProjectMcpConfig(servers, env = process.env, trusted = null) {
  if (!Array.isArray(servers) || !servers.length) return null;
  if (trusted !== null) {
    // A trusted-host transport inserts these definitions itself after refusing
    // caller-supplied servers. Bind their command and client bytes to the
    // Desktop-owned helper, not to arbitrary MCP commands in an ACP frame.
    const { node, client, assignmentClient } = trusted;
    const absolute = value => typeof value === 'string' && path.isAbsolute(value) &&
      path.normalize(value) === value && !/[\u0000-\u001f\u007f]/u.test(value);
    if (!absolute(node) || !absolute(client) || servers.length > 33) throw Error('UNTRUSTED_PROJECT_MCP');
    // The host's token-gated task-assignment entry (when present) is the only
    // entry allowed ahead of the project-tool server, and it is bound to its
    // own staged client and env names.
    const hasAssignment = servers[0]?.name === 'codex-assignment';
    const projectToolsIndex = hasAssignment ? 1 : 0;
    if (servers[projectToolsIndex]?.name !== PROJECT_TOOL_SERVER) throw Error('UNTRUSTED_PROJECT_MCP');
    const byteCheck = target => {
      try {
        const info = statSync(target);
        if (!info.isFile() || info.size > 256 * 1024 || realpathSync(target) !== target) throw Error();
        return readFileSync(target);
      } catch { throw Error('UNTRUSTED_PROJECT_MCP'); }
    };
    const expected = byteCheck(client);
    const expectedAssignment = hasAssignment ? byteCheck(assignmentClient) : null;
    const result = Object.create(null), names = new Set();
    for (const [index, server] of servers.entries()) {
      if (!server || Object.keys(server).sort().join() !== 'args,command,env,name' ||
          !/^[A-Za-z][A-Za-z0-9._-]{0,63}$/u.test(server.name ?? '') || names.has(server.name) ||
          server.command !== node || !Array.isArray(server.args) || server.args.length !== 1 ||
          !absolute(server.args[0]) ||
          !Array.isArray(server.env) || server.env.length !== 2) throw Error('UNTRUSTED_PROJECT_MCP');
      const isAssignment = server.name === 'codex-assignment';
      const values = Object.create(null);
      const allowedEnv = isAssignment
        ? ['ACP_ASSIGNMENT_MCP_SOCKET', 'ACP_ASSIGNMENT_MCP_TOKEN']
        : ['ACP_OWNER_MCP_SOCKET', 'ACP_OWNER_MCP_TOKEN'];
      for (const entry of server.env) {
        if (!entry || Object.keys(entry).sort().join() !== 'name,value' ||
            !allowedEnv.includes(entry.name) || Object.hasOwn(values, entry.name))
          throw Error('UNTRUSTED_PROJECT_MCP');
        values[entry.name] = entry.value;
      }
      if (isAssignment) {
        if (!hasAssignment || index !== 0 || !absolute(assignmentClient) ||
            server.args[0] !== assignmentClient ||
            !absolute(values.ACP_ASSIGNMENT_MCP_SOCKET) || !/^[a-f0-9]{64}$/u.test(values.ACP_ASSIGNMENT_MCP_TOKEN ?? ''))
          throw Error('UNTRUSTED_PROJECT_MCP');
      } else {
        if (index === projectToolsIndex && server.args[0] !== client) throw Error('UNTRUSTED_PROJECT_MCP');
        if (!absolute(values.ACP_OWNER_MCP_SOCKET) || !/^[a-f0-9]{64}$/u.test(values.ACP_OWNER_MCP_TOKEN ?? ''))
          throw Error('UNTRUSTED_PROJECT_MCP');
      }
      let resolvedClient;
      try {
        // Owner MCP's private staging directory may be reached through a
        // symlinked TMPDIR. Use the canonical, byte-checked file for launch.
        resolvedClient = realpathSync(server.args[0]);
        const info = statSync(resolvedClient);
        const wanted = isAssignment ? expectedAssignment : expected;
        if (!info.isFile() || info.size !== wanted.length ||
            !readFileSync(resolvedClient).equals(wanted)) throw Error();
      } catch { throw Error('UNTRUSTED_PROJECT_MCP'); }
      names.add(server.name);
      result[server.name] = { transport: 'stdio', command: node, args: [resolvedClient],
        env: { ...values }, framing: 'lineDelimitedJson', mode: 'required' };
    }
    return result;
  }
  if (env.ACP_PROJECT_TOOLS_ENABLED !== '1' || servers.length !== 1) throw Error('UNTRUSTED_PROJECT_MCP');
  const server = servers[0];
  if (Object.keys(server).sort().join() !== 'args,command,env,name' || server.name !== PROJECT_TOOL_SERVER ||
      server.command !== '/opt/acp-project-tools/client' || JSON.stringify(server.args) !== '[]' ||
      !/^[a-f0-9]{64}$/.test(env.ACP_PROJECT_TOOLS_TOKEN ?? '') ||
      JSON.stringify(server.env) !== JSON.stringify([{ name: 'ACP_PROJECT_TOOLS_TOKEN', value: env.ACP_PROJECT_TOOLS_TOKEN }]))
    throw Error('UNTRUSTED_PROJECT_MCP');
  return { [PROJECT_TOOL_SERVER]: { transport: 'stdio', command: server.command, args: server.args,
    env: { ACP_PROJECT_TOOLS_TOKEN: env.ACP_PROJECT_TOOLS_TOKEN }, framing: 'lineDelimitedJson', mode: 'required' } };
}
export function museProjectToolAllowed(request, enabled = false, env = process.env) {
  const name = request?.toolName, subject = request?.subject;
  const memoryTools = MEMORY_TOOL_NAMES.filter(tool => env.ACP_PROJECT_MEMORY_TOOLS?.split(',').includes(tool));
  // The browser tool exists only when the server granted it.
  const browserTools = env.ACP_PROJECT_BROWSER_ENABLED === '1' ? ['browser'] : [];
  return enabled === true && request.protectedWrite === false && request.judgeEscalated === false &&
    request.subagentOrigin === undefined && subject?.kind === 'tool' &&
    (PROJECT_TOOL_NAMES.some(tool => name === `mcp__${PROJECT_TOOL_SERVER}__${tool}` &&
      (tool !== 'host_diagnostics' || env.ACP_PROJECT_DIAGNOSTICS_ENABLED === '1')) ||
      memoryTools.some(tool => name === `mcp__${PROJECT_TOOL_SERVER}__${tool}`) ||
      browserTools.some(tool => name === `mcp__${PROJECT_TOOL_SERVER}__${tool}`)) &&
    (subject.toolName === undefined || subject.toolName === name) &&
    Object.keys(subject).every(key => ['kind', 'toolName', 'workspaceRoot'].includes(key)) &&
    (subject.workspaceRoot === undefined || subject.workspaceRoot === '/workspace');
}
