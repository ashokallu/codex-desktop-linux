#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const RUBRIC = 'plan-evaluation-v1';
export const WEIGHTS = Object.freeze({
  coverage: 15,
  evidence: 15,
  security: 15,
  lifecycle: 10,
  implementation: 15,
  verification: 10,
  delivery: 5,
  simplicity: 5,
  decisions: 5,
  clarity: 5,
});

const hashPattern = /^[0-9a-f]{64}$/;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function requireObject(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
}

function requireId(value, name) {
  if (typeof value !== 'string' || !idPattern.test(value)) {
    throw new Error(`${name} must be an opaque ID of at most 64 characters`);
  }
}

function requireHash(value, name) {
  if (typeof value !== 'string' || !hashPattern.test(value)) {
    throw new Error(`${name} must be a lowercase SHA-256`);
  }
}

function requireLineage(value, name) {
  if (value !== null) requireId(value, name);
}

function indexById(values, name) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error(`${name} must be a non-empty array`);
  }
  const index = new Map();
  for (const value of values) {
    requireObject(value, name);
    requireId(value.id, `${name} ID`);
    if (index.has(value.id)) throw new Error(`duplicate ${name} ID: ${value.id}`);
    index.set(value.id, value);
  }
  return index;
}

function reportScore(report) {
  requireObject(report.scores, 'scores');
  const expected = Object.keys(WEIGHTS).sort();
  const actual = Object.keys(report.scores).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error('scores must contain exactly the ten rubric dimensions');
  }
  let total = 0;
  let missing = false;
  for (const [dimension, weight] of Object.entries(WEIGHTS)) {
    const rating = report.scores[dimension];
    if (rating === null) {
      missing = true;
    } else if (!Number.isInteger(rating) || rating < 1 || rating > 10) {
      throw new Error(`${dimension} score must be an integer from 1 to 10 or null`);
    } else {
      total += weight * rating;
    }
  }
  if (missing && report.readiness === 'READY') {
    throw new Error('READY cannot contain an unscored required dimension');
  }
  return missing ? null : total / 10;
}

/** Compare supplied report indexes; this does not authenticate or read their evidence. */
export function comparePlanEvaluations(input) {
  requireObject(input, 'index');
  if (input.rubric !== RUBRIC) throw new Error(`rubric must be ${RUBRIC}`);
  requireHash(input.manifestSha256, 'manifestSha256');
  const candidates = indexById(input.candidates, 'candidate');
  const judges = indexById(input.judges, 'judge');
  if (!Array.isArray(input.reports)) throw new Error('reports must be an array');

  for (const candidate of candidates.values()) {
    requireHash(candidate.sha256, `candidate ${candidate.id} sha256`);
    requireLineage(candidate.authorLineage, `candidate ${candidate.id} authorLineage`);
  }
  for (const judge of judges.values()) {
    requireLineage(judge.lineage, `judge ${judge.id} lineage`);
    if (!['attested', 'unknown', 'compromised'].includes(judge.independence)) {
      throw new Error(`judge ${judge.id} has an invalid independence value`);
    }
  }

  const integrityIssues = [];
  const authorLineages = new Set([...candidates.values()].map(candidate => candidate.authorLineage).filter(Boolean));
  if ([...candidates.values()].some(candidate => candidate.authorLineage === null)) {
    integrityIssues.push('at least one candidate author lineage is unknown');
  }
  const judgeLineages = new Set();
  for (const judge of judges.values()) {
    if (judge.independence !== 'attested') {
      integrityIssues.push(`judge ${judge.id} independence is ${judge.independence}`);
    }
    if (judge.lineage === null) {
      integrityIssues.push(`judge ${judge.id} lineage is unknown`);
    } else {
      if (authorLineages.has(judge.lineage)) integrityIssues.push(`judge ${judge.id} shares an author lineage`);
      if (judgeLineages.has(judge.lineage)) integrityIssues.push(`judge ${judge.id} shares another judge lineage`);
      judgeLineages.add(judge.lineage);
    }
  }

  const reportIndex = new Map();
  for (const report of input.reports) {
    requireObject(report, 'report');
    requireId(report.judge, 'report judge');
    requireId(report.candidate, 'report candidate');
    const candidate = candidates.get(report.candidate);
    if (!candidate || !judges.has(report.judge)) throw new Error('report names an unknown judge or candidate');
    const key = `${report.judge}/${report.candidate}`;
    if (reportIndex.has(key)) throw new Error(`duplicate report: ${key}`);
    requireHash(report.manifestSha256, `${key} manifestSha256`);
    requireHash(report.candidateSha256, `${key} candidateSha256`);
    requireHash(report.reportSha256, `${key} reportSha256`);
    if (report.manifestSha256 !== input.manifestSha256) throw new Error(`${key} has a stale manifest`);
    if (report.candidateSha256 !== candidate.sha256) throw new Error(`${key} has a stale candidate`);
    if (!['READY', 'REVISE', 'HOLD'].includes(report.readiness)) throw new Error(`${key} has an invalid readiness`);
    if (typeof report.blockingFinding !== 'boolean') throw new Error(`${key} needs a blockingFinding boolean`);
    if (report.blockingFinding && report.readiness !== 'REVISE') {
      throw new Error(`${key} has a blocker but is not REVISE`);
    }
    reportIndex.set(key, { judge: report.judge, readiness: report.readiness,
      blockingFinding: report.blockingFinding, reportSha256: report.reportSha256, score: reportScore(report) });
  }

  const missingReports = [];
  let missingScores = false;
  const comparisons = [...candidates.values()].map(candidate => {
    const reports = [];
    for (const judge of judges.values()) {
      const report = reportIndex.get(`${judge.id}/${candidate.id}`);
      if (report) {
        reports.push(report);
        if (report.score === null) missingScores = true;
      } else {
        missingReports.push(`${judge.id}/${candidate.id}`);
      }
    }
    return { candidate: candidate.id, reports };
  });
  const comparable = integrityIssues.length === 0 && missingReports.length === 0 && !missingScores;
  const hasHold = input.reports.some(report => report.readiness === 'HOLD');
  for (const comparison of comparisons) {
    const reports = comparison.reports;
    const scores = reports.map(report => report.score);
    comparison.reportedReadiness = reports.some(report => report.readiness === 'REVISE') ? 'REVISE'
      : (!comparable || reports.some(report => report.readiness === 'HOLD') ? 'HOLD' : 'READY');
    comparison.mean = comparable ? scores.reduce((sum, score) => sum + score, 0) / scores.length : null;
    comparison.range = comparable ? [Math.min(...scores), Math.max(...scores)] : null;
  }
  const ranking = comparable ? [...comparisons].sort((a, b) => b.mean - a.mean)
    .reduce((rows, comparison, index) => {
      const previous = rows.at(-1);
      rows.push({ candidate: comparison.candidate, mean: comparison.mean,
        rank: previous && previous.mean === comparison.mean ? previous.rank : index + 1 });
      return rows;
    }, []) : null;
  return {
    status: comparable && !hasHold ? 'complete' : 'held',
    integrityIssues,
    missingReports,
    missingScores,
    comparisons,
    ranking,
    rankingProvisional: ranking !== null && hasHold,
    limitation: 'Compares supplied assertions only; it does not verify hashes, report contents, source evidence, independence, or build readiness.',
  };
}

function main() {
  if (process.argv.length !== 3) throw new Error('usage: node scripts/compare-plan-evaluations.mjs <score-index.json>');
  const result = comparePlanEvaluations(JSON.parse(readFileSync(process.argv[2], 'utf8')));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.status !== 'complete') process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
