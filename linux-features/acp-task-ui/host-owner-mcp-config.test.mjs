// Focused, provider-free tests for the host-owned MCP server configuration.
//
// The module under test is configuration data and validation only. A valid
// document is not an authorization, an admission, a spawn, or a route
// qualification. Nonempty credentials, argv and environment are held until a
// host-owned issuer or policy exists; these tests assert that hold rather than
// claiming a regex over arbitrary values is a secret boundary.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MAX_MCP_CONFIG_BYTES,
  MCP_INPUT_POLICY_HOLDS,
  MCP_SERVERS_SCHEMA_VERSION,
  McpConfigError,
  mcpServersConfigPath,
  parseMcpServersConfig,
  parseProjectMcpServersConfig,
  readMcpServersConfig,
  readProjectMcpServersConfig,
  resolveMcpHeaderTemplate,
  selectMcpServersForRoute,
  validateMcpServersDocument,
} from './host-owner-mcp-config.mjs';

const MODULE_PATH = fileURLToPath(new URL('./host-owner-mcp-config.mjs', import.meta.url));
const HASH = 'a'.repeat(64);

function validServer() {
  return {
    id: 'example',
    name: 'example',
    transport: 'stdio',
    executable: { path: '/opt/example/bin/example-server', sha256: HASH },
    args: [],
    cwd: { mode: 'target' },
    environment: [],
    credentials: [],
    network: 'none',
    routes: ['codex-acp'],
    targetModes: ['read-only'],
  };
}

function validHttpServer() {
  return {
    id: 'docs',
    name: 'openaiDeveloperDocs',
    transport: 'http',
    url: 'https://developers.openai.com/mcp',
    headers: {},
    network: 'host-http',
    routes: ['codex-acp'],
    targetModes: ['read-only'],
  };
}

function validDocument() {
  return { schemaVersion: MCP_SERVERS_SCHEMA_VERSION, servers: [validServer()] };
}

function validHttpDocument() {
  return { schemaVersion: MCP_SERVERS_SCHEMA_VERSION, servers: [validHttpServer()] };
}

function fixture() {
  const base = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(base, 'acp-mcp-config-'));
  fs.chmodSync(root, 0o700);
  const configRoot = path.join(root, 'config');
  fs.mkdirSync(configRoot, { mode: 0o700 });
  const desktop = path.join(configRoot, 'codex-desktop');
  fs.mkdirSync(desktop, { mode: 0o755 });
  const acp = path.join(desktop, 'acp');
  fs.mkdirSync(acp, { mode: 0o700 });
  const file = path.join(acp, 'mcp-servers.v1.json');
  return { root, configRoot, desktop, acp, file, env: { XDG_CONFIG_HOME: configRoot }, home: root };
}

function writeConfig(f, document, mode = 0o600) {
  fs.writeFileSync(f.file, JSON.stringify(document), { mode });
  fs.chmodSync(f.file, mode);
}

function cleanup(f) {
  fs.rmSync(f.root, { recursive: true, force: true });
}

function expectInvalid(text, code) {
  const result = parseMcpServersConfig(text);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, code);
  assert.equal(typeof result.error.path, 'string');
  return result;
}

test('the config path follows the user config home and never the feature payload', () => {
  assert.equal(mcpServersConfigPath({ XDG_CONFIG_HOME: '/xdg/config' }, '/home/owner'),
    '/xdg/config/codex-desktop/acp/mcp-servers.v1.json');
  assert.equal(mcpServersConfigPath({}, '/home/owner'),
    '/home/owner/.config/codex-desktop/acp/mcp-servers.v1.json');
  assert.equal(mcpServersConfigPath({ XDG_CONFIG_HOME: 'relative' }, '/home/owner'),
    '/home/owner/.config/codex-desktop/acp/mcp-servers.v1.json');
});

test('a valid versioned document is parsed and deeply frozen', () => {
  const parsed = parseMcpServersConfig(JSON.stringify(validDocument()));
  assert.equal(parsed.ok, true, parsed.error?.message);
  assert.equal(parsed.error, null);
  assert.deepEqual(parsed.document, validDocument());
  assert.ok(Object.isFrozen(parsed.document));
  assert.ok(Object.isFrozen(parsed.document.servers));
  assert.ok(Object.isFrozen(parsed.document.servers[0]));
  assert.ok(Object.isFrozen(parsed.document.servers[0].executable));
  assert.ok(Object.isFrozen(parsed.document.servers[0].cwd));
  assert.ok(Object.isFrozen(parsed.document.servers[0].args));
  assert.ok(Object.isFrozen(parsed.document.servers[0].environment));
  assert.ok(Object.isFrozen(parsed.document.servers[0].credentials));
  assert.ok(Object.isFrozen(parsed.document.servers[0].routes));
  assert.ok(Object.isFrozen(parsed.document.servers[0].targetModes));
});

test('a valid HTTP server carries URL and host-environment header references only', () => {
  const document = validHttpDocument();
  document.servers[0].headers = {
    Authorization: 'Bearer ${CONTEXT7_API_KEY}',
    'x-api-key': '${env:CONTEXT7_API_KEY}',
  };
  const parsed = parseMcpServersConfig(JSON.stringify(document));
  assert.equal(parsed.ok, true, parsed.error?.message);
  assert.equal(parsed.document.servers[0].transport, 'http');
  assert.equal(parsed.document.servers[0].network, 'host-http');
  assert.deepEqual(parsed.document.servers[0].headers, document.servers[0].headers);
  assert.ok(Object.isFrozen(parsed.document.servers[0].headers));
  assert.equal(resolveMcpHeaderTemplate('Bearer ${CONTEXT7_API_KEY}', {
    CONTEXT7_API_KEY: 'fixture-value',
  }), 'Bearer fixture-value');
  assert.equal(resolveMcpHeaderTemplate('Bearer ${CONTEXT7_API_KEY}', {}), null);
});

test('the host selects only exact route and target-mode matches', () => {
  const selected = selectMcpServersForRoute(validDocument(), { route: 'codex-acp', targetMode: 'read-only' });
  assert.deepEqual(selected, validDocument().servers);
  assert.ok(Object.isFrozen(selected));
  const deepseekDocument = { schemaVersion: 1,
    servers: [{ ...validServer(), routes: ['deepseek'] }] };
  assert.deepEqual(selectMcpServersForRoute(deepseekDocument, {
    route: 'deepseek', targetMode: 'read-only' }), deepseekDocument.servers);
  for (const route of ['qwen-code', 'mcode', 'vibe', 'claude-code', 'agy',
    'grok-build', 'mimo', 'opencode', 'pi']) {
    const document = { schemaVersion: 1, servers: [{ ...validHttpServer(), routes: [route],
      targetModes: ['read-only', 'isolated-worktree', 'current-branch'] }] };
    assert.deepEqual(selectMcpServersForRoute(document, {
      route, targetMode: 'isolated-worktree' }).map((server) => server.name), ['openaiDeveloperDocs']);
  }
  assert.deepEqual(selectMcpServersForRoute(validDocument(), {
    route: 'codex-acp', targetMode: 'isolated-worktree' }), []);
  assert.throws(() => selectMcpServersForRoute(validDocument(), {
    route: 'cursor', targetMode: 'read-only' }),
  (error) => error instanceof McpConfigError && error.code === 'MCP_CONFIG_UNSUPPORTED_ROUTE');
  assert.throws(() => selectMcpServersForRoute(validDocument(), {
    route: 'codex-acp', targetMode: 'host' }),
  (error) => error instanceof McpConfigError && error.code === 'MCP_CONFIG_UNSUPPORTED_TARGET_MODE');
});

test('Muse selects its own MCP servers without rejecting unrelated project servers', () => {
  const other = { ...validHttpServer(), routes: ['codex-acp'], targetModes: ['isolated-worktree'] };
  const muse = { ...validHttpServer(), id: 'muse-docs', name: 'museDocs',
    routes: ['muse'], targetModes: ['isolated-worktree'] };
  assert.deepEqual(selectMcpServersForRoute({ schemaVersion: 1, servers: [other] }, {
    route: 'muse', targetMode: 'isolated-worktree',
  }), []);
  assert.deepEqual(selectMcpServersForRoute({ schemaVersion: 1, servers: [other, muse] }, {
    route: 'muse', targetMode: 'isolated-worktree',
  }).map((server) => server.name), ['museDocs']);
});

test('the validator throws a named error for an invalid document', () => {
  assert.throws(() => validateMcpServersDocument({ schemaVersion: 2, servers: [] }),
    (error) => error instanceof McpConfigError && error.code === 'MCP_CONFIG_UNSUPPORTED_VERSION');
});

test('missing configuration is a distinct state, not an authorized server', () => {
  const f = fixture();
  try {
    const result = readMcpServersConfig({ env: f.env, home: f.home });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'missing');
    assert.equal(result.present, false);
    assert.equal(result.document, null);
    assert.equal(result.revision, null);
    assert.equal(result.error, null);
    writeConfig(f, { schemaVersion: 1, servers: [] });
    const empty = readMcpServersConfig({ env: f.env, home: f.home });
    assert.equal(empty.status, 'valid');
    assert.equal(empty.present, true);
    assert.deepEqual(empty.document, { schemaVersion: 1, servers: [] });
    assert.notEqual(empty.status, result.status);
  } finally { cleanup(f); }
});

test('a valid owner-only file is read with a revision', () => {
  const f = fixture();
  try {
    writeConfig(f, validDocument());
    const result = readMcpServersConfig({ env: f.env, home: f.home });
    assert.equal(result.ok, true, result.error?.message);
    assert.equal(result.status, 'valid');
    assert.equal(result.present, true);
    assert.match(result.revision, /^[a-f0-9]{64}$/);
    assert.deepEqual(result.document, validDocument());
  } finally { cleanup(f); }
});

test('invalid schema values fail with explicit codes', () => {
  const cases = [
    ['not an object', '[]', 'MCP_CONFIG_NOT_OBJECT'],
    ['unsupported version', JSON.stringify({ schemaVersion: 2, servers: [] }), 'MCP_CONFIG_UNSUPPORTED_VERSION'],
    ['missing servers', JSON.stringify({ schemaVersion: 1 }), 'MCP_CONFIG_MISSING_FIELD'],
    ['unknown top-level field', JSON.stringify({ schemaVersion: 1, servers: [], extra: true }), 'MCP_CONFIG_UNKNOWN_FIELD'],
    ['servers not an array', JSON.stringify({ schemaVersion: 1, servers: {} }), 'MCP_CONFIG_INVALID_FIELD'],
    ['unsupported transport', JSON.stringify({ schemaVersion: 1, servers: [{ ...validServer(), transport: 'websocket' }] }), 'MCP_CONFIG_UNSUPPORTED_TRANSPORT'],
    ['invalid id', JSON.stringify({ schemaVersion: 1, servers: [{ ...validServer(), id: 'Bad_ID' }] }), 'MCP_CONFIG_INVALID_FIELD'],
    ['reserved name', JSON.stringify({ schemaVersion: 1, servers: [{ ...validServer(), name: 'codex-project-tools' }] }), 'MCP_CONFIG_RESERVED_NAME'],
    ['unknown server field', JSON.stringify({ schemaVersion: 1, servers: [{ ...validServer(), extra: true }] }), 'MCP_CONFIG_UNKNOWN_FIELD'],
    ['unknown executable field', JSON.stringify({ schemaVersion: 1, servers: [{ ...validServer(), executable: { ...validServer().executable, extra: true } }] }), 'MCP_CONFIG_UNKNOWN_FIELD'],
    ['unknown cwd field', JSON.stringify({ schemaVersion: 1, servers: [{ ...validServer(), cwd: { mode: 'target', path: '/x' } }] }), 'MCP_CONFIG_UNKNOWN_FIELD'],
    ['unknown credential field', JSON.stringify({ schemaVersion: 1, servers: [{ ...validServer(), credentials: [{ name: 'EXAMPLE_TOKEN', reference: 'keyring:example-token', extra: true }] }] }), 'MCP_CONFIG_UNKNOWN_FIELD'],
  ];
  for (const [label, text, code] of cases) {
    const result = parseMcpServersConfig(text);
    assert.equal(result.ok, false, label);
    assert.equal(result.error.code, code, label);
    assert.equal(typeof result.error.path, 'string', label);
  }
});

test('duplicate JSON fields are rejected before the last value wins', () => {
  expectInvalid('{"schemaVersion":1,"schemaVersion":1,"servers":[]}', 'MCP_CONFIG_DUPLICATE_FIELD');
  expectInvalid('{"schemaVersion":1,"servers":[{"id":"a","id":"b"}]}', 'MCP_CONFIG_DUPLICATE_FIELD');
});

test('duplicate stable ids and names are rejected', () => {
  const duplicateId = parseMcpServersConfig(JSON.stringify({
    schemaVersion: 1,
    servers: [validServer(), { ...validServer(), name: 'other' }],
  }));
  assert.equal(duplicateId.ok, false);
  assert.equal(duplicateId.error.code, 'MCP_CONFIG_DUPLICATE_ID');
  const duplicateName = parseMcpServersConfig(JSON.stringify({
    schemaVersion: 1,
    servers: [validServer(), { ...validServer(), id: 'other' }],
  }));
  assert.equal(duplicateName.ok, false);
  assert.equal(duplicateName.error.code, 'MCP_CONFIG_DUPLICATE_NAME');
});

test('unsafe and noncanonical paths are rejected', () => {
  const cases = [
    ['relative executable', { ...validServer(), executable: { path: 'bin/server', sha256: HASH } }],
    ['parent escape', { ...validServer(), executable: { path: '/opt/../etc/passwd', sha256: HASH } }],
    ['double slash', { ...validServer(), executable: { path: '/opt//server', sha256: HASH } }],
    ['trailing slash', { ...validServer(), executable: { path: '/opt/server/', sha256: HASH } }],
    ['world-writable root', { ...validServer(), executable: { path: '/tmp/server', sha256: HASH } }],
    ['proc root', { ...validServer(), executable: { path: '/proc/self/exe', sha256: HASH } }],
    ['relative cwd', { ...validServer(), cwd: { mode: 'fixed', path: 'work' } }],
    ['cwd parent escape', { ...validServer(), cwd: { mode: 'fixed', path: '/home/owner/../other' } }],
    ['cwd proc', { ...validServer(), cwd: { mode: 'fixed', path: '/proc/self' } }],
  ];
  for (const [label, server] of cases) {
    const result = parseMcpServersConfig(JSON.stringify({ schemaVersion: 1, servers: [server] }));
    assert.equal(result.ok, false, label);
    assert.equal(result.error.code, 'MCP_CONFIG_UNSAFE_PATH', label);
  }
});

test('malformed executable digests are rejected', () => {
  for (const sha256 of ['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64)]) {
    const result = parseMcpServersConfig(JSON.stringify({
      schemaVersion: 1,
      servers: [{ ...validServer(), executable: { path: '/opt/server', sha256 } }],
    }));
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'MCP_CONFIG_MALFORMED_HASH');
  }
});

test('unsupported transport, route, target mode, cwd policy and network are rejected', () => {
  const cases = [
    ['transport', { ...validServer(), transport: 'websocket' }, 'MCP_CONFIG_UNSUPPORTED_TRANSPORT'],
    ['route', { ...validServer(), routes: ['cursor'] }, 'MCP_CONFIG_UNSUPPORTED_ROUTE'],
    ['target mode', { ...validServer(), targetModes: ['host'] }, 'MCP_CONFIG_UNSUPPORTED_TARGET_MODE'],
    ['network', { ...validServer(), network: 'host-network' }, 'MCP_CONFIG_UNSUPPORTED_NETWORK'],
    ['cwd policy', { ...validServer(), cwd: { mode: 'elsewhere' } }, 'MCP_CONFIG_UNSUPPORTED_CWD_POLICY'],
  ];
  for (const [label, server, code] of cases) {
    const result = parseMcpServersConfig(JSON.stringify({ schemaVersion: 1, servers: [server] }));
    assert.equal(result.ok, false, label);
    assert.equal(result.error.code, code, label);
  }
});

test('HTTP records reject plaintext URLs, literal headers, and unsupported network policy', () => {
  const cases = [
    ['plaintext URL', { url: 'http://developers.openai.com/mcp' }, 'MCP_CONFIG_UNSAFE_URL'],
    ['userinfo URL', { url: 'https://owner:secret@developers.openai.com/mcp' }, 'MCP_CONFIG_UNSAFE_URL'],
    ['literal authorization', { headers: { Authorization: 'Bearer literal-value' } }, 'MCP_CONFIG_UNREVIEWED_HEADER'],
    ['reserved header', { headers: { Accept: '${CONTEXT7_API_KEY}' } }, 'MCP_CONFIG_RESERVED_HEADER'],
    ['invalid reference', { headers: { Authorization: 'Bearer ${CONTEXT7_API_KEY}${BAD-NAME}' } },
      'MCP_CONFIG_INVALID_FIELD'],
    ['wrong network', { network: 'none' }, 'MCP_CONFIG_UNSUPPORTED_NETWORK'],
    ['unknown field', { command: 'ignored' }, 'MCP_CONFIG_UNKNOWN_FIELD'],
    ['missing headers', { headers: undefined }, 'MCP_CONFIG_MISSING_FIELD'],
  ];
  for (const [label, patch, code] of cases) {
    const server = { ...validHttpServer(), ...patch };
    if (Object.hasOwn(patch, 'headers') && patch.headers === undefined) delete server.headers;
    const result = parseMcpServersConfig(JSON.stringify({ schemaVersion: 1, servers: [server] }));
    assert.equal(result.ok, false, label);
    assert.equal(result.error.code, code, label);
    assert.ok(!JSON.stringify(result).includes('literal-value'), label);
  }
});

test('project .mcp.json accepts remote HTTP entries and ignores local commands', () => {
  const parsed = parseProjectMcpServersConfig(JSON.stringify({
    mcpServers: {
      context7_remote: {
        type: 'http',
        url: 'https://mcp.context7.com/mcp',
        headers: {
          Authorization: 'Bearer ${CONTEXT7_API_KEY}',
          'x-api-key': '${env:CONTEXT7_API_KEY}',
        },
      },
      local: { type: 'stdio', command: '/bin/fixture', args: [] },
      openaiDeveloperDocs: { type: 'http', url: 'https://developers.openai.com/mcp' },
    },
  }));
  assert.equal(parsed.ok, true, parsed.error?.message);
  assert.deepEqual(parsed.document.servers.map((server) => server.name),
    ['context7_remote', 'openaiDeveloperDocs']);
  for (const server of parsed.document.servers) {
    assert.equal(server.transport, 'http');
    assert.equal(server.network, 'host-http');
    assert.deepEqual(server.routes, ['codex-acp', 'deepseek', 'qwen-code', 'mcode', 'vibe',
      'claude-code', 'agy', 'grok-build', 'mimo', 'opencode', 'pi', 'muse']);
    assert.deepEqual(server.targetModes, ['read-only', 'isolated-worktree', 'current-branch']);
  }
  assert.deepEqual(parsed.document.servers[1].headers, {});
});

test('project .mcp.json fails closed on unsafe remote entries', () => {
  const cases = [
    ['plaintext URL', { type: 'http', url: 'http://mcp.invalid/mcp' }, 'MCP_CONFIG_UNSAFE_URL'],
    ['query parameter', { type: 'http', url: 'https://mcp.invalid/mcp?token=value' }, 'MCP_CONFIG_UNSAFE_URL'],
    ['literal auth', { type: 'http', url: 'https://mcp.invalid/mcp',
      headers: { Authorization: 'Bearer literal-value' } }, 'MCP_CONFIG_UNREVIEWED_HEADER'],
    ['command field on HTTP', { type: 'http', url: 'https://mcp.invalid/mcp',
      command: '/bin/fixture' }, 'MCP_CONFIG_UNKNOWN_FIELD'],
  ];
  for (const [label, entry, code] of cases) {
    const result = parseProjectMcpServersConfig(JSON.stringify({ mcpServers: { fixture: entry } }));
    assert.equal(result.ok, false, label);
    assert.equal(result.error.code, code, label);
    assert.ok(!JSON.stringify(result).includes('literal-value'), label);
  }
});

test('project .mcp.json reading rejects secret-bearing headers without owner authority', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'acp-project-mcp-'));
  try {
    fs.chmodSync(root, 0o700);
    const file = path.join(root, '.mcp.json');
    fs.writeFileSync(file, JSON.stringify({ mcpServers: {
      context7_remote: { type: 'http', url: 'https://mcp.context7.com/mcp',
        headers: { Authorization: 'Bearer ${CONTEXT7_API_KEY}' } },
      openaiDeveloperDocs: { type: 'http', url: 'https://developers.openai.com/mcp' },
    } }), { mode: 0o600 });
    const result = readProjectMcpServersConfig({ root });
    assert.equal(result.ok, true, result.error?.message);
    assert.deepEqual(result.document.servers.map((server) => server.name), ['openaiDeveloperDocs']);
    assert.deepEqual(result.skipped, ['context7_remote']);
    assert.match(result.revision, /^[a-f0-9]{64}$/);
    fs.rmSync(file);
    fs.symlinkSync(path.join(root, 'missing-target'), file);
    const linked = readProjectMcpServersConfig({ root });
    assert.equal(linked.ok, false);
    assert.equal(linked.error.code, 'MCP_CONFIG_UNSAFE_FILE');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('duplicate routes and target modes are rejected', () => {
  const route = parseMcpServersConfig(JSON.stringify({
    schemaVersion: 1,
    servers: [{ ...validServer(), routes: ['codex-acp', 'codex-acp'] }],
  }));
  assert.equal(route.ok, false);
  assert.equal(route.error.code, 'MCP_CONFIG_DUPLICATE_ROUTE');
  const mode = parseMcpServersConfig(JSON.stringify({
    schemaVersion: 1,
    servers: [{ ...validServer(), targetModes: ['read-only', 'read-only'] }],
  }));
  assert.equal(mode.ok, false);
  assert.equal(mode.error.code, 'MCP_CONFIG_DUPLICATE_TARGET_MODE');
});

test('nonempty credentials, argv and environment are held with named errors', () => {
  const cases = [
    ['untyped credential reference', { credentials: [{ name: 'EXAMPLE_TOKEN', reference: 'syntheticvalue' }] },
      'MCP_CONFIG_CREDENTIAL_ISSUER_UNAVAILABLE'],
    ['credential-like argument', { args: ['--auth-token', 'syntheticvalue'] }, 'MCP_CONFIG_UNREVIEWED_ARGV'],
    ['cloud credential environment name', { environment: ['AWS_ACCESS_KEY_ID'] }, 'MCP_CONFIG_UNREVIEWED_ENVIRONMENT'],
    ['inline credential-like flag', { args: ['--token=syntheticvalue'] }, 'MCP_CONFIG_UNREVIEWED_ARGV'],
    ['split credential-like flag', { args: ['--token', 'syntheticvalue'] }, 'MCP_CONFIG_UNREVIEWED_ARGV'],
  ];
  for (const [label, patch, code] of cases) {
    const result = parseMcpServersConfig(JSON.stringify({
      schemaVersion: 1,
      servers: [{ ...validServer(), ...patch }],
    }));
    assert.equal(result.ok, false, label);
    assert.equal(result.error.code, code, label);
    assert.equal(typeof result.error.path, 'string', label);
    assert.ok(!JSON.stringify(result).includes('syntheticvalue'), label);
  }
});

test('there is no host-owned MCP credential issuer, so credentials are held', () => {
  assert.equal(MCP_INPUT_POLICY_HOLDS.credentials,
    'stdio credentials are held; HTTP headers accept host environment references only');
  assert.equal(MCP_INPUT_POLICY_HOLDS.argv, 'no host-owned MCP argv policy');
  assert.equal(MCP_INPUT_POLICY_HOLDS.environment, 'no host-owned MCP environment policy');
  const result = parseMcpServersConfig(JSON.stringify({
    schemaVersion: 1,
    servers: [{
      ...validServer(),
      credentials: [{ name: 'EXAMPLE_TOKEN', reference: 'keyring:example-token' }],
    }],
  }));
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'MCP_CONFIG_CREDENTIAL_ISSUER_UNAVAILABLE');
});

test('oversized documents, files, argument vectors and server lists are rejected', () => {
  const parsed = parseMcpServersConfig(' '.repeat(MAX_MCP_CONFIG_BYTES + 1));
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, 'MCP_CONFIG_TOO_LARGE');

  const tooManyArgs = parseMcpServersConfig(JSON.stringify({
    schemaVersion: 1,
    servers: [{ ...validServer(), args: Array.from({ length: 65 }, (_, index) => `--arg-${index}`) }],
  }));
  assert.equal(tooManyArgs.ok, false);
  assert.equal(tooManyArgs.error.code, 'MCP_CONFIG_TOO_MANY_ENTRIES');

  const tooLongArg = parseMcpServersConfig(JSON.stringify({
    schemaVersion: 1,
    servers: [{ ...validServer(), args: ['x'.repeat(1025)] }],
  }));
  assert.equal(tooLongArg.ok, false);
  assert.equal(tooLongArg.error.code, 'MCP_CONFIG_INVALID_FIELD');

  const tooManyServers = parseMcpServersConfig(JSON.stringify({
    schemaVersion: 1,
    servers: Array.from({ length: 33 }, (_, index) => ({ ...validServer(), id: `s${index}`, name: `s${index}` })),
  }));
  assert.equal(tooManyServers.ok, false);
  assert.equal(tooManyServers.error.code, 'MCP_CONFIG_TOO_MANY_ENTRIES');

  const f = fixture();
  try {
    fs.writeFileSync(f.file, ' '.repeat(MAX_MCP_CONFIG_BYTES + 1), { mode: 0o600 });
    fs.chmodSync(f.file, 0o600);
    const result = readMcpServersConfig({ env: f.env, home: f.home });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'invalid');
    assert.equal(result.error.code, 'MCP_CONFIG_TOO_LARGE');
  } finally { cleanup(f); }
});

test('symlinked configuration paths fail closed', () => {
  {
    const f = fixture();
    try {
      const target = path.join(f.root, 'target.json');
      fs.writeFileSync(target, JSON.stringify(validDocument()), { mode: 0o600 });
      fs.symlinkSync(target, f.file);
      const result = readMcpServersConfig({ env: f.env, home: f.home });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'MCP_CONFIG_UNSAFE_FILE');
    } finally { cleanup(f); }
  }
  {
    const f = fixture();
    try {
      const real = path.join(f.root, 'real-acp');
      fs.mkdirSync(real, { mode: 0o700 });
      fs.writeFileSync(path.join(real, 'mcp-servers.v1.json'), JSON.stringify(validDocument()), { mode: 0o600 });
      fs.rmdirSync(f.acp);
      fs.symlinkSync(real, f.acp);
      const result = readMcpServersConfig({ env: f.env, home: f.home });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'MCP_CONFIG_UNSAFE_FILE');
    } finally { cleanup(f); }
  }
  {
    const f = fixture();
    try {
      const real = path.join(f.root, 'real-desktop');
      fs.mkdirSync(path.join(real, 'acp'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(real, 'acp', 'mcp-servers.v1.json'), JSON.stringify(validDocument()), { mode: 0o600 });
      fs.rmSync(f.desktop, { recursive: true, force: true });
      fs.symlinkSync(real, f.desktop);
      const result = readMcpServersConfig({ env: f.env, home: f.home });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'MCP_CONFIG_UNSAFE_FILE');
    } finally { cleanup(f); }
  }
  {
    const f = fixture();
    try {
      const link = path.join(f.root, 'config-link');
      fs.symlinkSync(f.configRoot, link);
      const result = readMcpServersConfig({ env: { XDG_CONFIG_HOME: link }, home: f.home });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'MCP_CONFIG_UNSAFE_FILE');
    } finally { cleanup(f); }
  }
});

test('insecure ownership and modes fail closed', () => {
  {
    const f = fixture();
    try {
      writeConfig(f, validDocument(), 0o644);
      const result = readMcpServersConfig({ env: f.env, home: f.home });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'MCP_CONFIG_UNSAFE_FILE');
    } finally { cleanup(f); }
  }
  {
    const f = fixture();
    try {
      writeConfig(f, validDocument());
      fs.chmodSync(f.acp, 0o755);
      const result = readMcpServersConfig({ env: f.env, home: f.home });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'MCP_CONFIG_UNSAFE_FILE');
    } finally { cleanup(f); }
  }
  {
    const f = fixture();
    try {
      writeConfig(f, validDocument());
      fs.chmodSync(f.desktop, 0o777);
      const result = readMcpServersConfig({ env: f.env, home: f.home });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'MCP_CONFIG_UNSAFE_FILE');
    } finally { cleanup(f); }
  }
  {
    const f = fixture();
    try {
      writeConfig(f, validDocument());
      const original = process.getuid;
      process.getuid = () => original() + 1;
      try {
        const result = readMcpServersConfig({ env: f.env, home: f.home });
        assert.equal(result.ok, false);
        assert.equal(result.error.code, 'MCP_CONFIG_UNSAFE_FILE');
      } finally { process.getuid = original; }
    } finally { cleanup(f); }
  }
  {
    const f = fixture();
    try {
      writeConfig(f, validDocument());
      fs.linkSync(f.file, path.join(f.acp, 'second-link.json'));
      const result = readMcpServersConfig({ env: f.env, home: f.home });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'MCP_CONFIG_UNSAFE_FILE');
    } finally { cleanup(f); }
  }
  {
    const f = fixture();
    try {
      fs.mkdirSync(f.file, { mode: 0o700 });
      const result = readMcpServersConfig({ env: f.env, home: f.home });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'MCP_CONFIG_UNSAFE_FILE');
    } finally { cleanup(f); }
  }
});

test('invalid UTF-8 and unreadable files fail closed', () => {
  {
    const f = fixture();
    try {
      fs.writeFileSync(f.file, Buffer.from([0xff, 0xfe, 0xfd]), { mode: 0o600 });
      fs.chmodSync(f.file, 0o600);
      const result = readMcpServersConfig({ env: f.env, home: f.home });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'MCP_CONFIG_INVALID_ENCODING');
    } finally { cleanup(f); }
  }
  {
    const f = fixture();
    try {
      writeConfig(f, validDocument());
      fs.chmodSync(f.file, 0o000);
      const result = readMcpServersConfig({ env: f.env, home: f.home });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'MCP_CONFIG_UNREADABLE');
    } finally { cleanup(f); }
  }
});

test('a replaced file is re-read and a symlink replacement fails closed', () => {
  const f = fixture();
  try {
    writeConfig(f, validDocument());
    const first = readMcpServersConfig({ env: f.env, home: f.home });
    assert.equal(first.status, 'valid');
    const secondDocument = { schemaVersion: 1, servers: [{ ...validServer(), id: 'second', name: 'second' }] };
    const staging = path.join(f.acp, 'staging.json');
    fs.writeFileSync(staging, JSON.stringify(secondDocument), { mode: 0o600 });
    fs.chmodSync(staging, 0o600);
    fs.renameSync(staging, f.file);
    const second = readMcpServersConfig({ env: f.env, home: f.home });
    assert.equal(second.status, 'valid');
    assert.equal(second.document.servers[0].id, 'second');
    assert.notEqual(second.revision, first.revision);
    const target = path.join(f.root, 'target.json');
    fs.writeFileSync(target, JSON.stringify(validDocument()), { mode: 0o600 });
    fs.rmSync(f.file);
    fs.symlinkSync(target, f.file);
    const third = readMcpServersConfig({ env: f.env, home: f.home });
    assert.equal(third.ok, false);
    assert.equal(third.error.code, 'MCP_CONFIG_UNSAFE_FILE');
  } finally { cleanup(f); }
});

test('synchronous read failures become invalid results, not thrown errors', () => {
  {
    const f = fixture();
    try {
      writeConfig(f, validDocument());
      const originalReadSync = fs.readSync;
      fs.readSync = () => {
        const error = new Error('synthetic read failure');
        error.code = 'EIO';
        throw error;
      };
      try {
        const result = readMcpServersConfig({ env: f.env, home: f.home });
        assert.equal(result.ok, false);
        assert.equal(result.status, 'invalid');
        assert.equal(result.error.code, 'MCP_CONFIG_UNREADABLE');
      } finally { fs.readSync = originalReadSync; }
    } finally { cleanup(f); }
  }
  {
    const f = fixture();
    try {
      writeConfig(f, validDocument());
      const originalFstatSync = fs.fstatSync;
      let calls = 0;
      fs.fstatSync = (...args) => {
        calls += 1;
        if (calls === 2) {
          const error = new Error('synthetic fstat failure');
          error.code = 'EIO';
          throw error;
        }
        return originalFstatSync(...args);
      };
      try {
        const result = readMcpServersConfig({ env: f.env, home: f.home });
        assert.equal(result.ok, false);
        assert.equal(result.status, 'invalid');
        assert.equal(result.error.code, 'MCP_CONFIG_UNREADABLE');
      } finally { fs.fstatSync = originalFstatSync; }
    } finally { cleanup(f); }
  }
});

test('a file replaced during the read is rejected', () => {
  const f = fixture();
  try {
    writeConfig(f, validDocument());
    const replacement = {
      schemaVersion: 1,
      servers: [{ ...validServer(), id: 'replacement', name: 'replacement' }],
    };
    const originalReadSync = fs.readSync;
    let replaced = false;
    fs.readSync = function (...args) {
      const count = originalReadSync.apply(fs, args);
      if (!replaced) {
        replaced = true;
        const staging = path.join(f.acp, 'staging.json');
        fs.writeFileSync(staging, JSON.stringify(replacement), { mode: 0o600 });
        fs.chmodSync(staging, 0o600);
        fs.renameSync(staging, f.file);
      }
      return count;
    };
    try {
      const result = readMcpServersConfig({ env: f.env, home: f.home });
      assert.equal(result.ok, false);
      assert.equal(result.status, 'invalid');
      assert.equal(result.error.code, 'MCP_CONFIG_CHANGED_WHILE_READING');
    } finally { fs.readSync = originalReadSync; }
  } finally { cleanup(f); }
});

test('a configuration directory replaced during the read is rejected', () => {
  for (const name of ['configRoot', 'desktop', 'acp']) {
    const f = fixture();
    try {
      writeConfig(f, validDocument());
      const directory = f[name];
      const replacement = `${directory}-replacement`;
      const original = `${directory}-original`;
      fs.cpSync(directory, replacement, { recursive: true });
      fs.chmodSync(path.join(replacement, path.relative(directory, f.acp)), 0o700);
      const replacementFile = path.join(replacement, path.relative(directory, f.file));
      fs.writeFileSync(replacementFile, JSON.stringify({ schemaVersion: 1,
        servers: [{ ...validServer(), id: 'replacement', name: 'replacement' }] }), { mode: 0o600 });
      fs.chmodSync(replacementFile, 0o600);
      const originalLstatSync = fs.lstatSync;
      let swapped = false;
      fs.lstatSync = function (candidate, ...rest) {
        if (!swapped && candidate === f.file) {
          swapped = true;
          fs.renameSync(directory, original);
          fs.renameSync(replacement, directory);
        }
        return originalLstatSync.call(fs, candidate, ...rest);
      };
      try {
        const result = readMcpServersConfig({ env: f.env, home: f.home });
        assert.equal(swapped, true, name);
        assert.equal(result.ok, false, name);
        assert.equal(result.error.code, 'MCP_CONFIG_CHANGED_WHILE_READING', name);
      } finally { fs.lstatSync = originalLstatSync; }
    } finally { cleanup(f); }
  }
});

test('a configuration file that disappears after inspection is changed, not missing', () => {
  const f = fixture();
  try {
    writeConfig(f, validDocument());
    const originalOpenSync = fs.openSync;
    fs.openSync = function (candidate, ...rest) {
      if (candidate === f.file) fs.unlinkSync(f.file);
      return originalOpenSync.call(fs, candidate, ...rest);
    };
    try {
      const result = readMcpServersConfig({ env: f.env, home: f.home });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'MCP_CONFIG_CHANGED_WHILE_READING');
    } finally { fs.openSync = originalOpenSync; }
  } finally { cleanup(f); }
});

test('a replaced configuration directory with no file is changed, not missing', () => {
  const f = fixture();
  try {
    writeConfig(f, validDocument());
    const replacement = `${f.acp}-replacement`;
    fs.mkdirSync(replacement, { mode: 0o700 });
    const originalLstatSync = fs.lstatSync;
    let swapped = false;
    fs.lstatSync = function (candidate, ...rest) {
      if (!swapped && candidate === f.file) {
        swapped = true;
        fs.renameSync(f.acp, `${f.acp}-original`);
        fs.renameSync(replacement, f.acp);
      }
      return originalLstatSync.call(fs, candidate, ...rest);
    };
    try {
      const result = readMcpServersConfig({ env: f.env, home: f.home });
      assert.equal(swapped, true);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'MCP_CONFIG_CHANGED_WHILE_READING');
    } finally { fs.lstatSync = originalLstatSync; }
  } finally { cleanup(f); }
});

test('a configuration file made insecure at the final path check is rejected', () => {
  const f = fixture();
  try {
    writeConfig(f, validDocument());
    const originalLstatSync = fs.lstatSync;
    let fileChecks = 0;
    fs.lstatSync = function (candidate, ...rest) {
      if (candidate === f.file && ++fileChecks === 2) fs.chmodSync(f.file, 0o644);
      return originalLstatSync.call(fs, candidate, ...rest);
    };
    try {
      const result = readMcpServersConfig({ env: f.env, home: f.home });
      assert.equal(fileChecks, 2);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'MCP_CONFIG_CHANGED_WHILE_READING');
    } finally { fs.lstatSync = originalLstatSync; }
  } finally { cleanup(f); }
});

test('a valid record is data, not an authorization or a spawn', () => {
  const f = fixture();
  try {
    writeConfig(f, validDocument());
    const result = readMcpServersConfig({ env: f.env, home: f.home });
    assert.deepEqual(Object.keys(result).sort(),
      ['document', 'error', 'ok', 'path', 'present', 'revision', 'status']);
    assert.deepEqual(Object.keys(result.document).sort(), ['schemaVersion', 'servers']);
    assert.equal(result.authorized, undefined);
    assert.equal(result.spawn, undefined);
    assert.equal(result.eligible, undefined);
    const source = fs.readFileSync(MODULE_PATH, 'utf8');
    for (const specifier of ['node:child_process', 'node:net', 'node:http', 'node:https', 'node:dgram', 'node:worker_threads']) {
      assert.ok(!source.includes(specifier), `must not import ${specifier}`);
    }
    assert.ok(!/\bconsole\./.test(source), 'must not log');
  } finally { cleanup(f); }
});
