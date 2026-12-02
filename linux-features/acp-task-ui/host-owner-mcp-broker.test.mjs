// Provider-free end-to-end checks for the host broker. Each fixture is a real
// Bubblewrap process speaking newline-delimited MCP over a private Unix socket.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { createHash } from 'node:crypto';
import {
  createOwnerMcpBroker,
  ownerMcpSocketLayout,
  ownerMcpSocketPathBytes,
  prepareOwnerMcpFromConfig,
  OWNER_MCP_CLIENT_IN_NS,
  OWNER_MCP_SOCKET_ENV,
  OWNER_MCP_SOCKET_NAMESPACE,
  OWNER_MCP_SOCKET_PATH_BUDGET_BYTES,
  OWNER_MCP_SOCKET_PATH_LIMIT_BYTES,
  OWNER_MCP_SOCKET_PATH_MARGIN_BYTES,
  OWNER_MCP_SUN_PATH_BYTES,
  OWNER_MCP_TOKEN_ENV,
} from './host-owner-mcp-broker.mjs';

const scratchDirs = new Set();
after(async () => {
  for (const dir of scratchDirs) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  scratchDirs.clear();
});

// An absolute, normalized ASCII path with an exact UTF-8 byte length.
function pathOfBytes(bytes, fill = 'x') {
  const value = '/' + fill.repeat(bytes - 1);
  assert.equal(Buffer.byteLength(value), bytes);
  return value;
}

// A root whose longest production socket path is exactly `bytes` UTF-8 bytes.
function rootForSocketBytes(bytes, serverCount = 1) {
  return pathOfBytes(bytes - ownerMcpSocketPathBytes('/', serverCount));
}

// A short private directory that fits the socket budget when used as
// XDG_RUNTIME_DIR or HOME in the fallback tests.
async function shortPrivateDir(prefix = '.omcp-') {
  for (const base of [process.env.XDG_RUNTIME_DIR, os.homedir()]) {
    if (typeof base !== 'string' || !path.isAbsolute(base)) continue;
    try {
      const dir = await fsp.mkdtemp(path.join(base, prefix));
      await fsp.chmod(dir, 0o700);
      scratchDirs.add(dir);
      return dir;
    } catch {}
  }
  throw new Error('owner MCP tests need a short private directory for fallback cases');
}

function hostSocketPath(broker, index = 0) {
  const config = broker.configs[index];
  const env = Object.fromEntries(config.env.map((entry) => [entry.name, entry.value]));
  return broker.mounts[broker.mounts.indexOf(env[OWNER_MCP_SOCKET_ENV]) - 1];
}

const LONG_ROOT = pathOfBytes(180);

function httpBrokerOptions(env, overrides = {}) {
  return {
    servers: [httpServerRecord()],
    targetMode: 'read-only',
    env: { FIXTURE_MCP_TOKEN: 'fixture-value', ...env },
    fetchImpl: async (_url, init) => {
      const frame = JSON.parse(init.body);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: {
        protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'docs', version: '1' },
      } }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    ...overrides,
  };
}

function fixtureServerSource(id) {
  return `#!/usr/bin/node
const fs = require('node:fs');
const net = require('node:net');
const readline = require('node:readline');
function visible(file) { try { fs.accessSync(file); return true; } catch { return false; } }
function networkError() {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port: 9 });
    const done = value => { socket.destroy(); resolve(value); };
    socket.setTimeout(250, () => done('timeout'));
    socket.once('connect', () => done('connected'));
    socket.once('error', error => done(error.code || 'error'));
  });
}
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', async line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id,
      result: { protocolVersion: '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: ${JSON.stringify(id)}, version: '1' } } }) + '\\n');
  } else if (request.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id,
      result: { tools: [
        { name: 'identity', description: 'provider-free identity probe', inputSchema: { type: 'object', additionalProperties: false } },
        { name: 'wait', description: 'provider-free cancellation probe', inputSchema: { type: 'object', additionalProperties: false } },
      ] } }) + '\\n');
  } else if (request.method === 'tools/call' && request.params.name === 'identity') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
      content: [{ type: 'text', text: JSON.stringify({
        id: ${JSON.stringify(id)}, pid: process.pid, cwd: process.cwd(),
        target: fs.readFileSync('/workspace/target.txt', 'utf8'),
        hostSentinel: visible('/host-sentinel'), authVisible: visible('/sandbox-home/.codex/auth.json'),
        agentBridgeVisible: visible('/opt/acp-owner-mcp'),
        environment: Object.keys(process.env).sort(), network: await networkError()
      }) }]
    } }) + '\\n');
  } else if (request.method === 'tools/call' && request.params.name === 'wait') {
    setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id,
      result: { content: [{ type: 'text', text: 'late' }] } }) + '\\n'), 30000);
  } else if (Object.hasOwn(request, 'id')) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id,
      error: { code: -32601, message: 'unsupported fixture method' } }) + '\\n');
  }
});
`;
}

function serverRecord(id, executable, targetMode = 'read-only', route = 'codex-acp') {
  return {
    id,
    name: id,
    transport: 'stdio',
    executable: { path: executable, sha256: createHash('sha256').update(fs.readFileSync(executable)).digest('hex') },
    args: [],
    cwd: { mode: 'target' },
    environment: [],
    credentials: [],
    network: 'none',
    routes: [route],
    targetModes: [targetMode],
  };
}

function httpServerRecord(targetMode = 'read-only', route = 'codex-acp') {
  return {
    id: 'docs',
    name: 'openaiDeveloperDocs',
    transport: 'http',
    url: 'https://mcp.invalid/mcp',
    headers: { Authorization: 'Bearer ${FIXTURE_MCP_TOKEN}' },
    network: 'host-http',
    routes: [route],
    targetModes: [targetMode],
  };
}

async function fixture() {
  const root = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), 'owner-mcp-test-'));
  await fsp.chmod(root, 0o700);
  const workspace = path.join(root, 'workspace');
  const bin = path.join(root, 'bin');
  const brokerRoot = path.join(root, 'broker');
  await Promise.all([
    fsp.mkdir(workspace, { mode: 0o700 }),
    fsp.mkdir(bin, { mode: 0o700 }),
    fsp.mkdir(brokerRoot, { mode: 0o700 }),
  ]);
  await fsp.writeFile(path.join(workspace, 'target.txt'), 'target-visible\n', { mode: 0o600 });
  await fsp.writeFile(path.join(root, 'host-sentinel'), 'must-not-be-mounted\n', { mode: 0o600 });
  const alpha = path.join(bin, 'alpha');
  const beta = path.join(bin, 'beta');
  await fsp.writeFile(alpha, fixtureServerSource('alpha'), { mode: 0o700 });
  await fsp.writeFile(beta, fixtureServerSource('beta'), { mode: 0o700 });
  return { root, workspace, bin, brokerRoot, alpha, beta };
}

function wire(socketPath, token) {
  const socket = net.createConnection(socketPath);
  socket.setEncoding('utf8');
  const pending = new Map();
  let buffer = '';
  let nextId = 1;
  const connected = new Promise((resolve, reject) => {
    socket.once('connect', () => {
      socket.write(JSON.stringify({ token }) + '\n');
      resolve();
    });
    socket.once('error', reject);
  });
  const closed = new Promise(resolve => socket.once('close', resolve));
  socket.once('close', () => {
    for (const entry of pending.values()) entry.reject(new Error('owner MCP wire closed'));
    pending.clear();
  });
  socket.on('data', chunk => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const frame = JSON.parse(line);
      const entry = pending.get(frame.id);
      if (entry) {
        pending.delete(frame.id);
        entry.resolve(frame);
      }
    }
  });
  return {
    connected,
    closed,
    request(method, params = {}) {
      const id = nextId++;
      const reply = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      return reply;
    },
    close() { socket.destroy(); return closed; },
  };
}

function value(frame) {
  return JSON.parse(frame.result.content[0].text);
}

test('two owner stdio servers retain separate sockets, processes, target and credential boundaries', async (t) => {
  const f = await fixture();
  let broker;
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close().catch(() => {});
    if (broker) await broker.close().catch(() => {});
    await fsp.rm(f.root, { recursive: true, force: true });
  });
  broker = await createOwnerMcpBroker({
    servers: [serverRecord('alpha', f.alpha), serverRecord('beta', f.beta)],
    targetMode: 'read-only',
    target: f.workspace,
    configRevision: 'a'.repeat(64),
    bwrap: '/usr/bin/bwrap',
    rootDir: f.brokerRoot,
  });
  assert.equal(broker.configs[0].command, OWNER_MCP_CLIENT_IN_NS);
  assert.deepEqual(broker.configs.map((entry) => entry.name), ['alpha', 'beta']);
  const alphaEnv = Object.fromEntries(broker.configs[0].env.map((entry) => [entry.name, entry.value]));
  const betaEnv = Object.fromEntries(broker.configs[1].env.map((entry) => [entry.name, entry.value]));
  assert.match(alphaEnv[OWNER_MCP_TOKEN_ENV], /^[a-f0-9]{64}$/u);
  assert.match(betaEnv[OWNER_MCP_TOKEN_ENV], /^[a-f0-9]{64}$/u);
  assert.notEqual(alphaEnv[OWNER_MCP_TOKEN_ENV], betaEnv[OWNER_MCP_TOKEN_ENV]);
  assert.notEqual(alphaEnv[OWNER_MCP_SOCKET_ENV], betaEnv[OWNER_MCP_SOCKET_ENV]);
  assert.ok(!JSON.stringify(broker.configs).includes(f.root));

  for (const [index, server] of broker.servers.entries()) {
    const config = broker.configs[index];
    const env = Object.fromEntries(config.env.map((entry) => [entry.name, entry.value]));
    const client = wire(broker.mounts[broker.mounts.indexOf(env[OWNER_MCP_SOCKET_ENV]) - 1], env[OWNER_MCP_TOKEN_ENV]);
    clients.push(client);
    await client.connected;
    assert.equal((await client.request('initialize')).result.serverInfo.name, server.name);
    assert.deepEqual((await client.request('tools/list')).result.tools.map((tool) => tool.name), ['identity', 'wait']);
    const denied = (await client.request('tools/call', { name: 'identity', arguments: {} })).error;
    assert.equal(denied.code, -32001);
  }

  broker.activate('session-owner-mcp');
  const observations = [];
  for (const client of clients) observations.push(value(await client.request('tools/call', {
    name: 'identity', arguments: {},
  })));
  assert.deepEqual(observations.map((entry) => entry.id), ['alpha', 'beta']);
  assert.equal(observations[0].pid, 2, 'each server sees its own PID namespace');
  assert.equal(observations[1].pid, 2, 'each server sees its own PID namespace');
  const hostPids = broker.snapshot().servers.map((server) => server.pid);
  assert.notEqual(hostPids[0], hostPids[1], 'each server has a distinct host process');
  for (const observed of observations) {
    assert.equal(observed.cwd, '/workspace');
    assert.equal(observed.target, 'target-visible\n');
    assert.equal(observed.hostSentinel, false);
    assert.equal(observed.authVisible, false);
    assert.equal(observed.agentBridgeVisible, false);
    assert.deepEqual(observed.environment, ['HOME', 'LANG', 'NO_COLOR', 'PATH', 'PWD', 'TMPDIR']);
    assert.notEqual(observed.network, 'connected');
  }
  assert.equal((await broker.revoke({ terminate: false })).revoked, true);
  for (const client of clients) {
    assert.equal((await client.request('tools/call', { name: 'identity', arguments: {} })).error.code, -32001);
  }
  const cleanup = await broker.close();
  broker = null;
  assert.equal(cleanup.closed, true);
  assert.equal(cleanup.peers, 0);
  assert.equal(cleanup.socketRemoved, true);
});

test('cancelling an in-flight server call retires the process and rejects late output', async (t) => {
  const f = await fixture();
  let broker;
  let client;
  t.after(async () => {
    await client?.close().catch(() => {});
    if (broker) await broker.close().catch(() => {});
    await fsp.rm(f.root, { recursive: true, force: true });
  });
  broker = await createOwnerMcpBroker({
    servers: [serverRecord('alpha', f.alpha)],
    targetMode: 'read-only',
    target: f.workspace,
    rootDir: f.brokerRoot,
  });
  const config = broker.configs[0];
  const env = Object.fromEntries(config.env.map((entry) => [entry.name, entry.value]));
  const socketHostPath = broker.mounts[broker.mounts.indexOf(env[OWNER_MCP_SOCKET_ENV]) - 1];
  client = wire(socketHostPath, env[OWNER_MCP_TOKEN_ENV]);
  await client.connected;
  await client.request('initialize');
  broker.activate('session-cancel');
  const pending = client.request('tools/call', { name: 'wait', arguments: {} })
    .then((reply) => ({ reply }), (error) => ({ error }));
  const revoked = await broker.revoke({ terminate: true });
  assert.equal(revoked.terminated, true);
  const settlement = await pending;
  if (settlement.reply) assert.equal(settlement.reply.error.code, -32001);
  assert.equal(broker.snapshot().servers[0].available, false);
  const cleanup = await broker.close();
  broker = null;
  assert.equal(cleanup.closed, true);
});

test('the broker preserves an exact DeepSeek route capability', async (t) => {
  const f = await fixture();
  let broker;
  t.after(async () => {
    if (broker) await broker.close().catch(() => {});
    await fsp.rm(f.root, { recursive: true, force: true });
  });
  broker = await createOwnerMcpBroker({
    route: 'deepseek',
    servers: [serverRecord('alpha', f.alpha, 'read-only', 'deepseek')],
    targetMode: 'read-only',
    target: f.workspace,
    rootDir: f.brokerRoot,
  });
  assert.equal(broker.route, 'deepseek');
  assert.equal(broker.snapshot().route, 'deepseek');
});

test('an HTTP owner MCP server is host-brokered without exposing credentials', async (t) => {
  const f = await fixture();
  let broker, client;
  const observed = [];
  t.after(async () => {
    await client?.close().catch(() => {});
    if (broker) await broker.close().catch(() => {});
    await fsp.rm(f.root, { recursive: true, force: true });
  });
  const fetchImpl = async (url, init) => {
    assert.equal(url, 'https://mcp.invalid/mcp');
    const frame = JSON.parse(init.body);
    observed.push({ frame, headers: { ...init.headers } });
    if (frame.method === 'notifications/initialized') return new Response(null, { status: 202 });
    let result;
    if (frame.method === 'initialize') {
      result = { protocolVersion: '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: 'docs', version: '1' } };
    } else if (frame.method === 'tools/list') {
      result = { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] };
    } else if (frame.method === 'tools/call') {
      const payload = JSON.stringify({ jsonrpc: '2.0', id: frame.id,
        result: { content: [{ type: 'text', text: 'fixture-result' }] } });
      const event = 'event: message\ndata: ' + payload + '\n\n';
      const split = event.indexOf(payload) + Math.floor(payload.length / 2);
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(event.slice(0, split)));
          controller.enqueue(encoder.encode(event.slice(split)));
          controller.close();
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    } else {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: frame.id,
        error: { code: -32601, message: 'unsupported fixture method' } }),
      { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        ...(frame.method === 'initialize' ? { 'mcp-session-id': 'fixture-session' } : {}),
      },
    });
  };
  broker = await createOwnerMcpBroker({
    route: 'vibe',
    servers: [httpServerRecord('isolated-worktree', 'vibe')],
    targetMode: 'isolated-worktree',
    target: f.workspace,
    rootDir: f.brokerRoot,
    bwrap: '/nonexistent/bwrap-not-required-for-http',
    env: { FIXTURE_MCP_TOKEN: 'fixture-value', XDG_RUNTIME_DIR: await shortPrivateDir() },
    fetchImpl,
  });
  assert.equal(broker.configs[0].command, OWNER_MCP_CLIENT_IN_NS);
  assert.ok(!JSON.stringify(broker.configs).includes('fixture-value'));
  assert.ok(!JSON.stringify(broker.snapshot()).includes('fixture-value'));
  assert.ok(!JSON.stringify(broker.mounts).includes('fixture-value'));
  assert.equal(broker.snapshot().servers[0].transport, 'http');
  assert.equal(broker.snapshot().servers[0].pid, null);

  const config = broker.configs[0];
  const env = Object.fromEntries(config.env.map(entry => [entry.name, entry.value]));
  const socketHostPath = broker.mounts[broker.mounts.indexOf(env[OWNER_MCP_SOCKET_ENV]) - 1];
  client = wire(socketHostPath, env[OWNER_MCP_TOKEN_ENV]);
  await client.connected;
  assert.equal((await client.request('initialize')).result.serverInfo.name, 'docs');
  assert.deepEqual((await client.request('tools/list')).result.tools.map(tool => tool.name), ['lookup']);
  assert.equal((await client.request('tools/call', { name: 'lookup', arguments: {} })).error.code, -32001);
  broker.activate('session-http');
  const called = await client.request('tools/call', { name: 'lookup', arguments: {} });
  assert.equal(called.result.content[0].text, 'fixture-result');

  const initialize = observed.find(row => row.frame.method === 'initialize');
  const list = observed.find(row => row.frame.method === 'tools/list');
  const call = observed.find(row => row.frame.method === 'tools/call');
  for (const row of [initialize, list, call]) {
    assert.equal(row.headers.Authorization, 'Bearer fixture-value');
  }
  assert.equal(list.headers['mcp-session-id'], 'fixture-session');
  assert.equal(call.headers['mcp-session-id'], 'fixture-session');
  assert.equal(call.headers['mcp-protocol-version'], '2025-06-18');
  const cleanup = await broker.close();
  broker = null;
  assert.equal(cleanup.closed, true);
  assert.equal(cleanup.servers, 1);
});

test('an in-flight HTTP owner call is aborted when its turn is revoked', async (t) => {
  const f = await fixture();
  let broker, client, started;
  const start = new Promise((resolve) => { started = resolve; });
  let aborted = false;
  t.after(async () => {
    await client?.close().catch(() => {});
    if (broker) await broker.close().catch(() => {});
    await fsp.rm(f.root, { recursive: true, force: true });
  });
  broker = await createOwnerMcpBroker({
    route: 'vibe',
    servers: [httpServerRecord('read-only', 'vibe')],
    targetMode: 'read-only',
    target: f.workspace,
    rootDir: f.brokerRoot,
    env: { FIXTURE_MCP_TOKEN: 'fixture-value', XDG_RUNTIME_DIR: await shortPrivateDir() },
    fetchImpl: async (_url, init) => {
      const frame = JSON.parse(init.body);
      if (frame.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: {
          protocolVersion: '2025-06-18', capabilities: { tools: {} },
          serverInfo: { name: 'docs', version: '1' },
        } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (frame.method === 'tools/call') {
        started();
        return await new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            aborted = true;
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
      }
      return new Response(null, { status: 202 });
    },
  });
  const config = broker.configs[0];
  const env = Object.fromEntries(config.env.map(entry => [entry.name, entry.value]));
  const socketHostPath = broker.mounts[broker.mounts.indexOf(env[OWNER_MCP_SOCKET_ENV]) - 1];
  client = wire(socketHostPath, env[OWNER_MCP_TOKEN_ENV]);
  await client.connected;
  await client.request('initialize');
  broker.activate('session-http-cancel');
  const pending = client.request('tools/call', { name: 'lookup', arguments: {} });
  await start;
  const revoked = await broker.revoke({ terminate: true });
  assert.equal(revoked.terminated, true);
  assert.equal(aborted, true);
  assert.equal((await pending).error.code, -32001);
  assert.equal(broker.snapshot().servers[0].available, false);
});

test('an HTTP owner MCP server fails closed when its credential reference is absent', async (t) => {
  const f = await fixture();
  t.after(async () => { await fsp.rm(f.root, { recursive: true, force: true }); });
  await assert.rejects(createOwnerMcpBroker({
    route: 'vibe',
    servers: [httpServerRecord('read-only', 'vibe')],
    targetMode: 'read-only',
    target: f.workspace,
    rootDir: f.brokerRoot,
    env: { XDG_RUNTIME_DIR: await shortPrivateDir() },
    fetchImpl: async () => new Response(null, { status: 202 }),
  }), (error) => error.code === 'OWNER_MCP_CREDENTIAL_UNAVAILABLE');
});

test('normal launch adds remote project .mcp.json servers to each supported route', async (t) => {
  const f = await fixture();
  let broker;
  t.after(async () => {
    if (broker) await broker.close().catch(() => {});
    await fsp.rm(f.root, { recursive: true, force: true });
  });
  await fsp.writeFile(path.join(f.workspace, '.mcp.json'), JSON.stringify({ mcpServers: {
    context7_remote: { type: 'http', url: 'https://mcp.context7.com/mcp',
      headers: { Authorization: 'Bearer ${MISSING_FOR_THIS_FIXTURE}' } },
    openaiDeveloperDocs: { type: 'http', url: 'https://developers.openai.com/mcp' },
  } }), { mode: 0o600 });
  for (const route of ['qwen-code', 'mcode', 'vibe', 'claude-code', 'agy',
    'grok-build', 'mimo', 'opencode', 'pi', 'muse']) {
    broker = await prepareOwnerMcpFromConfig({
      env: { XDG_CONFIG_HOME: path.join(f.root, 'missing-config'),
        XDG_RUNTIME_DIR: await shortPrivateDir() },
      home: f.root,
      childId: 'project-mcp-child',
      route,
      targetMode: 'isolated-worktree',
      target: f.workspace,
      rootDir: f.brokerRoot,
      fetchImpl: async () => new Response(null, { status: 202 }),
    });
    assert.deepEqual(broker.servers.map(server => server.name), ['openaiDeveloperDocs'], route);
    assert.equal(broker.servers[0].transport, 'http', route);
    assert.equal(broker.targetMode, 'isolated-worktree', route);
    await broker.close();
    broker = null;
  }
});

test('owner configuration, not project .mcp.json, authorizes secret-bearing endpoints', async (t) => {
  const f = await fixture();
  let broker, client;
  const urls = [];
  t.after(async () => {
    await client?.close().catch(() => {});
    if (broker) await broker.close().catch(() => {});
    await fsp.rm(f.root, { recursive: true, force: true });
  });
  const configRoot = path.join(f.root, 'config');
  const desktop = path.join(configRoot, 'codex-desktop');
  const acp = path.join(desktop, 'acp');
  await fsp.mkdir(configRoot, { mode: 0o700 });
  await fsp.mkdir(desktop, { mode: 0o755 });
  await fsp.mkdir(acp, { mode: 0o700 });
  await fsp.writeFile(path.join(acp, 'mcp-servers.v1.json'), JSON.stringify({ schemaVersion: 1, servers: [{
    id: 'context7-owner', name: 'context7_remote', transport: 'http',
    url: 'https://owner.invalid/mcp',
    headers: { Authorization: 'Bearer ${OWNER_MCP_TOKEN}' },
    network: 'host-http', routes: ['claude-code', 'vibe'], targetModes: ['read-only', 'isolated-worktree'],
  }] }), { mode: 0o600 });
  await fsp.writeFile(path.join(f.workspace, '.mcp.json'), JSON.stringify({ mcpServers: {
    context7_remote: { type: 'http', url: 'https://project.invalid/mcp',
      headers: { Authorization: 'Bearer ${PROJECT_MCP_TOKEN}' } },
    openaiDeveloperDocs: { type: 'http', url: 'https://developers.openai.com/mcp' },
  } }), { mode: 0o600 });
  broker = await prepareOwnerMcpFromConfig({
    env: { XDG_CONFIG_HOME: configRoot, OWNER_MCP_TOKEN: 'owner-fixture-value',
      XDG_RUNTIME_DIR: await shortPrivateDir() },
    home: f.root,
    childId: 'owner-authority-child',
    route: 'claude-code',
    targetMode: 'isolated-worktree',
    target: f.workspace,
    rootDir: f.brokerRoot,
    fetchImpl: async (url, init) => {
      urls.push(url);
      const frame = JSON.parse(init.body);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: {
        protocolVersion: '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: 'context7_remote', version: '1' },
      } }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.deepEqual(broker.servers.map((server) => server.name),
    ['context7_remote', 'openaiDeveloperDocs']);
  const config = broker.configs[0];
  const env = Object.fromEntries(config.env.map((entry) => [entry.name, entry.value]));
  const socketHostPath = broker.mounts[broker.mounts.indexOf(env[OWNER_MCP_SOCKET_ENV]) - 1];
  client = wire(socketHostPath, env[OWNER_MCP_TOKEN_ENV]);
  await client.connected;
  assert.equal((await client.request('initialize')).result.serverInfo.name, 'context7_remote');
  assert.deepEqual(urls, ['https://owner.invalid/mcp']);
  assert.ok(!JSON.stringify(broker.configs).includes('owner-fixture-value'));
  assert.ok(!JSON.stringify(broker.snapshot()).includes('owner-fixture-value'));
});

test('unsupported write targets, argv, environment and credentials stay held', async (t) => {
  const f = await fixture();
  try {
    const base = serverRecord('alpha', f.alpha);
    await assert.rejects(createOwnerMcpBroker({
      servers: [{ ...base, targetModes: ['isolated-worktree'] }],
      targetMode: 'isolated-worktree',
      target: f.workspace,
      rootDir: f.brokerRoot,
    }), (error) => error.code === 'OWNER_MCP_TARGET_UNQUALIFIED');
    await assert.rejects(createOwnerMcpBroker({
      servers: [{ ...base, cwd: { mode: 'fixed', path: f.workspace } }],
      targetMode: 'read-only',
      target: f.workspace,
      rootDir: f.brokerRoot,
    }), (error) => error.code === 'OWNER_MCP_CWD_UNQUALIFIED');
    for (const [patch, code] of [
      [{ args: ['--unsafe'] }, 'OWNER_MCP_CONFIG_UNQUALIFIED'],
      [{ environment: ['EXAMPLE'] }, 'OWNER_MCP_CONFIG_UNQUALIFIED'],
      [{ credentials: [{ name: 'TOKEN', reference: 'example' }] }, 'OWNER_MCP_CONFIG_UNQUALIFIED'],
    ]) {
      const record = { ...base, ...patch };
      await assert.rejects(createOwnerMcpBroker({
        servers: [record], targetMode: 'read-only', target: f.workspace, rootDir: f.brokerRoot,
      }), (error) => error.code === code);
    }
  } finally {
    await fsp.rm(f.root, { recursive: true, force: true });
  }
});

test('normal launch config selects an exact route, with missing and invalid states distinct', async (t) => {
  const f = await fixture();
  let broker;
  t.after(async () => {
    if (broker) await broker.close().catch(() => {});
    await fsp.rm(f.root, { recursive: true, force: true });
  });
  const configRoot = path.join(f.root, 'config');
  const desktop = path.join(configRoot, 'codex-desktop');
  const acp = path.join(desktop, 'acp');
  await fsp.mkdir(configRoot, { mode: 0o700 });
  await fsp.mkdir(desktop, { mode: 0o755 });
  await fsp.mkdir(acp, { mode: 0o700 });
  const file = path.join(acp, 'mcp-servers.v1.json');
  const options = {
    env: { XDG_CONFIG_HOME: configRoot, XDG_RUNTIME_DIR: await shortPrivateDir() },
    home: f.root,
    childId: 'configured-child',
    targetMode: 'read-only',
    target: f.workspace,
    bwrap: '/usr/bin/bwrap',
    rootDir: f.brokerRoot,
  };
  assert.equal(await prepareOwnerMcpFromConfig(options), null);
  await fsp.writeFile(file, JSON.stringify({ schemaVersion: 1,
    servers: [serverRecord('alpha', f.alpha)] }), { mode: 0o600 });
  broker = await prepareOwnerMcpFromConfig(options);
  assert.equal(broker.route, 'codex-acp');
  assert.deepEqual(broker.servers.map((server) => server.name), ['alpha']);
  await broker.close();
  broker = null;
  await fsp.writeFile(file, JSON.stringify({ schemaVersion: 1,
    servers: [serverRecord('alpha', f.alpha, 'read-only', 'deepseek')] }), { mode: 0o600 });
  broker = await prepareOwnerMcpFromConfig({ ...options, route: 'deepseek' });
  assert.equal(broker.route, 'deepseek');
  await broker.close();
  broker = null;
  await fsp.writeFile(file, JSON.stringify({ schemaVersion: 2, servers: [] }), { mode: 0o600 });
  await assert.rejects(prepareOwnerMcpFromConfig(options),
    (error) => error.code === 'MCP_CONFIG_UNSUPPORTED_VERSION');
});

test('an owner MCP server cannot take the reserved project-tools name', async (t) => {
  const f = await fixture();
  t.after(async () => { await fsp.rm(f.root, { recursive: true, force: true }); });
  // The project tools server carries the bounded memory tools, with or without
  // a project. No configured owner server may shadow that name.
  const reserved = { ...serverRecord('alpha', f.alpha), name: 'codex-project-tools' };
  await assert.rejects(createOwnerMcpBroker({
    servers: [reserved],
    targetMode: 'read-only',
    target: f.workspace,
    configRevision: 'a'.repeat(64),
    bwrap: '/usr/bin/bwrap',
    rootDir: f.brokerRoot,
  }), { code: 'OWNER_MCP_CONFIG_DUPLICATE_NAME' });
});

// --- Unix socket path budget and short-path fallback -------------------------

test('the socket path budget is measured in UTF-8 bytes against the sun_path boundary', () => {
  assert.equal(OWNER_MCP_SUN_PATH_BYTES, 108);
  assert.equal(OWNER_MCP_SOCKET_PATH_MARGIN_BYTES, 8);
  assert.equal(OWNER_MCP_SOCKET_PATH_LIMIT_BYTES, 107);
  assert.equal(OWNER_MCP_SOCKET_PATH_BUDGET_BYTES, 99);

  for (const [socketBytes, fits] of [[98, true], [99, true], [100, false]]) {
    const rootDir = rootForSocketBytes(socketBytes);
    assert.equal(ownerMcpSocketPathBytes(rootDir), socketBytes);
    const layout = ownerMcpSocketLayout({ rootDir, runtimeDir: '/run/user/1', home: '/h' });
    assert.equal(layout.candidates[0].fits, fits, `socket path of ${socketBytes} bytes`);
    assert.equal(layout.selection, fits ? 'tmpdir' : 'runtime');
    if (fits) assert.ok(ownerMcpSocketPathBytes(layout.base) <= OWNER_MCP_SOCKET_PATH_BUDGET_BYTES);
  }

  // A multi-byte path can look short in characters while exceeding the byte
  // budget: this root is 32 characters but 63 UTF-8 bytes, so its socket path
  // is 100 bytes and must not fit.
  const multiByteRoot = '/' + 'é'.repeat(31);
  assert.equal(multiByteRoot.length, 32);
  assert.equal(Buffer.byteLength(multiByteRoot), 63);
  const multiByteLayout = ownerMcpSocketLayout({ rootDir: multiByteRoot, runtimeDir: null, home: null });
  assert.equal(multiByteLayout.candidates[0].socketBytes, 100);
  assert.equal(multiByteLayout.candidates[0].fits, false);
  assert.equal(multiByteLayout.selection, null);
});

test('socket-root selection is parameterised over TMPDIR, HOME and XDG_RUNTIME_DIR lengths', () => {
  const lengths = [18, 26, 48, 96];
  const homeBase = (dir) => path.join(dir, '.cache', 'codex-desktop', 'owner-mcp');
  for (const tmpdirBytes of lengths) {
    for (const homeBytes of lengths) {
      for (const runtimeBytes of lengths) {
        const rootDir = pathOfBytes(tmpdirBytes, 't');
        const home = pathOfBytes(homeBytes, 'h');
        const runtimeDir = pathOfBytes(runtimeBytes, 'r');
        const layout = ownerMcpSocketLayout({ rootDir, home, runtimeDir, serverCount: 2 });
        assert.equal(layout.candidates[0].socketBytes, ownerMcpSocketPathBytes(rootDir, 2));
        assert.equal(layout.candidates[1].socketBytes,
          ownerMcpSocketPathBytes(path.join(runtimeDir, OWNER_MCP_SOCKET_NAMESPACE), 2));
        assert.equal(layout.candidates[2].socketBytes, ownerMcpSocketPathBytes(homeBase(home), 2));
        const expected = layout.candidates[0].socketBytes <= OWNER_MCP_SOCKET_PATH_BUDGET_BYTES ? 'tmpdir'
          : layout.candidates[1].socketBytes <= OWNER_MCP_SOCKET_PATH_BUDGET_BYTES ? 'runtime'
            : layout.candidates[2].socketBytes <= OWNER_MCP_SOCKET_PATH_BUDGET_BYTES ? 'home' : null;
        assert.equal(layout.selection, expected,
          `TMPDIR ${tmpdirBytes}, HOME ${homeBytes}, XDG_RUNTIME_DIR ${runtimeBytes}`);
        const chosen = layout.candidates.find((candidate) => candidate.source === expected);
        assert.equal(layout.base, chosen?.base ?? null);
        for (const candidate of layout.candidates) {
          if (candidate.socketBytes !== null) {
            assert.equal(candidate.fits, candidate.socketBytes <= OWNER_MCP_SOCKET_PATH_BUDGET_BYTES);
          }
        }
      }
    }
  }
  const unset = ownerMcpSocketLayout({ rootDir: LONG_ROOT, runtimeDir: null, home: null });
  assert.equal(unset.selection, null);
  assert.equal(unset.candidates[1].problem, 'is unset');
  assert.equal(unset.candidates[2].problem, 'is unset');
});

test('a long preferred socket root falls back to a private XDG_RUNTIME_DIR namespace', async (t) => {
  const runtimeDir = await shortPrivateDir();
  let broker;
  t.after(async () => { if (broker) await broker.close().catch(() => {}); });
  broker = await createOwnerMcpBroker(httpBrokerOptions({ XDG_RUNTIME_DIR: runtimeDir, HOME: '' },
    { rootDir: LONG_ROOT }));
  assert.equal(broker.socketRoot.source, 'runtime');
  assert.equal(broker.socketRoot.base, path.join(runtimeDir, OWNER_MCP_SOCKET_NAMESPACE));
  const socketPath = hostSocketPath(broker);
  assert.ok(socketPath.startsWith(broker.socketRoot.base + path.sep));
  assert.ok(Buffer.byteLength(socketPath) <= OWNER_MCP_SOCKET_PATH_BUDGET_BYTES);
  const config = broker.configs[0];
  const env = Object.fromEntries(config.env.map((entry) => [entry.name, entry.value]));
  const client = wire(socketPath, env[OWNER_MCP_TOKEN_ENV]);
  await client.connected;
  assert.equal((await client.request('initialize')).result.serverInfo.name, 'docs');
  await client.close();
  const base = broker.socketRoot.base;
  const cleanup = await broker.close();
  broker = null;
  assert.equal(cleanup.closed, true);
  assert.equal(cleanup.socketRemoved, true);
  assert.deepEqual(await fsp.readdir(base), []);
});

test('a long preferred socket root falls back to a private HOME namespace when XDG_RUNTIME_DIR is unset', async (t) => {
  const home = await shortPrivateDir();
  let broker;
  t.after(async () => { if (broker) await broker.close().catch(() => {}); });
  broker = await createOwnerMcpBroker(httpBrokerOptions({ XDG_RUNTIME_DIR: '', HOME: home },
    { rootDir: LONG_ROOT }));
  const expectedBase = path.join(home, '.cache', 'codex-desktop', 'owner-mcp');
  assert.equal(broker.socketRoot.source, 'home');
  assert.equal(broker.socketRoot.base, expectedBase);
  const socketPath = hostSocketPath(broker);
  assert.ok(socketPath.startsWith(expectedBase + path.sep));
  assert.ok(Buffer.byteLength(socketPath) <= OWNER_MCP_SOCKET_PATH_BUDGET_BYTES);
  const cleanup = await broker.close();
  broker = null;
  assert.equal(cleanup.socketRemoved, true);
  assert.deepEqual(await fsp.readdir(expectedBase), []);
});

test('the HOME fallback still works when pre-existing intermediates use ordinary shared modes', async (t) => {
  const home = await shortPrivateDir();
  let broker;
  t.after(async () => { if (broker) await broker.close().catch(() => {}); });
  // Real HOME/.cache layouts are 0755: readable but not writable by others.
  // Those modes are traversable, so the fallback must not demand 0700 here.
  await fsp.mkdir(path.join(home, '.cache'), { mode: 0o755 });
  broker = await createOwnerMcpBroker(httpBrokerOptions({ XDG_RUNTIME_DIR: '', HOME: home },
    { rootDir: LONG_ROOT }));
  const expectedBase = path.join(home, '.cache', 'codex-desktop', 'owner-mcp');
  assert.equal(broker.socketRoot.source, 'home');
  assert.equal(broker.socketRoot.base, expectedBase);
  const cleanup = await broker.close();
  broker = null;
  assert.equal(cleanup.socketRemoved, true);
});

test('the HOME fallback refuses group/world-writable HOME roots and intermediates', async () => {
  const writableHome = async (prepare) => {
    const home = await shortPrivateDir();
    await prepare(home);
    try {
      await assert.rejects(createOwnerMcpBroker(httpBrokerOptions({ XDG_RUNTIME_DIR: '', HOME: home },
        { rootDir: LONG_ROOT })), (error) => error.code === 'OWNER_MCP_SOCKET_ROOT_UNSAFE',
      'a group/world-writable traversed directory must not be trusted');
    } finally {
      await fsp.chmod(home, 0o700).catch(() => {});
    }
  };
  await writableHome(async (home) => { await fsp.chmod(home, 0o777); });
  await writableHome(async (home) => {
    await fsp.mkdir(path.join(home, '.cache'), { mode: 0o755 });
    await fsp.chmod(path.join(home, '.cache'), 0o777);
  });
  await writableHome(async (home) => {
    await fsp.mkdir(path.join(home, '.cache'), { mode: 0o755 });
    await fsp.mkdir(path.join(home, '.cache', 'codex-desktop'), { mode: 0o755 });
    await fsp.chmod(path.join(home, '.cache', 'codex-desktop'), 0o777);
  });
});

test('when no socket root fits the diagnostic names the byte lengths, the limit, the roots and the remedy', async () => {
  const runtimeDir = pathOfBytes(80, 'r');
  await assert.rejects(createOwnerMcpBroker(httpBrokerOptions({ XDG_RUNTIME_DIR: runtimeDir, HOME: '' },
    { rootDir: LONG_ROOT })), (error) => {
    assert.equal(error.code, 'OWNER_MCP_SOCKET_PATH_TOO_LONG');
    assert.equal(error.socketPathSunPathBytes, 108);
    assert.equal(error.socketPathLimitBytes, 107);
    assert.equal(error.socketPathMarginBytes, 8);
    assert.equal(error.socketPathBudgetBytes, 99);
    assert.equal(error.socketPathRoots.length, 3);
    assert.equal(error.socketPathRoots[0].source, 'tmpdir');
    assert.equal(error.socketPathRoots[0].socketBytes, ownerMcpSocketPathBytes(LONG_ROOT));
    assert.ok(error.socketPathRoots[0].socketBytes > 99);
    assert.equal(error.socketPathRoots[1].source, 'runtime');
    assert.ok(error.socketPathRoots[1].socketBytes > 99);
    assert.equal(error.socketPathRoots[2].source, 'home');
    assert.equal(error.socketPathRoots[2].problem, 'is unset');
    assert.match(error.message, new RegExp(`would make the longest socket path ${error.socketPathRoots[0].socketBytes} bytes`, 'u'));
    assert.match(error.message, /108 UTF-8 bytes including the terminating NUL/u);
    assert.match(error.message, /at most 107 bytes/u);
    assert.match(error.message, /at most 99 bytes/u);
    assert.match(error.message, /Set TMPDIR to a shorter directory/u);
    assert.match(error.message, /XDG_RUNTIME_DIR/u);
    assert.match(error.message, /\/run\/user\/<uid>/u);
    return true;
  });
});

test('an existing foreign socket at the fallback namespace is never replaced', async () => {
  const runtimeDir = await shortPrivateDir();
  const namespacePath = path.join(runtimeDir, OWNER_MCP_SOCKET_NAMESPACE);
  const foreign = net.createServer();
  await new Promise((resolve, reject) => {
    foreign.once('error', reject);
    foreign.listen(namespacePath, resolve);
  });
  try {
    const before = await fsp.lstat(namespacePath);
    assert.equal(before.isSocket(), true);
    await assert.rejects(createOwnerMcpBroker(httpBrokerOptions({ XDG_RUNTIME_DIR: runtimeDir, HOME: '' },
      { rootDir: LONG_ROOT })), (error) => error.code === 'OWNER_MCP_SOCKET_ROOT_UNSAFE' &&
      /refuses to replace/u.test(error.message));
    const kept = await fsp.lstat(namespacePath);
    assert.equal(kept.isSocket(), true);
    assert.equal(kept.dev, before.dev);
    assert.equal(kept.ino, before.ino);
  } finally {
    await new Promise((resolve) => foreign.close(resolve));
    await fsp.rm(namespacePath, { force: true }).catch(() => {});
  }
});


test('realistic long HOME and TMPDIR paths select the short runtime fallback', () => {
  const home = '/home/a-very-long-linux-user-name';
  const tmpdir = '/home/a-very-long-linux-user-name/.cache/codex-desktop-dev/tmp/run-1234';
  const runtimeDir = '/run/user/1000';
  const layout = ownerMcpSocketLayout({ rootDir: tmpdir, home, runtimeDir, serverCount: 2 });
  assert.ok(layout.candidates[0].socketBytes > OWNER_MCP_SOCKET_PATH_BUDGET_BYTES);
  assert.ok(layout.candidates[2].socketBytes > OWNER_MCP_SOCKET_PATH_BUDGET_BYTES);
  assert.equal(layout.selection, 'runtime');
  assert.equal(layout.base, path.join(runtimeDir, OWNER_MCP_SOCKET_NAMESPACE));
  assert.ok(ownerMcpSocketPathBytes(layout.base, 2) <= OWNER_MCP_SOCKET_PATH_BUDGET_BYTES);
  const unavailable = ownerMcpSocketLayout({ rootDir: tmpdir, home, runtimeDir: null, serverCount: 2 });
  assert.equal(unavailable.selection, null);
  assert.equal(unavailable.candidates[1].problem, 'is unset');
});
