// The owner's shared-browser selection belongs to the same turn submission as
// the agent selection. These tests install the real renderer bridge in a VM
// with a recording host-request fixture and prove two things: the selection
// crosses to the host unchanged, and a malformed selection is refused in the
// renderer instead of reaching the host.
//
// The host fixture refuses every request, so nothing here starts a sandbox, a
// browser or a child task. The host-side handling of the committed selection
// is covered by the child-task service suite.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const { rendererBridgeSource } = require('./host-renderer-bridge.js');
const { ROUTES } = require('./host-main-bridge.js');

const CONFIG = Object.freeze({
  kind: 'test-agent', modelId: 'test-model', effortId: 'high',
  catalogRevision: 'a'.repeat(64), runtimeRevision: 'b'.repeat(64),
});
const BROWSER_TUPLES = Object.freeze([{ kind: 'test-agent', modelId: 'test-model', effortId: 'high' }]);
const TRUSTED_HOST = Object.freeze({ accessMode: 'trusted-full-host', routeId: 'test-agent-trusted-host' });

// Installs the generated bridge with every host request recorded. Values from
// the VM realm are compared through JSON, so the assertions never depend on
// the realm's object prototypes.
function installBridge(respond = () => ({ ok: false, error: 'fixture host refused the request' })) {
  const source = rendererBridgeSource({
    requestAsset: 'request-fixture.js',
    requestExportName: 'createHostRequest',
    requestModuleId: 'request-fixture-module',
    requestChunkId: 0,
    requireName: '__fixtureRequire',
    initialEnabledForTests: true,
  });
  const calls = [];
  const sandbox = {
    console: { warn() {}, error() {}, log() {} },
    document: { addEventListener() {}, dispatchEvent() {} },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => ({ unref() {} }),
    clearInterval() {},
    Event: class { constructor(type) { this.type = type; } },
  };
  sandbox.__fixtureRequire = () => ({
    createHostRequest: (route, { params }) => {
      calls.push({ route, params });
      return Promise.resolve(respond(route, params));
    },
  });
  sandbox.__fixtureRequire.e = () => Promise.resolve();
  vm.runInNewContext(source, sandbox);
  const bridge = sandbox.__codexLinuxAcpTaskUiBridge;
  assert.ok(bridge && typeof bridge.prepareGrant === 'function', 'the bridge installs a prepare route');
  assert.ok(typeof bridge.grantCommit === 'function', 'the bridge installs a commit route');
  return { bridge, calls };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

// The bridge also refreshes its agent inventory in the background, so only the
// grant routes are compared here.
function grantCalls(calls) {
  return calls.filter((call) => call.route === ROUTES.prepareGrant || call.route === ROUTES.grantCommit);
}

test('the owner browser selection crosses to the host with the turn submission', async () => {
  const { bridge, calls } = installBridge();
  const result = await bridge.prepareGrant({
    conversationId: 'task', agentKinds: ['test-agent'], agentConfigs: [CONFIG], diagnostics: [],
    browserAgents: BROWSER_TUPLES,
    trustedHost: { ...TRUSTED_HOST, sharedBrowser: true },
  });
  assert.equal(typeof result.error, 'string', 'the fixture host refuses the preparation');
  const grants = grantCalls(calls);
  assert.equal(grants.length, 1, 'the preparation reaches the host once');
  assert.equal(grants[0].route, ROUTES.prepareGrant);
  assert.deepEqual(plain(grants[0].params.browserAgents), BROWSER_TUPLES);
  assert.equal(grants[0].params.trustedHost.sharedBrowser, true);
});

test('a per-model trusted-host selection carries the shared-browser grant', async () => {
  const { bridge, calls } = installBridge();
  await bridge.prepareGrant({
    conversationId: 'task', agentKinds: ['test-agent'], agentConfigs: [CONFIG], diagnostics: [],
    browserAgents: BROWSER_TUPLES,
    trustedHosts: [{ agentKind: 'test-agent', modelId: 'test-model', effortId: 'high',
      ...TRUSTED_HOST, sharedBrowser: true }],
  });
  const grants = grantCalls(calls);
  assert.equal(grants.length, 1);
  assert.equal(grants[0].params.trustedHosts.length, 1);
  assert.equal(grants[0].params.trustedHosts[0].sharedBrowser, true);
  assert.deepEqual(plain(grants[0].params.browserAgents), BROWSER_TUPLES);
});

test('a selection without a browser grant carries no browser tuples', async () => {
  const { bridge, calls } = installBridge();
  await bridge.prepareGrant({
    conversationId: 'task', agentKinds: ['test-agent'], agentConfigs: [CONFIG], diagnostics: [],
  });
  const grants = grantCalls(calls);
  assert.equal(grants.length, 1);
  assert.deepEqual(plain(grants[0].params.browserAgents), []);
  assert.equal(grants[0].params.trustedHost, null);
});

test('a malformed browser selection is refused in the renderer and never reaches the host', async () => {
  const { bridge, calls } = installBridge();
  const malformed = [
    { browserAgents: [{ kind: 'test-agent', modelId: 'test-model' }] },
    { browserAgents: [{ kind: 'test-agent', modelId: 'test-model', effortId: 'high', extra: 1 }] },
    { browserAgents: [{ kind: 'test-agent', modelId: 'test-model', effortId: 'high' },
      { kind: 'test-agent', modelId: 'test-model', effortId: 'high' }] },
    { browserAgents: 'yes' },
    { browserAgents: [{ kind: 'TEST-AGENT', modelId: 'test-model', effortId: 'high' }] },
    { browserAgents: [{ kind: 'test-agent', modelId: 'test-model', effortId: 'high' }],
      trustedHost: { ...TRUSTED_HOST, sharedBrowser: 'yes' } },
    { browserAgents: [{ kind: 'test-agent', modelId: 'test-model', effortId: 'high' }],
      trustedHosts: [{ agentKind: 'test-agent', modelId: 'test-model', effortId: 'high',
        ...TRUSTED_HOST, sharedBrowser: 'yes' }] },
  ];
  for (const payload of malformed) {
    const result = await bridge.prepareGrant({
      conversationId: 'task', agentKinds: ['test-agent'], agentConfigs: [CONFIG], diagnostics: [], ...payload,
    });
    assert.equal(typeof result.error, 'string',
      `the malformed selection is refused: ${JSON.stringify(payload)}`);
    assert.equal(grantCalls(calls).length, 0, 'the malformed selection never reaches the host');
  }
});

test('the commit carries the same browser selection the host prepared', async () => {
  const { bridge, calls } = installBridge();
  const result = await bridge.grantCommit({
    conversationId: 'task', threadId: 'task', turnId: 'turn', intentId: 'intent',
    agentKinds: ['test-agent'], agentConfigs: [CONFIG], diagnostics: [],
    browserAgents: BROWSER_TUPLES,
    trustedHost: { ...TRUSTED_HOST, sharedBrowser: true },
  });
  assert.equal(typeof result.error, 'string', 'the fixture host refuses the commit');
  const grants = grantCalls(calls);
  assert.equal(grants.length, 1, 'the commit reaches the host once');
  assert.equal(grants[0].route, ROUTES.grantCommit);
  assert.deepEqual(plain(grants[0].params.browserAgents), BROWSER_TUPLES);
  assert.equal(grants[0].params.trustedHost.sharedBrowser, true);
});

test('a malformed browser selection is refused at the commit too', async () => {
  const { bridge, calls } = installBridge();
  const result = await bridge.grantCommit({
    conversationId: 'task', threadId: 'task', turnId: 'turn', intentId: 'intent',
    agentKinds: ['test-agent'], agentConfigs: [CONFIG], diagnostics: [],
    browserAgents: [{ kind: 'test-agent', modelId: 'test-model' }],
  });
  assert.equal(typeof result.error, 'string');
  assert.equal(grantCalls(calls).length, 0, 'the malformed commit never reaches the host');
});

test('a host that does not confirm the exact browser tuples is refused', async () => {
  const other = [{ kind: 'test-agent', modelId: 'other-model', effortId: 'high' }];
  const prepared = await (async () => {
    const { bridge } = installBridge(() => ({
      ok: true, json: { prepared: true, intentId: 'intent', expiresAtMs: Date.now() + 60_000,
        browserAgents: other },
    }));
    return bridge.prepareGrant({
      conversationId: 'task', agentKinds: ['test-agent'], agentConfigs: [CONFIG], diagnostics: [],
      browserAgents: BROWSER_TUPLES,
    });
  })();
  assert.equal(typeof prepared.error, 'string');
  assert.match(prepared.error, /did not confirm/u);

  const committed = await (async () => {
    const { bridge } = installBridge(() => ({
      ok: true, json: { committed: true, threadId: 'task', turnId: 'turn', browserAgents: other },
    }));
    return bridge.grantCommit({
      conversationId: 'task', threadId: 'task', turnId: 'turn', intentId: 'intent',
      agentKinds: ['test-agent'], agentConfigs: [CONFIG], diagnostics: [],
      browserAgents: BROWSER_TUPLES,
    });
  })();
  assert.equal(typeof committed.error, 'string');
  assert.match(committed.error, /did not confirm/u);
});

test('the confirmed browser tuples are returned to the panel', async () => {
  const echo = {
    diagnostics: [], councilSelectionScope: 'turn', agentKinds: ['test-agent'],
    agentConfigs: [{ kind: 'test-agent', modelId: 'test-model', effortId: 'high',
      catalogRevision: CONFIG.catalogRevision, runtimeRevision: CONFIG.runtimeRevision }],
    selectionGroups: [], trustedHost: null, trustedHosts: [], browserAgents: BROWSER_TUPLES,
  };
  const { bridge } = installBridge((route) => ({
    ok: true, json: route === ROUTES.prepareGrant
      ? { ...echo, prepared: true, intentId: 'intent', expiresAtMs: 1_700_000_000_000 }
      : { ...echo, committed: true, threadId: 'task', turnId: 'turn' },
  }));
  const prepared = await bridge.prepareGrant({
    conversationId: 'task', agentKinds: ['test-agent'], agentConfigs: [CONFIG], diagnostics: [],
    browserAgents: BROWSER_TUPLES,
  });
  assert.equal(prepared.prepared, true, prepared.error);
  assert.deepEqual(plain(prepared.browserAgents), BROWSER_TUPLES);
  const committed = await bridge.grantCommit({
    conversationId: 'task', threadId: 'task', turnId: 'turn', intentId: 'intent',
    agentKinds: ['test-agent'], agentConfigs: [CONFIG], diagnostics: [],
    browserAgents: BROWSER_TUPLES,
  });
  assert.equal(committed.committed, true, committed.error);
  assert.deepEqual(plain(committed.browserAgents), BROWSER_TUPLES);
});
