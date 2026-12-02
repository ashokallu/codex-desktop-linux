import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { auditRetainedHistory } from './audit-auto-compact-evidence.mjs';

const now = Date.parse('2026-11-24T12:00:00.000Z');
const fresh = new Date(now - 2 * 60 * 60 * 1000).toISOString();
const stale = new Date(now - 72 * 60 * 60 * 1000).toISOString();

function writeJournal(root, name, record) {
  fs.writeFileSync(path.join(root, 'children', name),
    JSON.stringify({ schemaVersion: 1, record }));
}

function fixtureRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-audit-'));
  fs.mkdirSync(path.join(root, 'children'), { mode: 0o700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('audit keeps verified occupancy, session totals and fresh estimates distinct', t => {
  const root = fixtureRoot(t);
  writeJournal(root, 'a.json', { agentKind: 'mcode', modelId: 'model-a', usageTokens: {
    agentReportedTokens: 80_000, agentReportedWindowTokens: 200_000,
    source: 'agent-artifact', observedAt: fresh,
  } });
  writeJournal(root, 'b.json', { agentKind: 'claude-code', modelId: 'model-b',
    usageTokens: { agentReportedTokens: 76_000, agentReportedWindowTokens: 200_000,
      source: 'acp-usage-update+agent-artifact', observedAt: fresh },
    usageSpeed: { lastRequestTokens: 76_000, requestCount: 1,
      source: 'agent-artifact', method: 'claude-request-ref-v1', observedAt: fresh },
  });
  writeJournal(root, 'c.json', { agentKind: 'deepseek', modelId: 'model-c',
    usageTokens: { agentReportedTokens: 90_000, agentReportedWindowTokens: 200_000,
      source: 'agent-artifact', observedAt: stale },
    usageSpeed: { lastRequestTokens: 90_000, requestCount: 1,
      source: 'agent-artifact', method: 'deepseek-step-generation-window-v1', observedAt: stale },
  });
  writeJournal(root, 'd.json', { agentKind: 'muse', modelId: 'model-d',
    usageTokens: { source: 'agent-session' } });
  writeJournal(root, 'e.json', { agentKind: '../not-a-route', modelId: 'model-e',
    usageTokens: { agentReportedTokens: 1, agentReportedWindowTokens: 2,
      source: 'agent-artifact', observedAt: fresh } });

  const report = auditRetainedHistory({ root, now, freshMs: 48 * 60 * 60 * 1000 });
  assert.equal(report.routes.mcode.verifiedOccupancySamples, 1);
  assert.equal(report.routes.mcode.verifiedFreshSamples, 1);
  assert.deepEqual(report.routes.mcode.verifiedPercent, { min: 40, median: 40, max: 40 });
  assert.deepEqual(report.routes.mcode.denominatorSizes, { 200000: 1 });
  // A turn total is never promoted to verified occupancy, but it can still be
  // a last-request estimate against the provider-reported window.
  assert.equal(report.routes['claude-code'].verifiedOccupancySamples, 0);
  assert.deepEqual(report.routes['claude-code'].pairMeanings, { 'turn-total': 1 });
  assert.equal(report.routes['claude-code'].estimateSamples, 1);
  assert.equal(report.routes['claude-code'].estimateFreshSamples, 1);
  assert.equal(report.routes['claude-code'].estimateMethodMissing, 0);
  // Stale evidence counts as historical coverage but not as fresh coverage.
  assert.equal(report.routes.deepseek.estimateSamples, 1);
  assert.equal(report.routes.deepseek.estimateFreshSamples, 0);
  // A session-only source with no usable pair is retained coverage, not support.
  assert.equal(report.routes.muse.retainedSamples, 1);
  assert.equal(report.routes.muse.retainedWithUsagePair, 0);
  assert.equal(report.routes.muse.verifiedOccupancySamples, 0);
  // Invalid route names are skipped, never echoed.
  assert.equal(Object.hasOwn(report.routes, '../not-a-route'), false);
  assert.equal(report.scan.filesRead, 5);
  assert.equal(report.scan.filesSkipped, 1);
  // The aggregate must not retain journal names or model identifiers.
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes('model-a'), false);
  assert.equal(serialized.includes('a.json'), false);
});

test('audit stays bounded and fails closed on unreadable input', t => {
  const root = fixtureRoot(t);
  writeJournal(root, 'a.json', { agentKind: 'mcode', modelId: 'model-a' });
  writeJournal(root, 'b.json', { agentKind: 'mcode', modelId: 'model-b' });
  fs.writeFileSync(path.join(root, 'children', 'bad.json'), '{not json');
  const bounded = auditRetainedHistory({ root, now, maxFiles: 1 });
  assert.equal(bounded.scan.bounded, true);
  assert.equal(bounded.scan.filesRead, 1);
  const full = auditRetainedHistory({ root, now, maxFileBytes: 64 * 1024 });
  assert.equal(full.scan.unparseable, 1);
  assert.equal(full.routes.mcode.retainedSamples, 2);
  const missing = auditRetainedHistory({ root: path.join(root, 'missing'), now });
  assert.equal(typeof missing.error, 'string');
  assert.deepEqual(missing.routes, {});
});