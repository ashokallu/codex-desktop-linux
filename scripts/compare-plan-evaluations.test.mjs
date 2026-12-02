import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { comparePlanEvaluations, RUBRIC, WEIGHTS } from './compare-plan-evaluations.mjs';

const hash = char => char.repeat(64);

function round() {
  const manifestSha256 = hash('a');
  const candidates = ['A', 'B', 'C'].map((id, index) => ({
    id, sha256: hash(String(index + 1)), authorLineage: `author-${id}`,
  }));
  const judges = ['J1', 'J2', 'J3'].map(id => ({
    id, lineage: `lineage-${id}`, independence: 'attested',
  }));
  const reports = judges.flatMap(judge => candidates.map(candidate => ({
    judge: judge.id, candidate: candidate.id, manifestSha256,
    candidateSha256: candidate.sha256, reportSha256: hash('b'),
    readiness: 'READY', blockingFinding: false,
    scores: Object.fromEntries(Object.keys(WEIGHTS).map(key => [key, 8])),
  })));
  return { rubric: RUBRIC, manifestSha256, candidates, judges, reports };
}

test('complete matrix scores every judge and ranks by the weighted means', () => {
  const input = round();
  input.reports.find(report => report.judge === 'J1' && report.candidate === 'A').scores.coverage = 10;
  const result = comparePlanEvaluations(input);
  assert.equal(result.status, 'complete');
  assert.equal(result.comparisons[0].reports[0].score, 83);
  assert.equal(result.comparisons[0].mean, 81);
  assert.deepEqual(result.comparisons[0].range, [80, 83]);
  assert.deepEqual(result.ranking.map(entry => entry.candidate), ['A', 'B', 'C']);
  assert.deepEqual(result.ranking.map(entry => entry.rank), [1, 2, 2]);
  assert.equal(result.rankingProvisional, false);
  assert.equal(result.comparisons[0].reportedReadiness, 'READY');
});

test('a high score cannot erase a reported blocker', () => {
  const input = round();
  Object.assign(input.reports[0], { readiness: 'REVISE', blockingFinding: true,
    scores: Object.fromEntries(Object.keys(WEIGHTS).map(key => [key, 10])) });
  const result = comparePlanEvaluations(input);
  assert.equal(result.comparisons[0].reports[0].score, 100);
  assert.equal(result.comparisons[0].reportedReadiness, 'REVISE');
  assert.equal(result.status, 'complete');
  input.reports[0].readiness = 'READY';
  assert.throws(() => comparePlanEvaluations(input), /blocker but is not REVISE/);
});

test('a missing judge report holds the entire comparison without invented means', () => {
  const input = round();
  input.reports = input.reports.filter(report => report.judge !== 'J3');
  const result = comparePlanEvaluations(input);
  assert.equal(result.status, 'held');
  assert.deepEqual(result.missingReports, ['J3/A', 'J3/B', 'J3/C']);
  assert.equal(result.ranking, null);
  assert.ok(result.comparisons.every(item => item.mean === null && item.reportedReadiness === 'HOLD'));
});

test('unknown scores are held rather than treated as zero or rescaled', () => {
  const input = round();
  input.reports[0].scores.security = null;
  assert.throws(() => comparePlanEvaluations(input), /READY cannot contain an unscored/);
  input.reports[0].readiness = 'HOLD';
  const result = comparePlanEvaluations(input);
  assert.equal(result.status, 'held');
  assert.equal(result.missingScores, true);
  assert.equal(result.comparisons[0].reports[0].score, null);
  assert.equal(result.ranking, null);
});

test('an explicit hold remains visible even with complete numeric scores', () => {
  const input = round();
  input.reports[0].readiness = 'HOLD';
  const result = comparePlanEvaluations(input);
  assert.equal(result.status, 'held');
  assert.equal(result.comparisons[0].reportedReadiness, 'HOLD');
  assert.equal(result.comparisons[0].mean, 80);
  assert.equal(result.ranking.length, 3);
  assert.equal(result.rankingProvisional, true);
});

test('a confirmed blocker does not hide another judge\'s unresolved hold', () => {
  const input = round();
  Object.assign(input.reports[0], { readiness: 'REVISE', blockingFinding: true });
  input.reports.find(report => report.judge === 'J2' && report.candidate === 'A').readiness = 'HOLD';
  const result = comparePlanEvaluations(input);
  assert.equal(result.status, 'held');
  assert.equal(result.comparisons[0].reportedReadiness, 'REVISE');
  assert.deepEqual(result.comparisons[0].reports.map(report => report.readiness), ['REVISE', 'HOLD', 'READY']);
  assert.equal(result.rankingProvisional, true);
});

test('unknown, compromised or shared lineage never yields a complete result', () => {
  const inputs = [round(), round(), round(), round(), round()];
  inputs[0].judges[0].independence = 'unknown';
  inputs[1].judges[0].independence = 'compromised';
  inputs[2].judges[0].lineage = inputs[2].candidates[0].authorLineage;
  inputs[3].judges[1].lineage = inputs[3].judges[0].lineage;
  inputs[4].candidates[0].authorLineage = null;
  for (const input of inputs) {
    const result = comparePlanEvaluations(input);
    assert.equal(result.status, 'held');
    assert.ok(result.integrityIssues.length > 0);
    assert.equal(result.ranking, null);
  }
});

test('stale manifest or plan hashes and duplicate reports are rejected', () => {
  const staleManifest = round();
  staleManifest.reports[0].manifestSha256 = hash('f');
  assert.throws(() => comparePlanEvaluations(staleManifest), /stale manifest/);
  const stalePlan = round();
  stalePlan.reports[0].candidateSha256 = hash('f');
  assert.throws(() => comparePlanEvaluations(stalePlan), /stale candidate/);
  const duplicate = round();
  duplicate.reports.push({ ...duplicate.reports[0] });
  assert.throws(() => comparePlanEvaluations(duplicate), /duplicate report/);
});

test('malformed, absent or out-of-range scores cannot generate a ranking', () => {
  for (const value of [0, 11, 8.5, '8', undefined]) {
    const input = round();
    input.reports[0].scores.evidence = value;
    assert.throws(() => comparePlanEvaluations(input), /evidence score/);
  }
  const missingKey = round();
  delete missingKey.reports[0].scores.clarity;
  assert.throws(() => comparePlanEvaluations(missingKey), /exactly the ten/);
  const extraKey = round();
  extraKey.reports[0].scores.extra = 10;
  assert.throws(() => comparePlanEvaluations(extraKey), /exactly the ten/);
});

test('the CLI returns distinct complete, held and invalid exit states without changing the index', () => {
  const directory = mkdtempSync(join(tmpdir(), 'plan-score-test-'));
  try {
    const file = join(directory, 'index.json');
    const script = resolve('scripts/compare-plan-evaluations.mjs');
    const complete = round();
    writeFileSync(file, JSON.stringify(complete));
    const original = readFileSync(file, 'utf8');
    const run = () => spawnSync(process.execPath, [script, file], { encoding: 'utf8' });
    let result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, 'complete');
    assert.equal(readFileSync(file, 'utf8'), original);
    complete.reports.pop();
    writeFileSync(file, JSON.stringify(complete));
    result = run();
    assert.equal(result.status, 2, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, 'held');
    complete.rubric = 'old';
    writeFileSync(file, JSON.stringify(complete));
    result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /rubric/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
