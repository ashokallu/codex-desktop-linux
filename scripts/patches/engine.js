"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  PATCH_STATUS_APPLIED,
  PATCH_STATUS_ALREADY_APPLIED,
  PATCH_STATUS_FAILED_INTEGRITY,
  PATCH_STATUS_FAILED_REQUIRED,
  PATCH_STATUS_SKIPPED_DISABLED,
  PATCH_STATUS_SKIPPED_OPTIONAL,
  PATCH_STATUS_SKIPPED_TARGET,
  captureWarnings,
  isCriticalPolicy,
  patchStatusFromChange,
  recordPatch,
} = require("../lib/patch-report.js");
const {
  PatchIntegrityError,
  isPatchIntegrityError,
} = require("./integrity-error.js");
const {
  linuxTargetSummary,
} = require("../lib/linux-target-context.js");
const {
  listWebviewScriptAssets,
  patchAssetFiles,
  patchUniqueAssetFile,
} = require("./lib/assets.js");
const {
  CI_POLICIES,
  PATCH_SCOPE_PATTERN,
  PHASE_EXTRACTED_APP_POST_WEBVIEW,
  PHASE_EXTRACTED_APP_PRE_WEBVIEW,
  PHASE_MAIN_BUNDLE,
  PHASE_WEBVIEW_ASSET,
  PATCH_PHASES,
  assertPatchOrder,
} = require("./descriptor.js");
const {
  drainStrategies,
} = require("./strategy-telemetry.js");

const REQUIRED_UPSTREAM = "required-upstream";
const OPTIONAL = "optional";
const OPT_IN = "opt-in";

function descriptorId(descriptor) {
  return descriptor.id ?? descriptor.name;
}

// The target a descriptor can write to.
//
// Two descriptors that share a phase and an order are applied in an order the
// engine derives from a file name, not from what the authors intended. That
// fallback is deterministic, so it never fails a build, but it silently
// decides the sequence for any two descriptors sharing a slot. The ambiguity
// only matters when both descriptors can reach the same target.
//
// A main-bundle descriptor rewrites the one main bundle source, and an
// extracted-app descriptor may rewrite any file of the extracted app, so those
// phases are one shared target unless the descriptor names a narrower one it
// owns. A webview asset descriptor writes only the assets its needles or
// pattern select, so it owns an asset family: that family is derived from the
// selector unless the descriptor names it.
//
// The guard trusts a declared patchScope on purpose. It is the author's
// statement of the target the descriptor owns, it is written into the
// descriptor itself, and it is the only evidence available for two
// descriptors the engine cannot compare by their selector. The trust is
// deliberately limited: a declaration may separate two descriptors, and it
// may only ever tighten the check, so a declaration can never hide two
// descriptors that select the same assets.
function webviewSelectorScope(descriptor) {
  const needles = Array.isArray(descriptor.assetNeedles) ? [...descriptor.assetNeedles].sort() : [];
  const pattern = descriptor.assetPattern ?? descriptor.pattern ?? null;
  const patternSource = pattern instanceof RegExp ? pattern.source : (typeof pattern === "string" ? pattern : null);
  return `webview:${patternSource === null ? "" : `pattern=${patternSource}`}|needles=${needles.join("\u0000")}`;
}

// The target a descriptor claims, or null when it claims none.
function declaredPatchScope(descriptor) {
  const declared = descriptor?.patchScope;
  return typeof declared === "string" && declared.length > 0 ? declared : null;
}

// The target a descriptor reaches, ignoring any claim it makes.
function derivedPatchScope(descriptor) {
  if (descriptor?.phase === PHASE_WEBVIEW_ASSET) return webviewSelectorScope(descriptor);
  return descriptor?.phase ?? PHASE_MAIN_BUNDLE;
}

function patchTargetScope(descriptor) {
  return declaredPatchScope(descriptor) ?? derivedPatchScope(descriptor);
}

// Whether two descriptors in the same slot reach the same target.
//
// A descriptor that declares the target it owns separates itself from a
// descriptor that reaches a different one, and two descriptors that declare
// the same target collide with each other. For webview descriptors, selectors
// determine the assets, so declarations can only add conflicts. For other
// phases, declarations are trusted to distinguish targets; an incorrect
// declaration can hide an overlap.
//
// `overlaps` decides a webview pair by the assets its two selectors reach.
// The selector text alone does not: two differently written selectors can
// select the same asset, and their order would then silently decide the
// result. Without a resolver the selector text is the only evidence, so the
// comparison stays structural.
function samePatchTarget(first, second, overlaps = null) {
  const declaredFirst = declaredPatchScope(first);
  const declaredSecond = declaredPatchScope(second);
  if (declaredFirst !== null && declaredFirst === declaredSecond) return true;
  const bothWebview = first.phase === PHASE_WEBVIEW_ASSET && second.phase === PHASE_WEBVIEW_ASSET;
  if (bothWebview) {
    if (overlaps) return overlaps(first, second);
    return derivedPatchScope(first) === derivedPatchScope(second);
  }
  const separated = declaredFirst !== null && declaredSecond !== null && declaredFirst !== declaredSecond;
  if (separated) return false;
  return derivedPatchScope(first) === derivedPatchScope(second);
}

// The assets one webview descriptor can select. Returns null when the
// selection cannot be established from the assets at hand, so the caller can
// fail closed instead of assuming the two descriptors are separate.
function webviewSelectedAssets(descriptor, index, allAssets) {
  const needles = descriptor.assetNeedles ?? null;
  const rawPattern = descriptor.assetPattern ?? descriptor.pattern ?? null;
  if (rawPattern != null && !(rawPattern instanceof RegExp)) return null;
  const pattern = rawPattern ?? null;
  const matches = (assetName) => pattern == null || patternMatchesAsset(pattern, assetName);
  if (needles == null) {
    if (pattern == null) return null;
    return new Set(allAssets.filter(matches));
  }
  if (!Array.isArray(needles) || needles.length === 0) return null;
  return new Set(index.candidates(needles).filter(matches));
}

// Decides whether two webview descriptors select a common asset.
function webviewAssetOverlapResolver(descriptors, index, allAssets) {
  const selected = new Map();
  for (const descriptor of descriptors) {
    selected.set(descriptor, webviewSelectedAssets(descriptor, index, allAssets));
  }
  return (first, second) => {
    const firstAssets = selected.get(first);
    const secondAssets = selected.get(second);
    // Overlap that cannot be established is a collision: the shared order
    // would then decide which descriptor writes the asset.
    if (firstAssets === null || secondAssets === null) return true;
    for (const asset of firstAssets) if (secondAssets.has(asset)) return true;
    return false;
  };
}

// The collisions among descriptors that will actually run. Descriptors that
// are disabled or that do not apply to this target are not part of the
// sequence, so they cannot collide with anything.
function patchOrderCollisions(descriptors, { overlaps = null } = {}) {
  const groups = new Map();
  for (const descriptor of descriptors) {
    const key = `${descriptor.phase}\u0000${descriptor.order}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(descriptor);
  }
  const collisions = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (let index = 0; index < group.length; index += 1) {
      for (let other = index + 1; other < group.length; other += 1) {
        const first = group[index];
        const second = group[other];
        if (!samePatchTarget(first, second, overlaps)) continue;
        collisions.push({
          phase: first.phase,
          order: first.order,
          scope: declaredPatchScope(first) ?? derivedPatchScope(first),
          first,
          second,
        });
      }
    }
  }
  return collisions;
}

function assertNoPatchOrderCollisions(descriptors, options = {}) {
  const collisions = patchOrderCollisions(descriptors, options);
  if (collisions.length === 0) return;
  const details = collisions.map((collision) =>
    `'${collision.first.id}' and '${collision.second.id}' (phase '${collision.phase}', order ${collision.order}, target '${collision.scope}')`);
  throw new Error(
    `Patch descriptors share an order and can write the same target: ${details.join("; ")}. ` +
    "Give them distinct orders, or name the distinct target each one owns.",
  );
}

function normalizeDescriptor(descriptor, sourcePath = null, index = 0) {
  if (descriptor == null || typeof descriptor !== "object") {
    throw new Error(`Invalid patch descriptor from ${sourcePath ?? "inline descriptor"}`);
  }
  const id = descriptorId(descriptor);
  if (typeof id !== "string" || id.length === 0) {
    throw new Error(`Patch descriptor from ${sourcePath ?? "inline descriptor"} must have id or name`);
  }
  if (typeof descriptor.apply !== "function") {
    throw new Error(`Patch descriptor '${id}' must export an apply function`);
  }
  if (descriptor.assetMatch != null && typeof descriptor.assetMatch !== "function") {
    throw new Error(`Patch descriptor '${id}' assetMatch must be a function`);
  }
  if (descriptor.allowMultipleAssets != null &&
      (typeof descriptor.allowMultipleAssets !== "boolean" ||
       (descriptor.allowMultipleAssets && typeof descriptor.assetMatch !== "function"))) {
    throw new Error(`Patch descriptor '${id}' allowMultipleAssets requires a boolean and an assetMatch function`);
  }
  const ciPolicy = descriptor.ciPolicy ?? OPTIONAL;
  if (!CI_POLICIES.has(ciPolicy)) {
    throw new Error(
      `Patch descriptor '${id}' has unsupported ciPolicy '${ciPolicy}' in ${sourcePath ?? "inline descriptor"}`,
    );
  }
  if (descriptor.enforceWhenEnabled != null && typeof descriptor.enforceWhenEnabled !== "boolean") {
    throw new Error(
      `Patch descriptor '${id}' enforceWhenEnabled must be a boolean in ${sourcePath ?? "inline descriptor"}`,
    );
  }
  if (descriptor.enforceWhenEnabled === false && ciPolicy !== OPTIONAL) {
    throw new Error(
      `Patch descriptor '${id}' can disable enabled-feature enforcement only with ciPolicy 'optional'`,
    );
  }
  if (descriptor.patchScope != null &&
    (typeof descriptor.patchScope !== "string" || !PATCH_SCOPE_PATTERN.test(descriptor.patchScope))) {
    throw new Error(
      `Patch descriptor '${id}' patchScope must match ${PATCH_SCOPE_PATTERN.source} in ${sourcePath ?? "inline descriptor"}`,
    );
  }
  assertPatchOrder(descriptor.order, `Patch descriptor '${id}'`);
  const normalized = {
    ...descriptor,
    ciPolicy,
    enforceWhenEnabled: descriptor.enforceWhenEnabled ?? true,
    id,
    name: descriptor.name ?? id,
    phase: descriptor.phase ?? PHASE_MAIN_BUNDLE,
    sourceKind: descriptor.sourceKind ?? (descriptor.featureId != null ? "feature" : "core"),
    order: descriptor.order ?? 10_000 + index,
    sourcePath,
  };
  if (!PATCH_PHASES.has(normalized.phase)) {
    throw new Error(
      `Patch descriptor '${id}' has unsupported phase '${normalized.phase}' in ${sourcePath ?? "inline descriptor"}`,
    );
  }
  if (normalized.composesPatches != null) {
    throw new Error(`Patch descriptor '${id}' uses removed composesPatches support`);
  }
  return normalized;
}

function descriptorListFromExports(moduleExports, sourcePath) {
  const exported = moduleExports?.descriptors ??
    moduleExports;
  const descriptors = Array.isArray(exported) ? exported : [exported];
  return descriptors.map((descriptor, index) => normalizeDescriptor(descriptor, sourcePath, index));
}

function discoverPatchFiles(root) {
  if (!root || !fs.existsSync(root)) {
    return [];
  }

  const files = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const filePath = path.join(dir, name);
      const stat = fs.statSync(filePath);
      if (stat.isDirectory()) {
        walk(filePath);
      } else if (name === "patch.js") {
        files.push(filePath);
      }
    }
  };
  walk(root);
  return files;
}

function discoverCorePatchDescriptors(options = {}) {
  const root = options.root ?? path.join(__dirname, "core");
  return sortPatchDescriptors(
    discoverPatchFiles(root).flatMap((filePath) => descriptorListFromExports(require(filePath), filePath)),
  );
}

function sortPatchDescriptors(descriptors) {
  return [...descriptors].sort((left, right) => {
    if (left.order !== right.order) {
      return left.order - right.order;
    }
    // Two descriptors that share an order are sequenced by where they came
    // from. The comparison is by code unit, not by locale, so the same
    // descriptors are sequenced the same way on every machine.
    const leftKey = `${left.sourcePath ?? ""}:${left.id}`;
    const rightKey = `${right.sourcePath ?? ""}:${right.id}`;
    if (leftKey === rightKey) return 0;
    return leftKey < rightKey ? -1 : 1;
  });
}

function assertUniquePatchIds(descriptors) {
  const seen = new Map();
  for (const descriptor of descriptors) {
    const previous = seen.get(descriptor.id);
    if (previous != null) {
      throw new Error(
        `Duplicate patch descriptor id '${descriptor.id}' in ${descriptor.sourcePath ?? "inline descriptor"} and ${previous}`,
      );
    }
    seen.set(descriptor.id, descriptor.sourcePath ?? "inline descriptor");
  }
}

function normalizePatchDescriptors(descriptors) {
  const normalized = descriptors.map((descriptor, index) =>
    normalizeDescriptor(descriptor, descriptor.sourcePath ?? null, index),
  );
  assertUniquePatchIds(normalized);
  return sortPatchDescriptors(normalized);
}

function patchTargetSummary(descriptor, context) {
  if (typeof descriptor.targetSummary === "function") {
    return descriptor.targetSummary(context);
  }
  if (typeof descriptor.targetSummary === "string") {
    return descriptor.targetSummary;
  }
  if (descriptor.appliesTo == null) {
    return "all-linux";
  }
  return context?.linux == null
    ? "conditional-linux"
    : `conditional-linux:${linuxTargetSummary(context.linux)}`;
}

function descriptorFailureStatus(descriptor) {
  return isCriticalPolicy(descriptor.ciPolicy) ? PATCH_STATUS_FAILED_REQUIRED : PATCH_STATUS_SKIPPED_OPTIONAL;
}

function describePatchError(descriptor, error) {
  const message = error instanceof Error ? error.message : String(error);
  if (isPatchIntegrityError(error)) {
    return `Patch '${descriptor.id}' integrity failure: ${message}`;
  }
  return `Patch '${descriptor.id}' threw: ${message}`;
}

// Runs a descriptor's apply function so ordinary errors can follow ciPolicy.
// PatchIntegrityError is recorded by the caller and then rethrown because the
// patch could not prove that a failed mutation restored the original bytes.
// Strategy telemetry recorded during the apply is drained into the result so
// it can be attributed to this descriptor's report entry.
function runDescriptorApply(descriptor, fn, fallbackValue) {
  drainStrategies(); // discard stale entries from direct helper calls
  const captured = captureWarnings(() => {
    try {
      return { ok: true, value: fn() };
    } catch (error) {
      return { ok: false, error, value: fallbackValue };
    }
  });
  const outcome = captured.value;
  return {
    value: outcome.value,
    warnings: captured.warnings,
    error: outcome.ok ? null : outcome.error,
    strategies: drainStrategies(),
  };
}

function patchStatusFromDescriptorChange(descriptor, changed, warnings) {
  return patchStatusFromChange(changed, warnings, descriptor.ciPolicy);
}

function normalizeDescriptorStatus(descriptor, status) {
  if (isCriticalPolicy(descriptor.ciPolicy) && status === PATCH_STATUS_SKIPPED_OPTIONAL) {
    return PATCH_STATUS_FAILED_REQUIRED;
  }
  return status;
}

function isSuccessfulStrategy({ strategy }) {
  return strategy === "already-applied" || /^upstream(?:-[a-z0-9_-]+)?$/.test(strategy);
}

function recordDescriptorPatch(report, descriptor, status, reason, context, extraMetadata = null, changed = null) {
  const strategies = extraMetadata?.strategies ?? [];
  const requiresProof = isCriticalPolicy(descriptor.ciPolicy) ||
    (descriptor.sourceKind === "feature" && descriptor.enforceWhenEnabled !== false);
  const successfulStrategy = strategies.some(isSuccessfulStrategy);
  const drift = strategies.some(({ strategy }) => strategy === "none");
  const unchanged = changed === false || status === PATCH_STATUS_ALREADY_APPLIED;
  if ((status === PATCH_STATUS_APPLIED || status === PATCH_STATUS_ALREADY_APPLIED) &&
      (drift || (requiresProof && unchanged && !successfulStrategy))) {
    status = descriptorFailureStatus(descriptor);
    reason = drift ? "patch strategy reported drift" :
      "unchanged enabled patch has no verified match strategy";
  }
  const warnings = Array.isArray(context?.reportWarnings) && context.reportWarnings.length > 0
    ? { warnings: [...context.reportWarnings] }
    : {};
  recordPatch(report, descriptor.id, normalizeDescriptorStatus(descriptor, status), reason, {
    phase: descriptor.phase,
    targetSummary: patchTargetSummary(descriptor, context),
    ciPolicy: descriptor.ciPolicy ?? "optional",
    sourceKind: descriptor.sourceKind ?? "core",
    ...(descriptor.featureId != null ? { featureId: descriptor.featureId } : {}),
    ...(descriptor.sourceKind === "feature"
      ? { enforceWhenEnabled: descriptor.enforceWhenEnabled !== false }
      : {}),
    ...(extraMetadata ?? {}),
    ...warnings,
  });
}

function strategyMetadata(strategies) {
  return Array.isArray(strategies) && strategies.length > 0 ? { strategies } : null;
}

function recordDescriptorError(report, descriptor, error, context, strategies = null) {
  recordDescriptorPatch(
    report,
    descriptor,
    isPatchIntegrityError(error)
      ? PATCH_STATUS_FAILED_INTEGRITY
      : descriptorFailureStatus(descriptor),
    describePatchError(descriptor, error),
    context,
    { error: true, ...(strategyMetadata(strategies) ?? {}) },
  );
}

function recordUnavailablePhasePatchDescriptors(descriptors, phase, context, report, reason) {
  for (const descriptor of descriptors.filter((patch) => patch.phase === phase)) {
    if (!descriptorAppliesTo(descriptor, context)) {
      recordDescriptorPatch(report, descriptor, PATCH_STATUS_SKIPPED_TARGET, null, context);
      continue;
    }
    if (!descriptorEnabled(descriptor, context)) {
      recordDescriptorPatch(report, descriptor, PATCH_STATUS_SKIPPED_DISABLED, null, context);
      continue;
    }
    recordDescriptorPatch(
      report,
      descriptor,
      descriptorFailureStatus(descriptor),
      reason,
      context,
      { unavailable: true },
    );
  }
}

function rethrowPatchIntegrityError(error) {
  if (isPatchIntegrityError(error)) {
    throw error;
  }
}

function descriptorAppliesTo(descriptor, context) {
  if (descriptor.appliesTo == null) {
    return true;
  }
  return descriptor.appliesTo(context) !== false;
}

function descriptorEnabled(descriptor, context) {
  if (descriptor.enabled == null) {
    return true;
  }
  return descriptor.enabled(context) !== false;
}

// The region a rewrite replaced. The common prefix and the common suffix of the
// two texts bound the middle the write replaced, so the region is exact for a
// rewrite that is not a pure insertion.
function rewrittenRegion(before, after) {
  if (typeof before !== "string" || typeof after !== "string") return null;
  if (before === after) return null;
  const max = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < max && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < max - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix += 1;
  return { start: prefix, end: before.length - suffix, nextEnd: after.length - suffix };
}

// The writes one same-order group has made, in the coordinates of the text the
// next descriptor receives.
//
// A declared patchScope separates two descriptors that share an order. That
// separation is a claim about the target each descriptor owns, and the claim is
// checked here against what the descriptors actually wrote: a descriptor that
// rewrites the region an earlier descriptor under a different declared scope
// wrote has proved the two claims false, and the shared order would then
// decide which edit the text keeps.
//
// Writes that share a declared scope are left alone. The static guard already
// treats those descriptors as one target, so a rewrite between them is not a
// hidden overlap.
function assertNoDeclaredScopeOverlap(writes, descriptor, before, after) {
  if (descriptor.patchScope == null) return;
  const region = rewrittenRegion(before, after);
  if (region === null) return;
  for (const write of writes) {
    if (write.scope === descriptor.patchScope) continue;
    if (region.start < write.end && write.start < region.end) {
      throw new PatchIntegrityError(
        `Patch '${descriptor.id}' declares patchScope '${descriptor.patchScope}' but rewrote the region that patch '${write.id}' changed under scope '${write.scope}'`,
      );
    }
  }
  // A write that follows the rewritten region moves with the text after it.
  const delta = (region.nextEnd - region.start) - (region.end - region.start);
  for (const write of writes) {
    if (write.start >= region.end) {
      write.start += delta;
      write.end += delta;
    }
  }
  writes.push({ id: descriptor.id, scope: descriptor.patchScope, start: region.start, end: region.nextEnd });
}

// The writes each same-order group has made. A group is one phase and order, so
// its descriptors are the ones the static guard had to separate by declaration.
function scopeWriteTracker() {
  const groups = new Map();
  return {
    for(descriptor, target = "") {
      const key = `${descriptor.phase}\u0000${descriptor.order}\u0000${target}`;
      if (!groups.has(key)) groups.set(key, []);
      return groups.get(key);
    },
  };
}

function applyMainBundlePatchDescriptors(source, descriptors, context, report) {
  let patched = source;
  const warnings = [];
  const coreWarnings = [];
  const requiredCoreWarnings = [];
  const mainBundleDescriptors = descriptors.filter((patch) => patch.phase === PHASE_MAIN_BUNDLE);
  // Every main-bundle descriptor rewrites the one main bundle source, so two
  // of them sharing an order leave the sequence to a file-name comparison.
  assertNoPatchOrderCollisions(mainBundleDescriptors.filter((descriptor) =>
    descriptorAppliesTo(descriptor, context) && descriptorEnabled(descriptor, context)));
  const scopeWrites = scopeWriteTracker();
  for (const descriptor of mainBundleDescriptors) {
    if (!descriptorAppliesTo(descriptor, context)) {
      recordDescriptorPatch(report, descriptor, PATCH_STATUS_SKIPPED_TARGET, null, context);
      continue;
    }
    if (!descriptorEnabled(descriptor, context)) {
      recordDescriptorPatch(report, descriptor, PATCH_STATUS_SKIPPED_DISABLED, null, context);
      continue;
    }

    const before = patched;
    const result = runDescriptorApply(descriptor, () => {
      const value = descriptor.apply(patched, context);
      assertNoDeclaredScopeOverlap(scopeWrites.for(descriptor), descriptor, patched, value);
      return value;
    }, before);
    patched = result.value;
    if (result.error != null) {
      result.warnings.push(`WARN: ${describePatchError(descriptor, result.error)}`);
    }
    warnings.push(...result.warnings);
    if ((descriptor.sourceKind ?? "core") === "core") {
      coreWarnings.push(...result.warnings);
      if (descriptor.ciPolicy === REQUIRED_UPSTREAM) {
        requiredCoreWarnings.push(...result.warnings);
      }
    }
    context.reportWarnings = result.warnings;
    if (result.error != null) {
      recordDescriptorError(report, descriptor, result.error, context, result.strategies);
      delete context.reportWarnings;
      rethrowPatchIntegrityError(result.error);
    } else {
      recordDescriptorPatch(
        report,
        descriptor,
        patchStatusFromDescriptorChange(descriptor, patched !== before, result.warnings),
        result.warnings[0] ?? null,
        context,
        strategyMetadata(result.strategies),
      );
    }
    delete context.reportWarnings;
  }
  return { patchedSource: patched, warnings, coreWarnings, requiredCoreWarnings };
}

// Applies main-process descriptors to the rspack chunk set. Each descriptor
// is tried against every chunk; only the chunks it actually changes keep the
// result. A descriptor that changes no chunk reports the diagnostics of the
// chunks it tried, so a moved or removed anchor still fails closed.
function applyMainProcessChunkPatchDescriptors(chunks, descriptors, context, report) {
  const mainBundleDescriptors = descriptors.filter((patch) => patch.phase === PHASE_MAIN_BUNDLE);
  assertNoPatchOrderCollisions(mainBundleDescriptors.filter((descriptor) =>
    descriptorAppliesTo(descriptor, context) && descriptorEnabled(descriptor, context)));
  const sources = chunks.map(({ name, source }) => ({ name, source }));
  const scopeWrites = scopeWriteTracker();
  for (const descriptor of mainBundleDescriptors) {
    if (!descriptorAppliesTo(descriptor, context)) {
      recordDescriptorPatch(report, descriptor, PATCH_STATUS_SKIPPED_TARGET, null, context);
      continue;
    }
    if (!descriptorEnabled(descriptor, context)) {
      recordDescriptorPatch(report, descriptor, PATCH_STATUS_SKIPPED_DISABLED, null, context);
      continue;
    }

    // Collect each chunk's warnings silently; only the outcome's warnings are
    // printed below, so a miss on unrelated chunks does not flood build logs.
    const attempts = sources.map((chunk) => {
      const originalWarn = console.warn;
      console.warn = () => {};
      let result;
      try {
        result = runDescriptorApply(
          descriptor,
          () => descriptor.apply(chunk.source, context),
          chunk.source,
        );
      } finally {
        console.warn = originalWarn;
      }
      return { chunk, result, changed: result.error == null && result.value !== chunk.source };
    });
    const changed = attempts.filter((attempt) => attempt.changed);
    if (changed.length > 0) {
      // Each chunk is its own text, so a declared scope is checked against what
      // the write changed in that chunk. A descriptor that rewrites a region an
      // earlier same-order descriptor under a different declared scope changed
      // has proved the two claims false; the shared order would then decide
      // which edit the chunk keeps.
      for (const attempt of changed) {
        assertNoDeclaredScopeOverlap(
          scopeWrites.for(descriptor, attempt.chunk.name),
          descriptor,
          attempt.chunk.source,
          attempt.result.value,
        );
      }
      const warnings = changed.flatMap((attempt) => attempt.result.warnings);
      for (const warning of warnings) console.warn(warning);
      for (const attempt of changed) {
        attempt.chunk.source = attempt.result.value;
      }
      context.reportWarnings = warnings;
      recordDescriptorPatch(
        report,
        descriptor,
        patchStatusFromDescriptorChange(descriptor, true, warnings),
        warnings[0] ?? null,
        context,
        {
          ...(strategyMetadata(changed.flatMap((attempt) => attempt.result.strategies)) ?? {}),
          chunks: changed.map((attempt) => attempt.chunk.name),
        },
      );
      delete context.reportWarnings;
      continue;
    }

    // A verified no-op can belong to one chunk while unrelated chunks report
    // misses. Keep proof from matching chunks without treating their misses as
    // evidence that the matching chunk drifted.
    const cleanNoops = attempts.filter((attempt) =>
      attempt.result.error == null && attempt.result.warnings.length === 0);
    if (cleanNoops.length > 0) {
      const matchingNoops = cleanNoops.filter((attempt) =>
        attempt.result.strategies.some(isSuccessfulStrategy));
      const relevantNoops = matchingNoops.length > 0 ? matchingNoops : cleanNoops;
      recordDescriptorPatch(
        report,
        descriptor,
        patchStatusFromDescriptorChange(descriptor, false, []),
        null,
        context,
        strategyMetadata(relevantNoops.flatMap((attempt) => attempt.result.strategies)),
      );
      continue;
    }
    const integrity = attempts.find((attempt) => isPatchIntegrityError(attempt.result.error));
    const failed = integrity ?? attempts.find((attempt) => attempt.result.error != null);
    const warnings = attempts.flatMap((attempt) => attempt.result.warnings);
    if (failed != null && warnings.length === 0) {
      console.warn(`WARN: ${describePatchError(descriptor, failed.result.error)}`);
      context.reportWarnings = [`WARN: ${describePatchError(descriptor, failed.result.error)}`];
      recordDescriptorError(report, descriptor, failed.result.error, context, failed.result.strategies);
      delete context.reportWarnings;
      rethrowPatchIntegrityError(failed.result.error);
      continue;
    }
    const reason = `${descriptor.id} matched no main-process chunk` +
      (warnings[0] == null ? "" : `: ${warnings[0].replace(/^WARN:\s*/, "")}`);
    console.warn(`WARN: ${reason}`);
    context.reportWarnings = [`WARN: ${reason}`];
    recordDescriptorPatch(report, descriptor, descriptorFailureStatus(descriptor), reason, context);
    delete context.reportWarnings;
  }
  return sources;
}

function defaultWebviewMissingWarning(extractedDir, descriptor) {
  const missingDescription = descriptor.missingDescription ?? "webview asset bundle";
  const skipDescription = descriptor.skipDescription ?? descriptor.id;
  return `WARN: Could not find ${missingDescription} in ${path.join(extractedDir, "webview", "assets")} — skipping ${skipDescription}`;
}

function defaultWebviewAmbiguousWarning(extractedDir, descriptor) {
  const missingDescription = descriptor.missingDescription ?? "webview asset bundle";
  const skipDescription = descriptor.skipDescription ?? descriptor.id;
  return `WARN: Found multiple ${missingDescription} contracts in ${path.join(extractedDir, "webview", "assets")} — skipping ${skipDescription}`;
}

function assetPatchMetadata(patchResult, strategies) {
  return {
    ...(patchResult.assetName == null ? {} : { assetName: patchResult.assetName }),
    ...(strategyMetadata(strategies) ?? {}),
  };
}

function recordAssetDescriptorPatch(report, descriptor, patchResult, warnings, context, strategies = null) {
  if (patchResult.matched === 0) {
    recordDescriptorPatch(
      report,
      descriptor,
      descriptorFailureStatus(descriptor),
      warnings[0] ?? "no matching bundle found",
      context,
      assetPatchMetadata(patchResult, strategies),
    );
    return;
  }
  recordDescriptorPatch(
    report,
    descriptor,
    patchStatusFromDescriptorChange(descriptor, patchResult.changed > 0, warnings),
    warnings[0] ?? null,
    context,
    assetPatchMetadata(patchResult, strategies),
  );
}

// Indexes which webview script assets contain each needle, reading every
// asset once per patch run instead of once per descriptor. Files rewritten
// by a descriptor are re-indexed before the next descriptor runs.
function createWebviewNeedleIndex(extractedDir, needles) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  const unique = [...new Set(needles)];
  const hits = new Map(unique.map((needle) => [needle, new Set()]));
  const indexAsset = (assetName) => {
    const source = fs.readFileSync(path.join(assetsDir, assetName), "utf8");
    for (const needle of unique) {
      if (source.includes(needle)) hits.get(needle).add(assetName);
      else hits.get(needle).delete(assetName);
    }
  };
  if (unique.length > 0) {
    for (const assetName of listWebviewScriptAssets(extractedDir)) indexAsset(assetName);
  }
  return {
    candidates(descriptorNeedles) {
      const [first, ...rest] = descriptorNeedles;
      return [...hits.get(first)].filter((assetName) => rest.every((needle) => hits.get(needle).has(assetName)));
    },
    refresh(assetNames) {
      if (unique.length === 0) return;
      for (const assetName of assetNames ?? []) indexAsset(assetName);
    },
  };
}

// A declared patchScope on a webview descriptor claims the assets its selector
// reaches. The write is measured rather than trusted: every file the descriptor
// changed, including a side effect outside the assets it writes, must be one of
// those assets.
function applyWithinDeclaredScope(descriptor, extractedDir, selectedAssets, write) {
  if (descriptor.patchScope == null) return write();
  const selected = selectedAssets();
  if (selected == null) {
    throw new PatchIntegrityError(
      `Patch '${descriptor.id}' declares patchScope '${descriptor.patchScope}', but the assets its selector reaches cannot be established`,
    );
  }
  const allowed = new Set([...selected].map((asset) => path.join("webview", "assets", asset)));
  const before = snapshotFileDigests(extractedDir);
  const value = write();
  for (const name of changedFileNames(before, snapshotFileDigests(extractedDir))) {
    if (!allowed.has(name)) {
      throw new PatchIntegrityError(
        `Patch '${descriptor.id}' declares patchScope '${descriptor.patchScope}' but changed '${name}', which its selector does not reach`,
      );
    }
  }
  return value;
}

function applyWebviewAssetPatchDescriptors(extractedDir, descriptors, context, report) {
  const webviewDescriptors = descriptors.filter((patch) => patch.phase === PHASE_WEBVIEW_ASSET);
  const active = webviewDescriptors.filter((descriptor) =>
    descriptorAppliesTo(descriptor, context) && descriptorEnabled(descriptor, context));
  // A webview descriptor writes only the assets its selector reaches, so two
  // of them may share an order when they own different asset families. The
  // families are the assets the selectors reach, not the text of the
  // selectors: two differently written selectors can reach one asset, and the
  // shared order would then decide which descriptor writes it.
  const allAssets = listWebviewScriptAssets(extractedDir);
  const index = createWebviewNeedleIndex(
    extractedDir,
    active.flatMap((descriptor) => descriptor.assetNeedles ?? []),
  );
  assertNoPatchOrderCollisions(active, {
    overlaps: webviewAssetOverlapResolver(active, index, allAssets),
  });
  for (const descriptor of webviewDescriptors) {
    if (!descriptorAppliesTo(descriptor, context)) {
      recordDescriptorPatch(report, descriptor, PATCH_STATUS_SKIPPED_TARGET, null, context);
      continue;
    }
    if (!descriptorEnabled(descriptor, context)) {
      recordDescriptorPatch(report, descriptor, PATCH_STATUS_SKIPPED_DISABLED, null, context);
      continue;
    }

    const pattern = descriptor.assetPattern ?? descriptor.pattern ?? null;
    const needles = descriptor.assetNeedles ?? null;
    if (pattern == null && needles == null) {
      throw new Error(`Webview asset patch '${descriptor.id}' must define assetNeedles, assetPattern or pattern`);
    }
    const candidates = needles == null
      ? null
      : index.candidates(needles).filter((assetName) =>
        pattern == null || patternMatchesAsset(pattern, assetName));
    const missingWarning = descriptor.missingWarning ??
      defaultWebviewMissingWarning(extractedDir, descriptor);
    const ambiguousWarning = descriptor.ambiguousWarning ??
      defaultWebviewAmbiguousWarning(extractedDir, descriptor);
    const { value: result, warnings, error, strategies } = runDescriptorApply(
      descriptor,
      () => applyWithinDeclaredScope(
        descriptor,
        extractedDir,
        () => webviewSelectedAssets(descriptor, index, allAssets),
        () => descriptor.assetMatch == null
        ? patchAssetFiles(
          extractedDir,
          pattern,
          (source) => descriptor.apply(source, context),
          missingWarning,
          candidates,
        )
        : patchUniqueAssetFile(
          extractedDir,
          pattern,
          (source, assetName) => descriptor.assetMatch(source, assetName, context),
          (source) => descriptor.apply(source, context),
          missingWarning,
          ambiguousWarning,
          candidates,
          descriptor.allowMultipleAssets === true,
        )),
      { matched: 0, changed: 0, assetName: null, changedAssets: [] },
    );
    index.refresh(result?.changedAssets);
    context.reportWarnings = warnings;
    if (error != null) {
      warnings.push(`WARN: ${describePatchError(descriptor, error)}`);
      recordDescriptorError(report, descriptor, error, context, strategies);
      delete context.reportWarnings;
      rethrowPatchIntegrityError(error);
    } else {
      recordAssetDescriptorPatch(report, descriptor, result, warnings, context, strategies);
    }
    delete context.reportWarnings;
    assertNoLaterOrderCollisions(
      descriptor,
      result?.changedAssets ?? [],
      active.slice(active.indexOf(descriptor) + 1),
      index,
      allAssets,
    );
  }
}

// After a write, a same-order descriptor that has not run yet can select an
// asset this write changed: the write may have introduced that descriptor's
// needle. The pre-write check cannot see that overlap, so refuse it here. The
// shared order would otherwise decide which descriptor's edit the asset keeps.
function assertNoLaterOrderCollisions(written, writtenAssets, later, index, allAssets) {
  const sameOrder = later.filter((other) => other.phase === written.phase && other.order === written.order);
  if (sameOrder.length === 0) return;
  const changed = new Set(writtenAssets);
  for (const other of sameOrder) {
    const selected = webviewSelectedAssets(other, index, allAssets);
    if (selected === null || [...selected].some((asset) => changed.has(asset))) {
      assertNoPatchOrderCollisions([written, other], { overlaps: () => true });
    }
  }
  // Descriptors that have not run yet may also have come to overlap each other.
  assertNoPatchOrderCollisions(sameOrder, { overlaps: webviewAssetOverlapResolver(sameOrder, index, allAssets) });
}

// The overlap decision the webview apply path makes for a descriptor set, built
// from the assets under extractedDir. Checks outside the apply path use it, so
// they decide overlaps the way the shipped path does.
function webviewOverlapsFor(descriptors, extractedDir) {
  const index = createWebviewNeedleIndex(
    extractedDir,
    descriptors.flatMap((descriptor) => descriptor.assetNeedles ?? []),
  );
  return webviewAssetOverlapResolver(descriptors, index, listWebviewScriptAssets(extractedDir));
}

function patternMatchesAsset(pattern, assetName) {
  pattern.lastIndex = 0;
  return pattern.test(assetName.slice(assetName.lastIndexOf("/") + 1));
}

// Digests of every regular file under root, keyed by path relative to root.
function snapshotFileDigests(root) {
  const digests = new Map();
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(file);
      } else if (entry.isFile()) {
        const digest = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
        digests.set(path.relative(root, file), digest);
      }
    }
  };
  visit(root);
  return digests;
}

// The files one apply changed, found by comparing snapshots taken before and after it.
function changedFileNames(before, after) {
  const changed = [];
  for (const [name, digest] of after) {
    if (before.get(name) !== digest) changed.push(name);
  }
  for (const name of before.keys()) {
    if (!after.has(name)) changed.push(name);
  }
  return changed;
}

// A declared target is trusted to separate two descriptors only while they change
// different files. The first descriptor to change a file owns it for the rest of
// the phase; a later descriptor under a different declared target that changes the
// same file is refused, and the integrity error names it.
function assertDeclaredTargetsDisjoint(owners, descriptor, changedNames) {
  for (const name of changedNames) {
    const owner = owners.get(name);
    if (owner != null && owner.scope !== descriptor.patchScope) {
      throw new PatchIntegrityError(
        `Patch '${descriptor.id}' changed '${name}', which '${owner.id}' also changed under a different declared target ('${owner.scope}' and '${descriptor.patchScope}')`,
      );
    }
  }
  for (const name of changedNames) {
    owners.set(name, { id: descriptor.id, scope: descriptor.patchScope });
  }
}

// The phase groups that hold more than one applicable declaration. Only these
// groups depend on declared targets to keep their descriptors apart.
function declaredGroupKeysWithPeers(descriptors, context) {
  const counts = new Map();
  for (const descriptor of descriptors) {
    if (descriptor.patchScope == null) continue;
    if (!descriptorAppliesTo(descriptor, context) || !descriptorEnabled(descriptor, context)) continue;
    const key = `${descriptor.phase}\u0000${descriptor.order}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count > 1).map(([key]) => key));
}

function applyExtractedAppPatchDescriptors(extractedDir, descriptors, context, report, phase) {
  if (phase !== PHASE_EXTRACTED_APP_PRE_WEBVIEW && phase !== PHASE_EXTRACTED_APP_POST_WEBVIEW) {
    throw new Error(`Unsupported extracted-app patch phase '${phase}'`);
  }
  const phaseDescriptors = descriptors.filter((patch) => patch.phase === phase);
  // An extracted-app descriptor may rewrite any file of the extracted app, so
  // two of them sharing an order leave the sequence to a file-name comparison.
  assertNoPatchOrderCollisions(phaseDescriptors.filter((descriptor) =>
    descriptorAppliesTo(descriptor, context) && descriptorEnabled(descriptor, context)));
  const owners = new Map();
  const peered = declaredGroupKeysWithPeers(phaseDescriptors, context);
  for (const descriptor of phaseDescriptors) {
    if (!descriptorAppliesTo(descriptor, context)) {
      recordDescriptorPatch(report, descriptor, PATCH_STATUS_SKIPPED_TARGET, null, context);
      continue;
    }
    if (!descriptorEnabled(descriptor, context)) {
      recordDescriptorPatch(report, descriptor, PATCH_STATUS_SKIPPED_DISABLED, null, context);
      continue;
    }

    const tracked = descriptor.patchScope != null &&
      peered.has(`${descriptor.phase}\u0000${descriptor.order}`);
    const { value: result, warnings, error, strategies } = runDescriptorApply(
      descriptor,
      () => {
        const before = tracked ? snapshotFileDigests(extractedDir) : null;
        const value = descriptor.apply(extractedDir, context);
        if (tracked) {
          assertDeclaredTargetsDisjoint(owners, descriptor, changedFileNames(before, snapshotFileDigests(extractedDir)));
        }
        return value;
      },
      null,
    );
    context.reportWarnings = warnings;
    if (error != null) {
      warnings.push(`WARN: ${describePatchError(descriptor, error)}`);
      recordDescriptorError(report, descriptor, error, context, strategies);
      delete context.reportWarnings;
      rethrowPatchIntegrityError(error);
      continue;
    }
    const statusResult = typeof descriptor.status === "function"
      ? descriptor.status(result, warnings, context)
      : result?.changed != null
        ? patchStatusFromChange(Boolean(result.changed), warnings, descriptor.ciPolicy)
        : PATCH_STATUS_APPLIED;
    const status = typeof statusResult === "object" && statusResult != null
      ? statusResult.status
      : statusResult;
    const reason = typeof statusResult === "object" && statusResult != null
      ? statusResult.reason
      : result?.reason ?? warnings[0] ?? null;
    recordDescriptorPatch(report, descriptor, status, reason, context, strategyMetadata(strategies),
      result?.changed == null ? null : Boolean(result.changed));
    delete context.reportWarnings;
  }
}

module.exports = {
  webviewOverlapsFor,
  SKIPPED_DISABLED: PATCH_STATUS_SKIPPED_DISABLED,
  SKIPPED_TARGET: PATCH_STATUS_SKIPPED_TARGET,
  applyExtractedAppPatchDescriptors,
  applyMainBundlePatchDescriptors,
  applyMainProcessChunkPatchDescriptors,
  applyWebviewAssetPatchDescriptors,
  assertNoPatchOrderCollisions,
  assertUniquePatchIds,
  descriptorAppliesTo,
  descriptorEnabled,
  descriptorId,
  discoverCorePatchDescriptors,
  discoverPatchFiles,
  normalizeDescriptor,
  normalizePatchDescriptors,
  patchOrderCollisions,
  patchTargetScope,
  patchTargetSummary,
  recordUnavailablePhasePatchDescriptors,
  sortPatchDescriptors,
};
