#!/usr/bin/env node
import assert from "node:assert/strict";
import test from "node:test";

import { analyze, parseRecords, renderReport } from "./throughput-report.mjs";

function record(overrides = {}) {
  return {
    label: "Model A (High)",
    workload: "prose",
    answer_ref_tokens: 626,
    answer_native_tokens: 613,
    reasoning_tokens: 0,
    ttft_s: 4.56,
    post_first_chunk_s: 4.0,
    round_trip_s: 8.56,
    ...overrides,
  };
}

function codes(group) {
  return group.warnings.map((warning) => warning.code).sort();
}

test("parseRecords accepts a normalized JSONL stream", () => {
  const records = parseRecords(`${JSON.stringify(record())}\n\n${JSON.stringify(record())}\n`);
  assert.equal(records.length, 2);
  assert.equal(records[0].label, "Model A (High)");
});

test("parseRecords rejects records that break the normalized contract", () => {
  assert.throws(() => parseRecords("not json\n"), /invalid JSON/);
  assert.throws(() => parseRecords("[]\n"), /expected a JSON object/);
  assert.throws(() => parseRecords(`${JSON.stringify({ workload: "prose" })}\n`), /missing "label"/);
  assert.throws(
    () => parseRecords(`${JSON.stringify({ label: "M", workload: "prose" })}\n`),
    /answer_ref_tokens/,
  );
  assert.throws(
    () => parseRecords(`${JSON.stringify(record({ post_first_chunk_s: "fast" }))}\n`),
    /post_first_chunk_s/,
  );
  assert.throws(() => parseRecords("\n"), /no records found/);
});

test("the post-first-chunk rate is answer tokens over the streaming window", () => {
  const result = analyze([record()]);
  const group = result.groups[0];
  assert.equal(group.key, "Model A (High) :: prose");
  assert.equal(group.samples, 1);
  assert.equal(group.post_first_chunk.n, 1);
  assert.equal(group.post_first_chunk.median, 626 / 4.0);
  assert.equal(group.round_trip.median, 626 / 8.56);
});

test("the wall rate removes harness overhead before dividing", () => {
  const withOverhead = analyze([record({ wall_s: 17.66 })], { overheadSeconds: 9.3 });
  assert.equal(withOverhead.groups[0].wall.median, 626 / (17.66 - 9.3));

  const withoutOverhead = analyze([record({ wall_s: 17.66 })]);
  assert.equal(withoutOverhead.groups[0].wall.median, 626 / 17.66);
});

test("a single-chunk delivery is reported instead of a decode rate", () => {
  const result = analyze([record({ post_first_chunk_s: 0.07, answer_ref_tokens: 908 })]);
  assert.ok(codes(result.groups[0]).includes("single-chunk-delivery"));
});

test("a short answer is reported as unreliable for steady-state decode", () => {
  const result = analyze([record({ answer_ref_tokens: 400 })]);
  assert.ok(codes(result.groups[0]).includes("small-answer"));
});

test("a tokenizer gap above the inflation threshold is reported", () => {
  const result = analyze([record({ answer_ref_tokens: 5001, answer_native_tokens: 8892 })]);
  const group = result.groups[0];
  assert.ok(codes(group).includes("tokenizer-inflation"));
  assert.ok(group.tokenizer_ratio > 1.25);
});

test("a prose workload with a near-unity tokenizer ratio is not flagged as inflated", () => {
  const result = analyze([record()]);
  assert.ok(!codes(result.groups[0]).includes("tokenizer-inflation"));
});

test("reasoning tokens inside the window are reported", () => {
  const result = analyze([record({ reasoning_tokens: 1426 })]);
  assert.ok(codes(result.groups[0]).includes("reasoning-in-window"));
});

test("run-to-run spread above the threshold is reported", () => {
  const result = analyze([
    record({ post_first_chunk_s: 1.63, answer_ref_tokens: 400 }),
    record({ post_first_chunk_s: 1.15, answer_ref_tokens: 400 }),
  ]);
  assert.ok(codes(result.groups[0]).includes("run-to-run-spread"));
});

test("a group without wall-clock observations is flagged as unverified", () => {
  const { wall_s: _omitted, ...withoutWall } = record();
  const result = analyze([withoutWall]);
  assert.ok(codes(result.groups[0]).includes("no-wall-cross-check"));
});

test("the case-study measurement reproduces the published document figures", () => {
  // The Gemini 3.8 Flash (High) prose probe recorded in
  // docs/token-throughput-measurement.md.
  const result = analyze([
    record({
      label: "Gemini 3.8 Flash (High)",
      workload: "prose",
      answer_ref_tokens: 626,
      answer_native_tokens: 613,
      reasoning_tokens: 1426,
      ttft_s: 4.56,
      post_first_chunk_s: 4.0,
      round_trip_s: 8.56,
      wall_s: 17.66,
    }),
  ]);
  const group = result.groups[0];
  assert.equal(group.post_first_chunk.median, 156.5);
  assert.equal(group.tokenizer_ratio.toFixed(2), "0.98");
  assert.ok(!codes(group).includes("single-chunk-delivery"));
  assert.ok(codes(group).includes("reasoning-in-window"));
});

test("groups are separated by label and workload", () => {
  const result = analyze([
    record({ workload: "prose" }),
    record({ workload: "integers" }),
  ]);
  assert.equal(result.groups.length, 2);
  assert.deepEqual(
    result.groups.map((group) => group.workload).sort(),
    ["integers", "prose"],
  );
});

test("renderReport lists every group and its warnings", () => {
  const report = renderReport(
    analyze([record({ answer_ref_tokens: 400 }), record({ workload: "integers" })]),
  );
  assert.match(report, /records: 2/);
  assert.match(report, /Model A \(High\) :: prose/);
  assert.match(report, /Model A \(High\) :: integers/);
  assert.match(report, /warnings/);
  assert.match(report, /\[small-answer\]/);
});
