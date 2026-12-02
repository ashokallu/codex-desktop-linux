// Owner-configured trusted-host route identity.
//
// The pinned Codex route is available without a file; the per-turn UI choice is
// the opt-in. An optional owner file may rename that route. In either case the
// host binds the route to the already-verified Codex retained runtime and cannot
// take an executable, environment, model tuple or OS identity from the file.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createTrustedHostRoutes, TRUSTED_HOST_LAUNCH_READY,
  UNSUPPORTED_ROUTE_REASON } from './host-trusted-host-access.mjs';
import { isCodexTrustedHostRuntimeDescriptor } from './host-codex-runtime.mjs';
import { isTrustedHostRuntimeDescriptor,
  registerTrustedHostRuntimeRoute } from './host-trusted-host-launch.mjs';

export const TRUSTED_HOST_CONFIG_SCHEMA_VERSION = 1;
export const TRUSTED_HOST_CONFIG_FILE = 'trusted-host-routes.v1.json';
export const TRUSTED_HOST_CONFIG_RELATIVE_PATH = 'codex-desktop/acp/trusted-host-routes.v1.json';
export const DEFAULT_TRUSTED_HOST_ROUTE_ID = 'codex-acp-trusted-host';
export const MAX_TRUSTED_HOST_CONFIG_BYTES = 16 * 1024;

const HASH = /^[a-f0-9]{64}$/u;
const ROUTE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const DOCUMENT_KEYS = Object.freeze(['schemaVersion', 'routeId', 'agentKind']);

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertNoDuplicateJsonKeys(text) {
  const scopes = [];
  for (const token of text.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]]/g)) {
    const value = token[0];
    if (value === '{') scopes.push({ kind: 'object', keys: new Set() });
    else if (value === '[') scopes.push({ kind: 'array' });
    else if (value === '}' || value === ']') {
      const scope = scopes.pop();
      if (!scope || value === '}' && scope.kind !== 'object' ||
          value === ']' && scope.kind !== 'array')
        throw new SyntaxError('unbalanced JSON');
    } else if (/^\s*:/u.test(text.slice(token.index + value.length))) {
      const scope = scopes.at(-1);
      if (!scope || scope.kind !== 'object') throw new SyntaxError('invalid JSON object');
      let key;
      try { key = JSON.parse(value); }
      catch { throw new SyntaxError('invalid JSON key'); }
      if (scope.keys.has(key)) throw new SyntaxError('duplicate JSON key');
      scope.keys.add(key);
    }
  }
  if (scopes.length !== 0) throw new SyntaxError('unbalanced JSON');
}

function invalid(code, field, message) {
  return { ok: false, status: 'invalid', present: true, document: null,
    revision: null, error: { code, field, message } };
}

export function trustedHostConfigPath(env = process.env, home = os.homedir()) {
  const configRoot = path.isAbsolute(env.XDG_CONFIG_HOME ?? '')
    ? env.XDG_CONFIG_HOME : path.join(home, '.config');
  return path.join(configRoot, TRUSTED_HOST_CONFIG_RELATIVE_PATH);
}

export function parseTrustedHostConfig(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return invalid('TRUSTED_HOST_CONFIG_EMPTY', '$', 'must not be empty');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_TRUSTED_HOST_CONFIG_BYTES) {
    return invalid('TRUSTED_HOST_CONFIG_TOO_LARGE', '$',
      `must be at most ${MAX_TRUSTED_HOST_CONFIG_BYTES} bytes`);
  }
  let value;
  try {
    assertNoDuplicateJsonKeys(text);
    value = JSON.parse(text);
  }
  catch { return invalid('TRUSTED_HOST_CONFIG_NOT_JSON', '$', 'must be valid JSON'); }
  if (!plainObject(value)) {
    return invalid('TRUSTED_HOST_CONFIG_NOT_OBJECT', '$', 'must be an object');
  }
  const keys = Object.keys(value).sort();
  if (keys.length !== DOCUMENT_KEYS.length ||
      keys.some((key, index) => key !== [...DOCUMENT_KEYS].sort()[index])) {
    return invalid('TRUSTED_HOST_CONFIG_FIELDS', '$',
      'must contain exactly schemaVersion, routeId, and agentKind');
  }
  if (value.schemaVersion !== TRUSTED_HOST_CONFIG_SCHEMA_VERSION) {
    return invalid('TRUSTED_HOST_CONFIG_VERSION', 'schemaVersion',
      `must equal ${TRUSTED_HOST_CONFIG_SCHEMA_VERSION}`);
  }
  if (typeof value.routeId !== 'string' || !ROUTE_ID.test(value.routeId)) {
    return invalid('TRUSTED_HOST_CONFIG_ROUTE_ID', 'routeId', 'must be one bounded route id');
  }
  if (value.agentKind !== 'codex-acp') {
    return invalid('TRUSTED_HOST_CONFIG_AGENT', 'agentKind', 'must equal codex-acp');
  }
  return {
    ok: true,
    status: 'valid',
    present: true,
    document: Object.freeze({ schemaVersion: 1, routeId: value.routeId, agentKind: 'codex-acp' }),
    revision: null,
    error: null,
  };
}

function sameFileIdentity(left, right) {
  return ['dev', 'ino', 'uid', 'gid', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs']
    .every((field) => left[field] === right[field]);
}

function sameDirectoryIdentity(left, right) {
  return ['dev', 'ino', 'uid', 'gid', 'mode']
    .every((field) => left[field] === right[field]);
}

export function readTrustedHostConfig({ env = process.env, home = os.homedir() } = {}) {
  const file = trustedHostConfigPath(env, home);
  const missing = () => ({ ok: true, status: 'missing', present: false,
    path: file, revision: null, document: null, error: null });
  let directory;
  try { directory = fs.lstatSync(path.dirname(file)); }
  catch (error) {
    if (error?.code === 'ENOENT') return missing();
    return invalid('TRUSTED_HOST_CONFIG_UNREADABLE', '$.directory', 'could not be inspected');
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (directory.isSymbolicLink() || !directory.isDirectory() ||
      uid !== null && directory.uid !== uid || (directory.mode & 0o077) !== 0) {
    return invalid('TRUSTED_HOST_CONFIG_UNSAFE_DIRECTORY', '$.directory',
      'must be a real owner-only directory');
  }
  let before;
  try { before = fs.lstatSync(file); }
  catch (error) {
    if (error?.code === 'ENOENT') return missing();
    return invalid('TRUSTED_HOST_CONFIG_UNREADABLE', '$.file', 'could not be inspected');
  }
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1 ||
      uid !== null && before.uid !== uid || (before.mode & 0o077) !== 0) {
    return invalid('TRUSTED_HOST_CONFIG_UNSAFE_FILE', '$.file',
      'must be an owner-only regular file with one link');
  }
  if (before.size > MAX_TRUSTED_HOST_CONFIG_BYTES) {
    return invalid('TRUSTED_HOST_CONFIG_TOO_LARGE', '$.file',
      `must be at most ${MAX_TRUSTED_HOST_CONFIG_BYTES} bytes`);
  }
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = fs.fstatSync(fd);
    if (!sameFileIdentity(before, opened)) {
      return invalid('TRUSTED_HOST_CONFIG_CHANGED', '$.file', 'changed while opening');
    }
    const bytes = Buffer.alloc(before.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = fs.readSync(fd, bytes, used, bytes.length - used, null);
      if (count === 0) break;
      used += count;
    }
    if (used > MAX_TRUSTED_HOST_CONFIG_BYTES || used !== before.size) {
      return invalid('TRUSTED_HOST_CONFIG_CHANGED', '$.file', 'changed while reading');
    }
    const after = fs.fstatSync(fd);
    const named = fs.lstatSync(file);
    const directoryAfter = fs.lstatSync(path.dirname(file));
    if (!sameFileIdentity(opened, after) || !sameFileIdentity(after, named) ||
        !sameDirectoryIdentity(directory, directoryAfter) ||
        fs.realpathSync(file) !== file ||
        fs.realpathSync(path.dirname(file)) !== path.dirname(file)) {
      return invalid('TRUSTED_HOST_CONFIG_CHANGED', '$.file', 'changed while reading');
    }
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used)); }
    catch { return invalid('TRUSTED_HOST_CONFIG_ENCODING', '$.file', 'must be valid UTF-8'); }
    const parsed = parseTrustedHostConfig(text);
    if (!parsed.ok) return parsed;
    return { ...parsed, path: file,
      revision: createHash('sha256').update(bytes.subarray(0, used)).digest('hex') };
  } catch {
    return invalid('TRUSTED_HOST_CONFIG_UNREADABLE', '$.file', 'could not be read');
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

// `routes` lets the Codex route share one registry with the other harnesses.
// On any failure the registry is returned unchanged, so a caller composing
// several harnesses keeps the routes that did register.
export function createConfiguredTrustedHostRoutes({ configuration, runtimeDescriptor,
  routes: sharedRoutes = null, now = () => Date.now(), replaceExisting = false } = {}) {
  const builtIn = configuration?.status === 'missing';
  if (!builtIn && (!configuration?.ok || configuration.status !== 'valid')) {
    return { ok: false, status: 'invalid',
      reason: configuration?.error?.message ?? 'trusted-host route configuration is invalid',
      routes: sharedRoutes ?? createTrustedHostRoutes() };
  }
  const route = builtIn
    ? Object.freeze({ routeId: DEFAULT_TRUSTED_HOST_ROUTE_ID, agentKind: 'codex-acp' })
    : configuration.document;
  if (!isCodexTrustedHostRuntimeDescriptor(runtimeDescriptor) ||
      runtimeDescriptor.agentKind !== route.agentKind ||
      typeof runtimeDescriptor.runtimeDigest !== 'string' ||
      !HASH.test(runtimeDescriptor.runtimeDigest) ||
      typeof runtimeDescriptor.sourceDigest !== 'string' ||
      !HASH.test(runtimeDescriptor.sourceDigest) ||
      typeof runtimeDescriptor.command !== 'string' ||
      !path.isAbsolute(runtimeDescriptor.command) ||
      !HASH.test(runtimeDescriptor.executableSha256 ?? '') ||
      !HASH.test(runtimeDescriptor.dependencyClosureDigest ?? '') ||
      !Array.isArray(runtimeDescriptor.args) ||
      typeof runtimeDescriptor.env?.CODEX_PATH !== 'string' ||
      !path.isAbsolute(runtimeDescriptor.env.CODEX_PATH) ||
      runtimeDescriptor.env?.INITIAL_AGENT_MODE !== 'agent-full-access') {
    return { ok: false, status: 'runtime-unavailable',
      reason: 'the configured Codex system runtime identity is unavailable',
      routes: sharedRoutes ?? createTrustedHostRoutes() };
  }
  const routes = sharedRoutes ?? createTrustedHostRoutes();
  try {
    routes.register('codex-acp', {
      routeId: route.routeId,
      accessModes: ['trusted-full-host'],
      runtimeDigest: runtimeDescriptor.runtimeDigest,
      runtimeDescriptor,
      launchReady: true,
      launchReason: TRUSTED_HOST_LAUNCH_READY,
      replace: replaceExisting,
    });
  } catch (error) {
    return { ok: false, status: 'route-registration-refused',
      reason: error instanceof Error ? error.message : String(error), routes };
  }
  return { ok: true, status: builtIn ? 'builtin-ready' : 'configured-ready',
    reason: null, routes };
}

// Compose one registry for every ACP harness. Codex keeps its configured,
// built-in route; each other harness contributes a descriptor its adapter owner
// minted with `mintTrustedHostRuntimeDescriptor`, and each harness with no real
// host launch path is declared unsupported. Every harness is reported with its
// state (`ready`, `held`, `unsupported` or `unregistered`) and reason, so an
// unproven or missing route is visible and never silently replaced by a sandbox.
// A kind may have only one route; a second descriptor for the same kind is
// refused rather than allowed to shadow the first.
export async function createTrustedHostRouteSet({ configuration, codexRuntimeDescriptor = null,
  harnessRuntimes = [], unsupported = [], authorizedUid = process.getuid?.(),
  realpathImpl, statImpl, hashFileImpl } = {}) {
  const routes = createTrustedHostRoutes();
  const harnesses = [];
  if (codexRuntimeDescriptor !== null) {
    const codex = createConfiguredTrustedHostRoutes({ configuration,
      runtimeDescriptor: codexRuntimeDescriptor, routes });
    harnesses.push({ agentKind: 'codex-acp', state: codex.ok ? 'ready' : 'unregistered',
      status: codex.status, reason: codex.reason });
  }
  for (const entry of Array.isArray(harnessRuntimes) ? harnessRuntimes : []) {
    const descriptor = entry?.descriptor;
    const agentKind = isTrustedHostRuntimeDescriptor(descriptor) ? descriptor.agentKind : null;
    if (agentKind === null) {
      harnesses.push({ agentKind: null, state: 'unregistered', reason: 'descriptor-not-host-minted' });
      continue;
    }
    if (routes.support(agentKind).state !== 'unregistered') {
      harnesses.push({ agentKind, state: 'unregistered', reason: 'harness-already-has-a-route' });
      continue;
    }
    const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor,
      routeId: entry.routeId ?? null, authorizedUid, realpathImpl, statImpl, hashFileImpl });
    harnesses.push({ agentKind, state: registered.state, reason: registered.reason,
      routeId: registered.route?.routeId ?? null });
  }
  for (const entry of Array.isArray(unsupported) ? unsupported : []) {
    try {
      routes.declareUnsupported(entry?.agentKind, { reason: entry?.reason ?? UNSUPPORTED_ROUTE_REASON });
      harnesses.push({ agentKind: entry.agentKind, state: 'unsupported',
        reason: entry.reason ?? UNSUPPORTED_ROUTE_REASON });
    } catch (error) {
      harnesses.push({ agentKind: entry?.agentKind ?? null, state: 'unregistered',
        reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { routes, harnesses, matrix: routes.supportMatrix() };
}
