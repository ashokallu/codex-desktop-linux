"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { ensureStateIdentity } = require("./host-state-identity.js");

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-identity-test-"));
  t.after(() => {
    assert.equal(path.dirname(base), os.tmpdir());
    assert.match(path.basename(base), /^codex-task-identity-test-/);
    fs.rmSync(base, { recursive: true, force: false });
  });
  const parent = path.join(base, "parent");
  const root = path.join(parent, "state");
  fs.mkdirSync(parent, { mode: 0o700 });
  fs.mkdirSync(root, { mode: 0o700 });
  return { parent, root, identityFile: path.join(parent, "identity.json") };
}

test("state identity persists across restarts and refuses a replaced directory", t => {
  const { parent, root, identityFile } = fixture(t);
  const first = ensureStateIdentity({ root, identityFile, expectedParent: parent });
  assert.ok(first.dev >= 0 && first.ino > 0);
  // Restart with the same directory verifies.
  const restarted = ensureStateIdentity({ root, identityFile, expectedParent: parent });
  assert.deepEqual(restarted, { dev: first.dev, ino: first.ino });
  // Replace the state directory: the next restart must refuse instead of
  // starting fresh and losing an uncertain commit.
  fs.renameSync(root, path.join(parent, "original-state"));
  fs.mkdirSync(root, { mode: 0o700 });
  assert.throws(
    () => ensureStateIdentity({ root, identityFile, expectedParent: parent }),
    error => error?.code === "state_identity_mismatch",
  );
  // The identity record must not move with the state directory.
  assert.equal(fs.readdirSync(parent).includes("identity.json"), true);
});

test("state identity cannot be stored inside the directory it protects", t => {
  const { root } = fixture(t);
  assert.throws(() => ensureStateIdentity({ root, identityFile: path.join(root, "identity.json"), expectedParent: root }),
    error => error?.code === "invalid_state_identity");
});

test("corrupt or non-private identity state fails closed", t => {
  const { parent, root, identityFile } = fixture(t);
  ensureStateIdentity({ root, identityFile, expectedParent: parent });
  fs.writeFileSync(identityFile, "{not-json", { mode: 0o600 });
  assert.throws(
    () => ensureStateIdentity({ root, identityFile, expectedParent: parent }),
    error => error?.code === "corrupt_state_identity",
  );
  fs.chmodSync(root, 0o755);
  assert.throws(
    () => ensureStateIdentity({ root, identityFile, expectedParent: parent }),
    error => error?.code === "unsafe_state_identity",
  );
});

test("a missing active identity is not silently recreated", t => {
  const { parent, root, identityFile } = fixture(t);
  ensureStateIdentity({ root, identityFile, expectedParent: parent });
  fs.unlinkSync(identityFile);
  assert.throws(() => ensureStateIdentity({ root, identityFile, expectedParent: parent, allowCreate: false }),
    error => error?.code === "state_identity_missing");
  assert.equal(fs.existsSync(identityFile), false);
});

test("restart refuses to recreate a missing identity for existing task data", t => {
  const { parent, root, identityFile } = fixture(t);
  ensureStateIdentity({ root, identityFile, expectedParent: parent });
  fs.writeFileSync(path.join(root, 'retained.json'), 'retained', { mode: 0o600 });
  fs.unlinkSync(identityFile);
  assert.throws(() => ensureStateIdentity({ root, identityFile, expectedParent: parent }),
    error => error?.code === 'state_identity_missing');
  assert.equal(fs.readFileSync(path.join(root, 'retained.json'), 'utf8'), 'retained');
  assert.equal(fs.existsSync(identityFile), false);
});

test("invalid paths never create state", t => {
  const { parent, identityFile } = fixture(t);
  assert.throws(
    () => ensureStateIdentity({ root: "relative/state", identityFile, expectedParent: parent }),
    error => error?.code === "invalid_state_identity",
  );
  assert.throws(
    () => ensureStateIdentity({ root: parent + "/state", identityFile: "relative/identity.json", expectedParent: parent }),
    error => error?.code === "invalid_state_identity",
  );
  assert.throws(
    () => ensureStateIdentity({ root: parent + "/state", identityFile: path.join(path.dirname(parent), "elsewhere.json"), expectedParent: parent }),
    error => error?.code === "invalid_state_identity",
  );
});
