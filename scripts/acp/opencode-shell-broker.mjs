import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseBubblewrapInfo, parseBwrapArgv, pinOutputMountSources } from './stdio-transport.mjs';

// Source and packaged layouts place the shared system resolver in different
// locations. Both use the same root-owned executable check as agent startup.
export async function resolveProjectBubblewrap(candidate = null) {
  const packaged = fileURLToPath(new URL('../host-system-runtime.mjs', import.meta.url));
  const source = fileURLToPath(new URL('../../linux-features/acp-task-ui/host-system-runtime.mjs', import.meta.url));
  const resolver = await import(pathToFileURL(fs.existsSync(packaged) ? packaged : source).href);
  const file = candidate ?? await resolver.resolveSystemExecutable('bwrap');
  if (!await resolver.isTrustedSystemBubblewrap(file)) throw Error('ACP_PROJECT_BWRAP_UNAVAILABLE');
  return file;
}

export async function resolveProjectSocat(candidate = null) {
  const packaged = fileURLToPath(new URL('../host-system-runtime.mjs', import.meta.url));
  const source = fileURLToPath(new URL('../../linux-features/acp-task-ui/host-system-runtime.mjs', import.meta.url));
  const resolver = await import(pathToFileURL(fs.existsSync(packaged) ? packaged : source).href);
  let file = candidate;
  if (file === null) {
    try { file = await resolver.resolveSystemExecutable('socat'); }
    catch { file = await resolver.resolveSystemExecutable('socat1'); }
  }
  if (!await resolver.isTrustedSystemExecutable(file))
    throw Error('ACP_PROJECT_SOCAT_UNAVAILABLE');
  return file;
}

// SQLite reads user credentials, so accept a system-installed executable
// without pinning a particular package version or trusting a writable PATH.
export async function resolveProjectSqlite() {
  const packaged = fileURLToPath(new URL('../host-system-runtime.mjs', import.meta.url));
  const source = fileURLToPath(new URL('../../linux-features/acp-task-ui/host-system-runtime.mjs', import.meta.url));
  const resolver = await import(pathToFileURL(fs.existsSync(packaged) ? packaged : source).href);
  return resolver.resolveSystemExecutable('sqlite3', { trustedSystem: true });
}

export const WRITER_JOB_INFO_FD = 4;

// Applied only to the spawned project tool, never to the agent process that
// owns the provider connection. Denying socket creation/connect also closes
// the pathname Unix-socket escape left by a network namespace alone.
export function toolOfflineSeccompFilter(architecture = process.arch) {
  const supported = {
    x64: { auditArch: 0xc000003e, syscalls: [41, 42, 425, 426, 427], x32: true },
    arm64: { auditArch: 0xc00000b7, syscalls: [198, 203, 425, 426, 427], x32: false },
  }[architecture];
  if (!supported) throw Error('ACP_TOOL_NETWORK_ARCH_UNSUPPORTED');
  const rows = [
    [0x20, 0, 0, 4],                       // load seccomp_data.arch
    [0x15, 1, 0, supported.auditArch],      // require the expected ABI
    [0x06, 0, 0, 0x80000000],              // kill unexpected ABIs
    [0x20, 0, 0, 0],                       // load seccomp_data.nr
  ];
  if (supported.x32) rows.push([0x45, 0, 1, 0x40000000], [0x06, 0, 0, 0x00050001]);
  for (const number of supported.syscalls)
    rows.push([0x15, 0, 1, number], [0x06, 0, 0, 0x00050001]); // EPERM
  rows.push([0x06, 0, 0, 0x7fff0000]);      // allow
  const filter = Buffer.alloc(rows.length * 8);
  rows.forEach(([code, jt, jf, value], index) => {
    const offset = index * 8;
    filter.writeUInt16LE(code, offset); filter.writeUInt8(jt, offset + 2);
    filter.writeUInt8(jf, offset + 3); filter.writeUInt32LE(value >>> 0, offset + 4);
  });
  return filter;
}

// Host-owned permits cannot be supplied through the socket. Native permission
// approval deposits one exact command/cwd permit before V2 starts its shell.
export function openCodeDevelopmentSandboxArgs({ workspace, gitPlaceholder, cwd, command, writable = true, scratchDir = null }) {
  return ['--die-with-parent', '--unshare-all', '--unshare-user', '--disable-userns', '--new-session',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
    writable ? '--bind' : '--ro-bind', workspace, '/workspace',
    ...(gitPlaceholder ? ['--ro-bind', gitPlaceholder, '/workspace/.git'] : []),
    '--proc', '/proc', '--dev', '/dev', ...(scratchDir ? ['--bind', scratchDir, '/tmp'] : ['--tmpfs', '/tmp']),
    '--dir', '/etc', '--dir', '/home', '--tmpfs', '/home/developer',
    '--clearenv', '--setenv', 'HOME', '/home/developer', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'SHELL', '/bin/bash', '--setenv', 'XDG_CACHE_HOME', '/tmp/cache', '--setenv', 'XDG_CONFIG_HOME', '/tmp/config',
    '--setenv', 'XDG_DATA_HOME', '/tmp/data', '--setenv', 'XDG_STATE_HOME', '/tmp/state',
    '--chdir', cwd, '--', '/bin/bash', '--noprofile', '--norc', '-c', command];
}

export function insertOpenCodeBubblewrapOptions(args, options, { beforeRemount = false } = {}) {
  if (!Array.isArray(options) || options.some(value => typeof value !== 'string'))
    throw new TypeError('OPENCODE_SHELL_SANDBOX_ARGS_INVALID');
  const grammar = parseBwrapArgv(args);
  const boundary = grammar.separator >= 0 ? grammar.separator : grammar.commandStart;
  const seal = beforeRemount ? grammar.options.find(option => option.flag === '--remount-ro')?.index ?? -1 : -1;
  const at = seal >= 0 ? seal : boundary;
  return [...args.slice(0, at), ...options, ...args.slice(at)];
}

export function withWriterJobBubblewrapInfo(args) {
  return insertOpenCodeBubblewrapOptions(args, ['--info-fd', String(WRITER_JOB_INFO_FD)]);
}

export async function readWriterJobBubblewrapInfo(child, { timeoutMs = 5000 } = {}) {
  const stream = child?.stdio?.[WRITER_JOB_INFO_FD];
  if (!stream?.on || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000)
    throw new TypeError('OPENCODE_SHELL_BWRAP_INFO_UNAVAILABLE');
  return new Promise((resolve, reject) => {
    let bytes = Buffer.alloc(0), settled = false, timer = null;
    const finish = (error, value = null) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      child.removeListener('error', onError);
      child.removeListener('close', onClose);
      if (!stream.destroyed) stream.destroy();
      if (error) reject(error); else resolve(value);
    };
    const onData = chunk => {
      if (bytes.length + chunk.length > 4096)
        return finish(Error('OPENCODE_SHELL_BWRAP_INFO_OVERSIZED'));
      bytes = Buffer.concat([bytes, chunk]);
      let end = bytes.length;
      while (end > 0 && [0x09, 0x0a, 0x0d, 0x20].includes(bytes[end - 1])) end -= 1;
      if (end > 0 && bytes[end - 1] === 0x7d) {
        try { finish(null, Object.freeze(parseBubblewrapInfo(bytes,
          { allowSharedNetworkNamespace: true }))); }
        catch { finish(Error('OPENCODE_SHELL_BWRAP_INFO_INVALID')); }
      }
    };
    const onEnd = () => {
      try { finish(null, Object.freeze(parseBubblewrapInfo(bytes,
        { allowSharedNetworkNamespace: true }))); }
      catch { finish(Error('OPENCODE_SHELL_BWRAP_INFO_INVALID')); }
    };
    const onError = error => finish(error);
    const onClose = () => finish(Error('OPENCODE_SHELL_BWRAP_INFO_CLOSED'));
    timer = setTimeout(() => finish(Error('OPENCODE_SHELL_BWRAP_INFO_TIMEOUT')), timeoutMs);
    stream.on('data', onData);
    stream.once('end', onEnd);
    child.once('error', onError);
    child.once('close', onClose);
  });
}

function sameFileIdentity(left, right) {
  return left != null && right != null && left.dev === right.dev && left.ino === right.ino;
}

// Listen on a private alias, publish the socket through a hard link, then
// remove the alias entry and its directory while retaining the directory fd.
// Node's close() can only target the now-unreachable alias path, never a
// replacement at the public path. The public endpoint still needs its own
// identity check before removal; this helper does not make that unlink atomic
// against a same-UID replacement racing the check.
export async function listenOnPrivateSocketAlias({
  server, socketPath, aliasPrefix = '.socket-alias-',
  socketChangedCode = 'OPENCODE_SHELL_SOCKET_CHANGED',
  cleanupCode = 'OPENCODE_SHELL_STARTUP_CLEANUP_UNCONFIRMED',
  serverCleanupCode = 'OPENCODE_SHELL_SERVER_CLEANUP_UNCONFIRMED',
}) {
  let aliasDir = null, aliasDirIdentity = null, aliasDirFd = null;
  let aliasEntryPath = null, aliasListenPath = null, socketIdentity = null;
  let listenerClosing = null;

  function releaseAliasDir() {
    if (aliasDirFd !== null) { fs.closeSync(aliasDirFd); aliasDirFd = null; }
  }
  function assertAliasDirectory() {
    if (aliasDirFd === null) throw Error(socketChangedCode);
    const held = fs.fstatSync(aliasDirFd, { bigint: true });
    const current = fs.lstatSync(aliasDir, { bigint: true });
    if (!held.isDirectory() || !current.isDirectory() || current.isSymbolicLink() ||
        !sameFileIdentity(held, current)) throw Error(socketChangedCode);
  }
  function assertPublicUnchanged() {
    if (!socketIdentity) return;
    try {
      const current = fs.lstatSync(socketPath, { bigint: true });
      if (!current.isSocket() || !sameFileIdentity(current, socketIdentity))
        throw Error(socketChangedCode);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  function removeAliasEntry() {
    if (!aliasEntryPath || !socketIdentity) return;
    try {
      const current = fs.lstatSync(aliasEntryPath, { bigint: true });
      if (!current.isSocket() || !sameFileIdentity(current, socketIdentity)) return;
      fs.unlinkSync(aliasEntryPath);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  function removeAliasDirectory() {
    if (!aliasDir) return;
    try {
      const held = aliasDirFd !== null ? fs.fstatSync(aliasDirFd, { bigint: true }) : aliasDirIdentity;
      const current = fs.lstatSync(aliasDir, { bigint: true });
      if (!held || !current.isDirectory() || current.isSymbolicLink() ||
          !sameFileIdentity(current, held)) throw Error(socketChangedCode);
      fs.rmdirSync(aliasDir);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  function removePublic({ strict = true } = {}) {
    if (!socketIdentity) return;
    try {
      const current = fs.lstatSync(socketPath, { bigint: true });
      if (!current.isSocket() || !sameFileIdentity(current, socketIdentity)) {
        if (strict) throw Error(socketChangedCode);
        return;
      }
      fs.unlinkSync(socketPath);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  function closeListener({ checkPublic = true } = {}) {
    if (listenerClosing !== null) return listenerClosing;
    if (server.listening && checkPublic) assertPublicUnchanged();
    listenerClosing = new Promise((resolve, reject) => {
      if (!server.listening) {
        try { releaseAliasDir(); resolve(); } catch (error) { reject(error); }
        return;
      }
      let timer;
      try {
        timer = setTimeout(() => reject(Error(serverCleanupCode)), 5000);
        server.close(error => {
          clearTimeout(timer);
          try { releaseAliasDir(); } catch (closeError) { reject(closeError); return; }
          if (error) reject(error); else resolve();
        });
      } catch (error) { clearTimeout(timer); reject(error); }
    });
    return listenerClosing;
  }

  try {
    aliasDir = fs.mkdtempSync(path.join(path.dirname(socketPath), aliasPrefix));
    aliasDirIdentity = fs.lstatSync(aliasDir, { bigint: true });
    if (!aliasDirIdentity.isDirectory() || aliasDirIdentity.isSymbolicLink())
      throw Error(socketChangedCode);
    aliasDirFd = fs.openSync(aliasDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    assertAliasDirectory();
    fs.fchmodSync(aliasDirFd, 0o700);
    aliasEntryPath = path.join(aliasDir, 'socket');
    aliasListenPath = `/proc/self/fd/${aliasDirFd}/socket`;
    if (Buffer.byteLength(aliasListenPath, 'utf8') > 107)
      throw Error('Unix socket alias path is too long; use a shorter private runtime directory');
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(aliasListenPath, resolve);
    });
    socketIdentity = fs.lstatSync(aliasListenPath, { bigint: true });
    if (!socketIdentity.isSocket()) throw Error(socketChangedCode);
    fs.chmodSync(aliasListenPath, 0o600);
    fs.linkSync(aliasListenPath, socketPath);
    const published = fs.lstatSync(socketPath, { bigint: true });
    if (!published.isSocket() || !sameFileIdentity(published, socketIdentity))
      throw Error(socketChangedCode);
    fs.unlinkSync(aliasListenPath);
    assertAliasDirectory();
    fs.rmdirSync(aliasDir);
    const held = fs.fstatSync(aliasDirFd, { bigint: true });
    if (held.nlink !== 0n) throw Error(cleanupCode);
  } catch (error) {
    const cleanup = [];
    try { await closeListener({ checkPublic: false }); } catch (failure) { cleanup.push(failure); }
    try { removeAliasEntry(); } catch (failure) { cleanup.push(failure); }
    try { removeAliasDirectory(); } catch (failure) { cleanup.push(failure); }
    try { removePublic({ strict: false }); } catch (failure) { cleanup.push(failure); }
    if (cleanup.length) throw new AggregateError([error, ...cleanup], cleanupCode);
    throw error;
  }
  return Object.freeze({ assertPublicUnchanged, closeListener, removePublic });
}

// Sandbox cwd roots are the project (/workspace) and the sandbox's private /tmp.
// Only normalized paths under a root are approved: a trailing slash, control
// byte, dot segment, or .git segment is refused.
function shellCwdRoot(cwd, outputFolder = null) {
  if (typeof cwd !== 'string' || /[\x00-\x1f\x7f]/.test(cwd)) return null;
  const root = cwd === '/workspace' || cwd.startsWith('/workspace/') ? '/workspace'
    : cwd === '/tmp' || cwd.startsWith('/tmp/') ? '/tmp'
    : outputFolder && (cwd === '/agent-output' || cwd.startsWith('/agent-output/')) ? '/agent-output' : null;
  return root !== null && path.posix.normalize(cwd) === cwd && (cwd === root || !cwd.endsWith('/')) &&
    !cwd.split('/').includes('.git') ? root : null;
}

export async function startOpenCodeShellBroker({ socketPath, workspace, gitPlaceholder, writable = true, scratchDir = null, bwrap = null,
  toolNetworkDisabled = false,
  assertTarget = () => {}, writerJobRegistry = null, writerJobGate = null, outputFolder = null }) {
  if (typeof toolNetworkDisabled !== 'boolean') throw Error('ACP_TOOL_NETWORK_POLICY_INVALID');
  const offlineFilter = toolNetworkDisabled ? toolOfflineSeccompFilter() : null;
  bwrap = await resolveProjectBubblewrap(bwrap);
  if (writerJobRegistry !== null &&
      (!writerJobRegistry || ['intent', 'started', 'settled', 'failed'].some(name =>
        typeof writerJobRegistry[name] !== 'function')))
    throw Error('OPENCODE_SHELL_JOB_REGISTRY_INVALID');
  if ((writerJobRegistry === null) !== (writerJobGate === null) ||
      (writerJobGate !== null &&
        (!Number.isSafeInteger(writerJobGate?.fd) || writerJobGate.fd < 3 ||
          ['sandboxArgs', 'stdio', 'attach'].some(name => typeof writerJobGate?.[name] !== 'function'))))
    throw Error('OPENCODE_SHELL_JOB_GATE_INVALID');
  const permits = new Map(), used = new Set(), sockets = new Set(), running = new Set(); let closed = false, closing = null;
  let socketAlias = null;
  const canonicalRoot = fs.realpathSync(workspace), rootStat = fs.lstatSync(workspace);
  if (canonicalRoot !== workspace || !rootStat.isDirectory() || rootStat.isSymbolicLink() || fs.existsSync(socketPath))
    throw Error('OPENCODE_SHELL_ROOT_INVALID');
  const scratchStat = scratchDir === null ? null : fs.lstatSync(scratchDir);
  if (scratchDir !== null && (!path.isAbsolute(scratchDir) || fs.realpathSync(scratchDir) !== scratchDir ||
      !scratchStat.isDirectory() || scratchStat.isSymbolicLink() || scratchStat.uid !== process.getuid() || (scratchStat.mode & 0o077)))
    throw Error('OPENCODE_SHELL_SCRATCH_INVALID');
  function current() {
    if (closed) throw Error('OPENCODE_SHELL_BROKER_CLOSED');
    const st = fs.lstatSync(workspace);
    if (fs.realpathSync(workspace) !== canonicalRoot || st.dev !== rootStat.dev || st.ino !== rootStat.ino) throw Error('OPENCODE_SHELL_ROOT_CHANGED');
    if (scratchStat !== null) {
      const currentScratch = fs.lstatSync(scratchDir);
      if (!currentScratch.isDirectory() || currentScratch.isSymbolicLink() ||
          currentScratch.dev !== scratchStat.dev || currentScratch.ino !== scratchStat.ino)
        throw Error('OPENCODE_SHELL_SCRATCH_CHANGED');
    }
    if (outputFolder !== null) outputFolder.assertCurrent();
    assertTarget();
  }
  // Host check for an approved cwd, before any sandbox starts. With scratch, the
  // sandbox's /tmp is a host directory checked here. Without it, /tmp is an empty
  // tmpfs for each command, so only /tmp itself can exist and a descendant is
  // reported missing. Returns null when the sandbox may enter the directory, or
  // the bounded reason it may not.
  function shellCwdRefusal(cwd) {
    const root = shellCwdRoot(cwd, outputFolder);
    if (root === '/tmp' && scratchDir === null && cwd !== '/tmp') return 'shell-cwd-missing';
    const local = root === '/workspace' ? path.join(workspace, cwd.slice(root.length))
      : root === '/tmp' && scratchDir !== null ? path.join(scratchDir, cwd.slice(root.length))
      : root === '/agent-output' ? path.join(outputFolder.childPath, cwd.slice(root.length)) : null;
    if (local === null) return null;
    try {
      return fs.realpathSync(local) === local && fs.statSync(local).isDirectory() ? null : 'shell-cwd-changed';
    } catch (error) {
      return error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 'shell-cwd-missing' : 'shell-cwd-changed';
    }
  }
  const send = (socket, value) => { if (!socket.destroyed) socket.write(JSON.stringify(value) + '\n'); };
  // Event callbacks must not crash the host on a signal failure. The running
  // row remains until close; revocation still has to join it or report a hold.
  const signalFromEvent = child => { try { child.kill('SIGKILL'); } catch {} };
  const server = net.createServer(socket => {
    if (closed || sockets.size >= 4) return socket.destroy();
    sockets.add(socket); let bytes = Buffer.alloc(0), started = false, child = null, stopChild = null;
    const timer = setTimeout(() => socket.destroy(), 5000);
    socket.on('error', () => {});
    socket.once('close', () => {
      clearTimeout(timer); sockets.delete(socket);
      if (child?.exitCode === null && child.signalCode === null) stopChild?.();
    });
    socket.on('data', async chunk => {
      if (started) return socket.destroy();
      bytes = Buffer.concat([bytes, chunk]); if (bytes.length > 1024 * 1024) return socket.destroy();
      const end = bytes.indexOf(10); if (end === -1) return;
      started = true; clearTimeout(timer);
      try {
        current();
        if (end !== bytes.length - 1) throw Error('OPENCODE_SHELL_FRAME_INVALID');
        const request = JSON.parse(bytes.subarray(0, end));
        if (Object.keys(request).sort().join(',') !== 'command,cwd') throw Error('OPENCODE_SHELL_FRAME_INVALID');
        const matches = [...permits.entries()].filter(([, p]) => p.command === request.command && p.cwd === request.cwd);
        if (matches.length !== 1) throw Error('OPENCODE_SHELL_APPROVAL_UNBOUND');
        const [id, permit] = matches[0]; permits.delete(id); // consume before spawn; failed execution cannot replay
        if (permit.check() !== true) throw Error('OPENCODE_SHELL_APPROVAL_EXPIRED');
        const cwdRefusal = shellCwdRefusal(permit.cwd);
        if (cwdRefusal !== null) { send(socket, { exit: 126, reason: cwdRefusal }); socket.end(); return; }
        const commandDigest = createHash('sha256').update(JSON.stringify({
          command: permit.command, cwd: permit.cwd, timeout: permit.timeout,
        })).digest('hex');
        const registration = writerJobRegistry === null ? null : await writerJobRegistry.intent({
          jobKind: 'shell', jobId: permit.jobId, callerSessionId: permit.sessionId,
          callerCallId: permit.callId, commandDigest, timeoutMs: permit.timeout,
        });
        try { current(); }
        catch (error) {
          if (registration !== null)
            try { await writerJobRegistry.failed(registration, 'pre-spawn-refused'); } catch {}
          throw error;
        }
        if (socket.destroyed || closed) {
          if (registration !== null)
            try { await writerJobRegistry.failed(registration, 'broker-closed-before-spawn'); } catch {}
          throw Error('OPENCODE_SHELL_BROKER_CLOSED');
        }
        let gateChild = null;
        try {
          const sandboxArgs = openCodeDevelopmentSandboxArgs({
            workspace, gitPlaceholder, writable, scratchDir, ...permit,
          });
          const effectiveSandboxArgs = writerJobRegistry === null
            ? sandboxArgs : withWriterJobBubblewrapInfo(sandboxArgs);
          const baseStdio = writerJobGate === null ? ['ignore', 'pipe', 'pipe']
            : writerJobGate.stdio(['pipe', 'pipe', 'pipe']);
          if (writerJobRegistry !== null) baseStdio.push('pipe');
          const filterFd = offlineFilter === null ? null : baseStdio.length;
          if (filterFd !== null) baseStdio.push('pipe');
          const filteredArgs = filterFd === null ? effectiveSandboxArgs :
            insertOpenCodeBubblewrapOptions(effectiveSandboxArgs, ['--seccomp', String(filterFd)]);
          // Validate the final mount set, including the writer gate's pinned
          // helper, before adding the one owner-selected output mount.
          let finalSandboxArgs = writerJobGate === null ? filteredArgs : writerJobGate.sandboxArgs(filteredArgs);
          // Pin the mount sources before the await. Bubblewrap resolves a path
          // source when it starts, so a same-UID swap in the gap would change
          // which directory is mounted. The pinned descriptors are the ones the
          // mount check saw, and they reach the sandbox unchanged.
          let pinnedSources = null;
          if (outputFolder !== null) {
            pinnedSources = pinOutputMountSources(finalSandboxArgs, baseStdio.slice(3), outputFolder);
            const outputFd = baseStdio.length;
            baseStdio.push(outputFolder.fd);
            finalSandboxArgs = insertOpenCodeBubblewrapOptions(finalSandboxArgs,
              ['--dir', '/agent-output', '--bind-fd', String(outputFd), '/agent-output',
                '--setenv', 'ACP_OUTPUT_DIR', '/agent-output'], { beforeRemount: true });
          }
          await resolveProjectBubblewrap(bwrap);
          current();
          if (socket.destroyed || closed || permit.check() !== true) throw Error('OPENCODE_SHELL_APPROVAL_EXPIRED');
          try {
            const launchArgs = pinnedSources
              ? pinnedSources.rewrite(finalSandboxArgs, baseStdio.length)
              : finalSandboxArgs;
            child = spawn(bwrap, launchArgs, {
                cwd: workspace, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
                stdio: [...baseStdio, ...(pinnedSources?.fds ?? [])] });
          } finally { pinnedSources?.close(); }
          if (filterFd !== null) {
            child.stdio[filterFd].on('error', () => {});
            child.stdio[filterFd].end(offlineFilter);
          }
          gateChild = writerJobGate === null ? null : writerJobGate.attach(child);
        } catch (error) {
          try { child?.kill('SIGKILL'); } catch {}
          if (registration !== null)
            try { await writerJobRegistry.failed(registration, 'spawn-failed'); } catch {}
          throw error;
        }
        stopChild = () => signalFromEvent(child);
        let outputBytes = 0, spawnError = null;
        const stream = (name, data) => {
          outputBytes += data.length;
          if (outputBytes > 16 * 1024 * 1024 || socket.writableLength > 1024 * 1024) { socket.destroy(); return; }
          send(socket, { [name]: data.toString('base64') });
        };
        if (gateChild === null) child.stdout.on('data', data => stream('stdout', data));
        else {
          gateChild.setOutputSink(data => stream('stdout', data));
          gateChild.ready.catch(() => {});
        }
        child.stderr.on('data', data => stream('stderr', data));
        child.once('error', error => { spawnError ??= error; });
        const childClosed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
        const limit = setTimeout(() => { signalFromEvent(child); }, permit.timeout);
        let registrationFailed = false;
        if (registration !== null) {
          try {
            const sandbox = await readWriterJobBubblewrapInfo(child);
            await writerJobRegistry.started(registration, child, sandbox);
          }
          catch (error) {
            registrationFailed = true;
            try { await writerJobRegistry.failed(registration, 'identity-unavailable'); } catch {}
            signalFromEvent(child);
            await Promise.race([childClosed, new Promise(resolve => setTimeout(resolve, 5000))]);
            clearTimeout(limit);
            throw error;
          }
        }
        if (gateChild !== null) {
          try {
            await gateChild.ready;
            current();
            if (permit.check() !== true || socket.destroyed || closed)
              throw Error('OPENCODE_SHELL_APPROVAL_EXPIRED');
            await gateChild.release();
          } catch (error) {
            registrationFailed = true;
            if (registration !== null)
              try { await writerJobRegistry.failed(registration, 'gate-release-failed'); } catch {}
            signalFromEvent(child);
            await Promise.race([childClosed, new Promise(resolve => setTimeout(resolve, 5000))]);
            clearTimeout(limit);
            throw error;
          }
        }
        const row = { child, jobId: permit.jobId, done: null, registration, registrationFailed }; running.add(row);
        row.done = childClosed.then(async ({ code, signal }) => {
          clearTimeout(limit); running.delete(row);
          let settlementFailed = false;
          if (registration !== null && !registrationFailed) {
            try {
              await writerJobRegistry.settled(registration, {
                exitCode: Number.isInteger(code) ? code : null,
                terminationSignal: Number.isInteger(code) ? null : signal ?? 'SIGKILL',
              });
            } catch { settlementFailed = true; }
          }
          send(socket, { exit: settlementFailed || spawnError ? 126 :
            Number.isInteger(code) ? code : signal ? 137 : 126 });
          socket.end();
        });
      } catch { send(socket, { exit: 126 }); socket.end(); }
    });
  });
  try {
    socketAlias = await listenOnPrivateSocketAlias({ server, socketPath });
  } catch (error) {
    closed = true;
    for (const socket of sockets) socket.destroy();
    if (server.listening) {
      try {
        await new Promise((resolve, reject) => {
          let timer;
          try {
            timer = setTimeout(() => reject(Error('OPENCODE_SHELL_SERVER_CLEANUP_UNCONFIRMED')), 5000);
            server.close(failure => { clearTimeout(timer); failure ? reject(failure) : resolve(); });
          } catch (failure) { clearTimeout(timer); reject(failure); }
        });
      } catch (failure) {
        throw new AggregateError([error, failure], 'OPENCODE_SHELL_STARTUP_CLEANUP_UNCONFIRMED');
      }
    }
    throw error;
  }
  return Object.freeze({
    allow({ jobId, sessionId, callId, command, cwd = '/workspace', timeout = 120000, check = () => true }) {
      current();
      if (![jobId, sessionId, callId].every(v => typeof v === 'string' && v.length && v.length <= 256) ||
        typeof command !== 'string' || !command.trim() || command.includes('\0') || Buffer.byteLength(command) > 1024 * 1024 ||
        !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 1800000 || permits.size >= 128)
        throw Error('OPENCODE_SHELL_PERMIT_INVALID');
      if (shellCwdRoot(cwd, outputFolder) === null) throw Error('OPENCODE_SHELL_CWD_INVALID');
      const id = JSON.stringify([sessionId, jobId, callId]);
      if (used.has(id) || used.size >= 32768) throw Error('OPENCODE_SHELL_PERMIT_REPLAY');
      used.add(id);
      if (typeof check !== 'function' || check() !== true) throw Error('OPENCODE_SHELL_APPROVAL_EXPIRED');
      permits.set(id, { jobId, sessionId, callId, command, cwd, timeout, check });
    },
    revoke(jobId) { for (const [id, p] of permits) if (p.jobId === jobId) permits.delete(id); },
    async revokeAndJoin(jobId) {
      for (const [id, p] of permits) if (p.jobId === jobId) permits.delete(id);
      const rows = [...running].filter(row => row.jobId === jobId);
      for (const row of rows) if (row.child.exitCode === null && row.child.signalCode === null) row.child.kill('SIGKILL');
      let timer;
      try { await Promise.race([Promise.all(rows.map(row => row.done)), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('OPENCODE_SHELL_CLEANUP_UNCONFIRMED')), 5000);
      })]); } finally { clearTimeout(timer); }
    },
    revokeCall(jobId, sessionId, callId) { permits.delete(JSON.stringify([sessionId, jobId, callId])); },
    assertCurrent: current,
    snapshot: () => ({ closed, pending: permits.size, running: running.size, peers: sockets.size }),
    close() { return closing ??= (async () => {
      closed = true; permits.clear();
      const rows = [...running]; for (const socket of sockets) socket.destroy();
      for (const row of rows) if (row.child.exitCode === null && row.child.signalCode === null) row.child.kill('SIGKILL');
      let timer;
      try {
        await Promise.race([Promise.all(rows.map(r => r.done)), new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error('OPENCODE_SHELL_CLEANUP_UNCONFIRMED')), 5000);
        })]);
      } finally { clearTimeout(timer); }
      await socketAlias.closeListener();
      socketAlias.removePublic();
      return { closed: true, remainingMembers: running.size, remainingPeers: sockets.size, socketRemoved: !fs.existsSync(socketPath) };
    })().catch(error => { closing = null; throw error; }); },
  });
}
