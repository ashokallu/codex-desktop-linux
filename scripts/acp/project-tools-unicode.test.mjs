// Provider-free check of text returned by the real project shell broker.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspectProjectToolDependencies, startProjectTools } from './project-tools.mjs';

test('project shell preserves split UTF-8 and truncates on a complete character',
  { timeout: 30000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-unicode-'));
    const identity = fs.lstatSync(root, { bigint: true });
    const workspace = path.join(root, 'workspace');
    fs.mkdirSync(workspace);
    const deps = await inspectProjectToolDependencies(process.env.ACP_PROJECT_TOOL_TEST_HOME ?? os.homedir());
    const { Client } = deps.require('@modelcontextprotocol/sdk/client/index.js');
    let tools, client;
    t.after(async () => {
      await client?.close();
      await tools?.close();
      const current = fs.lstatSync(root, { bigint: true });
      if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== identity.dev ||
          current.ino !== identity.ino || fs.realpathSync(root) !== root) throw Error('fixture root changed; cleanup held');
      fs.rmSync(root, { recursive: true });
    });
    tools = await startProjectTools({ workspace, dependencies: deps });
    const socket = net.createConnection(tools.socketPath);
    let buffer = '';
    socket.setEncoding('utf8');
    const wire = { start: () => new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.once('connect', () => { socket.write(JSON.stringify({ token: tools.token }) + '\n'); resolve(); });
    }), send: async frame => socket.write(JSON.stringify(frame) + '\n'), close: async () => socket.destroy() };
    socket.on('data', chunk => {
      buffer += chunk;
      for (;;) {
        const end = buffer.indexOf('\n');
        if (end < 0) break;
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        wire.onmessage?.(JSON.parse(line));
      }
    });
    socket.on('error', error => wire.onerror?.(error));
    socket.once('close', () => wire.onclose?.());
    client = new Client({ name: 'unicode-fixture', version: '1' });
    await client.connect(wire);
    tools.activate('unicode-session');
    const run = async command => {
      const reply = await client.callTool({ name: 'shell', arguments: { command } });
      assert.notEqual(reply.isError, true);
      return JSON.parse(reply.content[0].text);
    };
    const split = await run("printf '\\360\\237'; sleep 0.1; printf '\\230\\200'");
    assert.equal(split.exitCode, 0);
    assert.equal(split.output, '😀');
    assert.equal(split.outputBytes, 4);
    assert.equal(split.truncated, false);
    const interleaved = await run("printf '\\360\\237'; sleep 0.1; printf X >&2; sleep 0.1; printf '\\230\\200'");
    assert.equal(interleaved.exitCode, 0);
    assert.equal(interleaved.output, 'X😀');
    assert.equal(interleaved.outputBytes, 5);
    assert.equal(interleaved.truncated, false);
    const capped = await run("printf '%*s' 32767 '' | tr ' ' a; printf '\\360\\237\\230\\200END'");
    assert.equal(capped.exitCode, 0);
    assert.equal(capped.output, 'a'.repeat(32767));
    assert.equal(capped.outputBytes, 32774);
    assert.equal(capped.truncated, true);
  });
