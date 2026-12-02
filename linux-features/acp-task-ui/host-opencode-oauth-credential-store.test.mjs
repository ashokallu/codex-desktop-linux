import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, readFileSync, writeFileSync, copyFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from 'node:url';

import { readActiveOpenCodeOauthAccess } from "./host-opencode-oauth-credential-store.mjs";

const SQLITE = "/usr/bin/sqlite3";
const NOW = 1_800_000_000_000;

function addCredential(dbPath, providerId, value, active = 1) {
  const encoded = Buffer.from(JSON.stringify(value)).toString("hex").toUpperCase();
  execFileSync(SQLITE, [dbPath,
    `insert into credential(integration_id,active,value) values('${providerId}',${active},cast(X'${encoded}' as text));`],
  { stdio: "ignore" });
}

test("active SQLite OAuth reader selects only fresh provider access", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "opencode-active-oauth-test-"));
  const dbPath = path.join(root, "opencode.db");
  try {
    execFileSync(SQLITE, [dbPath,
      "create table credential(integration_id text, active integer, value text);"],
    { stdio: "ignore" });
    chmodSync(dbPath, 0o600);
    addCredential(dbPath, "xai", { type: "oauth", methodID: "login",
      access: "xai-access-fixture", refresh: "xai-refresh-fixture",
      expires: NOW + 6 * 60_000 });
    addCredential(dbPath, "openai", { type: "oauth", methodID: "login",
      access: "openai-access-fixture", refresh: "openai-refresh-fixture",
      expires: NOW + 6 * 60_000, metadata: { accountID: "account-fixture" } });
    addCredential(dbPath, "xai", { type: "oauth", access: "inactive-must-not-select",
      refresh: "inactive-refresh", expires: NOW + 6 * 60_000 }, 0);
    const xai = await readActiveOpenCodeOauthAccess("xai", dbPath, NOW);
    const openai = await readActiveOpenCodeOauthAccess("openai", dbPath, NOW);
    assert.deepEqual(Object.keys(xai).sort(), ["access", "expires", "type"]);
    assert.deepEqual(Object.keys(openai).sort(), ["access", "accountId", "expires", "type"]);
    assert.equal(xai.access, "xai-access-fixture");
    assert.equal(openai.access, "openai-access-fixture");
    assert.equal(JSON.stringify(xai).includes("refresh"), false);
    assert.equal(JSON.stringify(openai).includes("refresh"), false);
    await assert.rejects(readActiveOpenCodeOauthAccess("xai", dbPath,
      NOW + 60_001), /expires within five minutes/);
  } finally {
    rmSync(root, { recursive: true });
  }
});

test("active SQLite OAuth reader rejects duplicate, absent, and symlink stores", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "opencode-active-oauth-reject-"));
  const dbPath = path.join(root, "opencode.db");
  const dbLink = path.join(root, "linked.db");
  try {
    execFileSync(SQLITE, [dbPath,
      "create table credential(integration_id text, active integer, value text);"],
    { stdio: "ignore" });
    chmodSync(dbPath, 0o600);
    await assert.rejects(readActiveOpenCodeOauthAccess("xai", dbPath, NOW), /single bounded/);
    const entry = { type: "oauth", access: "access-fixture",
      refresh: "refresh-fixture", expires: NOW + 6 * 60_000 };
    addCredential(dbPath, "xai", entry);
    addCredential(dbPath, "xai", entry);
    await assert.rejects(readActiveOpenCodeOauthAccess("xai", dbPath, NOW), /single bounded/);
    symlinkSync(dbPath, dbLink);
    await assert.rejects(readActiveOpenCodeOauthAccess("xai", dbLink, NOW), /identity/);
    await assert.rejects(readActiveOpenCodeOauthAccess("meta", dbPath, NOW), /not allowed/);
  } finally {
    rmSync(root, { recursive: true });
  }
});

test('Console OAuth reads only the selected active access and bounded account metadata', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'opencode-console-credential-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, 'opencode.db');
  execFileSync(SQLITE, [dbPath, 'create table credential(integration_id text, active integer, value text);'],
    { stdio: 'ignore' });
  chmodSync(dbPath, 0o600);
  addCredential(dbPath, 'opencode', { type: 'oauth', access: 'synthetic-console-access',
    refresh: 'synthetic-refresh-never-projected', expires: NOW + 6 * 60_000, methodID: 'device',
    metadata: { server: 'https://opencode.ai/console', accountID: 'account-fixture', orgID: 'org-fixture',
      email: 'private@example.test' } });
  const selected = await readActiveOpenCodeOauthAccess('opencode', dbPath, NOW);
  assert.equal(selected.access, 'synthetic-console-access');
  assert.deepEqual(selected.metadata, { server: 'https://opencode.ai/console',
    accountID: 'account-fixture', orgID: 'org-fixture' });
  assert.equal(Object.hasOwn(selected, 'refresh'), false);
  assert.equal(JSON.stringify(selected).includes('private@example.test'), false);
});

test('credential preflight rejects a real reader in the host network namespace', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'oauth-net-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const original = fileURLToPath(new URL('./host-opencode-oauth-credential-store.mjs', import.meta.url));
  const source = readFileSync(original, 'utf8');
  assert.equal(source.split("'--unshare-net',").length, 2);
  const moduleFile = path.join(root, 'host-opencode-oauth-credential-store.mjs');
  writeFileSync(moduleFile, source.replace("'--unshare-net',", ''));
  copyFileSync(fileURLToPath(new URL('./host-opencode-oauth-candidate.mjs', import.meta.url)),
    path.join(root, 'host-opencode-oauth-candidate.mjs'));
  copyFileSync(fileURLToPath(new URL('./host-system-runtime.mjs', import.meta.url)),
    path.join(root, 'host-system-runtime.mjs'));
  const db = path.join(root, 'fixture.db');
  execFileSync(SQLITE, ['-init', '/dev/null', db,
    'create table credential(integration_id text, active integer, value text);']);
  addCredential(db, 'xai', { type: 'oauth', access: 'synthetic-access', refresh: 'synthetic-refresh', expires: NOW + 6 * 60_000 });
  const unsafeFixture = await import(pathToFileURL(moduleFile).href);
  await assert.rejects(unsafeFixture.readActiveOpenCodeOauthAccess('xai', db, NOW), /network isolation is unproven/);
});

test('the confined reader sees a live WAL credential without mounting its directory', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'oauth-wal-')), db = path.join(root, 'fixture.db');
  const child = spawn(SQLITE, ['-init', '/dev/null', db], { stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  try {
    const ready = new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(Error('synthetic WAL fixture startup timed out')), 5000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.stdout.on('data', b => { output += b; if (output.includes('READY\n')) { clearTimeout(timer); resolve(); } });
    });
    const entry = Buffer.from(JSON.stringify({ type: 'oauth', access: 'synthetic-wal-access',
      refresh: 'synthetic-refresh', expires: NOW + 6 * 60_000 })).toString('hex');
    child.stdin.write('pragma journal_mode=WAL;\ncreate table credential(integration_id text, active integer, value text);\n' +
      "insert into credential values('xai',1,cast(X'" + entry + "' as text));\n.print READY\n");
    await ready;
    assert.equal(existsSync(db + '-wal'), true); assert.equal(existsSync(db + '-shm'), true);
    const value = await readActiveOpenCodeOauthAccess('xai', db, NOW);
    assert.equal(value.access, 'synthetic-wal-access');
    assert.equal(Object.hasOwn(value, 'refresh'), false);
  } finally {
    child.stdin.end('.exit\n');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    await closed; clearTimeout(timer);
    rmSync(root, { recursive: true, force: true });
  }
});
