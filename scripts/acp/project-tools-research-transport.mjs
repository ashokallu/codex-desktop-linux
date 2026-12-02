import fs from 'node:fs';
import path from 'node:path';
import { startProjectTools, resolveDesktopProjectToolsNode, projectFreeMemoryToolNames, PROJECT_FREE_TOOL_NAMES } from './project-tools.mjs';
import { bwrapBoundaryIndex, bwrapGrammarOrNull, bwrapMountTable } from './bubblewrap-argv.mjs';

const OWNER_MCP_ROUTES = Object.freeze(['deepseek', 'qwen-code', 'mcode']);
const OWNER_MCP_TARGET_MODES = Object.freeze(['read-only', 'isolated-worktree', 'current-branch']);

function assertOwnerMcpCapability(ownerMcp) {
  if (ownerMcp === null) return;
  if (!ownerMcp || typeof ownerMcp !== 'object' || Array.isArray(ownerMcp) ||
      ownerMcp.version !== 1 || !OWNER_MCP_ROUTES.includes(ownerMcp.route) ||
      !OWNER_MCP_TARGET_MODES.includes(ownerMcp.targetMode) ||
      !Object.isFrozen(ownerMcp) || !Array.isArray(ownerMcp.configs) || !Object.isFrozen(ownerMcp.configs) ||
      !Array.isArray(ownerMcp.mounts) || !Object.isFrozen(ownerMcp.mounts) ||
      !Array.isArray(ownerMcp.servers) || !Object.isFrozen(ownerMcp.servers) ||
      !['activate', 'revoke', 'close', 'snapshot'].every((name) => typeof ownerMcp[name] === 'function') ||
      ownerMcp.configs.length !== ownerMcp.servers.length ||
      ownerMcp.mounts.some((value) => typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value))) {
    throw Error('ACP_OWNER_MCP_CAPABILITY_INVALID');
  }
  const names = ownerMcp.configs.map((server) => server?.name);
  if (names.some((name) => typeof name !== 'string' || name.length === 0 || name.length > 64) ||
      new Set(names).size !== names.length || names.includes('codex-project-tools')) {
    throw Error('ACP_OWNER_MCP_CAPABILITY_INVALID');
  }
}

// Only trusted launchers call this factory. Caller-supplied MCP remains denied
// by the core; the private service is injected after that validation. A
// diagnostics endpoint is only a host-side connection, not a grant or proof
// of peer identity; its session owner must provide both separately.
export async function createProjectToolsTransport(Transport, options, {
  enabled = true, node = null, harness = null, diagnostics = null, allowedTools = null, toolNetworkDisabled = false,
  ownerMcp = null, writerJobRegistry = null, writerJobGate = null, extraHostServers = [],
} = {}) {
  assertOwnerMcpCapability(ownerMcp);
  if (!Array.isArray(extraHostServers) || extraHostServers.length > 64 ||
      extraHostServers.some(name => typeof name !== 'string' || name.length === 0 || name.length > 64 ||
        !/^[a-z][a-z0-9-]{0,63}$/u.test(name) || name === 'codex-project-tools') ||
      new Set(extraHostServers).size !== extraHostServers.length)
    throw Error('ACP_TOOLS_EXTRA_HOST_SERVERS_INVALID');
  if (typeof toolNetworkDisabled !== 'boolean' || toolNetworkDisabled && ownerMcp !== null)
    throw Error('ACP_TOOL_NETWORK_POLICY_INVALID');
  const shared = process[Symbol.for('codex-desktop.acp.shared-writer-scope.v1')]?.getStore();
  const scope = typeof shared?.prepare === 'function' ? await shared.prepare(options, writerJobRegistry, writerJobGate) : null;
  if (scope) { options = scope.options; writerJobRegistry = scope.registry; writerJobGate = scope.gate; }
  const wrapScoped = async transport => {
    if (!scope) return transport;
    try { return scope.wrap(transport); }
    catch (error) { try { await transport.reap(); } catch {} throw error; }
  };
  try {
  // A project-free agent has no workspace mount. It carries the bounded
  // memory tools only. Host diagnostics need a project root and are not
  // served here. It never carries a shell, a web search or a workspace, and
  // the memory store stays on the host.
  //
  // The owner MCP servers are carried alongside that route with their own
  // granted scope and their own lease. They are never merged into the
  // project-tools server and their permissions are never widened.
  const projectFreeServices = () => {
    const services = [];
    const memoryNames = projectFreeMemoryToolNames(allowedTools);
    if (memoryNames !== null) services.push(...memoryNames);
    return services.length === 0 ? null : services;
  };
  const noProjectFreeRoute = () => {
    // Nothing to serve on this route. A granted owner MCP server and the
    // offline policy must not be dropped silently, so the session keeps the
    // behaviour it has today instead of losing that granted service.
    if (ownerMcp !== null) throw Error('ACP_OWNER_MCP_TRANSPORT_UNAVAILABLE');
    if (toolNetworkDisabled) throw Error('ACP_TOOL_NETWORK_POLICY_UNAVAILABLE');
  };
  const assertProjectFreeAllowlist = () => {
    if (allowedTools !== null && allowedTools.some(name => !PROJECT_FREE_TOOL_NAMES.includes(name)))
      throw Error('ACP_PROJECT_TOOLS_ALLOWLIST_INVALID');
  };
  let memoryOnly = !enabled;
  let memoryAllowed = null;
  if (!enabled) {
    assertProjectFreeAllowlist();
    // A session that turned the project tools off can still carry the bounded
    // memory tools. Host diagnostics stay off this route.
    memoryAllowed = projectFreeServices();
    if (memoryAllowed === null) {
      noProjectFreeRoute();
      return await wrapScoped(new Transport(options));
    }
  }
  if (!options.env || Object.keys(options.env).some(key => !['PATH', 'LANG'].includes(key)))
    throw Error('ACP_TOOLS_EXPLICIT_ENVIRONMENT_REQUIRED');
  const args = [...options.args];
  // Only options before the command choose the workspace; a command argument is never a mount.
  const argsGrammar = bwrapGrammarOrNull(args);
  if (argsGrammar === null) throw Error('ACP_TOOLS_SANDBOX_ARGUMENT_INVALID');
  const mountOption = argsGrammar.options.find(option => ['--bind', '--ro-bind'].includes(option.flag) &&
    option.values[1] === '/workspace');
  const mount = mountOption === undefined ? -1 : mountOption.index;
  if (enabled && mount < 0) {
    assertProjectFreeAllowlist();
    memoryAllowed = projectFreeServices();
    if (memoryAllowed === null) {
      noProjectFreeRoute();
      return await wrapScoped(new Transport(options));
    }
    memoryOnly = true;
  }
  const workspace = memoryOnly ? null : args[mount + 1];
  const writable = !memoryOnly && args[mount] === '--bind';
  const gitMount = argsGrammar.options.find(option => option.flag === '--ro-bind' && option.values[1] === '/workspace/.git')?.index ?? -1;
  // The session's effective mount table over its workspace: the workspace
  // mount, and every mount the session puts over it, in the order the session
  // applies them. The browser's development server runs with exactly that
  // table. A table the sandbox cannot reproduce is refused rather than
  // approximated, because a forgotten read-only overlay would leave the
  // development server able to write where the session cannot.
  let workspaceMounts = null;
  let workspaceMountRefusal = null;
  if (!memoryOnly) {
    try {
      const table = bwrapMountTable(argsGrammar.options, { root: '/workspace' });
      if (table.base === null) throw new Error('ACP_BWRAP_WORKSPACE_MOUNT_UNREPRODUCIBLE');
      workspaceMounts = {
        workspace: table.base.source,
        mode: table.base.mode,
        overlays: table.overlays.map(entry => ({
          source: entry.source, relative: entry.relative, mode: entry.mode, optional: entry.optional,
        })),
      };
    } catch {
      workspaceMountRefusal = 'ACP_BWRAP_WORKSPACE_MOUNT_UNREPRODUCIBLE';
    }
  }
  const coreDir = path.dirname(new URL(import.meta.url).pathname);
  let expectedNodeSha256 = null;
  if (!node) { const desktopNode = resolveDesktopProjectToolsNode(coreDir); node = desktopNode.path; expectedNodeSha256 = desktopNode.sha256; }
  if (!['node', 'nodejs'].includes(path.basename(fs.realpathSync(node)))) throw Error('ACP_TOOLS_NODE_REQUIRED');
  let tools;
  try {
    tools = await startProjectTools({ workspace, writable, gitPlaceholder: gitMount < 0 ? null : args[gitMount + 1],
      workspaceMounts, workspaceMountRefusal,
      node, expectedNodeSha256, bwrap: options.command, coreDir: path.join(coreDir, 'research-tools'), publicFetchCoreDir: coreDir, grok: harness === 'grok', diagnostics,
      allowedTools: memoryOnly ? memoryAllowed : allowedTools, toolNetworkDisabled, writerJobRegistry, writerJobGate });
  } catch (error) {
    await scope?.abort();
    // An unavailable memory grant must not break the agent launch. The session
    // continues with no managed MCP server instead of failing to start, but a
    // granted owner MCP server and the offline policy are not dropped
    // silently on this path either.
    if (memoryOnly && error?.message === 'ACP_MEMORY_GRANT_UNAVAILABLE') {
      noProjectFreeRoute();
      return await wrapScoped(new Transport(options));
    }
    throw error;
  }
  let inner;
  try {
    const separator = bwrapGrammarOrNull(args)?.separator ?? -1; if (separator < 0) throw Error('ACP_TOOLS_SANDBOX_ARGUMENT_INVALID');
    const configOption = bwrapGrammarOrNull(args)?.options.find(option => option.flag === '--setenv' && option.values[0] === 'OPENCODE_CONFIG_CONTENT') ?? null;
    const configIndex = configOption === null ? -1 : configOption.index;
    if (configIndex >= 0) {
      const config = JSON.parse(args[configIndex + 2]);
      if (!Array.isArray(config.permissions)) throw Error('ACP_TOOLS_OPENCODE_PERMISSION_CONFIG_INVALID');
      config.permissions.push(...[
        ...(memoryOnly
          ? []
          : ['codex-project-tools_shell', ...(toolNetworkDisabled ? [] : ['codex-project-tools_web_search']),
            ...(diagnostics === null || toolNetworkDisabled ? [] : ['codex-project-tools_host_diagnostics'])]),
        ...tools.memoryToolNames.map(name => `codex-project-tools_${name}`),
        ...tools.browserToolNames.map(name => `codex-project-tools_${name}`),
        ...(ownerMcp === null ? [] : ownerMcp.servers.map((server) => `${server.name}_*`))]
        .map(action => ({ action, resource: '*', effect: 'allow' })));
      args[configIndex + 2] = JSON.stringify(config);
    }
    // Some launchers seal / or /etc before exec. Create and mount the
    // trusted service before that sealing, never by making those roots writable.
    args.splice(bwrapBoundaryIndex(args, { remountRo: true }), 0, ...tools.mounts,
      ...(ownerMcp === null ? [] : ownerMcp.mounts), '--setenv', 'ACP_PROJECT_TOOLS_ENABLED', '1',
      '--setenv', 'ACP_PROJECT_MEMORY_TOOLS', tools.memoryToolNames.join(','),
      // The browser tool is advertised only when this server serves it.
      ...(tools.browserToolNames.length > 0 ? ['--setenv', 'ACP_PROJECT_BROWSER_ENABLED', '1'] : []),
      // The memory-only route carries no project tool. The marker keeps the
      // native Pi bridge from advertising a shell it cannot run.
      ...(memoryOnly ? ['--setenv', 'ACP_PROJECT_MEMORY_ONLY', '1'] : []),
      // The diagnostics tool is advertised only when this server serves it.
      // A project-free session does not serve host diagnostics.
      ...(!memoryOnly && diagnostics !== null && !toolNetworkDisabled ? ['--setenv', 'ACP_PROJECT_DIAGNOSTICS_ENABLED', '1'] : []),
      '--ro-bind', path.join(coreDir, 'pi-project-tools.mjs'), '/opt/acp-project-tools/pi-extension.mjs');
    // The explicit launch environment contains no ambient owner variables.
    // Keep the private IPC capability out of process arguments and logs.
    const transportGrammar = bwrapGrammarOrNull(args);
    if (transportGrammar === null || transportGrammar.separator < 0) throw Error('ACP_TOOLS_SANDBOX_ARGUMENT_INVALID');
    const commandAt = transportGrammar.separator;
    const clearenv = new Set(transportGrammar.options.filter(option => option.flag === '--clearenv').map(option => option.index));
    inner = new Transport({ ...options, args: args.filter((value, index) => index >= commandAt || !clearenv.has(index)),
      env: { ...options.env, ACP_PROJECT_TOOLS_TOKEN: tools.token } });
  } catch (error) { try { await tools.close(); } finally { await scope?.abort(); } throw error; }
  let prompt = null, cleanupFailure = null;
  const ownerMcpServers = ownerMcp === null ? null : Object.freeze(ownerMcp.servers.map((server) => server.name));
  const revokeOwner = async (terminate) => {
    if (ownerMcp !== null) await ownerMcp.revoke({ terminate });
  };
  const overrides = {
    projectToolsEnabled: true,
    get projectToolsDiagnosticsEnabled() { return !memoryOnly && diagnostics !== null && !toolNetworkDisabled; },
    get projectToolsBrowserEnabled() { return tools.browserToolNames.length > 0; },
    get ownerMcpEnabled() { return ownerMcp !== null; },
    get ownerMcpServers() { return ownerMcpServers; },
    send(frame) {
      // Avoid creating a first tool lease for a held transport, but let a
      // cancel or an active prompt reach the existing revocation path.
      if (prompt === null && frame?.method !== 'session/cancel') inner.assertSendReady?.();
      if (['session/new', 'session/load', 'session/resume'].includes(frame?.method)) {
        // Outer host wrappers may have appended allowlisted entries (e.g. the
        // assignment channel); anything else is caller injection and refused.
        const incoming = frame.params?.mcpServers;
        if (!Array.isArray(incoming) || incoming.some(server => {
          const name = server?.name;
          if (typeof name !== 'string' || name.length === 0 || name.length > 64 ||
              !extraHostServers.includes(name)) return true;
          if (name !== 'codex-assignment') return false;
          return Object.keys(server).sort().join(',') !== 'args,command,env,name' ||
            server.command !== '/opt/qwen-socat' || !Array.isArray(server.args) ||
            server.args.length !== 2 || server.args[0] !== 'STDIO' ||
            server.args[1] !== 'UNIX-CONNECT:/sandbox-assignment/agy-connect.sock' ||
            !Array.isArray(server.env) || server.env.length !== 0;
        })) throw Error('ACP_TOOLS_UNTRUSTED_MCP');
        const meta = frame.params._meta;
        frame = { ...frame, params: { ...frame.params, mcpServers: [...incoming, tools.config, ...(ownerMcp?.configs ?? [])],
          ...(meta?.claudeCode?.options ? { _meta: { ...meta, claudeCode: { ...meta.claudeCode,
            options: { ...meta.claudeCode.options, allowedTools: [
              ...(memoryOnly
                ? []
                : ['mcp__codex-project-tools__shell',
                  ...(toolNetworkDisabled ? [] : ['mcp__codex-project-tools__web_search']),
                  ...(diagnostics === null || toolNetworkDisabled ? [] : ['mcp__codex-project-tools__host_diagnostics'])]),
              ...tools.memoryToolNames.map(name => `mcp__codex-project-tools__${name}`),
              ...tools.browserToolNames.map(name => `mcp__codex-project-tools__${name}`),
              ...(ownerMcp === null ? [] : ownerMcp.servers.map((server) => `mcp__${server.name}__*`))] } } } } : {}) } };
      }
      if (frame?.method === 'session/prompt') {
        ownerMcp?.activate(frame.params.sessionId);
        try { tools.activate(frame.params.sessionId); }
        catch (error) { void revokeOwner(false).catch(failure => { cleanupFailure = failure; }); throw error; }
        prompt = frame.id;
      } else if (frame?.method === 'session/cancel') {
        void Promise.all([tools.revoke(), revokeOwner(true)]).catch(error => { cleanupFailure = error; });
      }
      try { return inner.send(frame); }
      catch (error) {
        void Promise.all([tools.revoke(), revokeOwner(frame?.method === 'session/cancel')])
          .catch(failure => { cleanupFailure = failure; });
        throw error;
      }
    },
    onMessage(handler) {
      inner.onMessage(frame => {
        if (prompt !== null && frame?.id === prompt && (Object.hasOwn(frame, 'result') || Object.hasOwn(frame, 'error'))) {
          prompt = null;
          void Promise.all([tools.revoke(), revokeOwner(false)])
            .then(() => handler(frame), error => { cleanupFailure = error; inner.close('project tool cleanup failed'); });
        } else handler(frame);
      });
    },
    onClose(handler) { inner.onClose(detail => {
      void Promise.all([tools.revoke(), revokeOwner(true)]).catch(error => { cleanupFailure = error; }); handler(detail);
    }); },
    async reap(...input) {
      const revokeResults = await Promise.allSettled([tools.revoke(), revokeOwner(true)]);
      let result, reapFailure;
      try { result = await inner.reap(...input); }
      catch (error) { reapFailure = error; }
      const cleanupResults = await Promise.allSettled([tools.close(), ...(ownerMcp === null ? [] : [ownerMcp.close()])]);
      const cleanupFailureResult = [...revokeResults, ...cleanupResults].find((entry) => entry.status === 'rejected');
      if (reapFailure) throw reapFailure;
      if (cleanupFailureResult) throw cleanupFailureResult.reason;
      const cleanup = cleanupResults[0].value;
      const ownerCleanup = ownerMcp === null ? null : cleanupResults[1].value;
      if (cleanupFailure || !cleanup.closed || cleanup.workers || cleanup.peers || !cleanup.socketRemoved)
        throw Error('ACP_TOOLS_CLEANUP_UNCONFIRMED');
      if (ownerCleanup !== null && (!ownerCleanup.closed || ownerCleanup.workers || ownerCleanup.peers ||
          !ownerCleanup.socketRemoved)) throw Error('ACP_OWNER_MCP_CLEANUP_UNCONFIRMED');
      return result;
    },
  };
  const transport = new Proxy(inner, { get(target, property) {
    if (Object.hasOwn(overrides, property)) return overrides[property];
    const value = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  }, set(target, property, value) {
    // Runtime cleanup leases wrap reap after construction.
    if (Object.hasOwn(overrides, property)) { overrides[property] = value; return true; }
    return Reflect.set(target, property, value, target);
  } });
  return await wrapScoped(transport);
  } catch (error) { await scope?.abort(); throw error; }
}
