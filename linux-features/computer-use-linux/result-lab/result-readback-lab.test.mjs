// LAB ONLY. These tests exercise the isolated synthetic result-readback model.
// They do not read real task history, scrape UI, call providers, or prove a
// production task-plane/admission boundary.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";

import { createFixtureCanonicalOwner } from "./fixture-canonical-owner.mjs";
import {
  RESULT_LAB_BOUNDS,
  createResultReadbackLab,
  issueLabResultRef,
  reconstructLabPages,
} from "./result-readback-lab.mjs";

const INTEGRITY_KEY = randomBytes(32);
const CALLER = "caller-lab-a";
const OTHER_CALLER = "caller-lab-b";
const IDENTITY = Object.freeze({
  hostId: "host-lab-001",
  taskId: "task-lab-001",
  turnId: "turn-lab-001",
  itemId: "item-lab-final-001",
  contentRevision: "rev-001",
});

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function setup(text, identity = IDENTITY) {
  const owner = createFixtureCanonicalOwner();
  const materialized = owner.materialize({ text, identity });
  owner.grant(CALLER, materialized.identity);
  const resultRef = issueLabResultRef({
    callerId: CALLER,
    identity: materialized.identity,
    contentSha256: materialized.contentSha256,
    integrityKey: INTEGRITY_KEY,
  });
  const reader = createResultReadbackLab({ owner, integrityKey: INTEGRITY_KEY });
  return { owner, reader, resultRef, materialized };
}

function readAll(reader, resultRef, maxBytes, callerId = CALLER) {
  const pages = [];
  let cursor = null;
  for (let index = 0; index < 10_000; index += 1) {
    const response = reader.read({ callerId, resultRef, cursor, maxBytes });
    if (response.status !== "available" && response.status !== "complete") {
      return { pages, response };
    }
    if (response.status === "complete" && response.byteRange.start === response.byteRange.totalBytes) {
      return { pages, response };
    }
    pages.push(response);
    if (response.nextCursor === null) return { pages, response };
    assert.equal(typeof response.nextCursor, "string");
    cursor = response.nextCursor;
  }
  throw new Error("page loop exceeded the lab bound");
}

function assertExactRanges(pages, totalBytes) {
  let offset = 0;
  for (const page of pages) {
    assert.equal(page.byteRange.start, offset);
    assert.ok(page.byteRange.endExclusive > offset);
    assert.equal(page.byteRange.totalBytes, totalBytes);
    const pageBytes = Buffer.from(page.bytes, "utf8");
    assert.equal(pageBytes.length, page.byteRange.endExclusive - page.byteRange.start);
    assert.notEqual(pageBytes[0] & 0xc0, 0x80);
    offset = page.byteRange.endExclusive;
  }
  assert.equal(offset, totalBytes);
}

test("multi-byte Unicode pages stay UTF-8 safe and reconstruct without gaps", () => {
  const text = `A😀B\u0301C漢字D🧪E${" tail ".repeat(40)}終`;
  const expected = Buffer.from(text, "utf8");
  const { reader, resultRef } = setup(text);
  const { pages, response } = readAll(reader, resultRef, 4);

  assert.ok(pages.length > 10);
  assert.equal(pages[0].bytes, "A");
  assert.equal(pages[1].bytes, "😀");
  assertExactRanges(pages, expected.length);
  for (const page of pages) {
    assert.equal(page.status, "available");
    assert.equal(page.sha256, sha256Hex(expected));
    assert.deepEqual(page.identity, IDENTITY);
  }
  assert.equal(response.status, "complete");
  assert.equal(response.nextCursor, null);

  const reconstructed = reconstructLabPages(pages);
  assert.equal(reconstructed.status, "complete");
  assert.equal(reconstructed.bytes, text);
  assert.equal(reconstructed.sha256, sha256Hex(expected));
  assert.equal(reconstructed.byteRange.endExclusive, expected.length);

  const gapped = pages.slice(0, 2).concat(pages.slice(3));
  assert.equal(reconstructLabPages(gapped).status, "cursor_mismatch");
});

test("same cursor replay returns the same bytes, range, and next cursor", () => {
  const text = `replay-${"😀漢".repeat(30)}-end`;
  const { reader, resultRef } = setup(text);
  const first = reader.read({ callerId: CALLER, resultRef, maxBytes: 7 });
  assert.equal(first.status, "available");
  assert.equal(typeof first.nextCursor, "string");

  const second = reader.read({ callerId: CALLER, resultRef, cursor: first.nextCursor, maxBytes: 7 });
  const replay = reader.read({ callerId: CALLER, resultRef, cursor: first.nextCursor });
  assert.deepEqual(replay, second);
  assert.equal(replay.byteRange.start, first.byteRange.endExclusive);
  assert.equal(typeof replay.nextCursor, "string");
  assert.equal(reader.read({
    callerId: CALLER,
    resultRef,
    cursor: first.nextCursor,
    maxBytes: 8,
  }).status, "cursor_mismatch");
});

test("forged references and cursors fail integrity verification", () => {
  const { reader, resultRef } = setup(`forgery-${"abc😀".repeat(20)}`);
  const first = reader.read({ callerId: CALLER, resultRef, maxBytes: 5 });
  assert.equal(first.status, "available");

  const [refPrefix, refPayload, refMac] = resultRef.split(".");
  const forgedRef = `${refPrefix}.${refPayload[0] === "A" ? "B" : "A"}${refPayload.slice(1)}.${refMac}`;
  assert.equal(reader.read({ callerId: CALLER, resultRef: forgedRef }).status, "integrity_failure");

  const [cursorPrefix, cursorPayload, cursorMac] = first.nextCursor.split(".");
  const forgedCursor = `${cursorPrefix}.${cursorPayload[0] === "A" ? "B" : "A"}${cursorPayload.slice(1)}.${cursorMac}`;
  assert.equal(reader.read({
    callerId: CALLER,
    resultRef,
    cursor: forgedCursor,
  }).status, "integrity_failure");
});

test("a cursor from another result is rejected as a mismatch", () => {
  const first = setup(`first-${"😀".repeat(20)}`);
  const second = setup(`second-${"漢".repeat(20)}`);
  const firstPage = first.reader.read({ callerId: CALLER, resultRef: first.resultRef, maxBytes: 6 });
  assert.equal(firstPage.status, "available");

  const mismatch = second.reader.read({
    callerId: CALLER,
    resultRef: second.resultRef,
    cursor: firstPage.nextCursor,
  });
  assert.equal(mismatch.status, "cursor_mismatch");
  assert.equal(mismatch.reason, "cursor_reference_binding");
});

test("unauthorized callers and revoked access are rejected on every read", () => {
  const { owner, reader, resultRef } = setup(`authorization-${"x".repeat(40)}`);
  const first = reader.read({ callerId: CALLER, resultRef, maxBytes: 8 });
  assert.equal(first.status, "available");

  const other = reader.read({ callerId: OTHER_CALLER, resultRef, maxBytes: 8 });
  assert.equal(other.status, "unauthorized");
  assert.equal(other.reason, "caller_binding");

  owner.revoke(CALLER);
  const revoked = reader.read({ callerId: CALLER, resultRef, cursor: first.nextCursor });
  assert.equal(revoked.status, "unauthorized");
  assert.equal(revoked.reason, "caller_not_granted");
});

test("a changed content revision invalidates the old reference", () => {
  const { owner, reader, resultRef } = setup(`revision-${"x".repeat(40)}`);
  const nextIdentity = { ...IDENTITY, contentRevision: "rev-002" };
  owner.materialize({ text: `revision-${"y".repeat(40)}`, identity: nextIdentity });

  const response = reader.read({ callerId: CALLER, resultRef });
  assert.equal(response.status, "cursor_mismatch");
  assert.equal(response.reason, "identity_mismatch");
});

test("changed bytes without a revision change fail integrity verification", () => {
  const { owner, reader, resultRef } = setup(`integrity-${"x".repeat(40)}`);
  owner.corruptBytesWithoutRevision("tampered without revision");

  const response = reader.read({ callerId: CALLER, resultRef });
  assert.equal(response.status, "integrity_failure");
  assert.equal(response.reason, "owner_hash_mismatch");
});

test("pending, missing, expired, unsupported, and empty results are explicit", () => {
  const { owner, reader, resultRef } = setup(`state-${"x".repeat(20)}`);

  owner.setPending("materializing_after_reference");
  assert.deepEqual(reader.read({ callerId: CALLER, resultRef }), {
    status: "pending",
    reason: "materializing_after_reference",
  });

  owner.setMissing("canonical_missing");
  assert.deepEqual(reader.read({ callerId: CALLER, resultRef }), {
    status: "unavailable",
    reason: "canonical_missing",
  });

  owner.setExpired("retention_expired");
  assert.deepEqual(reader.read({ callerId: CALLER, resultRef }), {
    status: "expired",
    reason: "retention_expired",
  });

  owner.setUnsupported("unsupported_content_block");
  assert.deepEqual(reader.read({ callerId: CALLER, resultRef }), {
    status: "unsupported_shape",
    reason: "unsupported_content_block",
  });

  const empty = setup("");
  assert.deepEqual(empty.reader.read({ callerId: CALLER, resultRef: empty.resultRef }), {
    status: "unavailable",
    reason: "empty_result",
  });
});

test("restart rehydrates the reference and cursor from the same fixture owner", () => {
  const text = `restart-${"😀漢".repeat(30)}-end`;
  const { owner, reader, resultRef } = setup(text);
  const first = reader.read({ callerId: CALLER, resultRef, maxBytes: 6 });
  assert.equal(first.status, "available");
  assert.equal(typeof first.nextCursor, "string");

  const restartedOwner = owner.restart();
  const restartedReader = createResultReadbackLab({
    owner: restartedOwner,
    integrityKey: INTEGRITY_KEY,
  });
  const before = reader.read({ callerId: CALLER, resultRef, cursor: first.nextCursor });
  const after = restartedReader.read({ callerId: CALLER, resultRef, cursor: first.nextCursor });
  assert.deepEqual(after, before);

  const { pages } = readAll(restartedReader, resultRef, 6);
  const reconstructed = reconstructLabPages(pages);
  assert.equal(reconstructed.status, "complete");
  assert.equal(reconstructed.bytes, text);
});

test("a partial page never claims whole-result completeness", () => {
  const text = "abcdefghij";
  const { reader, resultRef } = setup(text);
  const first = reader.read({ callerId: CALLER, resultRef, maxBytes: 3 });
  assert.equal(first.status, "available");
  assert.notEqual(first.nextCursor, null);
  assert.equal(reconstructLabPages([first]).status, "available");
  assert.equal(reconstructLabPages([{ ...first, status: "complete" }]).status, "cursor_mismatch");

  const { pages } = readAll(reader, resultRef, 3);
  for (const page of pages) {
    if (page.nextCursor !== null) assert.equal(page.status, "available");
  }
  const final = pages.at(-1);
  assert.equal(final.status, "available");
  assert.equal(typeof final.nextCursor, "string");
  assert.equal(final.byteRange.start > 0, true);
  assert.equal(reconstructLabPages(pages).status, "complete");

  const whole = reader.read({ callerId: CALLER, resultRef, maxBytes: 100 });
  assert.equal(whole.status, "complete");
  assert.equal(whole.byteRange.start, 0);
  assert.equal(whole.byteRange.endExclusive, Buffer.byteLength(text));
  assert.equal(whole.nextCursor, null);
});

test("invalid bounds and oversized results fail closed", () => {
  const { owner, reader, resultRef } = setup(`bounds-${"x".repeat(20)}`);
  assert.equal(reader.read({ callerId: CALLER, resultRef, maxBytes: 0 }).status, "unsupported_shape");
  assert.equal(reader.read({
    callerId: CALLER,
    resultRef,
    maxBytes: RESULT_LAB_BOUNDS.maxPageBytes + 1,
  }).status, "unsupported_shape");

  const emoji = setup("😀abc");
  const tooSmall = emoji.reader.read({ callerId: CALLER, resultRef: emoji.resultRef, maxBytes: 3 });
  assert.equal(tooSmall.status, "unsupported_shape");
  assert.equal(tooSmall.reason, "max_bytes_too_small_for_code_point");

  assert.throws(() => owner.materialize({
    text: "x".repeat(RESULT_LAB_BOUNDS.maxResultBytes + 1),
    identity: { ...IDENTITY, contentRevision: "rev-oversized" },
  }), RangeError);
});

test("UTF-8 byte-order marks are preserved at the start of every page", () => {
  const text = "\ufefffirst\ufeffsecond";
  const { reader, resultRef } = setup(text);
  const { pages } = readAll(reader, resultRef, 3);
  assert.equal(reconstructLabPages(pages).bytes, text);
});

test("every partial page has a continuation, including the final data page", () => {
  const { reader, resultRef } = setup("abcdef");
  const first = reader.read({ callerId: CALLER, resultRef, maxBytes: 3 });
  const last = reader.read({ callerId: CALLER, resultRef, cursor: first.nextCursor });
  assert.equal(last.status, "available");
  assert.equal(last.bytes, "def");
  assert.equal(typeof last.nextCursor, "string");
  const terminal = reader.read({ callerId: CALLER, resultRef, cursor: last.nextCursor });
  assert.equal(terminal.status, "complete");
  assert.equal(terminal.nextCursor, null);
  assert.equal(terminal.byteRange.start, 6);
  assert.deepEqual(reader.read({ callerId: CALLER, resultRef, cursor: last.nextCursor }), terminal);
});

test("noncanonical authentication tags are rejected", () => {
  const { reader, resultRef } = setup("abcdef");
  const first = reader.read({ callerId: CALLER, resultRef, maxBytes: 3 });
  assert.equal(reader.read({ callerId: CALLER, resultRef: `${resultRef}!` }).status, "integrity_failure");
  assert.equal(reader.read({ callerId: CALLER, resultRef, cursor: `${first.nextCursor}!` }).status,
    "integrity_failure");
});
