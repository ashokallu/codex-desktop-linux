import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AUTO_COMPACT_ESTIMATE_THRESHOLD_PERCENT, AUTO_COMPACT_ROUTE_EVIDENCE,
  AUTO_COMPACT_ROUTE_STATES, AUTO_COMPACT_THRESHOLD_PERCENT,
  autoCompactEffectiveDecision, autoCompactEligibility, autoCompactMeasurementSources,
  autoCompactRouteEligibility, contextOccupancyFromWindow, createAutoCompactPreferences,
  isCompactMessage, isSilentCompactKind, isVerifiedCompactOutcome, resumeCompactEligibility,
} from './host-compaction.mjs';
import { AGENT_USAGE_ARTIFACT_KINDS, AGENT_USAGE_ARTIFACT_KIND_BY_ADAPTER } from './host-usage-tokens.mjs';

const auditEvidence = JSON.parse(fs.readFileSync(
  new URL('./auto-compact-route-evidence.json', import.meta.url), 'utf8'));

const now = Date.parse('2026-11-22T12:00:00.000Z');
const fresh = { known: true, percent: 35, observedAt: new Date(now - 60_000).toISOString() };
const child = { lastActivity: { at: new Date(now - 60_000).toISOString() }, messages: [] };

test('automatic compaction queues at the 35 percent high-water and not below it', () => {
  assert.equal(AUTO_COMPACT_THRESHOLD_PERCENT, 35);
  for (const percent of [34, 34.9]) {
    const result = autoCompactEligibility({ occupancy: { ...fresh, percent }, now, autoEnabled: true });
    assert.equal(result.eligible, false, `percent ${percent}`);
    assert.equal(result.reason, 'below-threshold');
  }
  for (const percent of [35, 40]) {
    const result = autoCompactEligibility({ occupancy: { ...fresh, percent }, now, autoEnabled: true });
    assert.equal(result.eligible, true, `percent ${percent}`);
    assert.equal(result.reason, 'eligible');
  }
});

test('automatic compaction fails closed for opt-out, stale and post-compaction evidence', () => {
  assert.equal(autoCompactEligibility({ occupancy: fresh, now, autoEnabled: false }).reason, 'opt-out');
  assert.equal(autoCompactEligibility({ occupancy: { ...fresh,
    observedAt: new Date(now - 49 * 60 * 60 * 1000).toISOString() }, now, autoEnabled: true }).reason, 'stale');
  assert.equal(autoCompactEligibility({ occupancy: fresh, now, autoEnabled: true,
    lastCompactAt: new Date(now - 30_000).toISOString() }).reason, 'compacted-since-measurement');
});

test('automatic compaction falls back to the labelled 40 percent estimate without verified occupancy', () => {
  const estimate = (estimatedPercent, overrides = {}) => ({
    known: false, percent: null, estimated: true, estimatedPercent,
    estimateWindowSource: 'provider-window',
    observedAt: new Date(now - 60_000).toISOString(), source: 'host-estimate', ...overrides });
  assert.equal(AUTO_COMPACT_ESTIMATE_THRESHOLD_PERCENT, 40);
  assert.equal(autoCompactEligibility({ occupancy: estimate(39.9), now, autoEnabled: true }).reason,
    'below-threshold');
  const atHighWater = autoCompactEligibility({ occupancy: estimate(40), now, autoEnabled: true });
  assert.equal(atHighWater.eligible, true);
  assert.equal(atHighWater.basis, 'estimate');
  assert.equal(atHighWater.percent, null);
  assert.equal(atHighWater.estimatedPercent, 40);
  // A verified reading is authoritative: a low verified occupancy is never
  // reseeded from a high estimate, and the verified high-water stays 35.
  const verifiedLow = autoCompactEligibility({ occupancy: { ...fresh, percent: 34,
    estimated: true, estimatedPercent: 90 }, now, autoEnabled: true });
  assert.equal(verifiedLow.eligible, false);
  assert.equal(verifiedLow.basis, 'verified');
  assert.equal(verifiedLow.reason, 'below-threshold');
  // Stale, invalidated and opt-out evidence fails closed for estimates too.
  assert.equal(autoCompactEligibility({ occupancy: estimate(50, {
    observedAt: new Date(now - 49 * 60 * 60 * 1000).toISOString() }), now,
    autoEnabled: true }).reason, 'stale');
  assert.equal(autoCompactEligibility({ occupancy: estimate(50), now, autoEnabled: true,
    lastCompactAt: new Date(now - 30_000).toISOString() }).reason, 'compacted-since-measurement');
  assert.equal(autoCompactEligibility({ occupancy: estimate(50), now, autoEnabled: false }).reason,
    'opt-out');
  // Without either evidence tier nothing is inferred.
  assert.equal(autoCompactEligibility({ occupancy: { known: false, percent: null,
    observedAt: new Date(now - 60_000).toISOString() }, now, autoEnabled: true }).reason, 'unknown');
  // A model-catalogue denominator is not audited evidence: automatic
  // scheduling refuses it even when the arithmetic crosses 40%.
  const catalogEstimate = autoCompactEligibility({ occupancy: estimate(50, {
    estimateWindowSource: 'model-catalog' }), now, autoEnabled: true });
  assert.equal(catalogEstimate.eligible, false);
  assert.equal(catalogEstimate.reason, 'estimate-denominator-unavailable');
  assert.equal(catalogEstimate.basis, null);
  assert.equal(catalogEstimate.estimatedPercent, null);
});

test('context occupancy labels a provider-window estimate apart from a catalogue fallback', () => {
  const observedAt = new Date(now - 60_000).toISOString();
  const providerWindow = contextOccupancyFromWindow({
    reportedMeaning: 'turn-total', reportedTokens: 12_000, reportedWindowTokens: 200_000,
    occupancyKnown: false, ratio: null, estimatedTokens: 90_000,
    source: 'agent-reported', observedAt });
  assert.equal(providerWindow.known, false);
  assert.equal(providerWindow.estimated, true);
  assert.equal(providerWindow.estimatedPercent, 45);
  assert.equal(providerWindow.estimateWindowSource, 'provider-window');
  const catalogFallback = contextOccupancyFromWindow({
    reportedMeaning: 'turn-total', reportedTokens: 12_000, reportedWindowTokens: null,
    modelLimitTokens: 256_000, occupancyKnown: false, ratio: null,
    estimatedTokens: 90_000, source: 'model-catalog', observedAt });
  assert.equal(catalogFallback.known, false);
  assert.equal(catalogFallback.estimated, true);
  assert.equal(catalogFallback.estimatedPercent, 35.15625);
  assert.equal(catalogFallback.estimateWindowSource, 'model-catalog');
  // The same catalogue-denominated sample cannot substantiate a trigger, and
  // the manual resume rule still ignores every estimate.
  assert.equal(autoCompactEligibility({ occupancy: catalogFallback, now, autoEnabled: true }).reason,
    'estimate-denominator-unavailable');
  assert.equal(resumeCompactEligibility({ child, occupancy: catalogFallback, now }).eligible, false);
});

test('resume compaction is strictly above 30 percent and respects recency', () => {
  assert.equal(resumeCompactEligibility({ child, occupancy: { ...fresh, percent: 30 }, now }).reason,
    'at-or-below-threshold');
  assert.equal(resumeCompactEligibility({ child, occupancy: { ...fresh, percent: 31 }, now }).eligible, true);
  assert.equal(resumeCompactEligibility({ child: { lastActivity: { at: new Date(now - 49 * 60 * 60 * 1000).toISOString() } },
    occupancy: { ...fresh, percent: 40 }, now }).reason, 'not-recent');
});

test('silent compaction is limited to verified routes and exact command prompts', () => {
  for (const kind of ['codex-acp', 'vibe', 'agy', 'muse']) assert.equal(isSilentCompactKind(kind), true, kind);
  for (const kind of ['claude-code', 'deepseek', 'opencode', '', null]) assert.equal(isSilentCompactKind(kind), false);
  assert.equal(isCompactMessage(' /compact '), true);
  assert.equal(isCompactMessage('/compact now'), false);
  assert.equal(isVerifiedCompactOutcome('silent-success', { agentKind: 'muse', messagesEmpty: true }), true);
  assert.equal(isVerifiedCompactOutcome('silent-success', { agentKind: 'claude-code', messagesEmpty: true }), false);
  assert.equal(isVerifiedCompactOutcome('delivered', { agentKind: 'muse', occupancyDropped: false }), false);
  assert.equal(isVerifiedCompactOutcome('delivered', { agentKind: 'muse', occupancyDropped: true }), true);
});

test('auto-compact route support is tied to audited evidence and the real measurement contract', () => {
  const readers = new Set(AGENT_USAGE_ARTIFACT_KINDS);
  for (const [adapterKind, readerKind] of Object.entries(AGENT_USAGE_ARTIFACT_KIND_BY_ADAPTER)) {
    assert.equal(readers.has(readerKind), true, adapterKind + ' -> ' + readerKind);
  }
  const auditedRoutes = auditEvidence.routes;
  const supported = [];
  const unknown = [];
  const unavailable = [];
  for (const kind of Object.keys(auditedRoutes)) {
    const eligibility = autoCompactRouteEligibility(kind);
    if (eligibility.state === 'supported') supported.push(kind);
    else if (eligibility.state === 'unknown') unknown.push(kind);
    else unavailable.push(kind);
  }
  // The static registry is the audited support set: every entry has retained
  // samples, a valid declared contract and default-on, and every route with
  // evidence is in the registry.
  for (const [kind, audited] of Object.entries(AUTO_COMPACT_ROUTE_EVIDENCE)) {
    const sources = autoCompactMeasurementSources(kind);
    if (audited.basis === 'verified-occupancy') {
      assert.equal(sources.providerVerified, true, kind);
      assert.equal(audited.verifiedSamples > 0, true, kind);
      assert.equal(auditEvidence.routes[kind].verifiedOccupancySamples, audited.verifiedSamples, kind);
      assert.equal(auditEvidence.routes[kind].verifiedFreshSamples, audited.verifiedFreshSamples, kind);
      assert.equal(auditEvidence.routes[kind].pairMeanings['context-occupancy'] > 0, true, kind);
      assert.equal(auditEvidence.routes[kind].verifiedPercent !== null, true, kind);
      assert.equal(Object.keys(auditEvidence.routes[kind].denominatorSizes).length > 0, true, kind);
    } else {
      assert.equal(audited.basis, 'estimate', kind);
      assert.equal(sources.estimate, true, kind);
      assert.equal(audited.estimateSamples > 0, true, kind);
      assert.equal(auditEvidence.routes[kind].estimateSamples, audited.estimateSamples, kind);
      assert.equal(auditEvidence.routes[kind].estimateFreshSamples, audited.estimateFreshSamples, kind);
      assert.equal(auditEvidence.routes[kind].estimatePercent !== null, true, kind);
      assert.equal(auditEvidence.routes[kind].speedSources['agent-artifact'] > 0, true, kind);
    }
    assert.equal(auditEvidence.routes[kind].retainedSamples, audited.retainedSamples, kind);
    assert.equal(auditEvidence.routes[kind].distinctModels, audited.distinctModels, kind);
    assert.equal(autoCompactRouteEligibility(kind).supported, true, kind);
    assert.equal(autoCompactRouteEligibility(kind).defaultOn, true, kind);
  }
  // Routes whose contract exists but whose retained evidence is empty are
  // honestly unknown; no evidence never becomes inferred support.
  for (const kind of ['grok-build', 'mimo']) {
    assert.equal(autoCompactMeasurementSources(kind).estimate, true, kind);
    assert.equal(autoCompactRouteEligibility(kind).state, 'unknown', kind);
    assert.equal(autoCompactRouteEligibility(kind).supported, false, kind);
    assert.equal(autoCompactRouteEligibility(kind).defaultOn, false, kind);
  }
  for (const kind of ['muse', 'vibe', 'cursor']) {
    assert.equal(autoCompactMeasurementSources(kind).supported, false, kind);
    assert.equal(autoCompactRouteEligibility(kind).state, 'unavailable', kind);
  }
  assert.deepEqual(supported.sort(),
    ['agy', 'claude-code', 'codex-acp', 'deepseek', 'mcode', 'opencode', 'pi', 'qwen-code']);
  assert.deepEqual(unknown.sort(), ['grok-build', 'mimo']);
  assert.deepEqual(unavailable.sort(), ['muse', 'vibe']);
  assert.deepEqual([...AUTO_COMPACT_ROUTE_STATES], ['supported', 'unknown', 'unavailable']);
});

test('auto-compact decisions default on for supported routes and never override support', () => {
  const supported = autoCompactRouteEligibility('claude-code');
  assert.deepEqual({ ...autoCompactEffectiveDecision(supported, null) },
    { enabled: true, source: 'default-on' });
  assert.deepEqual({ ...autoCompactEffectiveDecision(supported, true) },
    { enabled: true, source: 'explicit-on' });
  assert.deepEqual({ ...autoCompactEffectiveDecision(supported, false) },
    { enabled: false, source: 'explicit-off' });
  const unknown = autoCompactRouteEligibility('grok-build');
  const unavailable = autoCompactRouteEligibility('muse');
  for (const support of [unknown, unavailable]) {
    for (const decision of [null, true, false]) {
      assert.equal(autoCompactEffectiveDecision(support, decision).enabled, false);
      assert.equal(autoCompactEffectiveDecision(support, decision).source, 'unsupported');
    }
  }
});

test('auto-compact preferences keep absent, explicit-on and explicit-off distinct across restarts', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-auto-prefs-'));
  try {
    const first = createAutoCompactPreferences(rootDir);
    assert.deepEqual(first.read(), { version: 2, migratedFromVersion1: false, decisions: [] });
    assert.equal(first.decision('mcode', 'model-a'), null);
    assert.deepEqual(first.set('mcode', 'model-a', false).decisions,
      [{ kind: 'mcode', modelId: 'model-a', enabled: false }]);
    assert.equal(first.decision('mcode', 'model-a'), false);
    // A fresh store instance (the restart case) reads the explicit off back.
    assert.equal(createAutoCompactPreferences(rootDir).decision('mcode', 'model-a'), false);
    assert.deepEqual(createAutoCompactPreferences(rootDir).set('mcode', 'model-a', true).decisions,
      [{ kind: 'mcode', modelId: 'model-a', enabled: true }]);
    assert.equal(createAutoCompactPreferences(rootDir).decision('mcode', 'model-a'), true);
    // A version-1 opt-in migrates to explicit on; an absent v1 entry stays
    // absent because the old schema had no explicit-off representation.
    const legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-auto-prefs-v1-'));
    try {
      const directory = path.join(legacyRoot, 'auto-compact-preferences');
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(directory, 'auto-compact.json'), JSON.stringify(
        { version: 1, models: [{ kind: 'mcode', modelId: 'model-a' }] }), { mode: 0o600 });
      const migrated = createAutoCompactPreferences(legacyRoot).read();
      assert.equal(migrated.migratedFromVersion1, true);
      assert.deepEqual(migrated.decisions, [{ kind: 'mcode', modelId: 'model-a', enabled: true }]);
      assert.equal(createAutoCompactPreferences(legacyRoot).decision('mcode', 'model-b'), null);
      // The first explicit save rewrites the durable schema as version 2.
      createAutoCompactPreferences(legacyRoot).set('mcode', 'model-b', false);
      const rewritten = JSON.parse(fs.readFileSync(path.join(directory, 'auto-compact.json'), 'utf8'));
      assert.equal(rewritten.version, 2);
      assert.equal(rewritten.decisions.length, 2);
      assert.equal(createAutoCompactPreferences(legacyRoot).decision('mcode', 'model-b'), false);
    } finally {
      fs.rmSync(legacyRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
