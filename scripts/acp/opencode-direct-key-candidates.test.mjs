import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DIRECT_KEY_CANDIDATES, buildDirectKeyCandidateConfig, buildInstalledDirectKeyCandidateConfig,
  requireDirectKeyCandidate, parseDirectKeySqliteRows, readDirectKeyCredential,
  readInstalledDirectKeyCredential, requireInstalledDirectKeyCandidate,
  inspectInstalledCredentialKind } from "./opencode-direct-key-candidates.mjs";
import { startPinnedConnectProxy } from "./meta-connect-proxy.mjs";

function request(socketPath, authority) {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let response = "";
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.end(
      `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`,
    ));
    socket.on("data", (chunk) => { response += chunk; });
    socket.once("end", () => resolve(response));
    socket.once("error", reject);
  });
}

test("direct-key models keep exact provider, model, and endpoint identities", () => {
  assert.deepEqual(Object.keys(DIRECT_KEY_CANDIDATES).sort(), ["alibaba-token-plan", "deepseek", "kimi-code-plan-global", "longcat", "minimax-coding-plan", "opencode", "opencode-go", "xiaomi-token-plan-sgp", "zai-coding-plan"]);
  assert.throws(() => requireDirectKeyCandidate("xai", "xai/grok-4.6"));
  assert.equal(requireDirectKeyCandidate("deepseek", "deepseek/new-model").model, "deepseek/new-model");
  for (const [provider, route] of Object.entries(DIRECT_KEY_CANDIDATES)) {
    const model = provider + '/fixture-model';
    const config = buildDirectKeyCandidateConfig(provider, model);
    assert.deepEqual(Object.keys(config.providers), [provider]);
    assert.equal(config.model, model);
    assert.equal(config.providers[provider].settings.apiKey, "{file:/data/opencode/provider-api-key}");
    assert.equal(config.providers[provider].settings.baseURL ?? null, route.baseURL);
    assert.equal(config.permissions[0].effect, "deny");
  }
});

test('direct-key ACP catalog carries current CLI models for its provider only', () => {
  const config = buildDirectKeyCandidateConfig('opencode-go', 'opencode-go/current', [
    'opencode-go/current', 'opencode-go/new-model', 'longcat/other-provider',
  ]);
  assert.deepEqual(Object.keys(config.providers['opencode-go'].models).sort(), ['current', 'new-model']);
  assert.equal(config.providers['opencode-go'].models['new-model'].modelID, 'new-model');
  assert.throws(() => buildDirectKeyCandidateConfig('opencode-go', 'opencode-go/current', ['opencode-go/../bad']));
  assert.equal(requireDirectKeyCandidate('longcat', 'longcat/new').authority, 'api.longcat.chat:443');
});

test('Kimi Global keeps its credential and endpoint without overriding catalog efforts', () => {
  const provider = 'kimi-code-plan-global', model = provider + '/kimi-for-coding';
  const candidate = requireDirectKeyCandidate(provider, model);
  assert.equal(candidate.authority, 'api.kimi.ai:443');
  const regular = buildDirectKeyCandidateConfig(provider, model).providers[provider];
  assert.equal(regular.settings.baseURL, 'https://api.kimi.ai/coding/v1');
  assert.equal(regular.models['kimi-for-coding'].variants, undefined);
  const highspeed = buildDirectKeyCandidateConfig(provider, provider + '/kimi-for-coding-highspeed').providers[provider];
  assert.equal(highspeed.models['kimi-for-coding-highspeed'].variants, undefined);
  assert.throws(() => requireDirectKeyCandidate('kimi-code-plan-cn', model));
  assert.throws(() => requireDirectKeyCandidate(provider, 'kimi-code-plan-cn/kimi-for-coding'));
  assert.equal(requireDirectKeyCandidate(provider, provider + '/unknown').model, provider + '/unknown');
});

test("Go config retains the selected model while all Go models share only the Go key and endpoint", () => {
  for (const model of ["opencode-go/deepseek-v4.1-flash", "opencode-go/kimi-k3",
    "opencode-go/mimo-v2.6-pro", "opencode-go/glm-5.3-flash", "opencode-go/new-model"]) {
    const config = buildDirectKeyCandidateConfig("opencode-go", model);
    assert.equal(config.model, model);
    assert.deepEqual(Object.keys(config.providers), ["opencode-go"]);
    assert.deepEqual(Object.keys(config.providers["opencode-go"].models), [model.slice(12)]);
    assert.equal(config.providers["opencode-go"].models[model.slice(12)].modelID, model.slice(12));
    assert.equal(config.providers["opencode-go"].settings.baseURL, "https://opencode.ai/zen/go/v1");
  }
  for (const model of ["opencode-go/kimi-k3#max", "deepseek/deepseek-v4-flash"])
    assert.throws(() => requireDirectKeyCandidate("opencode-go", model));
});

test("Xiaomi config projects the selected token-plan model without overriding catalog efforts", () => {
  assert.equal(DIRECT_KEY_CANDIDATES["xiaomi-token-plan-sgp"].credentialStore, "sqlite");
  for (const model of ["xiaomi-token-plan-sgp/mimo-v2.6-pro", "xiaomi-token-plan-sgp/mimo-v2.6-flash"]) {
    const config = buildDirectKeyCandidateConfig("xiaomi-token-plan-sgp", model);
    assert.equal(config.model, model);
    assert.deepEqual(Object.keys(config.providers), ["xiaomi-token-plan-sgp"]);
    assert.equal(config.providers["xiaomi-token-plan-sgp"].settings.baseURL,
      "https://token-plan-sgp.xiaomimimo.com/v1");
    const short = model.slice("xiaomi-token-plan-sgp/".length);
    assert.deepEqual(Object.keys(config.providers["xiaomi-token-plan-sgp"].models), [short]);
    assert.equal(config.providers["xiaomi-token-plan-sgp"].models[short].variants, undefined);
  }
  for (const model of ["xiaomi-token-plan-sgp/mimo-v2.6-pro#max",
    "opencode-go/mimo-v2.6-pro"])
    assert.throws(() => requireDirectKeyCandidate("xiaomi-token-plan-sgp", model));
});

test("SQLite selection requires exactly one bounded API row and rejects OAuth or ambiguity", () => {
  const hex = (value) => Buffer.from(JSON.stringify(value)).toString("hex").toUpperCase();
  for (const type of ["api", "key"]) {
    const row = hex({ type, key: "synthetic-key", access: "must-not-project", metadata: { other: true } });
    assert.deepEqual(parseDirectKeySqliteRows("opencode-go", row + "\n"), { type: "key", key: "synthetic-key" });
    assert.throws(() => parseDirectKeySqliteRows("opencode-go", row + "\n" + row));
  }
  for (const value of ["", "GG", "A", hex({ type: "oauth", access: "synthetic" }),
    hex({ type: "key", key: "" }), hex({ type: "key", key: "a\0b" }), hex({ type: "key", key: "x".repeat(65_537) })])
    assert.throws(() => parseDirectKeySqliteRows("opencode-go", value));
  assert.throws(() => parseDirectKeySqliteRows("deepseek", hex({ type: "api", key: "synthetic" })));
  assert.throws(() => parseDirectKeySqliteRows("unrelated-provider", hex({ type: "key", key: "synthetic" })));
});

test('Alibaba Token Plan keeps its endpoint without restricting model efforts', () => {
  for (const short of ['deepseek-v4.1-flash-1017', 'glm-5.3', 'qwen3.8-flash', 'qwen3.8-max']) {
    const model = 'alibaba-token-plan/' + short;
    const route = requireDirectKeyCandidate('alibaba-token-plan', model);
    assert.equal(route.credentialStore, 'sqlite');
    assert.equal(route.authority, 'token-plan.ap-southeast-1.maas.aliyuncs.com:443');
    const config = buildDirectKeyCandidateConfig('alibaba-token-plan', model);
    assert.deepEqual(Object.keys(config.providers), ['alibaba-token-plan']);
    const provider = config.providers['alibaba-token-plan'];
    assert.equal(provider.settings.baseURL, 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1');
    assert.deepEqual(Object.keys(provider.models), [short]);
    assert.equal(provider.models[short].variants, undefined);
  }
  assert.equal(requireDirectKeyCandidate('alibaba-token-plan', 'alibaba-token-plan/qwen3.8-max-preview').model,
    'alibaba-token-plan/qwen3.8-max-preview');
  assert.throws(() => requireDirectKeyCandidate('alibaba-token-plan', 'opencode-go/glm-5.3'));
  const row = Buffer.from(JSON.stringify({ type: 'key', key: 'synthetic-key' })).toString('hex').toUpperCase();
  assert.deepEqual(parseDirectKeySqliteRows('alibaba-token-plan', row), { type: 'key', key: 'synthetic-key' });
  assert.throws(() => parseDirectKeySqliteRows('alibaba-token-plan', row + '\n' + row));
});

test("each direct-key proxy refuses the other provider authorities without upstream access", async () => {
  for (const route of Object.values(DIRECT_KEY_CANDIDATES)) {
    const root = mkdtempSync(join(tmpdir(), "acp-direct-key-proxy-test-"));
    chmodSync(root, 0o700);
    const socketPath = join(root, "proxy.sock");
    const proxy = await startPinnedConnectProxy({ socketPath, connectAuthority: route.authority });
    try {
      for (const other of Object.values(DIRECT_KEY_CANDIDATES)) {
        if (other.authority === route.authority) continue;
        assert.match(await request(socketPath, other.authority), /403 Forbidden/);
      }
      assert.match(await request(socketPath, "api.x.ai:443"), /403 Forbidden/);
      assert.match(await request(socketPath, "api.kimi.com:443"), /403 Forbidden/);
      assert.equal(proxy.snapshot().acceptedConnections, 0);
      assert.equal(proxy.snapshot().connectAuthority, route.authority);
      assert.equal((await proxy.close()).socketRemoved, true);
    } finally {
      await proxy.close();
      rmSync(root, { recursive: true });
    }
  }
});

test("pinned SQLite projection selects only the active Go API key and rejects duplicates or symlink stores", async () => {
  const root = mkdtempSync(join(tmpdir(), "go-key-fixture-"));
  const dbPath = join(root, "opencode.db");
  const sql = (statement) => execFileSync("/usr/bin/sqlite3", [dbPath, statement], { stdio: "ignore" });
  const row = (id, active, value) => sql(`insert into credential values('${id}',${active},cast(X'${Buffer.from(JSON.stringify(value)).toString("hex")}' as text));`);
  try {
    sql("create table credential(integration_id text, active integer, value text);");
    row("opencode-go", 0, { type: "api", key: "inactive-synthetic" });
    row("deepseek", 1, { type: "key", key: "unrelated-synthetic" });
    await assert.rejects(readDirectKeyCredential("opencode-go", { dbPath }));
    row("opencode-go", 1, { type: "api", key: "selected-synthetic", access: "must-not-project" });
    assert.deepEqual(await readDirectKeyCredential("opencode-go", { dbPath, authFile: "/never-read" }),
      { type: "key", key: "selected-synthetic" });
    const alias = join(root, "alias.db"); symlinkSync(dbPath, alias);
    await assert.rejects(readDirectKeyCredential("opencode-go", { dbPath: alias }));
    row("opencode-go", 1, { type: "api", key: "duplicate-synthetic" });
    await assert.rejects(readDirectKeyCredential("opencode-go", { dbPath }));
  } finally { rmSync(root, { recursive: true }); }
});

test('MiniMax Flash 3.1 has its own selected key without overriding catalog efforts', () => {
  const provider='minimax-coding-plan', model='minimax-coding-plan/MiniMax-M3.1-Flash';
  const candidate=requireDirectKeyCandidate(provider,model);
  assert.equal(candidate.credentialStore,'sqlite');assert.equal(candidate.authority,'api.minimax.io:443');
  const config=buildDirectKeyCandidateConfig(provider,model);
  assert.equal(config.providers[provider].settings.baseURL,'https://api.minimax.io/anthropic/v1');
  assert.equal(config.providers[provider].models['MiniMax-M3.1-Flash'].variants, undefined);
  assert.throws(()=>requireDirectKeyCandidate(provider,'minimax/MiniMax-M3.1-Flash'));
  assert.equal(requireDirectKeyCandidate(provider,'minimax-coding-plan/MiniMax-M3.1-Flash-Preview').model,
    'minimax-coding-plan/MiniMax-M3.1-Flash-Preview');
});


test('OpenCode Zen uses its own configured endpoint and model IDs', () => {
  const config = buildDirectKeyCandidateConfig('opencode', 'opencode/big-pickle', [
    'opencode/big-pickle', 'opencode/beam-free', 'opencode-go/other']);
  assert.equal(config.providers.opencode.settings.baseURL, 'https://opencode.ai/zen/v1');
  assert.deepEqual(Object.keys(config.providers.opencode.models).sort(), ['beam-free', 'big-pickle']);
});

test('an installed arbitrary provider route revalidates its exact endpoint and model', () => {
  const descriptor = { provider: 'arbitrary-owner-provider', authority: 'api.example.com:443',
    baseURL: 'https://api.example.com/v1', env: ['ARBITRARY_API_KEY'],
    npm: '@ai-sdk/openai-compatible' };
  const candidate = requireInstalledDirectKeyCandidate('arbitrary-owner-provider',
    'arbitrary-owner-provider/new-model', descriptor);
  assert.equal(candidate.authority, 'api.example.com:443');
  assert.equal(candidate.baseURL, 'https://api.example.com/v1');
  assert.deepEqual(candidate.env, ['ARBITRARY_API_KEY']);
  assert.equal(candidate.npm, '@ai-sdk/openai-compatible');
  const config = buildInstalledDirectKeyCandidateConfig('arbitrary-owner-provider',
    'arbitrary-owner-provider/new-model', descriptor,
    ['arbitrary-owner-provider/new-model', 'arbitrary-owner-provider/second', 'other-provider/ignored']);
  assert.deepEqual(Object.keys(config.providers), ['arbitrary-owner-provider']);
  assert.equal(config.providers['arbitrary-owner-provider'].settings.baseURL, 'https://api.example.com/v1');
  assert.equal(config.providers['arbitrary-owner-provider'].npm, '@ai-sdk/openai-compatible');
  assert.deepEqual(Object.keys(config.providers['arbitrary-owner-provider'].models).sort(),
    ['new-model', 'second']);
  for (const invalid of [
    { ...descriptor, authority: 'other.example.com:443' },
    { ...descriptor, baseURL: 'http://api.example.com/v1' },
    { ...descriptor, baseURL: 'https://user:pass@api.example.com/v1' },
    { ...descriptor, baseURL: 'https://api.example.com:8443/v1' },
    { ...descriptor, env: ['lowercase'] },
  ]) assert.throws(() => requireInstalledDirectKeyCandidate('arbitrary-owner-provider',
    'arbitrary-owner-provider/new-model', invalid));
  assert.throws(() => requireInstalledDirectKeyCandidate('arbitrary-owner-provider',
    'other-provider/new-model', descriptor));
});

test('installed credentials resolve one bounded key across SQLite, environment, and auth without logging', async () => {
  const root = mkdtempSync(join(tmpdir(), 'installed-key-fixture-'));
  const dbPath = join(root, 'opencode.db');
  const authFile = join(root, 'auth.json');
  const sql = (statement) => execFileSync('/usr/bin/sqlite3', [dbPath, statement], { stdio: 'ignore' });
  const row = (id, active, value) => sql(`insert into credential values('${id}',${active},cast(X'${Buffer.from(JSON.stringify(value)).toString('hex')}' as text));`);
  const candidate = (provider, env = []) => requireInstalledDirectKeyCandidate(provider, `${provider}/model`, {
    provider, authority: 'api.example.com:443', baseURL: 'https://api.example.com/v1', env });
  try {
    sql('create table credential(integration_id text, active integer, value text);');
    row('sqlite-provider', 1, { type: 'key', key: 'sqlite-synthetic' });
    assert.deepEqual(await readInstalledDirectKeyCredential(candidate('sqlite-provider'), { dbPath, authFile }),
      { type: 'key', key: 'sqlite-synthetic' });
    assert.deepEqual(await readInstalledDirectKeyCredential(candidate('env-provider', ['FIRST_KEY', 'SECOND_KEY']),
      { dbPath, authFile, env: { FIRST_KEY: 'env-synthetic' } }), { type: 'key', key: 'env-synthetic' });
    await assert.rejects(readInstalledDirectKeyCredential(candidate('env-provider', ['FIRST_KEY', 'SECOND_KEY']),
      { dbPath, authFile, env: { FIRST_KEY: 'one', SECOND_KEY: 'two' } }), /multiple environment credentials/);
    row('env-provider', 1, { type: 'key', key: 'db-must-not-win' });
    const environmentOnly = requireInstalledDirectKeyCandidate('env-provider', 'env-provider/model', {
      provider: 'env-provider', authority: 'api.example.com:443',
      baseURL: 'https://api.example.com/v1', env: ['FIRST_KEY'], credentialSource: 'environment' });
    assert.deepEqual(await readInstalledDirectKeyCredential(environmentOnly,
      { dbPath, authFile, env: { FIRST_KEY: 'effective-env-key' } }),
    { type: 'key', key: 'effective-env-key' });
    await assert.rejects(readInstalledDirectKeyCredential(environmentOnly,
      { dbPath, authFile, env: {} }), /environment credential/);
    writeFileSync(authFile, JSON.stringify({
      'auth-provider': { type: 'api', key: 'auth-synthetic' } }), { mode: 0o600 });
    assert.deepEqual(await readInstalledDirectKeyCredential(candidate('auth-provider'), { dbPath, authFile }),
      { type: 'key', key: 'auth-synthetic' });
    row('oauth-provider', 1, { type: 'oauth', access: 'must-not-project' });
    assert.equal(await inspectInstalledCredentialKind('oauth-provider', { dbPath, authFile }), 'oauth');
    assert.equal(await inspectInstalledCredentialKind('sqlite-provider', { dbPath, authFile }), 'direct-key');
    await assert.rejects(readInstalledDirectKeyCredential(candidate('oauth-provider'), { dbPath, authFile }),
      /uses OAuth/);
    await assert.rejects(readInstalledDirectKeyCredential(candidate('missing-provider'), { dbPath, authFile }),
      /no bounded direct-key credential/);
  } finally { rmSync(root, { recursive: true }); }
});
