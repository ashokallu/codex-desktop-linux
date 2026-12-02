import { constants as fsConstants } from 'node:fs';
import { open, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { maxBridgeMessageBytes, validateNativeRequest } from './native-protocol.mjs';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function defaultConnection() {
  const runtime = globalThis.nodeRepl;
  const socketPath = runtime?.env?.CODEX_LINUX_CUA_HOST_SOCKET;
  if (typeof socketPath !== 'string' || !path.isAbsolute(socketPath)) {
    throw new Error('Linux Computer Use host socket is unavailable');
  }
  if (typeof runtime?.nativePipe?.createConnection !== 'function') {
    throw new Error('Linux Computer Use requires the trusted native pipe bridge');
  }
  return runtime.nativePipe.createConnection(socketPath);
}

function processParentPid(text) {
  const match = /^\d+ \(.*\) [A-Z] (\d+) /.exec(text);
  return match ? Number(match[1]) : undefined;
}

async function defaultReadParentPid(pid) {
  try { return processParentPid(await readFile(`/proc/${pid}/stat`, 'utf8')); }
  catch { return undefined; }
}

function activeExecRegistryDir(runtime, environment) {
  const configured = environment?.NODE_REPL_ACTIVE_EXEC_REGISTRY_DIR ??
    runtime?.env?.NODE_REPL_ACTIVE_EXEC_REGISTRY_DIR;
  if (typeof configured === 'string' && path.isAbsolute(configured)) return configured;
  const codexHome = environment?.CODEX_HOME ?? runtime?.env?.CODEX_HOME;
  if (typeof codexHome === 'string' && path.isAbsolute(codexHome)) {
    return path.join(codexHome, 'node_repl', 'active_execs');
  }
  const home = environment?.HOME ?? runtime?.env?.HOME;
  return typeof home === 'string' && path.isAbsolute(home)
    ? path.join(home, '.codex', 'node_repl', 'active_execs')
    : undefined;
}

async function readActiveExecRecord(registryDir, name) {
  if (!uuidPattern.test(name.slice(0, -5)) || !name.endsWith('.json')) return undefined;
  let handle;
  try {
    handle = await open(path.join(registryDir, name), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > 4096 ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
        (stat.mode & 0o022) !== 0) return undefined;
    return JSON.parse(await handle.readFile('utf8'));
  } catch { return undefined; }
  finally { await handle?.close(); }
}

export async function resolveTrustedRequestMeta({
  runtime = globalThis.nodeRepl,
  environment = process.env,
  parentPid = process.ppid,
  registryDir = activeExecRegistryDir(runtime, environment),
  readParentPid = defaultReadParentPid,
} = {}) {
  const directThreadId = runtime?.requestMeta?.threadId;
  const directTurnId = runtime?.requestMeta?.turnId;
  const validThread = typeof directThreadId === 'string' && uuidPattern.test(directThreadId);
  const validDirectTurn = typeof directTurnId === 'string' && uuidPattern.test(directTurnId);
  if (validThread && validDirectTurn) {
    return { threadId: directThreadId, turnId: directTurnId };
  }
  const readExecutions = async () => {
    if (!Number.isInteger(parentPid) || parentPid <= 1 || typeof registryDir !== 'string') return undefined;
    let names;
    try { names = await readdir(registryDir); }
    catch { return undefined; }
    const matches = [];
    for (const name of names) {
      const record = await readActiveExecRecord(registryDir, name);
      if (!record || record.version !== 1 || record.execId !== name.slice(0, -5) ||
          !uuidPattern.test(record.execId) || !uuidPattern.test(record.sessionId) ||
          !uuidPattern.test(record.turnId) || !Number.isInteger(record.nodeReplPid) ||
          !Number.isInteger(record.kernelPid) || !Number.isFinite(record.startedAtMs)) continue;
      if (record.nodeReplPid !== parentPid) continue;
      if (await readParentPid(record.kernelPid) !== parentPid) continue;
      matches.push(record);
    }
    return matches;
  };
  const matches = await readExecutions();
  if (matches === undefined) return validThread ? { threadId: directThreadId } : undefined;
  if (validThread) {
    const sameSession = matches.filter(record => record.sessionId === directThreadId);
    return sameSession.length === 1
      ? { threadId: directThreadId, turnId: sameSession[0].turnId }
      : { threadId: directThreadId };
  }
  return matches.length === 1
    ? { threadId: matches[0].sessionId, turnId: matches[0].turnId }
    : undefined;
}

// The trusted worker keeps the agent kernel sandboxed and reaches the host-side
// validator through NodeREPL's privileged native-pipe bridge. A failed or timed
// out action poisons this connection and is never replayed.
export function createNativeService({
  connect = defaultConnection,
  timeoutMs = 120_000,
  resolveRequestMeta = resolveTrustedRequestMeta,
} = {}) {
  let connection, ready, failure, sequence = 0, buffered = Buffer.alloc(0);
  const pending = new Map();
  function stop(error) {
    failure ??= error;
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(failure);
    }
    pending.clear();
    connection?.end();
  }
  const shutdown = () => stop(new Error('Linux Computer Use host bridge shut down'));
  function handleData(chunk) {
    buffered = Buffer.concat([buffered, Buffer.from(chunk)]);
    for (;;) {
      const newline = buffered.indexOf(10);
      if (newline < 0) {
        if (buffered.length > maxBridgeMessageBytes) stop(new Error('Linux Computer Use host bridge response is too large'));
        return;
      }
      if (newline > maxBridgeMessageBytes) {
        stop(new Error('Linux Computer Use host bridge response is too large'));
        return;
      }
      const line = buffered.subarray(0, newline).toString('utf8');
      buffered = buffered.subarray(newline + 1);
      let message;
      try { message = JSON.parse(line); }
      catch { stop(new Error('Linux Computer Use host bridge returned invalid JSON')); return; }
      const call = pending.get(message.id);
      if (!call) continue;
      pending.delete(message.id);
      clearTimeout(call.timer);
      if (typeof message.error === 'string') call.reject(new Error(message.error));
      else call.resolve(message.result);
    }
  }
  async function start() {
    if (failure) throw failure;
    if (!ready) ready = (async () => {
      connection = await connect();
      connection.on('data', handleData);
      connection.on('error', error => stop(new Error(`Linux Computer Use host bridge: ${error.message}`)));
      connection.on('close', () => stop(new Error('Linux Computer Use host bridge closed; not replayed')));
    })();
    await ready;
  }
  async function handleRpc(input) {
    // Upstream CUA initializes Sky before the Linux client replaces its app API.
    // Advertise no Sky actions; the installed Linux client owns those routes.
    if (input?.type === 'setup') {
      // TinySky sends its window protocol version on every platform.
      if (Object.keys(input).some(key => key !== 'type' && key !== 'window_protocol_version') ||
          (Object.hasOwn(input, 'window_protocol_version') && input.window_protocol_version !== 1)) {
        throw new Error('Unsupported native operation parameter');
      }
      return { target: 'linux', methods: [] };
    }
    if (input?.type !== undefined) throw new Error('This native Linux Computer Use operation is not supported');
    validateNativeRequest(input);
    await start();
    if (failure) throw failure;
    const requestMeta = await resolveRequestMeta();
    return await new Promise((resolve, reject) => {
      const id = ++sequence;
      const message = Buffer.from(`${JSON.stringify({ id, input,
        ...(requestMeta === undefined ? {} : { requestMeta }) })}\n`);
      if (message.length > maxBridgeMessageBytes) throw new Error('Linux Computer Use host bridge request is too large');
      const timer = setTimeout(() => stop(new Error(`Linux Computer Use ${input.method} timed out; not replayed`)), timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { connection.write(message); }
      catch (error) { stop(error); }
    });
  }
  return { handleRpc, shutdown };
}

const service = createNativeService();
export const handleRpc = service.handleRpc;
export const shutdown = service.shutdown;
process.once('exit', shutdown);
