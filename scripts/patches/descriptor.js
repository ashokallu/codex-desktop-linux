"use strict";

const PHASE_MAIN_BUNDLE = "main-bundle";
const PHASE_EXTRACTED_APP_PRE_WEBVIEW = "extracted-app:pre-webview";
const PHASE_WEBVIEW_ASSET = "webview-asset";
const PHASE_EXTRACTED_APP_POST_WEBVIEW = "extracted-app:post-webview";

const PATCH_PHASES = new Set([
  PHASE_MAIN_BUNDLE,
  PHASE_EXTRACTED_APP_PRE_WEBVIEW,
  PHASE_WEBVIEW_ASSET,
  PHASE_EXTRACTED_APP_POST_WEBVIEW,
]);
const EXTRACTED_APP_PHASES = new Set([
  PHASE_EXTRACTED_APP_PRE_WEBVIEW,
  PHASE_EXTRACTED_APP_POST_WEBVIEW,
]);

const CI_POLICY_REQUIRED_UPSTREAM = "required-upstream";
const CI_POLICY_OPTIONAL = "optional";
const CI_POLICY_OPT_IN = "opt-in";
const CI_POLICIES = new Set([
  CI_POLICY_REQUIRED_UPSTREAM,
  CI_POLICY_OPTIONAL,
  CI_POLICY_OPT_IN,
]);

// The name a descriptor gives to the target it owns.
//
// Two descriptors that share a phase and an order are applied in an order the
// engine derives from a file name rather than from the authors' intent, so a
// descriptor may name the target it owns to show that it cannot collide with
// a descriptor that owns a different one.
const PATCH_SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

// An order positions a descriptor within its phase, so it has to be a finite
// number for the grouping and the sort to stay total. A fractional order is
// how a descriptor takes the slot between two neighbours without renumbering
// them, so it is accepted; a non-finite order is not.
function assertPatchOrder(order, label) {
  if (order == null) return;
  if (typeof order !== "number" || !Number.isFinite(order)) {
    throw new Error(`${label} order must be a finite number`);
  }
}

function descriptorId(descriptor) {
  return descriptor.id ?? descriptor.name;
}

function assertDescriptorBase(descriptor, phase) {
  if (descriptor == null || typeof descriptor !== "object" || Array.isArray(descriptor)) {
    throw new Error(`Patch descriptor for phase '${phase}' must be an object`);
  }
  const id = descriptorId(descriptor);
  if (typeof id !== "string" || id.length === 0) {
    throw new Error(`Patch descriptor for phase '${phase}' must have id or name`);
  }
  if (typeof descriptor.apply !== "function") {
    throw new Error(`Patch descriptor '${id}' must export an apply function`);
  }
  assertPatchOrder(descriptor.order, `Patch descriptor '${id}'`);
  const ciPolicy = descriptor.ciPolicy ?? CI_POLICY_OPTIONAL;
  if (!CI_POLICIES.has(ciPolicy)) {
    throw new Error(`Patch descriptor '${id}' has unsupported ciPolicy '${ciPolicy}'`);
  }
  if (descriptor.enforceWhenEnabled != null && typeof descriptor.enforceWhenEnabled !== "boolean") {
    throw new Error(`Patch descriptor '${id}' enforceWhenEnabled must be a boolean`);
  }
  if (descriptor.enforceWhenEnabled === false && ciPolicy !== CI_POLICY_OPTIONAL) {
    throw new Error(
      `Patch descriptor '${id}' can disable enabled-feature enforcement only with ciPolicy 'optional'`,
    );
  }
  if (descriptor.patchScope != null &&
    (typeof descriptor.patchScope !== "string" || !PATCH_SCOPE_PATTERN.test(descriptor.patchScope))) {
    throw new Error(`Patch descriptor '${id}' patchScope must match ${PATCH_SCOPE_PATTERN.source}`);
  }
  if (descriptor.composesPatches != null) {
    throw new Error(`Patch descriptor '${id}' uses removed composesPatches support`);
  }
  return id;
}

function patchDescriptor(phase, descriptor) {
  if (!PATCH_PHASES.has(phase)) {
    throw new Error(`Unsupported patch phase '${phase}'`);
  }
  const id = assertDescriptorBase(descriptor, phase);
  return {
    ...descriptor,
    id,
    name: descriptor.name ?? id,
    phase,
    ciPolicy: descriptor.ciPolicy ?? CI_POLICY_OPTIONAL,
    enforceWhenEnabled: descriptor.enforceWhenEnabled ?? true,
  };
}

function mainBundlePatch(descriptor) {
  return patchDescriptor(PHASE_MAIN_BUNDLE, descriptor);
}

function webviewAssetPatch(descriptor) {
  const pattern = descriptor?.assetPattern ?? descriptor?.pattern;
  const needles = descriptor?.assetNeedles;
  const id = descriptorId(descriptor ?? {});
  if (needles != null && (
    !Array.isArray(needles) || needles.length === 0 ||
    needles.some((needle) => typeof needle !== "string" || needle.length === 0)
  )) {
    throw new Error(`Webview asset patch '${id ?? "unknown"}' assetNeedles must be non-empty strings`);
  }
  if (pattern == null && needles == null) {
    throw new Error(`Webview asset patch '${id ?? "unknown"}' must define assetNeedles, assetPattern or pattern`);
  }
  if (descriptor.assetMatch != null && typeof descriptor.assetMatch !== "function") {
    throw new Error(`Webview asset patch '${id ?? "unknown"}' assetMatch must be a function`);
  }
  if (descriptor.allowMultipleAssets != null &&
      (typeof descriptor.allowMultipleAssets !== "boolean" ||
       (descriptor.allowMultipleAssets && typeof descriptor.assetMatch !== "function"))) {
    throw new Error(`Webview asset patch '${id ?? "unknown"}' allowMultipleAssets requires a boolean and an assetMatch function`);
  }
  return patchDescriptor(PHASE_WEBVIEW_ASSET, descriptor);
}

function extractedAppPatch(descriptor) {
  const phase = descriptor?.phase;
  if (!EXTRACTED_APP_PHASES.has(phase)) {
    const id = descriptorId(descriptor ?? {});
    throw new Error(
      `Extracted app patch '${id ?? "unknown"}' must use phase '${PHASE_EXTRACTED_APP_PRE_WEBVIEW}' or '${PHASE_EXTRACTED_APP_POST_WEBVIEW}'`,
    );
  }
  return patchDescriptor(phase, descriptor);
}

module.exports = {
  CI_POLICIES,
  CI_POLICY_OPT_IN,
  CI_POLICY_OPTIONAL,
  CI_POLICY_REQUIRED_UPSTREAM,
  EXTRACTED_APP_PHASES,
  PATCH_PHASES,
  PATCH_SCOPE_PATTERN,
  PHASE_EXTRACTED_APP_POST_WEBVIEW,
  PHASE_EXTRACTED_APP_PRE_WEBVIEW,
  PHASE_MAIN_BUNDLE,
  PHASE_WEBVIEW_ASSET,
  assertPatchOrder,
  extractedAppPatch,
  mainBundlePatch,
  patchDescriptor,
  webviewAssetPatch,
};
