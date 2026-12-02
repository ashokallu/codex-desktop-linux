import { AsyncLocalStorage } from 'node:async_hooks';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The host creates the capability while launching one child. The project-tool
// broker captures it in that async context; model-supplied values never select
// the memory root or the grant being checked.
const key = Symbol.for('codex-desktop.acp.memory-access.v1');
const storage = process[key] ??= new AsyncLocalStorage();

export function validAcpMemoryToolArgs(name, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  const keys = Object.keys(args);
  if (name === 'memory_search') return keys.every(key => ['query', 'limit'].includes(key)) &&
    typeof args.query === 'string' && args.query.trim().length > 0 && Buffer.byteLength(args.query) <= 256 &&
    (args.limit === undefined || Number.isInteger(args.limit) && args.limit >= 1 && args.limit <= 8);
  if (name !== 'memory_read' || !keys.every(key => ['file', 'start_line', 'char_offset', 'max_lines'].includes(key))) return false;
  return typeof args.file === 'string' && args.file.length > 0 && Buffer.byteLength(args.file) <= 300 &&
    !args.file.includes('\0') &&
    (args.start_line === undefined || Number.isSafeInteger(args.start_line) && args.start_line >= 1) &&
    (args.char_offset === undefined || Number.isSafeInteger(args.char_offset) && args.char_offset >= 0 && args.char_offset <= 1048576) &&
    (args.max_lines === undefined || Number.isInteger(args.max_lines) && args.max_lines >= 1 && args.max_lines <= 100);
}

export async function loadStagedMemoryReader({ featureDir, env = process.env } = {}) {
  if (typeof featureDir !== 'string' || !path.isAbsolute(featureDir)) return null;
  const featureParent = path.dirname(featureDir);
  if (path.basename(featureParent) !== 'features' || path.basename(path.dirname(featureParent)) !== '.codex-linux') return null;
  const memoryFile = path.join(featureParent, 'memory-access', 'memory-reader.js');
  let info;
  try { info = await lstat(memoryFile); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!info.isFile() || info.isSymbolicLink() || await realpath(memoryFile) !== memoryFile)
    throw Error('ACP_MEMORY_READER_INVALID');
  const loaded = await import(pathToFileURL(memoryFile).href);
  const createReader = loaded.createMemoryReader ?? loaded.default?.createMemoryReader;
  const resolveRoot = loaded.defaultRoot ?? loaded.default?.defaultRoot;
  if (typeof createReader !== 'function' || typeof resolveRoot !== 'function') throw Error('ACP_MEMORY_READER_INVALID');
  return createReader({ root: resolveRoot(env) });
}

export function isCurrentMemoryGrant({ enabled, pending, grant, config, projectRoot, policyCurrent }) {
  if (enabled !== true || pending === true || !grant || grant.revoked !== false || policyCurrent !== true ||
      !(grant.agentConfigs instanceof Map) || !(grant.agentKinds instanceof Set) || !config) return false;
  const tuple = JSON.stringify([config.kind, config.modelId, config.effortId]);
  const selected = grant.agentConfigs.get(tuple);
  return grant.agentKinds.has(config.kind) && selected !== undefined &&
    JSON.stringify(selected) === JSON.stringify(config) && (grant.projectRoot ?? null) === (projectRoot ?? null);
}

export function createAcpMemoryAccess({ reader, isGranted }) {
  if (!reader || typeof reader.call !== 'function' || !Array.isArray(reader.tools) || typeof isGranted !== 'function')
    throw Error('ACP_MEMORY_ACCESS_INVALID');
  const assertCurrent = () => { if (isGranted() !== true) throw Error('ACP_MEMORY_GRANT_UNAVAILABLE'); };
  return Object.freeze({
    tools: reader.tools,
    assertCurrent,
    // One bounded argument contract for every route. The reader validates the
    // same bounds again; this keeps a malformed request out of the read path.
    validateArgs: (name, args) => validAcpMemoryToolArgs(name, args),
    async call(name, args, checkLease) {
      if (!['memory_search', 'memory_read'].includes(name) || typeof checkLease !== 'function')
        throw Error('ACP_MEMORY_ACCESS_INVALID');
      const check = () => {
        const value = checkLease();
        if (value !== undefined && value !== true) {
          if (value && typeof value.then === 'function') Promise.resolve(value).catch(() => {});
          throw Error('ACP_MEMORY_LEASE_RETIRED');
        }
        assertCurrent();
      };
      check();
      const result = await reader.call(`desktop_${name}`, args, check);
      check();
      return result;
    },
  });
}

export function withAcpMemoryAccess(access, action) {
  // Clear any outer launch context when this child has no memory capability.
  return storage.run(access, action);
}
