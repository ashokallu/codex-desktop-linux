"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createTaskListCoordinator } = require("./coordinator.js");
const { createTaskListIngress, createRootTaskScopeResolver } = require("./ingress.js");

function ensurePrivateDir(dir) {
  if (typeof dir !== "string" || !path.isAbsolute(dir) || path.normalize(dir) !== dir)
    throw Error("invalid task-list state directory");
  let stat;
  try { stat = fs.lstatSync(dir); } catch (error) {
    if (error.code !== "ENOENT") throw error;
    fs.mkdirSync(dir, { mode: 0o700, recursive: true });
    stat = fs.lstatSync(dir);
  }
  if (stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      (stat.mode & 0o077) !== 0 || !stat.isDirectory())
    throw Error("unsafe task-list state directory");
  if (fs.realpathSync(dir) !== dir) throw Error("unsafe task-list state directory");
  return stat;
}

function check(callback) {
  const value = callback();
  if (value !== undefined && value !== true) {
    if (value && typeof value.then === "function") Promise.resolve(value).catch(() => {});
    throw Error("task-list host lease unavailable");
  }
}

// Host composition for the Desktop list. bindProfile must come from the real
// host, not a model argument, renderer, or stored thread ID. The selected
// profile lease must remain live through worker publication. This module
// does not install itself: Main supplies bindProfile from the Desktop
// account/profile identity. No task-list managed restriction is enforced by
// an existing surface, so authorizePolicy stays null (feature enablement +
// origin is the authority); Main may supply a real check later. No config
// key is invented here.
// If stateIdentity is supplied, the state directory identity is verified
// durably across restarts before any work is admitted; a replaced directory
// refuses startup instead of starting fresh.
function createTaskListHost({ root, bindProfile, authorizePolicy = null, authenticateMcp = null, workerFactory, stateIdentity,
  memoryReader = null } = {}) {
  if (typeof bindProfile !== "function" || authorizePolicy !== null && typeof authorizePolicy !== "function" ||
      authenticateMcp !== null && typeof authenticateMcp !== "function" ||
      workerFactory !== undefined && typeof workerFactory !== "function") throw Error("invalid task-list host dependencies");
  let assertStateCurrent = () => {};
  if (stateIdentity !== undefined) {
    if (!stateIdentity || typeof stateIdentity !== "object" || Array.isArray(stateIdentity) ||
        typeof stateIdentity.identityFile !== "string" ||
        typeof stateIdentity.expectedParent !== "string") throw Error("invalid task-list host dependencies");
    const { ensureStateIdentity } = require("./host-state-identity.js");
    ensureStateIdentity({ root, identityFile: stateIdentity.identityFile, expectedParent: stateIdentity.expectedParent });
    assertStateCurrent = () => ensureStateIdentity({ root, identityFile: stateIdentity.identityFile,
      expectedParent: stateIdentity.expectedParent, allowCreate: false });
  }
  const coordinator = createTaskListCoordinator({ root, ...(workerFactory ? { workerFactory } : {}) });
  // Create the reminders store only after state identity has been bound.
  const remindersRoot = path.join(root, "reminders");
  ensurePrivateDir(remindersRoot);
  const remindersCoordinator = createTaskListCoordinator({ root: remindersRoot, storeKind: "reminders", ...(workerFactory ? { workerFactory } : {}) });
  const resolveScope = async (origin, assertCurrent, connection) => {
    const lease = await bindProfile(origin, connection);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      try {
        const result = lease?.release?.();
        if (result && typeof result.then === "function") Promise.resolve(result).catch(() => {});
      } catch {}
    };
    try {
      if (!lease || typeof lease.profile !== "string" || !lease.profile || lease.profile.length > 512 ||
          typeof lease.assertCurrent !== "function" || typeof lease.release !== "function" ||
          typeof connection?.readThread !== "function") throw Error("task-list profile unavailable");
      const current = () => {
        if (released) throw Error("task-list profile retired");
        assertStateCurrent();
        check(assertCurrent);
        check(() => lease.assertCurrent());
      };
      const resolve = createRootTaskScopeResolver({ profile: lease.profile,
        readThread: (threadId, options) => connection.readThread(threadId, options) });
      const scope = await resolve(origin, current);
      current();
      return Object.freeze({ scope, assertCurrent: () => {
        if (released) throw Error("task-list profile retired");
        assertStateCurrent();
        check(() => lease.assertCurrent());
      }, release });
    } catch (error) { release(); throw error; }
  };
  const ingress = createTaskListIngress({ coordinator, resolveScope, replayRoot: root, authorizePolicy, authenticateMcp, memoryReader, remindersCoordinator });
  return Object.freeze({ ingress, coordinator, remindersCoordinator, assertStateCurrent });
}

module.exports = { createTaskListHost, ensurePrivateDir };
