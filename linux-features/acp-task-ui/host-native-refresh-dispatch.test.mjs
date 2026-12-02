import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { dispatchNative } from './host-native-dispatch.mjs';

test('native follow-up maps the refresh option and pins the current project revision', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-refresh-dispatch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  await writeFile(path.join(root, 'file.txt'), 'project\n');
  git('add', 'file.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const head = git('rev-parse', 'HEAD');
  const threadId = '00000000-0000-4000-8000-000000000001';
  const origin = { tool: 'acp_send_child_task', threadId, turnId: 'turn', callId: 'call-1', hostId: 'local',
    assertCurrent() {}, async assertSource() {}, async readThread() { return { thread: { id: threadId, cwd: root } }; } };
  let invoked = 0;
  const host = {
    async codexGrant() { return { ok: true, json: { projectRoot: root } }; },
    async nativeSend(params, bound) {
      invoked++;
      assert.equal(params.refreshWorkspace, true);
      assert.equal(params.intentId, 'follow-up-1');
      assert.equal(params.childId, 'child-1');
      assert.equal(bound.checkout.checkoutRoot, root);
      assert.equal(bound.checkout.head, head);
      await bound.assertCheckout();
      return { ok: true };
    },
  };
  const response = await dispatchNative(host, origin, { child_id: 'child-1', message: 'Continue',
    intent_id: 'follow-up-1', refresh_workspace: true });
  assert.equal(response.ok, true);
  assert.equal(invoked, 1);
});
