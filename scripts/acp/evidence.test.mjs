import assert from "node:assert/strict";
import test from "node:test";

import { normalizeEvidence } from "./evidence.mjs";

test("evidence retains only allowlisted keys and schema enums", () => {
  const secrets = [
    "Authorization: Basic dXNlcjpwYXNzd29yZA==",
    "cookie=sessionid123",
    "-----BEGIN PRIVATE KEY-----not-a-real-key",
    "opaque-refresh-value",
  ];
  const evidence = normalizeEvidence(
    {
      authorization: secrets[0],
      content: { type: "text", text: secrets[1] },
      privateMaterial: secrets[2],
      nested: { refreshToken: secrets[3], unsafeKeyName: "also-secret" },
      sessionUpdate: "agent_message_chunk",
    },
    {
      allowedKeys: [
        "authorization",
        "content",
        "nested",
        "privateMaterial",
        "refreshToken",
        "sessionUpdate",
        "text",
        "type",
      ],
      allowedStrings: ["agent_message_chunk", "text"],
    },
  );
  for (const secret of secrets) assert.equal(evidence.preview.includes(secret), false);
  assert.equal(evidence.preview.includes("also-secret"), false);
  const projected = JSON.parse(evidence.preview);
  assert.equal(projected.sessionUpdate, "agent_message_chunk");
  assert.equal(projected.content.type, "text");
  assert.deepEqual(projected.content.text, {
    bytes: Buffer.byteLength(secrets[1]),
    omitted: true,
    type: "string",
  });
  assert.equal(projected.authorization, "<redacted>");
  assert.equal(projected.nested.refreshToken, "<redacted>");
  assert.equal(projected.nested._omittedProperties, 1);
});

test("evidence truncation remains UTF-8 bounded after conservative projection", () => {
  const evidence = normalizeEvidence(
    { samples: Array.from({ length: 1000 }, (_, index) => index) },
    { allowedKeys: ["samples"], maxBytes: 256 },
  );
  assert.equal(evidence.truncated, true);
  assert.equal(evidence.retainedBytes <= 256, true);
  assert.equal(Buffer.byteLength(evidence.preview), evidence.retainedBytes);
});
