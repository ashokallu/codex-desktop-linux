import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

const MAX_RESULT_BYTES = 4 * 1024 * 1024;

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export async function abortAndJoinAfterActivity(activityPromise, abortController, controllerPromise) {
  let activityError = null;
  try {
    await activityPromise;
  } catch (error) {
    activityError = error;
  }
  abortController.abort();
  const controllerResult = await controllerPromise;
  return Object.freeze({ activityError, controllerResult });
}

export function controllerCloseoutProved(value) {
  return value
    && new Set(["SUCCEEDED", "FAILED", "CANCELLED", "BLOCKED"]).has(value.terminalState)
    && (
      value.adapterSupervision?.status === "CONFIRMED"
      || value.adapterFallbackCleanup?.status === "CONFIRMED_EMPTY"
    );
}

export function trustedAttemptEvidence({ id, controller, supervisionBytes, perTurnCeilingUsd }) {
  const supervisionSha256 = supervisionBytes === null ? null : sha256(supervisionBytes);
  const confirmed = supervisionBytes !== null
    && controller?.adapterSupervision?.status === "CONFIRMED"
    && controller.adapterSupervision.sha256 === supervisionSha256;
  let supervision = null;
  if (confirmed) {
    try {
      supervision = JSON.parse(supervisionBytes.toString("utf8"));
    } catch {
      supervision = null;
    }
  }
  const usageCost = supervision?.usageCost;
  const costStatus = !confirmed || supervision === null || usageCost === null || !Number.isFinite(perTurnCeilingUsd)
    ? "UNPROVEN"
    : usageCost?.currency !== "USD"
      || !Number.isFinite(usageCost.amount)
      || usageCost.amount < 0
      ? "INVALID"
      : usageCost.amount > perTurnCeilingUsd
        ? "EXCEEDED"
        : "OBSERVED";
  return Object.freeze({
    id,
    terminalState: controller?.terminalState ?? null,
    code: controller?.code ?? null,
    supervisionConfirmed: confirmed && supervision !== null,
    supervisionSha256,
    terminal: supervision?.terminal ?? null,
    primaryFailure: supervision?.primaryFailure ?? null,
    usageCost: costStatus === "OBSERVED" || costStatus === "EXCEEDED" ? usageCost : null,
    costStatus,
    cleanup: supervision?.cleanup ?? controller?.adapterFallbackCleanup ?? null,
  });
}

export function summarizeAttemptCosts(attempts, suiteCeilingUsd, expectedAttemptIds = attempts.map(({ id }) => id)) {
  const retainedIds = attempts.map(({ id }) => id).sort();
  const expectedIds = [...new Set(expectedAttemptIds)].sort();
  if (
    !Number.isFinite(suiteCeilingUsd)
    || attempts.length === 0
    || JSON.stringify(retainedIds) !== JSON.stringify(expectedIds)
    || attempts.some(({ costStatus }) => costStatus === "UNPROVEN")
  ) {
    return Object.freeze({
      status: "UNPROVEN",
      reason: "one or more started turns have no digest-bound USD usage observation",
      observedUsd: null,
    });
  }
  if (attempts.some(({ costStatus }) => costStatus === "INVALID")) {
    return Object.freeze({
      status: "UNPROVEN",
      reason: "one or more digest-bound usage observations are not valid USD costs",
      observedUsd: null,
    });
  }
  const observedUsd = attempts.reduce((sum, { usageCost }) => sum + usageCost.amount, 0);
  if (attempts.some(({ costStatus }) => costStatus === "EXCEEDED") || observedUsd > suiteCeilingUsd) {
    return Object.freeze({ status: "EXCEEDED", reason: "an observed cost ceiling was exceeded", observedUsd });
  }
  return Object.freeze({ status: "OBSERVED", reason: null, observedUsd });
}

export function writeAtomicDurableResult(path, value) {
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
  if (bytes.length < 1 || bytes.length > MAX_RESULT_BYTES) {
    throw new Error("Phase C result ledger exceeded its durable byte bound");
  }
  const temporaryPath = `${path}.tmp-${process.pid}-${randomUUID()}`;
  let fileDescriptor;
  let directoryDescriptor;
  try {
    fileDescriptor = openSync(temporaryPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    let written = 0;
    while (written < bytes.length) {
      written += writeSync(fileDescriptor, bytes, written, bytes.length - written, written);
    }
    fsyncSync(fileDescriptor);
    closeSync(fileDescriptor);
    fileDescriptor = undefined;
    linkSync(temporaryPath, path);
    unlinkSync(temporaryPath);
    directoryDescriptor = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
    fsyncSync(directoryDescriptor);
  } catch (error) {
    if (fileDescriptor !== undefined) closeSync(fileDescriptor);
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    throw error;
  } finally {
    if (directoryDescriptor !== undefined) closeSync(directoryDescriptor);
  }
}
