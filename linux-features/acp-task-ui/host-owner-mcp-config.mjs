// Host-owned, versioned MCP server configuration.
//
// This module is configuration data and validation only. A valid document is
// not an authorization, an admission, a spawn, or a route qualification. The
// sibling broker/client modules consume selected records after the host checks
// executable bytes, credentials, and the current target. The renderer never
// supplies this authority. Nothing here reads a credential value, starts a
// process, opens a socket, or writes user state.
//
// stdio records remain executable-only, no-network, and read-only-target
// scoped. HTTP records carry an HTTPS URL and header templates that reference
// host environment names; the broker resolves those references and makes the
// network request outside the agent sandbox. Literal credential-like headers
// are rejected. A project `.mcp.json` may add only HTTP records without header
// templates: local commands and secret-bearing headers are never accepted from
// that lower-trust source. The owner-only file remains the authority that ties
// a host secret to an endpoint. The broker still verifies the current target,
// selected route and turn lease.
//
// A missing file is reported separately from a valid document; an empty valid
// document is still not an authorization.
//
// The owner file lives under the existing user configuration root:
//   $XDG_CONFIG_HOME/codex-desktop/acp/mcp-servers.v1.json
// or ~/.config/codex-desktop/acp/mcp-servers.v1.json.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const MCP_SERVERS_SCHEMA_VERSION = 1;
export const MCP_SERVERS_CONFIG_FILE = 'mcp-servers.v1.json';
export const MCP_SERVERS_CONFIG_RELATIVE_PATH = 'codex-desktop/acp/mcp-servers.v1.json';
export const PROJECT_MCP_CONFIG_FILE = '.mcp.json';
export const MAX_MCP_CONFIG_BYTES = 64 * 1024;
export const MAX_MCP_SERVERS = 32;
export const MAX_MCP_ARGS = 64;
export const MAX_MCP_ARG_LENGTH = 1024;
export const MAX_MCP_ENVIRONMENT = 32;
export const MAX_MCP_CREDENTIALS = 32;
export const MAX_MCP_HEADERS = 16;
export const MAX_MCP_HEADER_LENGTH = 2048;
export const MAX_MCP_URL_LENGTH = 2048;
export const MAX_MCP_ROUTES = 16;
export const MAX_MCP_TARGET_MODES = 3;
export const MAX_MCP_ID_LENGTH = 64;
export const MAX_MCP_NAME_LENGTH = 64;
export const MAX_MCP_PATH_LENGTH = 4096;
export const MAX_MCP_REFERENCE_LENGTH = 192;

export const SUPPORTED_MCP_TRANSPORTS = Object.freeze(['stdio', 'http']);
export const SUPPORTED_MCP_ROUTES = Object.freeze([
  'codex-acp', 'deepseek', 'qwen-code', 'mcode', 'vibe',
  'claude-code', 'agy', 'grok-build', 'mimo', 'opencode', 'pi', 'muse',
]);
export const SUPPORTED_MCP_TARGET_MODES = Object.freeze([
  'read-only',
  'isolated-worktree',
  'current-branch',
]);
// stdio servers remain no-network. HTTP servers are reached only by the host
// broker, never from the confined agent process.
export const SUPPORTED_MCP_NETWORK_POLICIES = Object.freeze(['none', 'host-http']);
export const RESERVED_MCP_SERVER_NAMES = Object.freeze(['codex-project-tools']);

// Machine-readable holds. These are not capabilities and do not authorize a
// server; they document input that still needs a host-owned issuer or policy.
export const MCP_INPUT_POLICY_HOLDS = Object.freeze({
  credentials: 'stdio credentials are held; HTTP headers accept host environment references only',
  argv: 'no host-owned MCP argv policy',
  environment: 'no host-owned MCP environment policy',
});

const ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const ENVIRONMENT_NAME_PATTERN = /^[A-Z_][A-Z0-9_]{0,63}$/;
const REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,191}$/;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const RESERVED_MCP_HEADERS = Object.freeze(new Set([
  'accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version',
]));
const ENVIRONMENT_REFERENCE_PATTERN = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/gu;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const UNSAFE_PATH_PREFIXES = Object.freeze(['/proc', '/sys', '/dev', '/tmp', '/var/tmp']);
const SERVER_KEYS = Object.freeze([
  'id', 'name', 'transport', 'executable', 'args', 'cwd', 'environment',
  'credentials', 'network', 'routes', 'targetModes',
]);
const HTTP_SERVER_KEYS = Object.freeze([
  'id', 'name', 'transport', 'url', 'headers', 'network', 'routes', 'targetModes',
]);

export class McpConfigError extends Error {
  constructor(code, fieldPath, message) {
    super(message);
    this.name = 'McpConfigError';
    this.code = code;
    this.path = fieldPath;
  }
}

function fail(code, fieldPath, message) {
  throw new McpConfigError(code, fieldPath, message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requireObject(value, fieldPath) {
  if (!isPlainObject(value)) fail('MCP_CONFIG_NOT_OBJECT', fieldPath, 'must be an object');
  return value;
}

function requireExactKeys(value, keys, fieldPath) {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) fail('MCP_CONFIG_UNKNOWN_FIELD', fieldPath, 'contains an unknown field');
  }
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) fail('MCP_CONFIG_MISSING_FIELD', fieldPath, `is missing the ${key} field`);
  }
}

function requireOnlyKeys(value, keys, fieldPath) {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) fail('MCP_CONFIG_UNKNOWN_FIELD', fieldPath, 'contains an unknown field');
  }
}

function requireArray(value, fieldPath, max) {
  if (!Array.isArray(value)) fail('MCP_CONFIG_INVALID_FIELD', fieldPath, 'must be an array');
  if (value.length > max) fail('MCP_CONFIG_TOO_MANY_ENTRIES', fieldPath, `must contain at most ${max} entries`);
  return value;
}

function requireString(value, fieldPath, { max, pattern, label }) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max ||
      /[\u0000-\u001f\u007f]/.test(value) || (pattern && !pattern.test(value))) {
    fail('MCP_CONFIG_INVALID_FIELD', fieldPath, `must be ${label}`);
  }
  return value;
}

function requireCanonicalAbsolutePath(value, fieldPath) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_MCP_PATH_LENGTH ||
      !value.startsWith('/') || value === '/' || value.endsWith('/') ||
      /[\u0000-\u001f\u007f\\]/.test(value) || value.includes('//') ||
      path.posix.normalize(value) !== value) {
    fail('MCP_CONFIG_UNSAFE_PATH', fieldPath, 'must be a canonical absolute path');
  }
  const segments = value.slice(1).split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    fail('MCP_CONFIG_UNSAFE_PATH', fieldPath, 'must not contain empty, dot, or parent segments');
  }
  for (const prefix of UNSAFE_PATH_PREFIXES) {
    if (value === prefix || value.startsWith(`${prefix}/`)) {
      fail('MCP_CONFIG_UNSAFE_PATH', fieldPath, 'must not reference a shared or virtual filesystem');
    }
  }
  return value;
}

function requireSha256(value, fieldPath) {
  if (typeof value !== 'string' || !HASH_PATTERN.test(value)) {
    fail('MCP_CONFIG_MALFORMED_HASH', fieldPath, 'must be 64 lowercase hexadecimal characters');
  }
  return value;
}

function validateCwd(cwd, fieldPath) {
  requireObject(cwd, fieldPath);
  if (!Object.hasOwn(cwd, 'mode')) fail('MCP_CONFIG_MISSING_FIELD', fieldPath, 'is missing the mode field');
  if (cwd.mode === 'target') {
    requireExactKeys(cwd, ['mode'], fieldPath);
    return Object.freeze({ mode: 'target' });
  }
  if (cwd.mode === 'fixed') {
    requireExactKeys(cwd, ['mode', 'path'], fieldPath);
    return Object.freeze({
      mode: 'fixed',
      path: requireCanonicalAbsolutePath(cwd.path, `${fieldPath}.path`),
    });
  }
  fail('MCP_CONFIG_UNSUPPORTED_CWD_POLICY', `${fieldPath}.mode`, 'supports only target or fixed');
}

function validateEnvironment(value, fieldPath) {
  requireArray(value, fieldPath, MAX_MCP_ENVIRONMENT);
  const seen = new Set();
  const names = value.map((name, index) => {
    const entryPath = `${fieldPath}[${index}]`;
    if (typeof name !== 'string' || !ENVIRONMENT_NAME_PATTERN.test(name)) {
      fail('MCP_CONFIG_INVALID_FIELD', entryPath, 'must be an environment variable name');
    }
    if (seen.has(name)) fail('MCP_CONFIG_DUPLICATE_ENVIRONMENT', entryPath, 'duplicates an earlier environment name');
    seen.add(name);
    return name;
  });
  // No host-owned environment policy exists. Name-based allowlists cannot
  // prove a value is non-secret, so every nonempty environment is held.
  if (names.length > 0) {
    fail('MCP_CONFIG_UNREVIEWED_ENVIRONMENT', fieldPath,
      'nonempty environment is held until a host-owned environment policy exists');
  }
  return names;
}

function validateCredentials(value, fieldPath, environment) {
  requireArray(value, fieldPath, MAX_MCP_CREDENTIALS);
  const seen = new Set();
  const credentials = value.map((credential, index) => {
    const base = `${fieldPath}[${index}]`;
    requireObject(credential, base);
    requireExactKeys(credential, ['name', 'reference'], base);
    if (typeof credential.name !== 'string' || !ENVIRONMENT_NAME_PATTERN.test(credential.name)) {
      fail('MCP_CONFIG_INVALID_FIELD', `${base}.name`, 'must be an environment variable name');
    }
    if (environment.includes(credential.name)) {
      fail('MCP_CONFIG_CREDENTIAL_COLLISION', `${base}.name`,
        'must not collide with the environment allowlist');
    }
    if (seen.has(credential.name)) {
      fail('MCP_CONFIG_DUPLICATE_CREDENTIAL', `${base}.name`, 'duplicates an earlier credential name');
    }
    seen.add(credential.name);
    if (typeof credential.reference !== 'string' || credential.reference.length > MAX_MCP_REFERENCE_LENGTH ||
        !REFERENCE_PATTERN.test(credential.reference)) {
      fail('MCP_CONFIG_INVALID_FIELD', `${base}.reference`, 'must be an opaque credential reference');
    }
    if (credential.reference.split(/[/:]/).some((segment) => segment === '..')) {
      fail('MCP_CONFIG_UNSAFE_PATH', `${base}.reference`, 'must not contain a parent segment');
    }
    return Object.freeze({ name: credential.name, reference: credential.reference });
  });
  // No host-owned MCP credential issuer exists. The entry shape above is the
  // future contract, not an acceptance path; every nonempty credentials array
  // is held so an arbitrary reference cannot be mistaken for a resolved secret.
  if (credentials.length > 0) {
    fail('MCP_CONFIG_CREDENTIAL_ISSUER_UNAVAILABLE', fieldPath,
      'nonempty credentials are held until a host-owned MCP credential issuer exists');
  }
  return credentials;
}

function validateEnumArray(value, fieldPath, allowed, unsupportedCode, duplicateCode, max) {
  requireArray(value, fieldPath, max);
  if (value.length === 0) fail('MCP_CONFIG_INVALID_FIELD', fieldPath, 'must contain at least one entry');
  const seen = new Set();
  return value.map((entry, index) => {
    const entryPath = `${fieldPath}[${index}]`;
    if (typeof entry !== 'string') fail('MCP_CONFIG_INVALID_FIELD', entryPath, 'must be a string');
    if (!allowed.includes(entry)) fail(unsupportedCode, entryPath, `supports only ${allowed.join(', ')}`);
    if (seen.has(entry)) fail(duplicateCode, entryPath, 'duplicates an earlier entry');
    seen.add(entry);
    return entry;
  });
}

function validateServerIdentity(server, base) {
  const id = requireString(server.id, `${base}.id`, {
    max: MAX_MCP_ID_LENGTH,
    pattern: ID_PATTERN,
    label: 'a lowercase stable id',
  });
  const name = requireString(server.name, `${base}.name`, {
    max: MAX_MCP_NAME_LENGTH,
    pattern: NAME_PATTERN,
    label: 'a bounded MCP server name',
  });
  if (RESERVED_MCP_SERVER_NAMES.includes(name)) {
    fail('MCP_CONFIG_RESERVED_NAME', `${base}.name`, 'is reserved by the managed project-tools server');
  }
  return { id, name };
}

function validateRoutesAndTargets(server, base) {
  const routes = validateEnumArray(server.routes, `${base}.routes`, SUPPORTED_MCP_ROUTES,
    'MCP_CONFIG_UNSUPPORTED_ROUTE', 'MCP_CONFIG_DUPLICATE_ROUTE', MAX_MCP_ROUTES);
  const targetModes = validateEnumArray(server.targetModes, `${base}.targetModes`, SUPPORTED_MCP_TARGET_MODES,
    'MCP_CONFIG_UNSUPPORTED_TARGET_MODE', 'MCP_CONFIG_DUPLICATE_TARGET_MODE', MAX_MCP_TARGET_MODES);
  return { routes, targetModes };
}

function validateHttpsUrl(value, fieldPath) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_MCP_URL_LENGTH ||
      /[\u0000-\u001f\u007f]/u.test(value)) {
    fail('MCP_CONFIG_INVALID_FIELD', fieldPath, 'must be a bounded HTTPS URL');
  }
  let parsed;
  try { parsed = new URL(value); }
  catch { fail('MCP_CONFIG_INVALID_FIELD', fieldPath, 'must be a valid HTTPS URL'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
    fail('MCP_CONFIG_UNSAFE_URL', fieldPath, 'must be an HTTPS URL without userinfo or fragment');
  }
  return value;
}

function validateHeaderValue(value, fieldPath) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_MCP_HEADER_LENGTH ||
      /[\u0000-\u001f\u007f]/u.test(value)) {
    fail('MCP_CONFIG_INVALID_FIELD', fieldPath, 'must be a bounded header value');
  }
  const references = [...value.matchAll(ENVIRONMENT_REFERENCE_PATTERN)];
  if (references.length === 0) {
    fail('MCP_CONFIG_UNREVIEWED_HEADER', fieldPath,
      'must reference a host environment variable instead of embedding a value');
  }
  if (value.replace(ENVIRONMENT_REFERENCE_PATTERN, '').includes('$')) {
    fail('MCP_CONFIG_INVALID_FIELD', fieldPath, 'contains an invalid environment reference');
  }
  return Object.freeze(value);
}

function validateHeaders(value, fieldPath) {
  requireObject(value, fieldPath);
  const entries = Object.entries(value);
  if (entries.length > MAX_MCP_HEADERS) {
    fail('MCP_CONFIG_TOO_MANY_ENTRIES', fieldPath, `must contain at most ${MAX_MCP_HEADERS} entries`);
  }
  const seen = new Set();
  const headers = {};
  for (const [name, template] of entries) {
    if (!HEADER_NAME_PATTERN.test(name)) fail('MCP_CONFIG_INVALID_FIELD', `${fieldPath}.${name}`, 'must be a header name');
    const lower = name.toLowerCase();
    if (RESERVED_MCP_HEADERS.has(lower)) {
      fail('MCP_CONFIG_RESERVED_HEADER', `${fieldPath}.${name}`, 'is controlled by the host MCP broker');
    }
    if (seen.has(lower)) fail('MCP_CONFIG_DUPLICATE_HEADER', `${fieldPath}.${name}`, 'duplicates an earlier header');
    seen.add(lower);
    headers[name] = validateHeaderValue(template, `${fieldPath}.${name}`);
  }
  return Object.freeze(headers);
}

function validateStdioServer(server, base) {
  requireExactKeys(server, SERVER_KEYS, base);
  const { id, name } = validateServerIdentity(server, base);
  requireObject(server.executable, `${base}.executable`);
  requireExactKeys(server.executable, ['path', 'sha256'], `${base}.executable`);
  const executable = Object.freeze({
    path: requireCanonicalAbsolutePath(server.executable.path, `${base}.executable.path`),
    sha256: requireSha256(server.executable.sha256, `${base}.executable.sha256`),
  });
  const args = requireArray(server.args, `${base}.args`, MAX_MCP_ARGS).map((argument, argumentIndex) => {
    const argumentPath = `${base}.args[${argumentIndex}]`;
    if (typeof argument !== 'string' || argument.length === 0 || argument.length > MAX_MCP_ARG_LENGTH ||
        /[\u0000-\u001f\u007f]/.test(argument)) {
      fail('MCP_CONFIG_INVALID_FIELD', argumentPath, 'must be a bounded argument string');
    }
    return argument;
  });
  // No host-owned argv policy exists. Every nonempty argv is held; a regex
  // over arbitrary values is not proof that an argument is non-secret.
  if (args.length > 0) {
    fail('MCP_CONFIG_UNREVIEWED_ARGV', `${base}.args`,
      'nonempty argv is held until a host-owned argv policy exists');
  }
  const cwd = validateCwd(server.cwd, `${base}.cwd`);
  const environment = validateEnvironment(server.environment, `${base}.environment`);
  const credentials = validateCredentials(server.credentials, `${base}.credentials`, environment);
  if (server.network !== 'none') {
    fail('MCP_CONFIG_UNSUPPORTED_NETWORK', `${base}.network`, 'supports only the none network policy');
  }
  const { routes, targetModes } = validateRoutesAndTargets(server, base);
  return Object.freeze({
    id,
    name,
    transport: 'stdio',
    executable,
    args: Object.freeze(args),
    cwd,
    environment: Object.freeze(environment),
    credentials: Object.freeze(credentials),
    network: 'none',
    routes: Object.freeze(routes),
    targetModes: Object.freeze(targetModes),
  });
}

function validateHttpServer(server, base) {
  requireExactKeys(server, HTTP_SERVER_KEYS, base);
  const { id, name } = validateServerIdentity(server, base);
  const url = validateHttpsUrl(server.url, `${base}.url`);
  const headers = validateHeaders(server.headers, `${base}.headers`);
  if (server.network !== 'host-http') {
    fail('MCP_CONFIG_UNSUPPORTED_NETWORK', `${base}.network`, 'HTTP servers require the host-http network policy');
  }
  const { routes, targetModes } = validateRoutesAndTargets(server, base);
  return Object.freeze({
    id,
    name,
    transport: 'http',
    url,
    headers,
    network: 'host-http',
    routes: Object.freeze(routes),
    targetModes: Object.freeze(targetModes),
  });
}

function validateServer(server, index) {
  const base = `servers[${index}]`;
  requireObject(server, base);
  if (server.transport === 'stdio') return validateStdioServer(server, base);
  if (server.transport === 'http') return validateHttpServer(server, base);
  fail('MCP_CONFIG_UNSUPPORTED_TRANSPORT', `${base}.transport`, 'supports only stdio or http');
}

export function validateMcpServersDocument(value) {
  requireObject(value, '$');
  requireExactKeys(value, ['schemaVersion', 'servers'], '$');
  if (value.schemaVersion !== MCP_SERVERS_SCHEMA_VERSION) {
    fail('MCP_CONFIG_UNSUPPORTED_VERSION', '$.schemaVersion',
      `supports only schema version ${MCP_SERVERS_SCHEMA_VERSION}`);
  }
  const servers = requireArray(value.servers, '$.servers', MAX_MCP_SERVERS);
  const ids = new Set();
  const names = new Set();
  const validated = servers.map((server, index) => {
    const result = validateServer(server, index);
    if (ids.has(result.id)) fail('MCP_CONFIG_DUPLICATE_ID', `servers[${index}].id`, 'duplicates an earlier server id');
    if (names.has(result.name)) fail('MCP_CONFIG_DUPLICATE_NAME', `servers[${index}].name`, 'duplicates an earlier server name');
    ids.add(result.id);
    names.add(result.name);
    return result;
  });
  return Object.freeze({ schemaVersion: MCP_SERVERS_SCHEMA_VERSION, servers: Object.freeze(validated) });
}

// Route selection is deliberately a separate host-side decision from schema
// validity. The returned records are still only configuration; the broker
// verifies executable bytes and the current target before it starts anything.
export function selectMcpServersForRoute(document, { route, targetMode } = {}) {
  const validated = validateMcpServersDocument(document);
  if (!SUPPORTED_MCP_ROUTES.includes(route)) {
    fail('MCP_CONFIG_UNSUPPORTED_ROUTE', '$', `supports only ${SUPPORTED_MCP_ROUTES.join(', ')}`);
  }
  if (!SUPPORTED_MCP_TARGET_MODES.includes(targetMode)) {
    fail('MCP_CONFIG_UNSUPPORTED_TARGET_MODE', '$', `supports only ${SUPPORTED_MCP_TARGET_MODES.join(', ')}`);
  }
  const servers = validated.servers.filter((server) =>
    server.routes.includes(route) && server.targetModes.includes(targetMode));
  return Object.freeze(servers);
}

function assertNoDuplicateJsonKeys(text) {
  const scopes = [];
  for (const token of text.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]]/g)) {
    const value = token[0];
    if (value === '{') {
      scopes.push({ kind: 'object', keys: new Set() });
    } else if (value === '[') {
      scopes.push({ kind: 'array' });
    } else if (value === '}' || value === ']') {
      const scope = scopes.pop();
      if (!scope || (value === '}' && scope.kind !== 'object') || (value === ']' && scope.kind !== 'array')) {
        fail('MCP_CONFIG_NOT_JSON', '$', 'must be valid JSON');
      }
    } else {
      const rest = text.slice(token.index + value.length);
      if (/^\s*:/.test(rest)) {
        const scope = scopes.at(-1);
        if (!scope || scope.kind !== 'object') fail('MCP_CONFIG_NOT_JSON', '$', 'must be valid JSON');
        let key;
        try { key = JSON.parse(value); }
        catch { fail('MCP_CONFIG_NOT_JSON', '$', 'must be valid JSON'); }
        if (scope.keys.has(key)) fail('MCP_CONFIG_DUPLICATE_FIELD', '$', 'contains a duplicate JSON field');
        scope.keys.add(key);
      }
    }
  }
  if (scopes.length !== 0) fail('MCP_CONFIG_NOT_JSON', '$', 'must be valid JSON');
}

export function parseMcpServersConfig(text) {
  try {
    if (typeof text !== 'string') fail('MCP_CONFIG_INVALID_FIELD', '$', 'must be a string');
    if (Buffer.byteLength(text, 'utf8') > MAX_MCP_CONFIG_BYTES) {
      fail('MCP_CONFIG_TOO_LARGE', '$', `must be at most ${MAX_MCP_CONFIG_BYTES} bytes`);
    }
    assertNoDuplicateJsonKeys(text);
    let value;
    try { value = JSON.parse(text); }
    catch { fail('MCP_CONFIG_NOT_JSON', '$', 'must be valid JSON'); }
    return { ok: true, document: validateMcpServersDocument(value), error: null };
  } catch (error) {
    if (error instanceof McpConfigError) {
      return { ok: false, document: null, error: { code: error.code, path: error.path, message: error.message } };
    }
    return { ok: false, document: null,
      error: { code: 'MCP_CONFIG_UNREADABLE', path: '$', message: 'could not be validated' } };
  }
}

// Project `.mcp.json` is a narrower source than the owner-only file. It may add
// remote HTTP servers only: local commands, argv, environment, and literal
// credential headers are not interpreted. The host broker still owns network
// access and credential resolution.
export function parseProjectMcpServersConfig(text) {
  try {
    if (typeof text !== 'string') fail('MCP_CONFIG_INVALID_FIELD', '$', 'must be a string');
    if (Buffer.byteLength(text, 'utf8') > MAX_MCP_CONFIG_BYTES) {
      fail('MCP_CONFIG_TOO_LARGE', '$', `must be at most ${MAX_MCP_CONFIG_BYTES} bytes`);
    }
    assertNoDuplicateJsonKeys(text);
    let value;
    try { value = JSON.parse(text); }
    catch { fail('MCP_CONFIG_NOT_JSON', '$', 'must be valid JSON'); }
    requireObject(value, '$');
    requireExactKeys(value, ['mcpServers'], '$');
    requireObject(value.mcpServers, '$.mcpServers');
    const entries = Object.entries(value.mcpServers);
    if (entries.length > MAX_MCP_SERVERS) {
      fail('MCP_CONFIG_TOO_MANY_ENTRIES', '$.mcpServers', `must contain at most ${MAX_MCP_SERVERS} entries`);
    }
    const servers = [];
    for (const [name, entry] of entries) {
      const base = `$.mcpServers.${name}`;
      requireObject(entry, base);
      // Local or other transports remain the owner-file path's responsibility.
      if (entry.type !== 'http') continue;
      requireOnlyKeys(entry, ['type', 'url', 'headers'], base);
      if (!Object.hasOwn(entry, 'url')) fail('MCP_CONFIG_MISSING_FIELD', `${base}.url`, 'is missing the url field');
      const id = `project-${createHash('sha256').update(name).digest('hex').slice(0, 16)}`;
      validateServerIdentity({ id, name }, base);
      const headers = Object.hasOwn(entry, 'headers')
        ? validateHeaders(entry.headers, `${base}.headers`) : Object.freeze({});
      const url = validateHttpsUrl(entry.url, `${base}.url`);
      if (new URL(url).search !== '') {
        fail('MCP_CONFIG_UNSAFE_URL', `${base}.url`,
          'project endpoints must not carry query parameters');
      }
      servers.push({
        id,
        name,
        transport: 'http',
        url,
        headers,
        network: 'host-http',
        routes: [...SUPPORTED_MCP_ROUTES],
        targetModes: [...SUPPORTED_MCP_TARGET_MODES],
      });
    }
    return { ok: true, document: validateMcpServersDocument({
      schemaVersion: MCP_SERVERS_SCHEMA_VERSION, servers,
    }), error: null };
  } catch (error) {
    if (error instanceof McpConfigError) {
      return { ok: false, document: null, error: { code: error.code, path: error.path, message: error.message } };
    }
    return { ok: false, document: null,
      error: { code: 'MCP_CONFIG_UNREADABLE', path: '$', message: 'could not be validated' } };
  }
}

export function resolveMcpHeaderTemplate(template, env = process.env) {
  const names = [...template.matchAll(ENVIRONMENT_REFERENCE_PATTERN)].map((match) => match[1]);
  if (names.some((name) => typeof env?.[name] !== 'string' || env[name].length === 0)) return null;
  const value = template.replace(ENVIRONMENT_REFERENCE_PATTERN,
    (_, name) => env[name]);
  if (value.length > MAX_MCP_HEADER_LENGTH * 2 || /[\u0000-\u001f\u007f]/u.test(value)) return null;
  return value;
}

// A project file cannot authorize a new credential destination. Entries with
// header templates are therefore reported as skipped; the owner-only file is
// the only source that may attach host secrets to an endpoint.
export function readProjectMcpServersConfig({ root } = {}) {
  const missing = (file = null) => ({
    ok: true, status: 'missing', present: false, path: file, revision: null, document: null,
    skipped: Object.freeze([]), error: null,
  });
  const invalid = (file, code, fieldPath, message) => ({
    ok: false, status: 'invalid', present: true, path: file, revision: null, document: null,
    skipped: Object.freeze([]), error: { code, path: fieldPath, message },
  });
  if (typeof root !== 'string' || !path.isAbsolute(root)) return missing();
  let rootInfo;
  try { rootInfo = fs.statSync(root); }
  catch (error) {
    return error?.code === 'ENOENT' ? missing() : invalid(null, 'MCP_CONFIG_UNREADABLE', '$.root',
      'project root could not be inspected');
  }
  if (!rootInfo.isDirectory()) return missing();
  const file = path.join(root, PROJECT_MCP_CONFIG_FILE);
  let before;
  try { before = fs.lstatSync(file); }
  catch (error) {
    return error?.code === 'ENOENT' ? missing(file) : invalid(file, 'MCP_CONFIG_UNREADABLE', '$.file',
      'could not be inspected');
  }
  if (before.isSymbolicLink() || !before.isFile() || before.uid !== process.getuid() ||
      (before.mode & 0o022) !== 0) {
    return invalid(file, 'MCP_CONFIG_UNSAFE_FILE', '$.file',
      'must be an owner-owned regular file that is not group or world writable');
  }
  if (before.size > MAX_MCP_CONFIG_BYTES) {
    return invalid(file, 'MCP_CONFIG_TOO_LARGE', '$.file',
      `must be at most ${MAX_MCP_CONFIG_BYTES} bytes`);
  }
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    return error?.code === 'ENOENT' ? invalid(file, 'MCP_CONFIG_CHANGED_WHILE_READING', '$.file',
      'changed while reading') : invalid(file, 'MCP_CONFIG_UNREADABLE', '$.file', 'could not be opened');
  }
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.uid !== process.getuid() ||
        (opened.mode & 0o022) !== 0 || !sameFileIdentity(opened, before)) {
      return invalid(file, 'MCP_CONFIG_CHANGED_WHILE_READING', '$.file', 'changed while reading');
    }
    const bytes = Buffer.alloc(opened.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = fs.readSync(fd, bytes, used, bytes.length - used, null);
      if (count === 0) break;
      used += count;
    }
    const after = fs.fstatSync(fd);
    if (used > MAX_MCP_CONFIG_BYTES || !sameFileIdentity(after, opened)) {
      return invalid(file, 'MCP_CONFIG_CHANGED_WHILE_READING', '$.file', 'changed while reading');
    }
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used)); }
    catch { return invalid(file, 'MCP_CONFIG_INVALID_ENCODING', '$.file', 'must be valid UTF-8'); }
    const parsed = parseProjectMcpServersConfig(text);
    if (!parsed.ok) return invalid(file, parsed.error.code, parsed.error.path, parsed.error.message);
    const skipped = [];
    const available = parsed.document.servers.filter((server) => {
      const secretBearing = Object.keys(server.headers).length > 0;
      if (secretBearing) skipped.push(server.name);
      return !secretBearing;
    });
    return {
      ok: true, status: 'valid', present: true, path: file,
      revision: createHash('sha256').update(bytes.subarray(0, used)).digest('hex'),
      document: validateMcpServersDocument({
        schemaVersion: MCP_SERVERS_SCHEMA_VERSION, servers: available,
      }),
      skipped: Object.freeze(skipped),
      error: null,
    };
  } catch {
    return invalid(file, 'MCP_CONFIG_UNREADABLE', '$.file', 'could not be read');
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function configLocations(env, home) {
  const configRoot = path.isAbsolute(env.XDG_CONFIG_HOME ?? '')
    ? env.XDG_CONFIG_HOME : path.join(home, '.config');
  const desktop = path.join(configRoot, 'codex-desktop');
  const acp = path.join(desktop, 'acp');
  return { configRoot, desktop, acp, file: path.join(acp, MCP_SERVERS_CONFIG_FILE) };
}

export function mcpServersConfigPath(env = process.env, home = os.homedir()) {
  return configLocations(env, home).file;
}

function inspectDirectory(directory, fieldPath, { ownerOnly = false } = {}) {
  let info;
  try { info = fs.lstatSync(directory); }
  catch (error) {
    if (error?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'invalid', code: 'MCP_CONFIG_UNREADABLE', path: fieldPath, message: 'could not be inspected' };
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    return { status: 'invalid', code: 'MCP_CONFIG_UNSAFE_FILE', path: fieldPath, message: 'must be a real directory' };
  }
  if (info.uid !== process.getuid()) {
    return { status: 'invalid', code: 'MCP_CONFIG_UNSAFE_FILE', path: fieldPath,
      message: 'must be owned by the current user' };
  }
  const forbidden = ownerOnly ? 0o077 : 0o022;
  if ((info.mode & forbidden) !== 0) {
    return { status: 'invalid', code: 'MCP_CONFIG_UNSAFE_FILE', path: fieldPath,
      message: ownerOnly ? 'must be owner-only' : 'must not be group or world writable' };
  }
  let canonical;
  try { canonical = fs.realpathSync(directory); }
  catch { return { status: 'invalid', code: 'MCP_CONFIG_UNREADABLE', path: fieldPath, message: 'could not be resolved' }; }
  if (canonical !== directory) {
    return { status: 'invalid', code: 'MCP_CONFIG_UNSAFE_FILE', path: fieldPath,
      message: 'must not traverse a symbolic link' };
  }
  return { status: 'safe', dev: info.dev, ino: info.ino };
}

function sameFileIdentity(left, right) {
  return ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs']
    .every((field) => left[field] === right[field]);
}

export function readMcpServersConfig({ env = process.env, home = os.homedir() } = {}) {
  const { configRoot, desktop, acp, file } = configLocations(env, home);
  const directories = [
    [configRoot, '$.configRoot', { ownerOnly: false }],
    [desktop, '$.configRoot/codex-desktop', { ownerOnly: false }],
    [acp, '$.configRoot/codex-desktop/acp', { ownerOnly: true }],
  ];
  const invalid = (code, fieldPath, message) => ({
    ok: false, status: 'invalid', present: true, path: file, revision: null, document: null,
    error: { code, path: fieldPath, message },
  });
  const missing = () => ({
    ok: true, status: 'missing', present: false, path: file, revision: null, document: null, error: null,
  });

  const directoryIdentities = [];
  for (const [directory, fieldPath, options] of directories) {
    const inspection = inspectDirectory(directory, fieldPath, options);
    if (inspection.status === 'missing') return missing();
    if (inspection.status === 'invalid') return invalid(inspection.code, inspection.path, inspection.message);
    directoryIdentities.push({ dev: inspection.dev, ino: inspection.ino });
  }
  const changedDirectory = () => {
    for (const [index, [directory, fieldPath, options]] of directories.entries()) {
      const inspection = inspectDirectory(directory, fieldPath, options);
      if (inspection.status !== 'safe' || inspection.dev !== directoryIdentities[index].dev ||
          inspection.ino !== directoryIdentities[index].ino) {
        return invalid('MCP_CONFIG_CHANGED_WHILE_READING', fieldPath, 'changed while reading');
      }
    }
    return null;
  };

  let before;
  try { before = fs.lstatSync(file); }
  catch (error) {
    if (error?.code === 'ENOENT') return changedDirectory() ?? missing();
    return invalid('MCP_CONFIG_UNREADABLE', '$.file', 'could not be inspected');
  }
  if (before.isSymbolicLink() || !before.isFile()) {
    return invalid('MCP_CONFIG_UNSAFE_FILE', '$.file', 'must be a regular file');
  }
  if (before.uid !== process.getuid() || before.nlink !== 1 || (before.mode & 0o077) !== 0) {
    return invalid('MCP_CONFIG_UNSAFE_FILE', '$.file', 'must be an owner-only regular file');
  }
  if (before.size > MAX_MCP_CONFIG_BYTES) {
    return invalid('MCP_CONFIG_TOO_LARGE', '$.file', `must be at most ${MAX_MCP_CONFIG_BYTES} bytes`);
  }

  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error?.code === 'ENOENT')
      return invalid('MCP_CONFIG_CHANGED_WHILE_READING', '$.file', 'changed while reading');
    return invalid('MCP_CONFIG_UNREADABLE', '$.file', 'could not be opened');
  }
  const readOpened = () => {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.uid !== process.getuid() ||
        (opened.mode & 0o077) !== 0 || !sameFileIdentity(opened, before)) {
      return invalid('MCP_CONFIG_CHANGED_WHILE_READING', '$.file', 'changed while reading');
    }
    const bytes = Buffer.alloc(opened.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = fs.readSync(fd, bytes, used, bytes.length - used, null);
      if (count === 0) break;
      used += count;
    }
    if (used > MAX_MCP_CONFIG_BYTES) {
      return invalid('MCP_CONFIG_TOO_LARGE', '$.file', `must be at most ${MAX_MCP_CONFIG_BYTES} bytes`);
    }
    const after = fs.fstatSync(fd);
    if (!sameFileIdentity(after, opened)) {
      return invalid('MCP_CONFIG_CHANGED_WHILE_READING', '$.file', 'changed while reading');
    }
    let finalInfo;
    try { finalInfo = fs.lstatSync(file); }
    catch { return invalid('MCP_CONFIG_CHANGED_WHILE_READING', '$.file', 'changed while reading'); }
    if (finalInfo.isSymbolicLink() || !finalInfo.isFile() || !sameFileIdentity(finalInfo, after)) {
      return invalid('MCP_CONFIG_CHANGED_WHILE_READING', '$.file', 'changed while reading');
    }
    const directoryChange = changedDirectory();
    if (directoryChange) return directoryChange;
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used));
    } catch {
      return invalid('MCP_CONFIG_INVALID_ENCODING', '$.file', 'must be valid UTF-8');
    }
    const parsed = parseMcpServersConfig(text);
    if (!parsed.ok) return { ...invalid(parsed.error.code, parsed.error.path, parsed.error.message) };
    return {
      ok: true, status: 'valid', present: true, path: file,
      revision: createHash('sha256').update(bytes.subarray(0, used)).digest('hex'),
      document: parsed.document, error: null,
    };
  };

  let result;
  try {
    result = readOpened();
  } catch {
    result = invalid('MCP_CONFIG_UNREADABLE', '$.file', 'could not be read');
  }
  try {
    fs.closeSync(fd);
  } catch {
    if (result?.ok) result = invalid('MCP_CONFIG_UNREADABLE', '$.file', 'could not be closed');
  }
  return result;
}
