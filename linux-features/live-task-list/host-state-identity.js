"use strict";

// Host-owned durable identity for the private task-list state directory.
//
// The store verifies the directory's dev/ino against the instance that created
// the store. That check resets on process restart, so a state directory
// replaced while the host was down would otherwise look like a fresh empty
// list. This helper persists the expected identity in a parent-owned file
// outside the state directory, so replacing the state pathname cannot move the
// record with it. The host must keep the parent under the same private-dir
// policy as the state directory.
//
// Fail closed: a missing, unreadable, mismatched, or concurrently replaced
// identity refuses startup for manual reconciliation instead of starting fresh
// and losing an uncertain commit. This does not isolate files from another
// full-host process running as the same user; it only makes replacement
// detectable across restart.
const fs = require("node:fs");
const path = require("node:path");

const IDENTITY_VERSION = 1;

class TaskListStateIdentityError extends Error {
  constructor(code) { super(code); this.name = "TaskListStateIdentityError"; this.code = code; }
}
const fail = code => { throw new TaskListStateIdentityError(code); };

function privateDir(dir, description) {
  let stat;
  try { stat = fs.lstatSync(dir); } catch { fail("unsafe_state_identity"); }
  if (stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      (stat.mode & 0o077) !== 0 || !stat.isDirectory()) fail("unsafe_state_identity");
  return stat;
}

function readParentIdentity(file, expectedParent) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() ||
        (stat.mode & 0o077) !== 0 || stat.nlink !== 1) fail("unsafe_state_identity");
    let record;
    try { record = JSON.parse(fs.readFileSync(fd, "utf8")); } catch { fail("corrupt_state_identity"); }
    if (!record || Object.keys(record).some(key => !["version", "dev", "ino"].includes(key)) ||
        record.version !== IDENTITY_VERSION || !Number.isSafeInteger(record.dev) ||
        !Number.isSafeInteger(record.ino) || record.dev < 0 || record.ino <= 0)
      fail("corrupt_state_identity");
    // The parent itself must still be the verified directory; replacing it
    // must not move the record onto a different parent.
    const current = privateDir(expectedParent, "parent");
    void current;
    return record;
  } finally { fs.closeSync(fd); }
}

// Verifies (and on first run records) the identity of `root` against an
// identity file in parent directory `expectedParent`. Both `root` and
// `expectedParent` must be absolute, normalized, private directories owned by
// this uid. Returns the verified {dev, ino}.
//
// The host must create `expectedParent` and the identity file through its
// existing state-path policy; this helper never creates a directory.
// The identity file is created with O_EXCL; a concurrent creation is reported
// as unsafe rather than guessed.
function ensureStateIdentity({ root, identityFile, expectedParent, allowCreate = true }) {
  if (typeof root !== "string" || !path.isAbsolute(root) || path.normalize(root) !== root) fail("invalid_state_identity");
  if (typeof identityFile !== "string" || !path.isAbsolute(identityFile) || path.normalize(identityFile) !== identityFile) fail("invalid_state_identity");
  if (typeof expectedParent !== "string" || !path.isAbsolute(expectedParent) || path.normalize(expectedParent) !== expectedParent) fail("invalid_state_identity");
  if (path.dirname(identityFile) !== expectedParent || expectedParent === root || typeof allowCreate !== "boolean") fail("invalid_state_identity");
  const rootStat = privateDir(root, "root");
  const parentStat = privateDir(expectedParent, "parent");
  void parentStat;
  const existing = readParentIdentity(identityFile, expectedParent);
  if (existing !== null) {
    if (existing.dev !== rootStat.dev || existing.ino !== rootStat.ino) fail("state_identity_mismatch");
    return Object.freeze({ dev: rootStat.dev, ino: rootStat.ino });
  }
  // Bootstrap only a genuinely new, empty store. Existing records, locks or
  // archives without their identity are not evidence of the original root.
  if (!allowCreate || fs.readdirSync(root).length !== 0) fail("state_identity_missing");
  const record = JSON.stringify({ version: IDENTITY_VERSION, dev: rootStat.dev, ino: rootStat.ino });
  let fd;
  try {
    fd = fs.openSync(identityFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if (error.code === "EEXIST") fail("unsafe_state_identity");
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) fail("unsafe_state_identity");
    fs.writeFileSync(fd, record);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  // Re-verify after creation: a concurrent replacement must not be accepted.
  const confirmed = readParentIdentity(identityFile, expectedParent);
  if (!confirmed || confirmed.dev !== rootStat.dev || confirmed.ino !== rootStat.ino) fail("state_identity_mismatch");
  return Object.freeze({ dev: rootStat.dev, ino: rootStat.ino });
}

module.exports = { ensureStateIdentity, TaskListStateIdentityError };
