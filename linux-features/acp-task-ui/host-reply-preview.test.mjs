import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { withJournalLock } from './child-task-journal.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';

test('workbench preview opens a private copy of the exact reply, including a full artifact', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-preview-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir: root });
  const created = await store.create({ parentTaskId: 'preview-parent', agentKind: 'codex-acp',
    targetMode: 'read-only', target: '/workspace', actor: 'user', text: 'Explain' });
  await store.setStatus({ childId: created.childId, status: 'succeeded' });
  const short = '# Learning\n\n```mermaid\nflowchart LR\n A-->B\n```\n\n</script><script>untrusted()</script>\n';
  await store.appendMessage({ childId: created.childId, messageId: 'short', actor: 'agent', text: short });
  const full = '# Long report\n' + 'detail '.repeat(11000);
  const artifact = await store.putArtifact({ childId: created.childId, content: full });
  const artifactPath = path.join(root, 'artifacts', created.childId, artifact.sha256);
  const projected = full.slice(0, 12000) + `\n\n[Preview only. Full response: ${artifactPath}; sha256=${artifact.sha256}; bytes=${artifact.bytes}. Read and verify the artifact before relying on the complete result.]`;
  await store.appendMessage({ childId: created.childId, messageId: 'long', actor: 'agent', text: projected });
  await store.appendMessage({ childId: created.childId, messageId: 'bad-reference', actor: 'agent',
    text: projected.replace(artifactPath, '/unrelated/file') });
  const host = createAcpChildTaskHost({ rootDir: root, storeFactory: () => store });
  const request = { conversationId: 'preview-parent', childId: created.childId };
  const shortResult = await host.previewReply({ ...request, messageId: 'short' });
  assert.equal(shortResult.ok, true, shortResult.error);
  const html = await fs.readFile(shortResult.json.path, 'utf8');
  const embedded = /<script type="application\/json" id="source">([^<]+)<\/script>/.exec(html);
  assert.equal(Buffer.from(JSON.parse(embedded[1]), 'base64').toString('utf8'), short);
  assert.ok(!html.includes('<script>untrusted()</script>'));
  assert.equal(await fs.readFile(path.join(path.dirname(shortResult.json.path), 'ACP reply.md'), 'utf8'), short);
  assert.equal((await fs.stat(shortResult.json.path)).mode & 0o077, 0);
  const longResult = await host.previewReply({ ...request, messageId: 'long' });
  assert.equal(longResult.ok, true, longResult.error);
  assert.equal(await fs.readFile(path.join(path.dirname(longResult.json.path), 'ACP reply.md'), 'utf8'), full);
  assert.notEqual(longResult.json.path, artifactPath);
  await fs.writeFile(longResult.json.path, 'local edit');
  assert.equal((await store.readArtifact({ childId: created.childId, ...artifact })).toString(), full);
  assert.equal((await host.previewReply({ ...request, conversationId: 'another-parent', messageId: 'short' })).ok, false);
  assert.equal((await host.previewReply({ ...request, messageId: created.messageId })).ok, false);
  assert.equal((await host.previewReply({ ...request, messageId: 'bad-reference' })).ok, false);
  await fs.writeFile(artifactPath, 'corrupted artifact');
  assert.equal((await host.previewReply({ ...request, messageId: 'long' })).ok, false,
    'a cached reply never bypasses full-artifact integrity checking');
});

test('a previously displayed reply opens while unrelated journal work holds the lock', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-preview-queue-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir: root });
  const created = await store.create({ parentTaskId: 'preview-parent', agentKind: 'codex-acp',
    targetMode: 'read-only', target: '/workspace', actor: 'user', text: 'Explain' });
  await store.setStatus({ childId: created.childId, status: 'succeeded' });
  const full = '# Full report\n' + 'detail '.repeat(11000);
  const artifact = await store.putArtifact({ childId: created.childId, content: full });
  const projected = full.slice(0, 12000) + `\n\n[Preview only. Full response: ${path.join(root, 'artifacts', created.childId, artifact.sha256)}; sha256=${artifact.sha256}; bytes=${artifact.bytes}. Read and verify the artifact before relying on the complete result.]`;
  await store.appendMessage({ childId: created.childId, messageId: 'reply', actor: 'agent', text: projected });
  const host = createAcpChildTaskHost({ rootDir: root, storeFactory: () => store });
  const request = { conversationId: 'preview-parent', childId: created.childId };
  const displayed = await host.read(request);
  assert.equal(displayed.ok, true, 'prime the snapshot through the same bound read as the session card');
  displayed.json.child.messages.find(message => message.messageId === 'reply').text = 'changed by caller';

  let entered, release;
  const acquired = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const held = withJournalLock(root, async () => { entered(); await gate; });
  await acquired;
  let timer;
  try {
    const result = await Promise.race([
      host.previewReply({ ...request, messageId: 'reply' }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('preview waited for the unrelated journal lock')), 3000); }),
    ]);
    assert.equal(result.ok, true, result.error);
    assert.equal(await fs.readFile(path.join(path.dirname(result.json.path), 'ACP reply.md'), 'utf8'), full,
      'the preview uses the host snapshot, not a caller-mutated read result');
    assert.equal((await host.previewReply({ ...request, conversationId: 'another-parent', messageId: 'reply' })).ok, false);
  } finally {
    clearTimeout(timer);
    release();
    await held;
  }
});
