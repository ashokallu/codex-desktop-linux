#!/usr/bin/env node
// Harness-agnostic token-throughput reporter.
//
// Consumes a normalized JSONL stream of model generations and reports the
// rates that the measurement contract in docs/token-throughput-measurement.md
// defines, together with the failure modes that make a rate untrustworthy.
//
// Normalized record (one JSON object per line):
//   label                 model/variant label, e.g. "Gemini 3.8 Flash (High)"
//   workload              what the model was asked to produce, e.g. "prose"
//   answer_ref_tokens     answer tokens in the reference tokenizer (required)
//   answer_native_tokens  answer tokens in the provider's own tokenizer
//   reasoning_tokens      reasoning/thinking tokens, if the harness separates them
//   ttft_s                time to first token
//   post_first_chunk_s    first chunk to last token (the Output Speed window)
//   round_trip_s          request start to last token
//   wall_s                observed wall clock, harness overhead included
//
// Usage:
//   node scripts/throughput-report.mjs records.jsonl [--overhead 9.3] [--json]

import { readFileSync } from "node:fs";

const SMALL_ANSWER_TOKENS = 2000;
const DEGENERATE_WINDOW_SECONDS = 0.25;
const TOKENIZER_INFLATION_RATIO = 1.25;
const SPREAD_WARN_RATIO = 0.2;

const NUMERIC_FIELDS = [
  "answer_ref_tokens",
  "answer_native_tokens",
  "reasoning_tokens",
  "ttft_s",
  "post_first_chunk_s",
  "round_trip_s",
  "wall_s",
];

export function parseRecords(text) {
  const records = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new Error(`line ${index + 1}: invalid JSON: ${error.message}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`line ${index + 1}: expected a JSON object`);
    }
    if (typeof parsed.label !== "string" || !parsed.label) {
      throw new Error(`line ${index + 1}: missing "label"`);
    }
    if (typeof parsed.workload !== "string" || !parsed.workload) {
      throw new Error(`line ${index + 1}: missing "workload"`);
    }
    for (const field of NUMERIC_FIELDS) {
      const value = parsed[field];
      if (value === undefined || value === null) continue;
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`line ${index + 1}: "${field}" must be a finite number`);
      }
    }
    if (typeof parsed.answer_ref_tokens !== "number" || !(parsed.answer_ref_tokens > 0)) {
      throw new Error(`line ${index + 1}: "answer_ref_tokens" must be a positive number`);
    }
    records.push(parsed);
  }
  if (records.length === 0) throw new Error("no records found");
  return records;
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  if (sorted.length % 2 === 1) return sorted[(middle - 0.5) | 0];
  return (sorted[middle - 1] + sorted[middle]) / 2;
}

function percentile(values, fraction) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.min(lower + 1, sorted.length - 1);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function rate(record, windowKey, overheadSeconds) {
  const window = record[windowKey];
  if (typeof window !== "number" || !(window > 0)) return null;
  if (windowKey === "wall_s" && typeof overheadSeconds === "number") {
    const usable = window - overheadSeconds;
    if (!(usable > 0)) return null;
    return record.answer_ref_tokens / usable;
  }
  return record.answer_ref_tokens / window;
}

function spread(values) {
  if (values.length < 2) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const slowest = sorted[0];
  const fastest = sorted[sorted.length - 1];
  if (!slowest) return null;
  return fastest / slowest - 1;
}

export function analyze(records, options = {}) {
  const overheadSeconds = options.overheadSeconds;
  const groups = new Map();
  for (const record of records) {
    const key = `${record.label} :: ${record.workload}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }

  const summaries = [];
  for (const [key, group] of groups) {
    const postFirstChunk = group
      .map((record) => rate(record, "post_first_chunk_s"))
      .filter((value) => value !== null);
    const roundTrip = group
      .map((record) => rate(record, "round_trip_s"))
      .filter((value) => value !== null);
    const wall = group
      .map((record) => rate(record, "wall_s", overheadSeconds))
      .filter((value) => value !== null);
    const native = group
      .filter(
        (record) =>
          typeof record.answer_native_tokens === "number" &&
          typeof record.post_first_chunk_s === "number" &&
          record.post_first_chunk_s > 0,
      )
      .map((record) => record.answer_native_tokens / record.post_first_chunk_s);

    const ratios = group
      .filter(
        (record) =>
          typeof record.answer_native_tokens === "number" && record.answer_ref_tokens > 0,
      )
      .map((record) => record.answer_native_tokens / record.answer_ref_tokens);

    const warnings = [];
    const degenerate = group.filter(
      (record) =>
        typeof record.post_first_chunk_s === "number" &&
        record.post_first_chunk_s < DEGENERATE_WINDOW_SECONDS &&
        record.answer_ref_tokens >= 64,
    );
    if (degenerate.length > 0) {
      warnings.push({
        code: "single-chunk-delivery",
        count: degenerate.length,
        detail:
          `post-first-chunk window below ${DEGENERATE_WINDOW_SECONDS}s on ${degenerate.length} record(s): ` +
          "the answer arrived in one chunk, so this window is not a decode window",
      });
    }
    const small = group.filter(
      (record) => record.answer_ref_tokens < SMALL_ANSWER_TOKENS,
    );
    if (small.length > 0) {
      warnings.push({
        code: "small-answer",
        count: small.length,
        detail:
          `${small.length} record(s) carry fewer than ${SMALL_ANSWER_TOKENS} reference tokens: ` +
          "startup and drain dominate, so steady-state decode is not measured",
      });
    }
    const ratio = ratios.length > 0 ? median(ratios) : null;
    if (ratio !== null && ratio > TOKENIZER_INFLATION_RATIO) {
      warnings.push({
        code: "tokenizer-inflation",
        count: ratios.length,
        detail:
          `provider-native tokens are ${ratio.toFixed(2)}x the reference count: ` +
          "native figures are not comparable with reference-unit figures",
      });
    }
    const withReasoning = group.filter(
      (record) => typeof record.reasoning_tokens === "number" && record.reasoning_tokens > 0,
    );
    if (withReasoning.length > 0) {
      warnings.push({
        code: "reasoning-in-window",
        count: withReasoning.length,
        detail:
          `${withReasoning.length} record(s) produced reasoning tokens inside the measured window: ` +
          "the rate is answer-plus-reasoning, not an answer-only rate",
      });
    }
    const postFirstChunkSpread = spread(postFirstChunk);
    if (postFirstChunkSpread !== null && postFirstChunkSpread > SPREAD_WARN_RATIO) {
      warnings.push({
        code: "run-to-run-spread",
        count: postFirstChunk.length,
        detail:
          `post-first-chunk rate varies by ${(postFirstChunkSpread * 100).toFixed(0)}% between the ` +
          "slowest and fastest run: the median is not a stable measurement",
      });
    }
    if (!group.some((record) => typeof record.wall_s === "number")) {
      warnings.push({
        code: "no-wall-cross-check",
        count: group.length,
        detail: "no wall-clock observation: the recorded windows are unverified",
      });
    }

    summaries.push({
      key,
      label: group[0].label,
      workload: group[0].workload,
      samples: group.length,
      answer_ref_tokens_median: median(group.map((record) => record.answer_ref_tokens)),
      tokenizer_ratio: ratio,
      post_first_chunk: {
        n: postFirstChunk.length,
        median: median(postFirstChunk),
        p90: percentile(postFirstChunk, 0.9),
        max: postFirstChunk.length > 0 ? Math.max(...postFirstChunk) : null,
        spread: postFirstChunkSpread,
      },
      round_trip: {
        n: roundTrip.length,
        median: median(roundTrip),
      },
      wall: {
        n: wall.length,
        median: median(wall),
      },
      native_post_first_chunk: {
        n: native.length,
        median: median(native),
      },
      warnings,
    });
  }

  summaries.sort((a, b) => b.samples - a.samples || a.key.localeCompare(b.key));
  return { groups: summaries, recordCount: records.length };
}

function formatRate(value) {
  if (value === null || value === undefined) return "-";
  return value.toFixed(1);
}

export function renderReport(result) {
  const lines = [];
  lines.push(`records: ${result.recordCount}`);
  lines.push("");
  const header = [
    "group",
    "n",
    "answer(ref)",
    "native/ref",
    "post-1st-chunk med",
    "p90",
    "max",
    "round-trip med",
    "wall med",
  ].join(" | ");
  lines.push(header);
  lines.push("-".repeat(header.length));
  for (const group of result.groups) {
    lines.push(
      [
        group.key,
        group.samples,
        group.answer_ref_tokens_median ?? "-",
        group.tokenizer_ratio === null ? "-" : group.tokenizer_ratio.toFixed(2),
        formatRate(group.post_first_chunk.median),
        formatRate(group.post_first_chunk.p90),
        formatRate(group.post_first_chunk.max),
        formatRate(group.round_trip.median),
        formatRate(group.wall.median),
      ].join(" | "),
    );
  }
  const warned = result.groups.filter((group) => group.warnings.length > 0);
  if (warned.length > 0) {
    lines.push("");
    lines.push("warnings (a rate with a warning is not a publishable number)");
    for (const group of warned) {
      for (const warning of group.warnings) {
        lines.push(`  [${warning.code}] ${group.key}: ${warning.detail}`);
      }
    }
  }
  return lines.join("\n");
}

function main(argv) {
  const args = argv.slice(2);
  const path = args.find((arg) => !arg.startsWith("--"));
  if (!path) {
    process.stderr.write("usage: throughput-report.mjs <records.jsonl> [--overhead SECONDS] [--json]\n");
    return 2;
  }
  const overheadIndex = args.indexOf("--overhead");
  const overheadSeconds =
    overheadIndex >= 0 && args[overheadIndex + 1] !== undefined
      ? Number(args[overheadIndex + 1])
      : undefined;
  if (overheadSeconds !== undefined && !Number.isFinite(overheadSeconds)) {
    process.stderr.write("--overhead must be a number\n");
    return 2;
  }
  let records;
  try {
    records = parseRecords(readFileSync(path, "utf8"));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
  const result = analyze(records, { overheadSeconds });
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`${renderReport(result)}\n`);
  }
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exit(main(process.argv));
}
