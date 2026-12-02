import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startOpenCodeShellBroker } from './opencode-shell-broker.mjs';
import { openAgentOutputFolder } from '../../linux-features/acp-task-ui/host-output-folder.mjs';

test('project shell writes only its output mount with a read-only workspace and offline filter', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'out-shell-'));
  const parent = path.join(root, 'out'), workspace = path.join(root, 'work'), socketPath = path.join(root, 'shell.sock');
  await mkdir(parent, { mode: 0o700 }); await mkdir(workspace, { mode: 0o700 });
  const a = openAgentOutputFolder({ parentPath: parent, label: 'a', assertGrant() {} });
  const b = openAgentOutputFolder({ parentPath: parent, label: 'b', assertGrant() {} });
  await writeFile(path.join(b.childPath, 'secret'), 'sibling');
  const broker = await startOpenCodeShellBroker({ socketPath, workspace, writable: false,
    toolNetworkDisabled: true, outputFolder: a });
  t.after(async () => { await broker.close(); a.close(); b.close(); await rm(root, { recursive: true, force: true }); });
  const command = 'test "$ACP_OUTPUT_DIR" = /agent-output && test ! -e /agent-output/../secret && '
    + 'if echo bad > /workspace/nope 2>/dev/null; then exit 1; fi; printf result > review.txt';
  broker.allow({ jobId: 'job', sessionId: 'session', callId: 'call', command, cwd: '/agent-output' });
  const result = await new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath); let text = '';
    socket.on('error', reject);
    socket.on('connect', () => socket.write(JSON.stringify({ command, cwd: '/agent-output' }) + '\n'));
    socket.on('data', data => { text += data.toString(); });
    socket.on('end', () => { try { resolve(text.trim().split('\n').map(line => JSON.parse(line)).find(row => 'exit' in row)); } catch (error) { reject(error); } });
  });
  assert.equal(result?.exit, 0);
  assert.equal(await readFile(path.join(a.childPath, 'review.txt'), 'utf8'), 'result');
  assert.equal(await readFile(path.join(b.childPath, 'secret'), 'utf8'), 'sibling');
});
