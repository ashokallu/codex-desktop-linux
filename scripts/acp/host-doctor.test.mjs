import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, stat as fsStat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { earliestExpiry, summarizeCredentialTypes } from "./host-doctor.mjs";

test("doctor reports a missing resolver in an older feature directory without crashing", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-old-doctor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const feature = path.join(root, 'feature');
  await mkdir(feature);
  await writeFile(path.join(feature, 'host-runtime.mjs'), 'export {};\n');
  const doctor = fileURLToPath(new URL('./host-doctor.mjs', import.meta.url));
  const core = path.dirname(doctor);
  const result = spawnSync(process.execPath, [doctor, '--feature-dir', feature, '--core-dir', core, '--no-router', '--json'],
    { encoding: 'utf8', env: { ...process.env, HOME: root }, timeout: 10_000 });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.ok(report.checks.some(row => row.name === 'system resolver' && row.status === 'FAIL' && /--feature-dir/.test(row.detail)));
  assert.equal(result.stderr, '');
});

test("doctor reports the selected CLI path without executing it", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-doctor-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const feature = path.join(root, 'feature'), executable = path.join(root, 'mimo');
  const marker = path.join(root, 'executed');
  await mkdir(feature);
  await writeFile(executable, `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(executable, 0o755);
  await writeFile(path.join(feature, 'host-runtime.mjs'), 'export {};\n');
  await writeFile(path.join(feature, 'host-system-runtime.mjs'),
    `export async function resolveSystemExecutable(name) { if (name === 'mimo') return ${JSON.stringify(executable)}; throw Error('missing'); }\n` +
    `export async function observedSystemPackageVersion() { return null; }\n`);
  const doctor = fileURLToPath(new URL('./host-doctor.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [doctor, '--feature-dir', feature, '--core-dir', path.dirname(doctor), '--no-router', '--json'],
    { encoding: 'utf8', env: { ...process.env, HOME: root }, timeout: 10_000 });
  const report = JSON.parse(result.stdout);
  const row = report.checks.find(entry => entry.section === 'harness-cli' && entry.name === 'mimo');
  assert.ok(row?.detail.includes(executable));
  assert.match(row.detail, /PATH entries take priority/);
  await assert.rejects(fsStat(marker), { code: 'ENOENT' });
});

test("earliest expiry ignores zero and empty markers and accepts seconds, milliseconds, and ISO strings", () => {
  const now = Date.parse("2026-09-17T12:00:00Z");
  assert.equal(earliestExpiry({ mcpOAuth: { expiresAt: 0 }, other: { expires: null } }, now), null);
  const seconds = earliestExpiry({ claudeAiOauth: { expiresAt: Math.floor(now / 1000) + 600 } }, now);
  assert.equal(seconds.minutesLeft, 10);
  const mixed = earliestExpiry({
    a: { expires: now + 3 * 60_000 },
    b: { expires_at: new Date(now + 60_000).toISOString() },
    c: { unrelated: now - 1 },
  }, now);
  assert.equal(mixed.minutesLeft, 1, "the earliest wins and non-expiry keys are ignored");
  assert.equal(earliestExpiry({ token: { expires_at: new Date(now - 60_000).toISOString() } }, now).minutesLeft, -1);
});

test("credential summaries name providers and credential types only", () => {
  assert.deepEqual(summarizeCredentialTypes({
    "https://auth.x.ai::account": { auth_mode: "oidc", access_token: "never-shown" },
    openrouter: { type: "api_key", key: "never-shown" },
    accessToken: "a raw string entry contributes nothing",
    tokens: { access: "no type field" },
  }), ["https://auth.x.ai:oidc", "openrouter:api_key"]);
  assert.deepEqual(summarizeCredentialTypes("not an object"), []);
});
