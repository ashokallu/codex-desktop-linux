import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const FIXTURE_PATH = fileURLToPath(new URL("./inert-descendant.mjs", import.meta.url));

function wait(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function procIdentity(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = raw.lastIndexOf(") ");
    if (close < 0) return null;
    const fields = raw.slice(close + 2).trim().split(/\s+/);
    return {
      pid,
      processGroupId: Number(fields[2]),
      startTicks: fields[19],
    };
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return null;
    throw error;
  }
}

function groupMembers(processGroupId) {
  const members = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const identity = procIdentity(Number(entry));
    if (identity?.processGroupId === processGroupId) members.push(identity);
  }
  return members.sort((left, right) => left.pid - right.pid);
}

async function waitForEmpty(processGroupId, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (groupMembers(processGroupId).length === 0) return true;
    await wait(10);
  }
  return groupMembers(processGroupId).length === 0;
}

async function waitForIdentityGone(pid, startTicks, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const identity = procIdentity(pid);
    if (!identity || identity.startTicks !== startTicks) return true;
    await wait(10);
  }
  const identity = procIdentity(pid);
  return !identity || identity.startTicks !== startTicks;
}

function signalGroup(processGroupId, signal) {
  try {
    process.kill(-processGroupId, signal);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

function exactOwnedMembers(scope) {
  const expected = new Map(scope.members.map((entry) => [entry.pid, entry.startTicks]));
  const observed = groupMembers(scope.processGroupId);
  if (observed.some((entry) => expected.get(entry.pid) !== entry.startTicks)) {
    const error = new Error("lab process group contains an unowned or reused process identity");
    error.code = "IDENTITY_MISMATCH";
    throw error;
  }
  return observed;
}

function readiness(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buffered = "";
    const timer = setTimeout(() => finish(new Error("inert fixture readiness timed out")), timeoutMs);
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.off("exit", onExit);
      if (error) reject(error);
      else resolve(value);
    };
    const onExit = (code, signal) => finish(new Error(`inert fixture exited before ready (${code ?? signal})`));
    const onData = (chunk) => {
      buffered += chunk.toString("utf8");
      if (Buffer.byteLength(buffered) > 4096) {
        finish(new Error("inert fixture readiness exceeded 4096 bytes"));
        return;
      }
      const newline = buffered.indexOf("\n");
      if (newline < 0) return;
      try {
        const value = JSON.parse(buffered.slice(0, newline));
        if (value?.ready !== true || !Number.isSafeInteger(value.childPid)) throw new Error("invalid readiness payload");
        finish(null, value);
      } catch (error) {
        finish(error);
      }
    };
    child.stdout.on("data", onData);
    child.once("exit", onExit);
  });
}

export class LabProcessSupervisor {
  #nextScope = 1;
  #scopes = new Map();

  async startInertTree() {
    const child = spawn(process.execPath, [FIXTURE_PATH], {
      detached: true,
      env: {},
      stdio: ["ignore", "pipe", "pipe"],
    });
    const scopeId = `lab-scope-${this.#nextScope++}`;
    let spawnedIdentity = null;
    try {
      spawnedIdentity = procIdentity(child.pid);
      if (!spawnedIdentity || spawnedIdentity.processGroupId !== child.pid) {
        throw new Error("inert fixture did not start with an exact process-group identity");
      }
      const ready = await readiness(child, 2_000);
      const identity = procIdentity(child.pid);
      if (
        !identity
        || identity.processGroupId !== spawnedIdentity.processGroupId
        || identity.startTicks !== spawnedIdentity.startTicks
      ) {
        throw new Error("inert fixture process-group identity changed before readiness");
      }
      const members = groupMembers(identity.processGroupId);
      if (!members.some((entry) => entry.pid === ready.childPid)) throw new Error("inert descendant is outside the owned process group");
      this.#scopes.set(scopeId, {
        mainPid: child.pid,
        processGroupId: identity.processGroupId,
        startTicks: identity.startTicks,
        members: members.map(({ pid, startTicks }) => ({ pid, startTicks })),
      });
      return Object.freeze({ scopeId, observedMembers: members.length });
    } catch (error) {
      const currentIdentity = child.pid ? procIdentity(child.pid) : null;
      if (
        spawnedIdentity
        && currentIdentity
        && currentIdentity.processGroupId === spawnedIdentity.processGroupId
        && currentIdentity.startTicks === spawnedIdentity.startTicks
      ) {
        signalGroup(spawnedIdentity.processGroupId, "SIGKILL");
        if (!await waitForEmpty(spawnedIdentity.processGroupId, 1_000)) {
          const cleanupError = new Error("inert fixture startup failed and cleanup remained unproven", { cause: error });
          cleanupError.code = "CLEANUP_UNPROVEN";
          throw cleanupError;
        }
      }
      throw error;
    }
  }

  async reap(scopeId, options = {}) {
    const scope = this.#scopes.get(scopeId);
    if (!scope) {
      const error = new Error(`unknown lab cleanup scope: ${String(scopeId)}`);
      error.code = "UNKNOWN_SCOPE";
      throw error;
    }
    const identity = procIdentity(scope.mainPid);
    if (
      (identity && (
        identity.processGroupId !== scope.processGroupId
        || identity.startTicks !== scope.startTicks
      ))
      || scope.processGroupId !== scope.mainPid
    ) {
      const error = new Error("lab cleanup owner identity is no longer exact");
      error.code = "IDENTITY_MISMATCH";
      throw error;
    }

    const observedMembers = exactOwnedMembers(scope).length;
    signalGroup(scope.processGroupId, "SIGTERM");
    let escalated = false;
    if (!await waitForEmpty(scope.processGroupId, options.termGraceMs ?? 50)) {
      escalated = true;
      signalGroup(scope.processGroupId, "SIGKILL");
    }
    const confirmedEmpty = await waitForEmpty(scope.processGroupId, options.killGraceMs ?? 1_000);
    const remainingMembers = groupMembers(scope.processGroupId).length;
    if (confirmedEmpty) this.#scopes.delete(scopeId);
    return Object.freeze({
      scopeId,
      status: confirmedEmpty ? "CONFIRMED_EMPTY" : "UNPROVEN",
      observedMembers,
      remainingMembers,
      escalated,
    });
  }

  async simulateOwnerLoss(scopeId, options = {}) {
    const scope = this.#scopes.get(scopeId);
    if (!scope) {
      const error = new Error(`unknown lab cleanup scope: ${String(scopeId)}`);
      error.code = "UNKNOWN_SCOPE";
      throw error;
    }
    const identity = procIdentity(scope.mainPid);
    if (
      !identity
      || identity.processGroupId !== scope.processGroupId
      || identity.startTicks !== scope.startTicks
      || scope.processGroupId !== scope.mainPid
    ) {
      const error = new Error("lab owner identity is no longer exact before simulated loss");
      error.code = "IDENTITY_MISMATCH";
      throw error;
    }
    exactOwnedMembers(scope);
    process.kill(scope.mainPid, "SIGKILL");
    if (!await waitForIdentityGone(scope.mainPid, scope.startTicks, options.exitGraceMs ?? 1_000)) {
      const error = new Error("lab owner process remained after simulated loss");
      error.code = "OWNER_LOSS_UNPROVEN";
      throw error;
    }
    const remainingMembers = exactOwnedMembers(scope).length;
    if (remainingMembers < 1) {
      const error = new Error("simulated owner loss did not retain an orphaned descendant");
      error.code = "ORPHAN_TOPOLOGY_UNPROVEN";
      throw error;
    }
    return Object.freeze({ scopeId, ownerAbsent: true, remainingMembers });
  }

  async dispose() {
    const failures = [];
    for (const [scopeId, scope] of this.#scopes) {
      try {
        const members = exactOwnedMembers(scope);
        if (members.length > 0) signalGroup(scope.processGroupId, "SIGKILL");
        if (!await waitForEmpty(scope.processGroupId, 1_000)) failures.push(scopeId);
        else this.#scopes.delete(scopeId);
      } catch {
        failures.push(scopeId);
      }
    }
    if (failures.length > 0) throw new Error(`failed to clean lab scopes: ${failures.join(", ")}`);
  }
}
