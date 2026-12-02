// Prompt-free OAuth renewal through the installed Grok CLI in a confined home.
import fs from 'node:fs/promises';
import { constants as fsConstants, readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { inspectSystemGrok, projectGrokSubscriptionLogin, selectGrokSubscriptionLogin } from './host-grok-runtime.mjs';
import { resolveSystemExecutable } from './host-system-runtime.mjs';


export const GROK_AUTH_MIN_VALIDITY_MS = 15 * 60_000;
const pendingAuthProxies = new Map();
class GrokAuthError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = code => { throw new GrokAuthError(code); };

// A negative-pid kill or probe is only safe while the group still belongs to
// the leader it was spawned for. The leader's process group id and start
// ticks are re-read from /proc immediately before signalling; a reaped and
// recycled group no longer matches and must not be signalled.
function processIdentity(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = raw.lastIndexOf(') ');
    if (close < 0) return null;
    const fields = raw.slice(close + 2).trim().split(/\s+/u);
    return { pid, processGroupId: Number(fields[2]), startTicks: fields[19] };
  } catch {
    return null;
  }
}

function signalOwnedGroup(pid, processGroupId, startTicks, signal) {
  const current = processIdentity(pid);
  if (!current || current.processGroupId !== processGroupId || current.startTicks !== startTicks) return false;
  try {
    process.kill(-processGroupId, signal);
    return true;
  } catch (error) {
    return error?.code === 'ESRCH';
  }
}

// The group the leader created is probed on its own. A leader that was reaped
// leaves no identity behind, so the group itself is the only evidence left:
// a signal-0 probe says whether it still has members.
//
// A process group id is not reused while the group still has members, so a
// group whose id was taken over by another process was empty when it was
// taken over: our descendants are gone with it. A group whose id is still
// free holds only descendants of ours.
export function grokGroupHasMembers(processGroupId) {
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

export function grokGroupIsRecycled(processGroupId, leaderStartTicks) {
  if (leaderStartTicks === null || leaderStartTicks === undefined) return false;
  const holder = processIdentity(processGroupId);
  if (holder === null) return false;
  return holder.startTicks !== leaderStartTicks;
}

// The cleanup decision for one recorded group. A group with no members is
// empty. A group whose id was taken over is empty as well, because the kernel
// only reuses a group id once the group was empty. A group that still has
// members and is still ours is not a confirmed cleanup: descendants of the
// leader outlived it.
export function grokGroupIsEmpty(processGroupId, leaderStartTicks) {
  if (!Number.isSafeInteger(processGroupId) || processGroupId <= 1) return true;
  if (!grokGroupHasMembers(processGroupId)) return true;
  if (grokGroupIsRecycled(processGroupId, leaderStartTicks)) return true;
  return false;
}

export { processIdentity as grokAuthProcessIdentity, signalOwnedGroup as grokAuthSignalOwnedGroup };

async function owned(file, directory = false) {
  const info = await fs.lstat(file);
  if (await fs.realpath(file) !== file || info.uid !== process.getuid() ||
      info.isSymbolicLink() || info.mode & 0o022 ||
      (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1))
    fail('GROK_AUTH_UNSAFE_PATH');
  return info;
}

async function readLoginFile(file) {
  let info;
  try { info = await owned(file); }
  catch (error) { if (error.code === 'ENOENT') fail('GROK_AUTH_OWNER_LOGIN_REQUIRED'); throw error; }
  if (info.mode & 0o077 || info.size > 64 * 1024) fail('GROK_AUTH_UNSAFE_PATH');
  let bytes, store;
  try {
    bytes = await fs.readFile(file);
    store = JSON.parse(bytes);
  }
  catch { fail('GROK_AUTH_INVALID_STORE'); }
  const login = selectGrokSubscriptionLogin(store);
  if (!login?.row.refresh_token) fail('GROK_AUTH_OWNER_LOGIN_REQUIRED');
  // The account key is compared internally, never included in diagnostics.
  return { account: login.account, expiresAtMs: login.expiresAt, store, bytes };
}
const readLogin = home => readLoginFile(path.join(home, '.grok/auth.json'));

export async function grokAuthRecoveryPending(home = os.homedir()) {
  try { await fs.lstat(path.join(home, '.config/codex-desktop/grok-auth-renewal.json')); return true; }
  catch (error) { return error.code !== 'ENOENT'; }
}

export function safeGrokAuthFailure(error) {
  const state = error instanceof GrokAuthError ? error.code : 'GROK_AUTH_REFRESH_FAILED';
  return { state, ok: false, ownerLoginRequired: state === 'GROK_AUTH_OWNER_LOGIN_REQUIRED',
    ...(state === 'GROK_AUTH_CLEANUP_UNCONFIRMED' ? { cleanupUnconfirmed: true } : {}),
    ...(error instanceof GrokAuthError && error.retainedWorkspace ? { retainedWorkspace: error.retainedWorkspace } : {}),
    providerModelPrompts: 0 };
}

// Share Grok's own lock with other CLI processes. The sandbox gets a private
// auth directory, while this host-owned lock prevents a second rotation from
// racing the copy back to the canonical credential file.
async function withGrokAuthLock(home, env, signal, action) {
  const lockPath = path.join(home, '.grok/auth.json.lock');
  let file;
  try { file = await fs.open(lockPath, fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW, 0o600); }
  catch { fail('GROK_AUTH_UNSAFE_PATH'); }
  let child, timer, abort, stopGroup = () => {};
  try {
    const info = await file.stat(), named = await fs.lstat(lockPath);
    if (!info.isFile() || !named.isFile() || named.isSymbolicLink() || info.uid !== process.getuid() ||
        info.nlink !== 1 || info.dev !== named.dev || info.ino !== named.ino || await fs.realpath(lockPath) !== lockPath)
      fail('GROK_AUTH_UNSAFE_PATH');
    const flock = await resolveSystemExecutable('flock', { home, env, trustedSystem: true });
    child = spawn(flock, ['-x', '-w', '25', '-F', '/proc/self/fd/3', '/bin/sh', '-c',
      ': > /proc/self/fd/3; printf "%s:%s" "$$" "$(date +%s)" >&3; printf "locked\\n"; cat >/dev/null'],
    { detached: true, stdio: ['pipe', 'pipe', 'ignore', file.fd], env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
    const childIdentity = processIdentity(child.pid);
    stopGroup = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (!childIdentity) return;
      signalOwnedGroup(child.pid, childIdentity.processGroupId, childIdentity.startTicks, 'SIGKILL');
    };
    child.stdin.on('error', () => {});
    await new Promise((resolve, reject) => {
      let text = '', settled = false;
      const finish = error => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); error ? reject(error) : resolve(); };
      const stop = stopGroup;
      abort = () => { stop(); finish(new GrokAuthError('GROK_AUTH_CANCELLED')); };
      timer = setTimeout(() => { stop(); finish(new GrokAuthError('GROK_AUTH_LOCK_TIMEOUT')); }, 27_000);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) return abort();
      child.once('error', () => finish(new GrokAuthError('GROK_AUTH_LOCK_FAILED')));
      child.once('close', () => finish(new GrokAuthError('GROK_AUTH_LOCK_FAILED')));
      child.stdout.on('data', chunk => { text += chunk; if (text.length > 64 || text.includes('\n')) finish(text === 'locked\n' ? null : new GrokAuthError('GROK_AUTH_LOCK_FAILED')); });
    });
    const assertHeld = async () => {
      const current = await fs.lstat(lockPath).catch(() => null);
      if (child.exitCode !== null || child.signalCode !== null || !current?.isFile() || current.isSymbolicLink() ||
          current.dev !== info.dev || current.ino !== info.ino) fail('GROK_AUTH_LOCK_LOST');
    };
    await assertHeld();
    return await action(assertHeld);
  } finally {
    clearTimeout(timer); signal?.removeEventListener('abort', abort);
    if (child) {
      child.stdin?.end();
      if (child.exitCode === null && child.signalCode === null) {
        let releaseTimer;
        await Promise.race([
          new Promise(resolve => child.once('close', resolve)),
          new Promise(resolve => { releaseTimer = setTimeout(() => {
            stopGroup();
            resolve();
          }, 1000); }),
        ]);
        clearTimeout(releaseTimer);
      }
    }
    await file.close();
  }
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
async function syncDirectory(directory) {
  const handle = await fs.open(directory, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
  try { await handle.sync(); } finally { await handle.close(); }
}
async function writePrivateAtomic(file, bytes, { exclusive = false } = {}) {
  const directory = path.dirname(file), temporary = path.join(directory, '.grok-renew-' + randomUUID());
  try {
    const handle = await fs.open(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    if (exclusive) { await fs.link(temporary, file); await fs.unlink(temporary); }
    else await fs.rename(temporary, file);
    await syncDirectory(directory);
  } finally { await fs.rm(temporary, { force: true }); }
}

async function readRecoveryMarker(marker, cacheRoot) {
  let info;
  try { info = await owned(marker); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (info.mode & 0o077 || info.size > 4096) fail('GROK_AUTH_RECOVERY_UNSAFE');
  let value;
  try { value = JSON.parse(await fs.readFile(marker, 'utf8')); } catch { fail('GROK_AUTH_RECOVERY_UNSAFE'); }
  if (value?.version !== 1 || !['prepared', 'running', 'completed', 'published'].includes(value.phase) ||
      typeof value.workspace !== 'string' || path.dirname(value.workspace) !== cacheRoot ||
      !/^ga-[A-Za-z0-9]{6}$/.test(path.basename(value.workspace)) || !/^[a-f0-9]{64}$/.test(value.beforeDigest ?? '') ||
      !Number.isSafeInteger(value.workspaceDevice) || !Number.isSafeInteger(value.workspaceInode) ||
      !(value.pid === null || Number.isSafeInteger(value.pid) && value.pid > 1) ||
      !(value.processGroupId === undefined || Number.isSafeInteger(value.processGroupId) && value.processGroupId > 1) ||
      !(value.startTicks === undefined || /^\d+$/.test(value.startTicks)) ||
      value.phase === 'prepared' && value.pid !== null || value.phase === 'running' && value.pid === null ||
      value.phase === 'published' && !/^[a-f0-9]{64}$/.test(value.publishedDigest ?? ''))
    fail('GROK_AUTH_RECOVERY_UNSAFE');
  let workspace;
  try { workspace = await owned(value.workspace, true); }
  catch (error) {
    if (error?.code === 'ENOENT' && value.phase === 'published') return { ...value, workspaceMissing: true };
    throw error;
  }
  if (workspace.mode & 0o077 || workspace.dev !== value.workspaceDevice || workspace.ino !== value.workspaceInode)
    fail('GROK_AUTH_RECOVERY_UNSAFE');
  return value;
}

async function recoverGrokRenewal(home, cacheRoot, marker, assertHeld) {
  const record = await readRecoveryMarker(marker, cacheRoot);
  if (!record) return false;
  if (record.pid !== null) {
    if (record.processGroupId !== undefined && record.startTicks !== undefined) {
      const current = processIdentity(record.pid);
      if (current && current.processGroupId === record.processGroupId &&
          current.startTicks === record.startTicks) fail('GROK_AUTH_CLEANUP_UNCONFIRMED');
      // The recorded leader is gone (or its group was recycled). The recorded
      // group is probed on its own: a group that still has members may hold
      // descendants of ours, so the cleanup is not confirmed until the group
      // is empty.
      if (!grokGroupIsEmpty(record.processGroupId, record.startTicks)) fail('GROK_AUTH_CLEANUP_UNCONFIRMED');
    } else {
      try { process.kill(-record.pid, 0); fail('GROK_AUTH_CLEANUP_UNCONFIRMED'); }
      catch (error) { if (error?.code !== 'ESRCH') throw error; }
    }
  }
  const pendingProxy = pendingAuthProxies.get(record.workspace);
  if (pendingProxy) {
    const closed = await pendingProxy.close().catch(() => null);
    if (!closed?.closed || !closed.socketRemoved || closed.remainingPeers !== 0) fail('GROK_AUTH_CLEANUP_UNCONFIRMED');
    pendingAuthProxies.delete(record.workspace);
  }
  let sockets;
  try { sockets = await fs.readFile('/proc/net/unix', 'utf8'); }
  catch { fail('GROK_AUTH_CLEANUP_UNCONFIRMED'); }
  if (sockets.split('\n').some(line => line.trim().endsWith(' ' + path.join(record.workspace, 'auth.sock'))))
    fail('GROK_AUTH_CLEANUP_UNCONFIRMED');
  if (record.phase === 'published') {
    if (!record.workspaceMissing) await fs.rm(record.workspace, { recursive: true, force: true });
    await fs.unlink(marker); await syncDirectory(path.dirname(marker));
    return true;
  }
  const original = path.join(home, '.grok/auth.json'), staged = path.join(record.workspace, 'grok-home/auth.json');
  const [before, after] = await Promise.all([readLoginFile(original), readLoginFile(staged)]);
  const currentHash = sha256(before.bytes), stagedHash = sha256(after.bytes);
  if (after.account !== before.account || (currentHash !== record.beforeDigest && currentHash !== stagedHash))
    fail('GROK_AUTH_RECOVERY_CONFLICT');
  if (stagedHash !== record.beforeDigest && currentHash === record.beforeDigest) {
    if (after.expiresAtMs <= before.expiresAtMs) fail('GROK_AUTH_RECOVERY_CONFLICT');
    const otherLogins = store => Object.fromEntries(Object.entries(store).filter(([account]) => account !== before.account));
    if (!isDeepStrictEqual(otherLogins(before.store), otherLogins(after.store))) fail('GROK_AUTH_RECOVERY_CONFLICT');
    await assertHeld();
    const recheck = await fs.readFile(original);
    if (sha256(recheck) !== currentHash) fail('GROK_AUTH_RECOVERY_CONFLICT');
    await writePrivateAtomic(original, after.bytes);
  }
  await writePrivateAtomic(marker, JSON.stringify({ ...record, phase: 'published', publishedDigest: stagedHash }));
  await fs.rm(record.workspace, { recursive: true, force: true });
  await fs.unlink(marker); await syncDirectory(path.dirname(marker));
  return true;
}

export async function requireSystemGrokCli(home = os.homedir(), env = process.env) {
  try { return await inspectSystemGrok({ home, env }); }
  catch { fail('GROK_AUTH_RUNTIME_UNAVAILABLE'); }
}

export async function runGrokAuthCommand(cli, { home, workspace, minValidityMs, signal, onStart = async () => {},
  timeoutMs = 25_000, captureModels = false, env = process.env } = {}) {
  if (signal?.aborted) fail('GROK_AUTH_CANCELLED');
  const [bwrap, socat] = await Promise.all([
    resolveSystemExecutable('bwrap', { home, env }),
    resolveSystemExecutable('socat', { home, env }).catch(() => resolveSystemExecutable('socat1', { home, env })),
  ]);
  const packaged = fileURLToPath(new URL('./acp/grok-connect-proxy.mjs', import.meta.url));
  const source = fileURLToPath(new URL('../../scripts/acp/grok-connect-proxy.mjs', import.meta.url));
  let proxyModule;
  try { await fs.access(packaged); proxyModule = packaged; } catch { proxyModule = source; }
  const { startGrokAuthConnectProxy } = await import(pathToFileURL(proxyModule).href);
  const proxy = await startGrokAuthConnectProxy(path.join(workspace, 'auth.sock'));
  const args = ['--die-with-parent', '--unshare-user', '--disable-userns', '--unshare-pid',
    '--unshare-ipc', '--unshare-uts', '--unshare-net', '--clearenv', '--proc', '/proc', '--dev', '/dev',
    '--tmpfs', '/tmp', '--dir', '/opt', '--dir', '/sandbox-home', '--dir', '/sandbox-home/.grok',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
    '--ro-bind-try', '/lib64', '/lib64', '--dir', '/etc', '--ro-bind', '/etc/ssl', '/etc/ssl',
    '--ro-bind', cli, '/opt/grok', '--ro-bind', socat, '/opt/grok-socat',
    '--ro-bind', workspace, '/bridge', '--bind', path.join(workspace, 'grok-home'), '/sandbox-home/.grok',
    '--setenv', 'HOME', '/sandbox-home', '--setenv', 'GROK_HOME', '/sandbox-home/.grok',
    '--setenv', 'GROK_AUTH_PATH', '/sandbox-home/.grok/auth.json', '--setenv', 'PATH', '/usr/bin:/bin',
    '--setenv', 'LANG', 'C.UTF-8', '--setenv', 'NO_COLOR', '1', '--setenv', 'GROK_DISABLE_AUTOUPDATER', '1',
    '--setenv', 'GROK_AUTH_EARLY_INVALIDATION_SECS', String(Math.ceil(minValidityMs / 1000) + 2),
    '--setenv', 'HTTPS_PROXY', 'http://127.0.0.1:38121', '--setenv', 'https_proxy', 'http://127.0.0.1:38121',
    '--setenv', 'HTTP_PROXY', 'http://127.0.0.1:38121', '--setenv', 'http_proxy', 'http://127.0.0.1:38121',
    '--chdir', '/tmp', '--', '/bin/sh', '-c',
    'set -eu; while [ ! -f /bridge/launch-ready ]; do sleep 0.05; done; /opt/grok-socat TCP-LISTEN:38121,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/bridge/auth.sock >/dev/null 2>&1 & exec /opt/grok --leader-socket /tmp/leader.sock models'];
  let failed = false, timedOut = false, aborted = false, groupId = null, groupIdentity = null, stdout = '', startError = null, launchSetup;
  try {
  await new Promise(resolve => {
    const child = spawn(bwrap, args, {
      cwd: workspace, detached: true, stdio: ['ignore', captureModels ? 'pipe' : 'ignore', 'ignore'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    });
    groupId = child.pid;
    groupIdentity = processIdentity(child.pid);
    const stop = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (groupIdentity) {
        signalOwnedGroup(child.pid, groupIdentity.processGroupId, groupIdentity.startTicks, 'SIGKILL');
        return;
      }
      // The leader's identity was unreadable at spawn, so the group cannot be
      // matched to it. The child is not reaped yet, so its pid is still ours
      // and the group it leads is signalled as a whole.
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* the group is already gone */ }
    };
    launchSetup = Promise.resolve().then(() => onStart(child.pid)).then(() => fs.writeFile(path.join(workspace, 'launch-ready'), '', { mode: 0o600, flag: 'wx' }))
      .catch(error => { startError = error; stop(); });
    if (captureModels) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        stdout += chunk;
        if (Buffer.byteLength(stdout) > 32 * 1024) { failed = true; stop(); }
      });
    }
    const abort = () => { aborted = true; stop(); };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.once('error', () => { failed = true; });
    child.once('close', code => {
      clearTimeout(timer); signal?.removeEventListener('abort', abort);
      failed ||= code !== 0; resolve();
    });
  });
  await launchSetup;
  if (groupId) {
    let empty = false;
    for (let i = 0; i < 40; i++) {
      // Re-read the leader identity before probing: a reaped leader whose
      // group was recycled must not be reported as unconfirmed cleanup.
      const current = groupIdentity ? processIdentity(groupId) : null;
      const leaderGone = groupIdentity === null || current === null ||
        current.processGroupId !== groupIdentity.processGroupId ||
        current.startTicks !== groupIdentity.startTicks;
      if (leaderGone) {
        // The leader is gone, so the group itself is probed. A group that
        // still has members may hold descendants of ours, so the cleanup is
        // not confirmed until the group is empty.
        if (grokGroupIsEmpty(groupId, groupIdentity?.startTicks ?? null)) { empty = true; break; }
        await new Promise(resolve => setTimeout(resolve, 25));
        continue;
      }
      try { process.kill(-groupId, 0); }
      catch (error) { if (error.code === 'ESRCH') { empty = true; break; } }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (!empty) fail('GROK_AUTH_CLEANUP_UNCONFIRMED');
  }
  if (startError) throw startError;
  if (aborted) fail('GROK_AUTH_CANCELLED');
  if (timedOut) fail('GROK_AUTH_TIMEOUT');
  if (failed) fail('GROK_AUTH_REFRESH_FAILED');
  return captureModels ? stdout : undefined;
  } finally {
    const closed = await proxy.close().catch(() => null);
    if (!closed?.closed || !closed.socketRemoved || closed.remainingPeers !== 0) {
      pendingAuthProxies.set(workspace, proxy);
      fail('GROK_AUTH_CLEANUP_UNCONFIRMED');
    }
    pendingAuthProxies.delete(workspace);
  }
}

async function withPrivateWorkspace(cacheRoot, action) {
  await owned(cacheRoot, true);
  const workspace = await fs.mkdtemp(path.join(cacheRoot, 'ga-'));
  let cleanupConfirmed = true;
  try {
    await fs.chmod(workspace, 0o700);
    if (Buffer.byteLength(workspace) > 50 || [0x01021994, 0x858458f6].includes(Number((await fs.statfs(workspace)).type)))
      fail('GROK_AUTH_INVALID_WORKSPACE');
    return await action(workspace);
  } catch (error) {
    if (error.code === 'GROK_AUTH_CLEANUP_UNCONFIRMED' || error.retainedWorkspace) {
      cleanupConfirmed = false;
      if (error instanceof GrokAuthError) error.retainedWorkspace = workspace;
    }
    throw error;
  } finally { if (cleanupConfirmed) await fs.rm(workspace, { recursive: true, force: true }); }
}

export async function querySystemGrokModels({ home = os.homedir(), signal, env = process.env,
  cacheRoot = process.env.XDG_CACHE_HOME ?? path.join(home, '.cache') } = {}) {
  if (process.getuid() === 0) fail('GROK_AUTH_RUN_AS_OWNER');
  const { cli } = await requireSystemGrokCli(home, env);
  const credential = path.join(home, '.grok/auth.json');
  await owned(credential);
  const credentialHandle = await fs.open(credential, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  let login;
  try {
    const info = await credentialHandle.stat();
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || info.mode & 0o077 || info.size > 64 * 1024 ||
        await fs.realpath(`/proc/self/fd/${credentialHandle.fd}`) !== credential) {
      fail('GROK_AUTH_UNSAFE_PATH');
    }
    login = projectGrokSubscriptionLogin(await credentialHandle.readFile('utf8'));
  } finally {
    await credentialHandle.close();
  }
  if (!login) fail('GROK_AUTH_OWNER_LOGIN_REQUIRED');
  const bwrap = await resolveSystemExecutable('bwrap', { home, env });
  const socat = await resolveSystemExecutable('socat', { home, env }).catch(() => resolveSystemExecutable('socat1', { home, env }));
  // Catalog discovery receives only its read-only auth file and the same
  // authority-limited proxy as the confined agent, never the owner's home.
  const packaged = fileURLToPath(new URL('./acp/grok-connect-proxy.mjs', import.meta.url));
  const source = fileURLToPath(new URL('../../scripts/acp/grok-connect-proxy.mjs', import.meta.url));
  let proxyModule;
  try { await fs.access(packaged); proxyModule = packaged; } catch { proxyModule = source; }
  const { startGrokConnectProxy } = await import(pathToFileURL(proxyModule).href);
  return await withPrivateWorkspace(cacheRoot, async workspace => {
    const scopedCredential = path.join(workspace, 'auth.json');
    await writePrivateAtomic(scopedCredential, login.text, { exclusive: true });
    const scopedHandle = await fs.open(scopedCredential, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const proxy = await startGrokConnectProxy(path.join(workspace, 'grok.sock'));
      const args = ['--die-with-parent', '--unshare-user', '--disable-userns', '--unshare-pid',
        '--unshare-ipc', '--unshare-uts', '--unshare-net', '--proc', '/proc', '--dev', '/dev',
        '--tmpfs', '/tmp', '--dir', '/opt', '--dir', '/sandbox-home', '--dir', '/sandbox-home/.grok',
        '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
        '--ro-bind-try', '/lib64', '/lib64', '--dir', '/etc', '--ro-bind', '/etc/ssl', '/etc/ssl',
        '--ro-bind', cli, '/opt/grok', '--ro-bind', socat, '/opt/grok-socat', '--ro-bind', workspace, '/bridge',
        '--ro-bind-fd', '3', '/sandbox-home/.grok/auth.json', '--clearenv',
        '--setenv', 'HOME', '/sandbox-home', '--setenv', 'PATH', '/usr/bin:/bin',
        '--setenv', 'LANG', 'C.UTF-8', '--setenv', 'NO_COLOR', '1',
        '--setenv', 'HTTPS_PROXY', 'http://127.0.0.1:38121', '--setenv', 'https_proxy', 'http://127.0.0.1:38121',
        '--setenv', 'HTTP_PROXY', 'http://127.0.0.1:38121', '--setenv', 'http_proxy', 'http://127.0.0.1:38121',
        '--chdir', '/tmp', '--', '/bin/sh', '-c',
        'set -eu; /opt/grok-socat TCP-LISTEN:38121,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/bridge/grok.sock >/dev/null 2>&1 & exec /opt/grok --leader-socket /tmp/leader.sock models'];
      try {
        return await new Promise((resolve, reject) => {
          const child = spawn(bwrap, args, { signal, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
            stdio: ['ignore', 'pipe', 'ignore', scopedHandle.fd] });
          let result = '', oversized = false;
          const timer = setTimeout(() => child.kill('SIGKILL'), 8_000);
          child.stdout.on('data', chunk => { result += chunk; if (Buffer.byteLength(result) > 32 * 1024) { oversized = true; child.kill('SIGKILL'); } });
          child.once('error', error => { clearTimeout(timer); reject(error); });
          child.once('close', code => { clearTimeout(timer); if (code === 0 && !oversized) resolve(result); else reject(Error('probe failed')); });
        });
      } catch { fail('GROK_CATALOG_SANDBOX_FAILED'); }
      finally { await proxy.close(); }
    } finally { await scopedHandle.close(); }
  });
}

export async function ensureGrokAuth({ home = os.homedir(), minValidityMs = GROK_AUTH_MIN_VALIDITY_MS,
  signal, env = process.env, runCommand = runGrokAuthCommand,
  cacheRoot = process.env.XDG_CACHE_HOME ?? path.join(home, '.cache') } = {}) {
  if (!Number.isSafeInteger(minValidityMs) || minValidityMs < GROK_AUTH_MIN_VALIDITY_MS || minValidityMs > 3600_000)
    fail('GROK_AUTH_VALIDITY_INVALID');
  if (process.getuid() === 0) fail('GROK_AUTH_RUN_AS_OWNER');
  if (signal?.aborted) fail('GROK_AUTH_CANCELLED');
  // Check for a login before opening its sibling lock file.
  await readLogin(home);
  return withGrokAuthLock(home, env, signal, async assertHeld => {
    const directory = path.join(home, '.config/codex-desktop');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await owned(directory, true);
    const marker = path.join(directory, 'grok-auth-renewal.json');
    const recovered = await recoverGrokRenewal(home, cacheRoot, marker, assertHeld);
    const before = await readLogin(home);
    if (before.expiresAtMs - Date.now() >= minValidityMs)
      return { state: 'GROK_AUTH_READY', ok: true, refreshed: false, recovered,
        expiresAtMs: before.expiresAtMs, providerModelPrompts: 0 };
    const { cli, cliVersion } = await requireSystemGrokCli(home, env);
    await withPrivateWorkspace(cacheRoot, async workspace => {
      const stage = path.join(workspace, 'grok-home');
      await fs.mkdir(stage, { mode: 0o700 });
      const { bytes } = before;
      await writePrivateAtomic(path.join(stage, 'auth.json'), bytes, { exclusive: true });
      const workspaceInfo = await owned(workspace, true);
      const record = { version: 1, workspace, workspaceDevice: workspaceInfo.dev, workspaceInode: workspaceInfo.ino,
        beforeDigest: sha256(bytes), phase: 'prepared', pid: null };
      try {
        await writePrivateAtomic(marker, JSON.stringify(record), { exclusive: true });
        await runCommand(cli, { home, workspace, minValidityMs, signal, env, onStart: async pid => {
          if (!Number.isSafeInteger(pid) || pid < 2) fail('GROK_AUTH_REFRESH_FAILED');
          const identity = processIdentity(pid);
          record.pid = pid; record.phase = 'running';
          if (identity) {
            record.processGroupId = identity.processGroupId;
            record.startTicks = identity.startTicks;
          }
          await writePrivateAtomic(marker, JSON.stringify(record));
        } });
        record.phase = 'completed';
        await writePrivateAtomic(marker, JSON.stringify(record));
        await recoverGrokRenewal(home, cacheRoot, marker, assertHeld);
      } catch (error) {
        if (error?.code === 'GROK_AUTH_CLEANUP_UNCONFIRMED') {
          const retained = error instanceof GrokAuthError ? error : new GrokAuthError(error.code);
          retained.retainedWorkspace = workspace;
          throw retained;
        }
        try { await recoverGrokRenewal(home, cacheRoot, marker, assertHeld); }
        catch (recoveryError) {
          const retained = recoveryError instanceof GrokAuthError ? recoveryError :
            new GrokAuthError('GROK_AUTH_REFRESH_FAILED');
          retained.retainedWorkspace = workspace;
          throw retained;
        }
        throw error;
      }
    });
    const after = await readLogin(home);
    if (after.account !== before.account) fail('GROK_AUTH_SESSION_CHANGED');
    if (after.expiresAtMs - Date.now() < minValidityMs - 1000) fail('GROK_AUTH_INSUFFICIENT_VALIDITY');
    return { state: 'GROK_AUTH_READY', ok: true, refreshed: after.expiresAtMs > before.expiresAtMs, recovered,
      cliVersion, expiresAtMs: after.expiresAtMs, providerModelPrompts: 0 };
  });
}
