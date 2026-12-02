import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { recordStartupPhase, STARTUP_PHASES, createCouncilStartupTiming } from './host-startup-timing.mjs';
import { recordRouteTiming } from './host-route-timing.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';

test('the imported timing and lifecycle modules belong to the installed resource closure', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('./feature.json', import.meta.url), 'utf8'));
  for (const name of ['host-startup-timing.mjs', 'host-route-timing.mjs', 'host-session-lifecycle.mjs']) {
    assert.ok(manifest.resources.some(row => row.source === name &&
      row.target === `.codex-linux/features/acp-task-ui/${name}`), name);
  }
});

test('route timings are bounded private metadata and refuse a symlink', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'route-timing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(recordRouteTiming(root, 'list', 'page-readback', 12.4), true);
  assert.equal(recordRouteTiming(root, 'list', 'private prompt text', 1), false);
  assert.equal(recordRouteTiming(root, 'send', 'receipt', -1), false);
  const file = path.join(root, 'route-timings.jsonl');
  const row = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(row).sort(), ['at', 'elapsedMs', 'route', 'stage']);
  assert.equal(row.elapsedMs, 12);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.unlinkSync(file);
  fs.symlinkSync(path.join(root, 'other'), file);
  assert.equal(recordRouteTiming(root, 'send', 'receipt', 2), false);
});

test('startup phases append private rows and reject unbound input', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-timing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(recordStartupPhase(root, 'ct_abc123', 'isolated-worktree'), true);
  assert.equal(recordStartupPhase(root, '00dc7289-3600-7000-8000-00000000000a', 'child-created'), true);
  assert.equal(recordStartupPhase(root, 'bad key with spaces', 'isolated-worktree'), false);
  assert.equal(recordStartupPhase(root, 'ct_abc', 'unknown-phase'), false);
  assert.equal(recordStartupPhase('relative-root', 'ct_abc', 'session-create'), false);
  assert.equal(recordStartupPhase(null, 'ct_abc', 'session-create'), false);
  for (const phase of STARTUP_PHASES) assert.equal(recordStartupPhase(root, 'ct_phases', phase), true);
  const file = path.join(root, 'startup-timings.jsonl');
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 2 + STARTUP_PHASES.length);
  assert.deepEqual(rows.slice(0, 2).map(row => row.phase), ['isolated-worktree', 'child-created']);
  assert.deepEqual(rows.slice(2).map(row => row.phase), STARTUP_PHASES);
  assert.ok(rows.every(row => Object.keys(row).sort().join(',') === 'at,key,phase'));
  assert.ok(rows.every(row => typeof row.at === 'string' && row.at.endsWith('Z')));
  assert.ok(rows.every(row => STARTUP_PHASES.includes(row.phase)));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('a broken timing target can never fail the caller', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-timing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // A directory where a file is expected, and a symlinked row file, both fail
  // closed without throwing into the send path.
  fs.mkdirSync(path.join(root, 'startup-timings.jsonl'));
  assert.equal(recordStartupPhase(root, 'ct_abc', 'session-create'), false);
  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-timing-'));
  t.after(() => fs.rmSync(root2, { recursive: true, force: true }));
  const target = path.join(root2, 'elsewhere');
  fs.writeFileSync(target, '');
  fs.rmSync(path.join(root, 'startup-timings.jsonl'), { recursive: true });
  fs.symlinkSync(target, path.join(root, 'startup-timings.jsonl'));
  assert.equal(recordStartupPhase(root, 'ct_abc', 'session-create'), false);
});

test('council startup timings are private, bounded diagnostics and reject unsafe fields', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'council-timing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mark = createCouncilStartupTiming(root, Date.now() - 50);
  assert.equal(mark('family-begin', 'deepseek'), true);
  assert.equal(mark('models-settled', 'deepseek', 'success'), true);
  assert.equal(mark('provider-readiness-begin', 'pi', null, 'deepseek'), true);
  assert.equal(mark('provider-readiness-settled', 'pi', 'timeout', 'deepseek'), true);
  assert.equal(mark('council-ready'), true);
  assert.equal(mark('unknown', 'deepseek'), false);
  assert.equal(mark('family-begin', '../secret'), false);
  assert.equal(mark('models-settled', 'deepseek', 'private details'), false);
  assert.equal(mark('provider-readiness-begin', 'pi', null, '../secret'), false);
  assert.equal(mark('family-begin', 'deepseek', null, 'private'), false);
  const file = path.join(root, 'council-startup-timings.jsonl');
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 5);
  assert.ok(rows.every(row => row.elapsedMs >= 50 && !Object.hasOwn(row, 'modelId')));
  assert.ok(rows.every(row => Number.isFinite(row.hostCpuMs) && Number.isFinite(row.hostEventLoopActiveMs)));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.unlinkSync(file);
  fs.symlinkSync(path.join(root, 'target'), file);
  assert.equal(mark('host-ready'), false);
});

const sendPhases = ['session-authorize-begin', 'session-authorize', 'session-create-begin', 'session-create',
  'binding-authorize-begin', 'binding-authorize', 'session-binding', 'prompt-authorize-begin', 'prompt-authorize',
  'prompt-output-begin', 'prompt-output', 'prompt-dispatch-authorize-begin', 'prompt-dispatch', 'prompt-write-complete'];
const failedReviewCapturePhases = ['review-snapshot-begin', 'review-persist-begin', 'review-capture-complete'];

function serviceFixture(t, { targetMode = 'read-only', failSession = false, beginStartupInventoryProfile } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-service-'));
  const rootDir = path.join(root, 'tasks');
  const rows = () => fs.readFileSync(path.join(rootDir, 'startup-timings.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  let dispatched, starts = 0, sends = 0;
  const dispatchDurable = new Promise(resolve => { dispatched = resolve; });
  // Exercise the real service, journal, clone and timing writer with synthetic
  // adapter/readiness boundaries; complete the write after dispatch is durable.
  const host = createAcpChildTaskHost({ rootDir, beginStartupInventoryProfile, storeFactory: options => {
    const store = createChildTaskStore(options);
    return { ...store, recordActivity: async event => {
      const result = await store.recordActivity(event);
      if (event.stage === 'adapter-invoked') dispatched();
      return result;
    } };
  } });
  t.after(async () => { await host.shutdown(); fs.rmSync(root, { recursive: true, force: true }); });
  const models = [{ id: 'fixture', label: 'Fixture', effortOptions: [{ id: 'high', label: 'High' }] }];
  const agentConfig = { kind: 'fixture-agent', modelId: 'fixture', effortId: 'high',
    catalogRevision: createHash('sha256').update(JSON.stringify(models)).digest('hex'), runtimeRevision: 'a'.repeat(64) };
  const role = { admittedBy: 'fixture', roleId: 'fixture', evidence: 'provider-free service wiring' };
  host.registerAgentAdapter({ kind: agentConfig.kind, label: 'Fixture', admission: role, readOnlyRole: role, worktreeRole: role,
    readinessCheck: async () => ({ eligible: true, status: 'ready', expectedVersion: '1', installedVersion: '1',
      expectedCliVersion: '1', installedCliVersion: '1', runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions: models,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: path.join(root, 'missing-review-checkout') }),
    createSession: async () => {
      starts++;
      assert.equal(rows().at(-1).phase, 'session-create-begin', 'begin marker must precede the adapter call');
      if (failSession) throw Error('fixture session failure');
      return { sessionId: 'fixture-session', connectionId: 'fixture-connection', jobId: 'fixture-job-0',
        provider: 'fixture-agent', model: 'fixture' };
    },
    sendMessage: async request => {
      sends++;
      if (sends === 1) assert.equal(rows().at(-1).phase, 'prompt-dispatch', 'dispatch marker must precede invocation');
      await dispatchDurable;
      await request.onLocalWrite({ method: 'session/prompt', completed: true, requestId: sends,
        observedAt: new Date().toISOString() });
      return { messages: [{ messageId: 'reply-' + sends, actor: 'agent', text: 'Fixture reply' }],
        turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: 'fixture-job-' + sends };
    },
    cancel: async request => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }) });
  let sourceCheckout;
  if (targetMode === 'isolated-worktree') {
    sourceCheckout = path.join(root, 'source'); fs.mkdirSync(sourceCheckout);
    const git = (...args) => execFileSync('git', ['-C', sourceCheckout, ...args], { encoding: 'utf8' });
    git('init', '-q', '-b', 'main'); fs.writeFileSync(path.join(sourceCheckout, 'tracked'), 'Fixture\n');
    git('add', 'tracked'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture');
  }
  const base = { conversationId: 'fixture-parent', agentKind: agentConfig.kind, targetMode, agentConfig,
    ...(sourceCheckout ? { sourceCheckout } : {}) };
  return { host, rows, counts: () => ({ starts, sends }), async send(extra = {}) {
    const request = { ...base, message: 'Fixture assignment', ...extra };
    const grant = await host.commitOwnerDirectSend(request);
    assert.equal(grant.ok, true, grant.error);
    return host.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
  } };
}

test('inventory profiling observes separate readiness and credential checks', async t => {
  const events = [];
  const fixture = serviceFixture(t, { beginStartupInventoryProfile: kind => {
    events.push(['begin', kind]);
    return (phase, outcome) => events.push([phase, outcome]);
  } });
  const result = await fixture.host.eligibleAgents({});
  assert.equal(result.ok, true);
  assert.deepEqual(events[0], ['begin', 'fixture-agent']);
  assert.ok(events.some(event => event[0] === 'inventory-read-settled' && event[1] === 'success'));
  assert.ok(events.some(event => event[0] === 'inventory-credential-settled' && event[1] === 'success'));
  assert.deepEqual(events.at(-1), ['inventory-settled', 'success']);
});

for (const targetMode of ['read-only', 'isolated-worktree']) {
  test('real child service emits ordered ' + targetMode + ' startup markers and reuses the session', { timeout: 15_000 }, async t => {
    const fixture = serviceFixture(t, { targetMode });
    const first = await fixture.send();
    assert.equal(first.ok, true, first.error);
    const expected = ['child-created', ...(targetMode === 'isolated-worktree'
      ? ['isolated-worktree-begin', 'isolated-worktree-cloned', 'isolated-worktree'] : []),
      ...sendPhases.slice(0, 2), ...(targetMode === 'read-only' ? failedReviewCapturePhases : []),
      ...sendPhases.slice(2)];
    const rows = fixture.rows();
    assert.deepEqual(rows.map(row => row.phase), expected);
    assert.ok(rows.every(row => row.key === first.json.childId && Object.keys(row).sort().join(',') === 'at,key,phase'));
    assert.ok(rows.every((row, i) => Number.isFinite(Date.parse(row.at)) && (!i || row.at >= rows[i - 1].at)));
    const followUp = await fixture.send({ childId: first.json.childId, message: 'Fixture follow-up' });
    assert.equal(followUp.ok, true, followUp.error);
    assert.deepEqual(fixture.counts(), { starts: 1, sends: 2 });
    assert.deepEqual(fixture.rows().map(row => row.phase), [...expected, 'prompt-write-complete'],
      'a follow-up records its write callback without fabricating another startup');
  });
}

test('failed session creation leaves its begin marker without inventing completion or dispatch', { timeout: 15_000 }, async t => {
  const fixture = serviceFixture(t, { failSession: true });
  const result = await fixture.send();
  assert.equal(result.ok, false);
  assert.match(result.error, /fixture session failure/);
  assert.deepEqual(fixture.counts(), { starts: 1, sends: 0 });
  assert.deepEqual(fixture.rows().map(row => row.phase),
    ['child-created', 'session-authorize-begin', 'session-authorize', ...failedReviewCapturePhases, 'session-create-begin']);
});
