import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import https from 'node:https';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync,
  rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createCredentialCleanupObligations } from './host-credential-cleanup.mjs';
import { resolveSystemExecutable, systemFileDigest } from './host-system-runtime.mjs';
import { createOpenCodeProxyCertificate } from '../../scripts/acp/opencode-credential-proxy.mjs';

const featureRoot = path.resolve("linux-features/acp-task-ui");
const binary = await resolveSystemExecutable('opencode');

function stageModules(stage) {
  for (const entry of readdirSync(path.resolve("scripts/acp"))) {
    if (!entry.endsWith(".mjs")) continue;
    const destination = path.join(stage, "acp", entry);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(path.resolve("scripts/acp", entry), destination);
  }
  cpSync(path.resolve("scripts/acp/schema"), path.join(stage, "acp/schema"),
    { recursive: true });
  copyFileSync(path.resolve("scripts/acp/schema-pin.json"),
    path.join(stage, "acp/schema-pin.json"));
  copyFileSync(path.resolve("scripts/acp/project-tools-client.c"),
    path.join(stage, "acp/project-tools-client.c"));
  for (const entry of ["host-opencode-oauth-launcher.mjs",
    "host-opencode-oauth-candidate.mjs",
    "host-opencode-oauth-credential-store.mjs",
    "host-system-runtime.mjs",
    "host-codex-connect-proxy.mjs"]) {
    copyFileSync(path.join(featureRoot, entry), path.join(stage, entry));
  }
}

test('OpenCode OAuth removes its seeded row without deleting session data', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'opencode-oauth-prune-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stage = path.join(root, 'stage'); mkdirSync(stage); stageModules(stage);
  const { removeOpenCodeOauthCredential, writeIsolatedOpenAiCredential } = await import(pathToFileURL(path.join(stage, 'host-opencode-oauth-launcher.mjs')).href);
  const { withOpenCodeSessionDirectoryAsync } = await import(pathToFileURL(path.join(stage, 'acp/opencode-adapter.mjs')).href);
  const home = path.join(root, 'home'), data = path.join(home, 'data/opencode');
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const db = path.join(data, 'opencode.db'), id = 'a0000000-0000-4000-8000-000000000000';
  execFileSync('/usr/bin/sqlite3', [db], { input: `CREATE TABLE credential(id TEXT, integration_id TEXT, label TEXT,
    value TEXT, connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session(marker TEXT); INSERT INTO session VALUES('preserved');` });
  chmodSync(db, 0o600);
  const before = statSync(db), identity = { dev: before.dev, ino: before.ino };
  await withOpenCodeSessionDirectoryAsync(home, ['data', 'opencode'], async (_directory, fd) =>
    writeIsolatedOpenAiCredential(fd, { access: 'synthetic-fixture', expires: Date.now() + 60000, accountId: 'fixture' }, id));
  const stored = execFileSync('/usr/bin/sqlite3', [db, 'SELECT value FROM credential;'], { encoding: 'utf8' });
  assert.doesNotMatch(stored, /synthetic-fixture/);
  assert.match(stored, /codex-desktop-provider-proxy-placeholder/);
  assert.equal(execFileSync('/usr/bin/sqlite3', [db, 'SELECT count(*) FROM credential;'], { encoding: 'utf8' }).trim(), '1');
  execFileSync('/usr/bin/sqlite3', [db, 'CREATE TRIGGER skip_delete BEFORE DELETE ON credential BEGIN SELECT RAISE(IGNORE); END;']);
  assert.equal(await removeOpenCodeOauthCredential(home, id, identity), false);
  assert.equal(execFileSync('/usr/bin/sqlite3', [db, 'SELECT count(*) FROM credential;'], { encoding: 'utf8' }).trim(), '1');
  execFileSync('/usr/bin/sqlite3', [db, 'DROP TRIGGER skip_delete;']);
  assert.equal(await removeOpenCodeOauthCredential(home, id, identity), true);
  assert.equal(execFileSync('/usr/bin/sqlite3', [db, 'SELECT count(*) FROM credential;'], { encoding: 'utf8' }).trim(), '0');
  assert.equal(execFileSync('/usr/bin/sqlite3', [db, 'SELECT marker FROM session;'], { encoding: 'utf8' }).trim(), 'preserved');
  assert.equal(await removeOpenCodeOauthCredential(home, id, { ...identity, ino: identity.ino + 1 }), false);
});

test('OpenCode Console OAuth projects a placeholder and exposes its models offline', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'opencode-console-test-'));
  const stage = path.join(root, 'stage'), catalogFile = path.join(root, 'models.json');
  mkdirSync(stage); stageModules(stage);
  const modelId = 'opencode/big-pickle';
  writeFileSync(catalogFile, JSON.stringify({ opencode: { id: 'opencode', name: 'OpenCode Zen',
    npm: '@ai-sdk/openai-compatible', api: 'https://opencode.ai/zen/v1', env: ['OPENCODE_API_KEY'],
    models: { 'big-pickle': { id: 'big-pickle', name: 'Big Pickle', reasoning: true,
      tool_call: true, modalities: { input: ['text'], output: ['text'] },
      limit: { context: 131072, output: 16384 }, cost: { input: 0, output: 0 } } } } }));
  const launcher = await import(pathToFileURL(path.join(stage, 'host-opencode-oauth-launcher.mjs')).href);
  const { AcpControlCore } = await import(pathToFileURL(path.join(stage, 'acp/core.mjs')).href);
  const { waitForOpenCodeSessionConfig } = await import(pathToFileURL(path.join(stage, 'acp/opencode-adapter.mjs')).href);
  const credential = { type: 'oauth-access', access: 'synthetic-console-access', expires: Date.now() + 3600000,
    methodID: 'device', metadata: { server: 'https://opencode.ai/console', accountID: 'account-fixture', orgID: 'org-fixture' } };
  let instance, core, job;
  t.after(async () => {
    try { if (job) await core.release(job.jobId); } catch {}
    try { core?.shutdown(); } catch {}
    if (instance) await instance.cleanup({ allowEscalated: true });
    rmSync(root, { recursive: true, force: true });
  });
  instance = await launcher.startOpenCodeOauthIsolatedCandidate({ binary, binarySha256: await systemFileDigest(binary),
    cliVersion: execFileSync(binary, ['--version'], { encoding: 'utf8' }).match(/\d+\.\d+\.\d+/)?.[0],
    providerId: 'opencode', modelId, credential, catalogFile, metadataOnly: true });
  const containment = await instance.attestContainment();
  assert.equal(containment.providerEgress.networkDisabled, true);
  assert.equal(containment.providerEgress.connectAuthority, 'opencode.ai:443');
  const stored = execFileSync('/usr/bin/sqlite3', [path.join(instance.usageHome, 'data/opencode/opencode.db'),
    "SELECT value FROM credential WHERE integration_id='opencode' AND active=1;"], { encoding: 'utf8' });
  assert.match(stored, /codex-desktop-provider-proxy-placeholder/);
  assert.doesNotMatch(stored, /synthetic-console-access/);
  core = new AcpControlCore({ transport: instance.transport,
    clock: { schedule: setTimeout, cancel: clearTimeout }, connectionId: 'console-test', coreInstanceId: 'console-test',
    hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close'] });
  await core.initialize();
  job = await core.createSession({ cwd: '/workspace' });
  job = await waitForOpenCodeSessionConfig(core, job, { mode: 'readonly-contributor', model: modelId });
  assert.ok(job.configSelections.some(option => option.id === 'model' &&
    option.options.some(model => model.value === modelId)));
  assert.equal(instance.providerEgress.acceptedConnections, 0);
});

test('OpenCode Console OAuth reaches only the selected synthetic provider through the credential proxy', { timeout: 45000 }, async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'opencode-console-e2e-'));
  const stage = path.join(root, 'stage'), catalogFile = path.join(root, 'models.json');
  mkdirSync(stage); stageModules(stage);
  const modelId = 'opencode/big-pickle', requests = [];
  writeFileSync(catalogFile, JSON.stringify({ opencode: { id: 'opencode', name: 'OpenCode Zen',
    npm: '@ai-sdk/openai-compatible', api: 'https://opencode.ai/zen/v1', env: ['OPENCODE_API_KEY'],
    models: { 'big-pickle': { id: 'big-pickle', name: 'Big Pickle', reasoning: true, tool_call: true,
      modalities: { input: ['text'], output: ['text'] },
      limit: { context: 131072, output: 16384 }, cost: { input: 0, output: 0 } } } } }));
  const cert = createOpenCodeProxyCertificate('opencode.ai');
  const server = https.createServer({ key: cert.key, cert: cert.certificate }, (request, response) => {
    let data = '';
    request.on('data', chunk => { data += chunk; });
    request.on('end', () => {
      requests.push({ path: request.url, authorization: request.headers.authorization, body: JSON.parse(data) });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const choice of [
        { index: 0, delta: { role: 'assistant', content: 'fixture reply' }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: 'stop' },
      ]) response.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk',
        created: 1, model: 'big-pickle', choices: [choice] }) + '\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const launcherFile = path.join(stage, 'host-opencode-oauth-launcher.mjs');
  const source = readFileSync(launcherFile, 'utf8');
  const originalImport = 'OPENCODE_PROXY_PLACEHOLDER, startOpenCodeCredentialProxy }';
  assert.ok(source.includes(originalImport));
  writeFileSync(launcherFile, source.replace(originalImport,
    'OPENCODE_PROXY_PLACEHOLDER, startOpenCodeCredentialProxy as startProxyOriginal }').replace(
    'const PROXY_AUTHORITIES =',
    `const startOpenCodeCredentialProxy = options => startProxyOriginal({ ...options, requestUpstream: (opts, callback) => ` +
    `https.request({ ...opts, hostname: '127.0.0.1', port: ${server.address().port}, servername: 'opencode.ai', ` +
    `ca: ${JSON.stringify(cert.certificate)} }, callback) });\nconst PROXY_AUTHORITIES =`)
    .replace('import { spawn } from "node:child_process";', 'import { spawn } from "node:child_process";\nimport https from "node:https";'));
  let instance, core, job;
  t.after(async () => {
    try { if (job) await core.release(job.jobId); } catch {}
    try { core?.shutdown(); } catch {}
    if (instance) await instance.cleanup({ allowEscalated: true });
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  const launcher = await import(pathToFileURL(launcherFile).href);
  const { AcpControlCore } = await import(pathToFileURL(path.join(stage, 'acp/core.mjs')).href);
  const { waitForOpenCodeSessionConfig } = await import(pathToFileURL(path.join(stage, 'acp/opencode-adapter.mjs')).href);
  instance = await launcher.startOpenCodeOauthIsolatedCandidate({ binary, binarySha256: await systemFileDigest(binary),
    cliVersion: execFileSync(binary, ['--version'], { encoding: 'utf8' }).match(/\d+\.\d+\.\d+/)?.[0],
    providerId: 'opencode', modelId, catalogFile, credential: { type: 'oauth-access',
      access: 'synthetic-console-access', expires: Date.now() + 3600000, methodID: 'device',
      metadata: { server: 'https://opencode.ai/console', accountID: 'account-fixture', orgID: 'org-fixture' } } });
  core = new AcpControlCore({ transport: instance.transport, clock: { schedule: setTimeout, cancel: clearTimeout },
    connectionId: 'console-proxy-test', coreInstanceId: 'console-proxy-test',
    hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close'],
    requestTimeoutMs: 15000, promptRequestTimeoutMs: 20000 });
  await core.initialize();
  job = await core.createSession({ cwd: '/workspace' });
  job = await waitForOpenCodeSessionConfig(core, job, { mode: 'readonly-contributor', model: modelId });
  assert.equal((await core.prompt(job.jobId, 'Respond briefly.')).outcome, 'SUCCEEDED');
  assert.ok(requests.length > 0);
  assert.ok(requests.every(request => request.authorization === 'Bearer synthetic-console-access'));
  assert.ok(requests.every(request => request.body.model === 'big-pickle'));
});

test('OpenCode OAuth crash recovery removes its recorded SQLite credential row', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'opencode-oauth-recovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stage = path.join(root, 'stage'); mkdirSync(stage); stageModules(stage);
  const { removeOpenCodeOauthCredential, writeIsolatedOpenAiCredential } = await import(pathToFileURL(path.join(stage, 'host-opencode-oauth-launcher.mjs')).href);
  const { withOpenCodeSessionDirectoryAsync } = await import(pathToFileURL(path.join(stage, 'acp/opencode-adapter.mjs')).href);
  const homesRoot = path.join(root, 'session-homes'), home = path.join(homesRoot, 'child');
  const data = path.join(home, 'data/opencode'), run = path.join(root, 'codex-desktop-acp-opencode-fixture');
  mkdirSync(data, { recursive: true, mode: 0o700 }); mkdirSync(run, { mode: 0o700 });
  const db = path.join(data, 'opencode.db'), id = 'a0000000-0000-4000-8000-000000000000';
  execFileSync('/usr/bin/sqlite3', [db], { input: `CREATE TABLE credential(id TEXT, integration_id TEXT, label TEXT,
    value TEXT, connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session(marker TEXT); INSERT INTO session VALUES('preserved');` });
  chmodSync(db, 0o600);
  const before = statSync(db), identity = { dev: before.dev, ino: before.ino };
  let boot = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', owner = '123';
  const manager = createCredentialCleanupObligations({ homesRoot, profile: 'opencode',
    readBootId: async () => boot, readProcessStart: async () => owner,
    removeDatabaseCredential: removeOpenCodeOauthCredential });
  const obligation = await manager.begin(home, run);
  await obligation.recordDatabase(id, identity);
  await withOpenCodeSessionDirectoryAsync(home, ['data', 'opencode'], async (_directory, fd) =>
    writeIsolatedOpenAiCredential(fd, { access: 'synthetic-fixture', expires: Date.now() + 60000, accountId: 'fixture' }, id));
  await obligation.advance('spawn-possible'); owner = null;
  assert.equal((await manager.recoverAll()).pending, 1);
  boot = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  assert.equal((await manager.recoverAll()).pending, 0);
  assert.equal(execFileSync('/usr/bin/sqlite3', [db, 'SELECT count(*) FROM credential;'], { encoding: 'utf8' }).trim(), '0');
  assert.equal(execFileSync('/usr/bin/sqlite3', [db, 'SELECT marker FROM session;'], { encoding: 'utf8' }).trim(), 'preserved');
});

test("OpenCode OAuth project launcher exposes managed diagnostics during prompt-free ACP readback", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "opencode-oauth-launcher-test-"));
  const stage = path.join(root, "stage");
  const projectRoot = path.join(root, 'project');
  const homesRoot = path.join(root, 'session-homes');
  const sessionHome = path.join(homesRoot, 'session-home');
  mkdirSync(stage); mkdirSync(projectRoot); mkdirSync(sessionHome, { recursive: true, mode: 0o700 });
  const credentialCleanup = createCredentialCleanupObligations({ homesRoot, profile: 'opencode' });
  let instance;
  try {
    stageModules(stage);
    const launcher = await import(pathToFileURL(path.join(stage,
      "host-opencode-oauth-launcher.mjs")).href);
    const { AcpControlCore } = await import(pathToFileURL(path.join(stage,
      "acp/core.mjs")).href);
    const { waitForOpenCodeSessionConfig } = await import(pathToFileURL(path.join(stage, 'acp/opencode-adapter.mjs')).href);
    const binarySha256 = createHash("sha256").update(readFileSync(binary)).digest("hex");
    const cliVersion = execFileSync(binary, ["--version"], { encoding: "utf8" })
      .trim().match(/^opencode v(\d+\.\d+\.\d+)$/)?.[1];
    assert.ok(cliVersion);
    instance = await launcher.startOpenCodeOauthIsolatedCandidate({
      binary, binarySha256, cliVersion, providerId: "xai",
      projectRoot, sessionHome, credentialCleanup,
      diagnostics: { request: async () => ({ ok: true }), close: async () => ({ closed: true }) },
      modelId: "xai/grok-4.7", credential: { type: "oauth-access",
        access: "synthetic-not-a-provider-token", expires: Date.now() + 60 * 60_000 },
    });
    const containment = await instance.attestContainment();
    assert.equal(containment.workspace, "project-readonly");
    assert.equal(instance.transport.projectToolsEnabled, true);
    assert.equal(instance.transport.projectToolsDiagnosticsEnabled, true);
    assert.equal(containment.directNetwork, "unavailable");
    assert.equal(containment.providerEgress.connectAuthority, "api.x.ai:443");
    assert.equal(containment.providerEgress.acceptedConnections, 0);
    const guestKey = readFileSync(path.join(sessionHome, 'data/opencode/provider-api-key'), 'utf8');
    assert.match(guestKey, /codex-desktop-provider-proxy-placeholder/);
    assert.doesNotMatch(guestKey, /synthetic-not-a-provider-token/);
    const core = new AcpControlCore({ transport: instance.transport,
      clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout },
      connectionId: "oauth-provider-free-test", coreInstanceId: "oauth-provider-free-test",
      hostCapabilities: ["session.new", "session.prompt", "session.cancel",
        "session.update", "session.close"], promptRequestTimeoutMs: 30_000 });
    let job;
    try {
      await core.initialize();
      job = await core.createSession({ cwd: "/workspace" });
      job = await waitForOpenCodeSessionConfig(core, job, { mode: 'readonly-contributor', model: 'xai/grok-4.7' });
      assert.equal(instance.isolatedStoreStatus.databaseCreated, true,
        "OpenCode v2 ACP should bootstrap its isolated SQLite store");
      assert.ok(job.configSelections.some((entry) => entry.id === "mode" &&
        entry.options?.some((option) => option.value === "readonly-contributor")));
      assert.ok(job.configSelections.some((entry) => entry.id === "model" &&
        entry.options?.some((option) => option.value === "xai/grok-4.7")));
    } finally {
      if (job) await core.release(job.jobId);
      core.shutdown();
    }
    const cleanup = await instance.cleanup();
    assert.equal(cleanup.runRootRemoved, true);
    assert.equal(cleanup.credentialRemoved, true);
    assert.equal(existsSync(path.join(sessionHome, 'data/opencode/opencode.db')), true,
      'cleanup preserves the session database');
    assert.equal(existsSync(path.join(sessionHome, 'data/opencode/provider-api-key')), false,
      'cleanup removes the projected credential');
    instance = null;
    assert.equal((await launcher.drainFailedOpenCodeOauthStartups()).confirmedEmpty, true);
  } finally {
    if (instance) await instance.cleanup({ allowEscalated: true });
    rmSync(root, { recursive: true });
  }
});

test('concurrent offline OpenCode sessions wait for their own configured mode and model', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'opencode-config-pressure-'));
  const stage = path.join(root, 'stage'); mkdirSync(stage);
  try {
    stageModules(stage);
    const { startOpenCodeOauthIsolatedCandidate } = await import(pathToFileURL(path.join(stage, 'host-opencode-oauth-launcher.mjs')).href);
    const binarySha256 = await systemFileDigest(binary);
    const cliVersion = execFileSync(binary, ['--version'], { encoding: 'utf8' }).match(/\d+\.\d+\.\d+/)?.[0];
    const { AcpControlCore } = await import(pathToFileURL(path.join(stage, 'acp/core.mjs')).href);
    const { waitForOpenCodeSessionConfig } = await import(pathToFileURL(path.join(stage, 'acp/opencode-adapter.mjs')).href);
    const results = await Promise.allSettled(Array.from({ length: 12 }, async (_, i) => {
      let instance, core, job;
      try {
        instance = await startOpenCodeOauthIsolatedCandidate({ binary,
          binarySha256, cliVersion,
          providerId: 'xai', modelId: 'xai/grok-4.7', metadataOnly: true,
          credential: { type: 'oauth-access', access: 'synthetic-pressure-no-provider-token', expires: Date.now() + 3600000 } });
        core = new AcpControlCore({ transport: instance.transport,
          clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout },
          connectionId: `pressure-${i}`, coreInstanceId: `pressure-${i}`,
          hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close'] });
        await core.initialize(); job = await core.createSession({ cwd: '/workspace' });
        const original = { jobId: job.jobId, sessionId: job.sessionId };
        job = await waitForOpenCodeSessionConfig(core, job, { mode: 'readonly-contributor', model: 'xai/grok-4.7' });
        assert.equal(job.jobId, original.jobId); assert.equal(job.sessionId, original.sessionId);
        const containment = await instance.attestContainment();
        assert.equal(containment.providerEgress.networkDisabled, true);
        assert.equal(containment.providerEgress.acceptedConnections, 0);
      } finally {
        if (job) try { await core.release(job.jobId); } catch {}
        try { core?.shutdown(); } catch {}
        if (instance) assert.equal((await instance.cleanup({ allowEscalated: true })).runRootRemoved, true);
      }
    }));
    assert.deepEqual(results.filter(r => r.status === 'rejected').map(r => String(r.reason)), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// This exercises the current installed CLI with a synthetic OAuth credential
// and asserts that no provider connection occurs.
test("additive OpenAI OAuth launcher projects access only and exposes selected ACP config", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "opencode-openai-oauth-test-"));
  const stage = path.join(root, "stage");
  mkdirSync(stage);
  let instance;
  try {
    stageModules(stage);
    const launcher = await import(pathToFileURL(path.join(stage,
      "host-opencode-oauth-launcher.mjs")).href);
    const { AcpControlCore } = await import(pathToFileURL(path.join(stage,
      "acp/core.mjs")).href);
    const binarySha256 = createHash("sha256").update(readFileSync(binary)).digest("hex");
    const cliVersion = execFileSync(binary, ["--version"], { encoding: "utf8" })
      .trim().match(/^opencode v(\d+\.\d+\.\d+)$/)?.[1];
    instance = await launcher.startOpenCodeOauthIsolatedCandidate({
      binary, binarySha256, cliVersion, providerId: "openai",
      modelId: "openai/gpt-5.6-luna", credential: { type: "oauth-access",
        access: "synthetic-not-a-provider-token", accountId: "account-fixture",
        expires: Date.now() + 60 * 60_000 },
    });
    const containment = await instance.attestContainment();
    assert.equal(containment.providerEgress.connectAuthority, "chatgpt.com:443");
    assert.equal(containment.providerEgress.acceptedConnections, 0);
    const storedOauth = execFileSync('/usr/bin/sqlite3', [path.join(instance.usageHome, 'data/opencode/opencode.db'),
      "SELECT value FROM credential WHERE integration_id = 'openai';"], { encoding: 'utf8' });
    assert.match(storedOauth, /codex-desktop-provider-proxy-placeholder/);
    assert.doesNotMatch(storedOauth, /synthetic-not-a-provider-token/);
    const core = new AcpControlCore({ transport: instance.transport,
      clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout },
      connectionId: "openai-oauth-provider-free-test",
      coreInstanceId: "openai-oauth-provider-free-test",
      hostCapabilities: ["session.new", "session.prompt", "session.cancel",
        "session.update", "session.close"], promptRequestTimeoutMs: 30_000 });
    let job;
    try {
      await core.initialize();
      job = await core.createSession({ cwd: "/workspace" });
      assert.equal(instance.isolatedStoreStatus.databaseCreated, true,
        "OpenCode v2 OpenAI ACP should bootstrap its isolated SQLite store");
      assert.ok(job.configSelections.some((entry) => entry.id === "model" &&
        entry.options?.some((option) => option.value === "openai/gpt-5.6-luna")));
      assert.ok(job.configSelections.some((entry) => entry.id === "mode" &&
        entry.options?.some((option) => option.value === "readonly-contributor")));
    } finally {
      if (job) await core.release(job.jobId);
      core.shutdown();
    }
    assert.equal((await instance.cleanup()).runRootRemoved, true);
    instance = null;
    assert.equal((await launcher.drainFailedOpenCodeOauthStartups()).confirmedEmpty, true);
  } finally {
    if (instance) await instance.cleanup({ allowEscalated: true });
    rmSync(root, { recursive: true });
  }
});

test('OpenAI OAuth sends its host-only access through the broker to a synthetic provider', { timeout: 45000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'opencode-openai-broker-'));
  const stage = path.join(root, 'stage'); mkdirSync(stage);
  const pair = createOpenCodeProxyCertificate('chatgpt.com');
  const observed = [];
  const server = https.createServer({ key: pair.key, cert: pair.certificate }, (request, response) => {
    let body = ''; request.setEncoding('utf8'); request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      observed.push({ authorization: request.headers.authorization, path: request.url, body });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const output = { id: 'msg_fixture', type: 'message', status: 'completed', role: 'assistant',
        content: [{ type: 'output_text', text: 'OK', annotations: [] }] };
      const events = [
        { type: 'response.created', response: { id: 'resp_fixture', object: 'response', status: 'in_progress', model: 'gpt-5.6-luna', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...output, status: 'in_progress', content: [] } },
        { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: output.id, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: output.id, delta: 'OK' },
        { type: 'response.output_text.done', output_index: 0, content_index: 0, item_id: output.id, text: 'OK' },
        { type: 'response.output_item.done', output_index: 0, item: output },
        { type: 'response.completed', response: { id: 'resp_fixture', object: 'response', status: 'completed', model: 'gpt-5.6-luna', output: [output],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ];
      for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let instance, core, job;
  try {
    stageModules(stage);
    const proxyFile = path.join(stage, 'acp/opencode-credential-proxy.mjs');
    const original = readFileSync(proxyFile, 'utf8');
    const modified = original.replace('requestUpstream = https.request, connectUpstream = tlsConnect } = {}) {',
      "requestUpstream = globalThis[Symbol.for('opencode.fixture.request')], connectUpstream = tlsConnect } = {}) {");
    assert.notEqual(modified, original); writeFileSync(proxyFile, modified);
    globalThis[Symbol.for('opencode.fixture.request')] = (options, callback) => https.request({ ...options,
      hostname: '127.0.0.1', port: server.address().port, servername: 'chatgpt.com', ca: pair.certificate }, callback);
    const launcher = await import(pathToFileURL(path.join(stage, 'host-opencode-oauth-launcher.mjs')).href);
    const { AcpControlCore } = await import(pathToFileURL(path.join(stage, 'acp/core.mjs')).href);
    instance = await launcher.startOpenCodeOauthIsolatedCandidate({ binary, binarySha256: await systemFileDigest(binary),
      cliVersion: execFileSync(binary, ['--version'], { encoding: 'utf8' }).match(/\d+\.\d+\.\d+/)[0],
      providerId: 'openai', modelId: 'openai/gpt-5.6-luna', credential: { type: 'oauth-access',
        access: 'synthetic-host-only-secret', accountId: 'account-fixture', expires: Date.now() + 60 * 60_000 } });
    core = new AcpControlCore({ transport: instance.transport, clock: { schedule: setTimeout, cancel: clearTimeout },
      connectionId: 'openai-broker-test', coreInstanceId: 'openai-broker-test',
      hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close'],
      requestTimeoutMs: 15000, promptRequestTimeoutMs: 25000 });
    await core.initialize();
    job = await core.createSession({ cwd: '/workspace' });
    const { waitForOpenCodeSessionConfig } = await import(pathToFileURL(path.join(stage, 'acp/opencode-adapter.mjs')).href);
    job = await waitForOpenCodeSessionConfig(core, job, { mode: 'readonly-contributor', model: 'openai/gpt-5.6-luna' });
    const terminal = await core.prompt(job.jobId, 'Synthetic verification.');
    assert.equal(terminal.outcome, 'SUCCEEDED');
    assert.ok(observed.length > 0);
    assert.ok(observed.every(entry => entry.path === '/backend-api/codex/responses' &&
      entry.authorization === 'Bearer synthetic-host-only-secret'));
  } finally {
    if (job) try { await core.release(job.jobId); } catch {}
    try { core?.shutdown(); } catch {}
    if (instance) await instance.cleanup({ allowEscalated: true });
    delete globalThis[Symbol.for('opencode.fixture.request')];
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});
