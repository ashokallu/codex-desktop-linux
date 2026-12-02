"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { extractedAppPatch } = require("../../scripts/patches/descriptor.js");
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");

const TRAY_USAGE_ANCHOR =
  /getNativeTrayMenuItems\(\)\{let\{pinnedThreads:[A-Za-z_$][\w$]*,recentThreads:[A-Za-z_$][\w$]*,runningThreads:([A-Za-z_$][\w$]*),unreadThreads:[A-Za-z_$][\w$]*,usageLimits:([A-Za-z_$][\w$]*)\}=this\.trayMenuThreads,/g;
const TRAY_USAGE_WINDOW_LENGTH = 6_000;
const TRAY_USAGE_RETURN_BOUNDARY = ";return[";
const TRAY_ACTIVITY_MARKER = "codexLinuxTrayActivityPatchV1";
const TRAY_COUNT_MENU_MARKER = "codexLinuxTrayCountMenuPatchV1";
// The signed tray handler dispatches on the message type with a switch
// (through 26.911) or an if (official 26.915). Its body is identical in both
// forms and only that body is rewritten, so accept either dispatch and keep
// requiring the exact single-message handler.
const TRAY_ACTIVITY_HANDLER_ANCHOR =
  /async handleMessage\(([A-Za-z_$][\w$]*)\)\{(?:switch\(\1\.type\)\{case`tray-menu-threads-changed`:|if\((?:\1\.type===`tray-menu-threads-changed`|"tray-menu-threads-changed"===\1\.type)\)\{)this\.trayMenuThreads=\1\.trayMenuThreads,this\.refreshMenu\(\);return\}\}/g;
const OFFICIAL_BADGE_HANDLER =
  /case(?:`electron-set-badge-count`|"electron-set-badge-count"):this\.windowManager\.setAppBadgeCount\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\.count\);break/g;
const LINUX_ACTIVE_BADGE_HANDLER =
  /case(?:`electron-set-badge-count`|"electron-set-badge-count"):process\.platform!==`linux`&&this\.windowManager\.setAppBadgeCount\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\.count\);break/g;

const codexLinuxTrayActivityStates = new WeakMap();

const { resolveDesktopName } = require("../../scripts/patches/lib/desktop-name.js");

function trayDesktopIdentityContract(packageJson, desktopName = resolveDesktopName()) {
  if (packageJson == null || typeof packageJson !== "object" || Array.isArray(packageJson)) {
    return "drifted";
  }
  if (packageJson.codexAppBrand != null && packageJson.codexAppBrand !== "chatgpt") {
    return "drifted";
  }
  if (packageJson.desktopName === "chatgpt.desktop") return "current";
  if (packageJson.desktopName === desktopName) return "patched";
  return "drifted";
}

function applyTrayDesktopIdentityPatch(extractedDir) {
  const packageJsonPath = path.join(extractedDir, "package.json");
  if (!fs.existsSync(packageJsonPath)) {
    recordStrategy("linux-tray-desktop-identity", "none");
    return { matched: 0, changed: 0, reason: "extracted app package.json is missing" };
  }
  let packageJson;
  try {
    packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
  } catch {
    recordStrategy("linux-tray-desktop-identity", "none");
    return { matched: 0, changed: 0, reason: "extracted app package.json is unreadable" };
  }
  const desktopName = resolveDesktopName();
  const contract = trayDesktopIdentityContract(packageJson, desktopName);
  if (contract === "patched") {
    recordStrategy("linux-tray-desktop-identity", "already-applied");
    return { matched: 1, changed: 0 };
  }
  if (contract !== "current") {
    recordStrategy("linux-tray-desktop-identity", "none");
    return {
      matched: 0,
      changed: 0,
      reason: `unexpected desktopName ${JSON.stringify(packageJson.desktopName ?? null)}`,
    };
  }
  packageJson.desktopName = desktopName;
  fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`, "utf8");
  recordStrategy("linux-tray-desktop-identity", "upstream");
  return { matched: 1, changed: 1 };
}

function codexLinuxTrayActivityUpdate(manager, message, runtime = null) {
  if (process.platform !== "linux") return { updated: false, reason: "platform" };
  const runningThreads = message?.trayMenuThreads?.runningThreads;
  if (!Array.isArray(runningThreads)) return { updated: false, reason: "invalid" };
  let electron = runtime;
  if (electron == null) {
    try {
      electron = require("electron");
    } catch {
      return { updated: false, reason: "runtime" };
    }
  }

  const count = runningThreads.length;
  try {
    electron.app?.setBadgeCount?.(count);
  } catch {}
  const previous = codexLinuxTrayActivityStates.get(manager);
  const state = {
    count,
    delivery: previous?.delivery ?? "none",
    notification: previous?.notification ?? null,
  };
  codexLinuxTrayActivityStates.set(manager, state);
  const noun = count === 1 ? "task" : "tasks";
  try {
    manager.tray?.setToolTip?.(`Codex: ${count} active ${noun}`);
  } catch {}
  if (previous == null) return { updated: true, count, notified: false, reason: "baseline" };
  if (count <= previous.count) {
    if (count < previous.count && state.notification != null) {
      try {
        state.notification.close?.();
      } catch {}
      if (state.notification != null) {
        state.notification = null;
        state.delivery = state.delivery === "shown" ? "shown-closed" : "closed-before-show";
      }
    }
    return { updated: true, count, notified: false, reason: "not-increased" };
  }
  let focused = false;
  try {
    focused = (electron.BrowserWindow?.getAllWindows?.() ?? []).some(
      (window) => !window.isDestroyed?.() && window.isFocused?.(),
    );
  } catch {
    return { updated: true, count, notified: false, reason: "focus-unknown" };
  }
  if (focused) return { updated: true, count, notified: false, reason: "focused" };
  try {
    try {
      state.notification?.close?.();
    } catch {}
    const notification = new electron.Notification({
      title: "Codex task activity",
      body: `${count} Codex ${noun} running.`,
      silent: true,
      urgency: "normal",
      timeoutType: "default",
    });
    state.delivery = "pending";
    state.notification = notification;
    notification.on?.("click", () => manager.onOpenMainWindow?.());
    notification.on?.("show", () => {
      const current = codexLinuxTrayActivityStates.get(manager);
      if (current?.notification !== notification) return;
      current.delivery = "shown";
    });
    notification.on?.("close", () => {
      const current = codexLinuxTrayActivityStates.get(manager);
      if (current?.notification !== notification) return;
      current.notification = null;
      current.delivery = current.delivery === "shown" ? "shown-closed" : "closed-before-show";
    });
    notification.on?.("failed", () => {
      const current = codexLinuxTrayActivityStates.get(manager);
      if (current?.notification !== notification) return;
      current.notification = null;
      current.delivery = "failed";
    });
    notification.show?.();
    return state.delivery === "shown"
      ? { updated: true, count, notified: true, reason: "increased-background" }
      : { updated: true, count, notified: false, reason: "notification-pending" };
  } catch {
    state.notification = null;
    state.delivery = "failed";
    return { updated: true, count, notified: false, reason: "notification-unavailable" };
  }
}

function codexLinuxTrayActiveCountItem(runningThreads) {
  const count = Array.isArray(runningThreads) ? runningThreads.length : 0;
  return {
    label: `Codex: ${count} active ${count === 1 ? "task" : "tasks"}`,
    enabled: false,
  };
}

function trayActivityMainContract(source) {
  if (typeof source !== "string") return "drifted";
  const markerCount = source.split(TRAY_ACTIVITY_MARKER).length - 1;
  TRAY_ACTIVITY_HANDLER_ANCHOR.lastIndex = 0;
  const currentHandlers = [...source.matchAll(TRAY_ACTIVITY_HANDLER_ANCHOR)].length;
  const patchedHandlers = (
    source.match(/codexLinuxTrayActivityUpdate\(this,[A-Za-z_$][\w$]*\),this\.refreshMenu\(\)/g) ?? []
  ).length;
  OFFICIAL_BADGE_HANDLER.lastIndex = 0;
  LINUX_ACTIVE_BADGE_HANDLER.lastIndex = 0;
  const currentBadges = [...source.matchAll(OFFICIAL_BADGE_HANDLER)].length;
  const patchedBadges = [...source.matchAll(LINUX_ACTIVE_BADGE_HANDLER)].length;
  if (markerCount === 0 && currentHandlers === 1 && patchedHandlers === 0 &&
      currentBadges === 1 && patchedBadges === 0) return "current";
  if (markerCount === 1 && currentHandlers === 0 && patchedHandlers === 1 &&
      currentBadges === 0 && patchedBadges === 1) return "patched";
  return "drifted";
}

function applyTrayActivityMainPatch(source) {
  const contract = trayActivityMainContract(source);
  if (contract === "patched") {
    recordStrategy("linux-tray-task-activity", "already-applied");
    return source;
  }
  if (contract !== "current") {
    recordStrategy("linux-tray-task-activity", "none");
    console.warn(
      "WARN: Could not find the current Linux tray-activity contracts - skipping tray activity patch",
    );
    return source;
  }

  TRAY_ACTIVITY_HANDLER_ANCHOR.lastIndex = 0;
  const handler = TRAY_ACTIVITY_HANDLER_ANCHOR.exec(source);
  if (handler == null) {
    recordStrategy("linux-tray-task-activity", "none");
    return source;
  }
  const messageAlias = handler[1];
  const patchedHandler = handler[0].replace(
    "this.trayMenuThreads=" + messageAlias + ".trayMenuThreads,this.refreshMenu()",
    "this.trayMenuThreads=" + messageAlias + ".trayMenuThreads,codexLinuxTrayActivityUpdate(this," +
      messageAlias + "),this.refreshMenu()",
  );
  let patched = source.slice(0, handler.index) + patchedHandler +
    source.slice(handler.index + handler[0].length);
  OFFICIAL_BADGE_HANDLER.lastIndex = 0;
  patched = patched.replace(
    OFFICIAL_BADGE_HANDLER,
    (match) => match.replace("this.windowManager.setAppBadgeCount", "process.platform!==`linux`&&this.windowManager.setAppBadgeCount"),
  );
  const runtimeSource =
    `/*${TRAY_ACTIVITY_MARKER}*/` +
    `var codexLinuxTrayActivityStates=new WeakMap;` +
    codexLinuxTrayActivityUpdate.toString();
  patched = runtimeSource + patched;
  try {
    new vm.Script(patched, { filename: "linux-tray-task-activity-main.js" });
  } catch {
    recordStrategy("linux-tray-task-activity", "none");
    console.warn(
      "WARN: Linux tray-activity patch produced invalid JavaScript - skipping tray activity patch",
    );
    return source;
  }
  if (trayActivityMainContract(patched) !== "patched") {
    recordStrategy("linux-tray-task-activity", "none");
    console.warn(
      "WARN: Linux tray-activity contracts changed while patching - skipping tray activity patch",
    );
    return source;
  }
  recordStrategy("linux-tray-task-activity", "upstream");
  return patched;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function trayUsageGates(source, patched) {
  if (typeof source !== "string") return [];
  TRAY_USAGE_ANCHOR.lastIndex = 0;
  const matches = [];

  for (const anchor of source.matchAll(TRAY_USAGE_ANCHOR)) {
    const runningThreadsAlias = anchor[1];
    const usageLimitsAlias = anchor[2];
    const escapedUsageLimitsAlias = escapeRegExp(usageLimitsAlias);
    const platformGate = patched
      ? '"darwin"!==process\\.platform&&"linux"!==process\\.platform'
      : '"darwin"!==process\\.platform';
    const gatePattern = new RegExp(
      `([,\\[]|\\}\\),[A-Za-z_$][\\w$]*=)${platformGate}\\|\\|` +
        `(?:${escapedUsageLimitsAlias}\\.length===0|0===${escapedUsageLimitsAlias}\\.length)\\?\\[\\]:`,
    );
    const labelMapPattern = new RegExp(
      `${escapedUsageLimitsAlias}\\.map\\(\\(\\{label:([A-Za-z_$][\\w$]*)\\}\\)=>\\(\\{label:\\1,enabled:!1\\}\\)\\)`,
    );
    const windowStart = anchor.index + anchor[0].length;
    const window = source.slice(windowStart, windowStart + TRAY_USAGE_WINDOW_LENGTH);
    const returnBoundary = window.indexOf(TRAY_USAGE_RETURN_BOUNDARY);
    if (returnBoundary === -1) continue;
    const methodBody = window.slice(0, returnBoundary);
    const gate = gatePattern.exec(methodBody);
    if (gate == null) continue;
    const labelMapStart = gate.index + gate[0].length;
    const labelMap = labelMapPattern.exec(methodBody.slice(labelMapStart, labelMapStart + 700));
    if (labelMap == null) continue;
    matches.push({
      index: windowStart + gate.index,
      match: gate[0],
      prefix: gate[1],
      returnItemsIndex: windowStart + returnBoundary + TRAY_USAGE_RETURN_BOUNDARY.length,
      runningThreadsAlias,
      usageLimitsAlias,
    });
  }

  return matches;
}

function trayUsageMainContract(source) {
  const currentCount = trayUsageGates(source, false).length;
  const patchedCount = trayUsageGates(source, true).length;
  const markerCount = source.split(TRAY_COUNT_MENU_MARKER).length - 1;
  const countItemUses = (source.match(/return\[codexLinuxTrayActiveCountItem\([A-Za-z_$][\w$]*\),/g) ?? []).length;
  if (currentCount === 1 && patchedCount === 0 && markerCount === 0 && countItemUses === 0) return "current";
  if (currentCount === 0 && patchedCount === 1 && markerCount === 1 && countItemUses === 1) return "patched";
  return "drifted";
}

function applyTrayUsageMainPatch(source) {
  const contract = trayUsageMainContract(source);
  if (contract === "patched") {
    recordStrategy("linux-tray-usage-main-process", "already-applied");
    return source;
  }
  if (contract !== "current") {
    recordStrategy("linux-tray-usage-main-process", "none");
    console.warn(
      "WARN: Could not find the current Linux tray-usage main-process contract - skipping tray usage patch",
    );
    return source;
  }

  const [{
    index,
    match,
    prefix,
    returnItemsIndex,
    runningThreadsAlias,
    usageLimitsAlias,
  }] = trayUsageGates(source, false);
  const replacement =
    `${prefix}"darwin"!==process.platform&&"linux"!==process.platform||0===${usageLimitsAlias}.length?[]:`;
  const replacements = [
    { index, length: match.length, value: replacement },
    {
      index: returnItemsIndex,
      length: 0,
      value: `codexLinuxTrayActiveCountItem(${runningThreadsAlias}),`,
    },
  ].sort((left, right) => right.index - left.index);
  let patched = source;
  for (const change of replacements) {
    patched = patched.slice(0, change.index) + change.value +
      patched.slice(change.index + change.length);
  }
  patched = `/*${TRAY_COUNT_MENU_MARKER}*/${codexLinuxTrayActiveCountItem.toString()}` + patched;
  if (trayUsageMainContract(patched) !== "patched") {
    recordStrategy("linux-tray-usage-main-process", "none");
    console.warn(
      "WARN: Linux tray-usage main-process contract changed while patching - skipping tray usage patch",
    );
    return source;
  }
  recordStrategy("linux-tray-usage-main-process", "upstream");
  return patched;
}

const descriptors = [
  extractedAppPatch({
    id: "linux-tray-desktop-identity",
    phase: "extracted-app:pre-webview",
    order: 20_950,
    ciPolicy: "optional",
    apply: applyTrayDesktopIdentityPatch,
    status: (result, warnings) => {
      if (result?.matched !== 1) {
        return { status: "skipped-optional", reason: result?.reason ?? warnings[0] ?? null };
      }
      return result.changed === 1 ? "applied" : "already-applied";
    },
  }),
  {
    id: "linux-tray-usage-main-process",
    phase: "main-bundle",
    order: 20_960,
    ciPolicy: "optional",
    apply: applyTrayUsageMainPatch,
  },
  {
    id: "linux-tray-task-activity",
    phase: "main-bundle",
    order: 20_972,
    ciPolicy: "optional",
    apply: applyTrayActivityMainPatch,
  },
];

module.exports = {
  applyTrayDesktopIdentityPatch,
  applyTrayActivityMainPatch,
  applyTrayUsageMainPatch,
  codexLinuxTrayActiveCountItem,
  codexLinuxTrayActivityUpdate,
  descriptors,
  trayDesktopIdentityContract,
  trayActivityMainContract,
  trayUsageMainContract,
};
