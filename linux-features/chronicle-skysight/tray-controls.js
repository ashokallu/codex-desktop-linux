"use strict";

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");

// Native Linux tray lifecycle controls for Skysight. The functions below are
// serialized into the desktop main bundle, so each may only use JavaScript and
// Node globals, the other serialized functions, `codexLinuxSkysightTrayStates`
// and the main bridge's `codexLinuxRecordReplayRun`.

function codexLinuxSkysightTrayView(result) {
  const status = result?.ok === true && result.json && typeof result.json === "object"
    ? result.json
    : null;
  if (status == null || typeof status.state !== "string" || typeof status.is_running !== "boolean") {
    return { phase: "unavailable", paused: false, summaryAgent: null };
  }
  const paused = status.paused === true || status.is_paused === true || status.state === "paused";
  const summaryAgent = typeof status.summary_agent_enabled === "boolean"
    ? status.summary_agent_enabled
    : null;
  if (!status.is_running) {
    const phase = status.state === "stopped" || status.state === "paused" ? "stopped" : "unavailable";
    return { phase, paused: false, summaryAgent };
  }
  // The CLI has no owner-conditional pause or stop, so the tray only controls
  // the manual continuous session started by a known manual surface. Anything
  // else, including a session without ownership data, is left alone.
  const manual = status.owner === "manual-continuous" &&
    ["cli", "chronicle-desktop", "chronicle-tray"].includes(status.source);
  if (!manual) {
    const recording = typeof status.owner === "string" && status.owner.startsWith("recording-session:");
    return { phase: recording ? "recording" : "foreign", paused, summaryAgent };
  }
  if (paused) return { phase: "paused", paused, summaryAgent };
  return { phase: status.state === "running" ? "running" : "unrecognized", paused, summaryAgent };
}

function codexLinuxSkysightTrayAllows(action, phase) {
  if (action === "start") return phase === "stopped";
  if (action === "pause") return phase === "running";
  if (action === "resume") return phase === "paused";
  if (action === "stop") return phase === "running" || phase === "paused" || phase === "unrecognized";
  return false;
}

async function codexLinuxSkysightTrayRead() {
  try {
    const result = await codexLinuxRecordReplayRun(["skysight", "status"], 5000);
    return { view: codexLinuxSkysightTrayView(result), code: result?.code ?? null };
  } catch (error) {
    return { view: codexLinuxSkysightTrayView(null), code: error?.code ?? null };
  }
}

// Only generic codes are logged: backend messages and stderr can carry paths.
function codexLinuxSkysightTrayWarn(what, code) {
  const safe = typeof code === "number" || /^[A-Z_]{1,32}$/.test(String(code)) ? code : "unknown";
  console.warn(`WARN: Linux Skysight tray ${what} (code ${safe})`);
}

function codexLinuxSkysightTrayRender(manager, entry) {
  if (entry.disposed) return;
  try {
    manager.refreshMenu();
  } catch (error) {
    codexLinuxSkysightTrayWarn("menu refresh failed", error?.code);
  }
}

function codexLinuxSkysightTrayObserve(entry, read) {
  if (read.view.phase === "unavailable" && entry.view.phase !== "unavailable") {
    codexLinuxSkysightTrayWarn("status is unavailable", read.code);
  }
  const changed = JSON.stringify(read.view) !== JSON.stringify(entry.view);
  entry.view = read.view;
  return changed;
}

async function codexLinuxSkysightTrayRefresh(manager) {
  const entry = codexLinuxSkysightTrayStates.get(manager);
  if (entry == null || entry.disposed || entry.busy || entry.refreshing) return;
  entry.refreshing = true;
  const generation = entry.generation;
  const read = await codexLinuxSkysightTrayRead();
  entry.refreshing = false;
  // A read that overlapped an action describes the state before it.
  if (entry.disposed || entry.busy || entry.generation !== generation) return;
  if (codexLinuxSkysightTrayObserve(entry, read)) {
    entry.notice = null;
    codexLinuxSkysightTrayRender(manager, entry);
  }
}

async function codexLinuxSkysightTrayAct(manager, action) {
  const entry = codexLinuxSkysightTrayStates.get(manager);
  if (entry == null || entry.disposed || entry.busy) return;
  // Start passes no source, owner or summary-agent flag. The backend then keeps
  // the owner's summary-agent setting, and a session that appeared after the
  // status check is not reassigned to the tray.
  const command = {
    start: { args: ["skysight", "start"], timeout: 15000, label: "Start", expected: "running" },
    pause: { args: ["skysight", "pause", "--require-manual-owner", "--reason", "chronicle-tray"], timeout: 10000, label: "Pause", expected: "paused" },
    resume: { args: ["skysight", "resume", "--require-manual-owner"], timeout: 10000, label: "Resume", expected: "running" },
    stop: { args: ["skysight", "stop", "--require-manual-owner"], timeout: 10000, label: "Stop", expected: "stopped" },
  }[action];
  if (command == null) return;
  entry.busy = true;
  entry.generation += 1;
  entry.notice = null;
  codexLinuxSkysightTrayRender(manager, entry);
  let notice = null;
  try {
    // The menu can be stale. The backend also checks manual ownership under
    // its lifecycle lock immediately before applying a guarded command.
    const before = await codexLinuxSkysightTrayRead();
    codexLinuxSkysightTrayObserve(entry, before);
    if (entry.disposed) return;
    if (!codexLinuxSkysightTrayAllows(action, before.view.phase)) {
      notice = `${command.label} not sent: Skysight state changed`;
      codexLinuxSkysightTrayWarn(`${action} not sent because the state changed`, before.code ?? "STATE_CHANGED");
    } else {
      const result = await codexLinuxRecordReplayRun(command.args, command.timeout);
      const after = await codexLinuxSkysightTrayRead();
      codexLinuxSkysightTrayObserve(entry, after);
      if (result?.ok !== true) {
        notice = `${command.label} failed`;
        codexLinuxSkysightTrayWarn(`${action} failed`, result?.code);
      } else if (after.view.phase !== command.expected) {
        notice = `${command.label} was not confirmed`;
        codexLinuxSkysightTrayWarn(`${action} was not confirmed`, after.code ?? "NOT_CONFIRMED");
      }
    }
  } catch (error) {
    notice = `${command.label} failed`;
    codexLinuxSkysightTrayWarn(`${action} failed`, error?.code);
  } finally {
    entry.busy = false;
    entry.notice = notice;
    codexLinuxSkysightTrayRender(manager, entry);
  }
}

function codexLinuxSkysightTrayItems(manager) {
  if (process.platform !== "linux") return [];
  let entry = codexLinuxSkysightTrayStates.get(manager);
  if (entry == null) {
    entry = {
      view: { phase: "checking", paused: false, summaryAgent: null },
      notice: null,
      busy: false,
      refreshing: false,
      disposed: false,
      generation: 0,
      timer: null,
    };
    codexLinuxSkysightTrayStates.set(manager, entry);
    // A Linux context menu is exported ahead of time and has no reliable
    // will-show event, so live state is polled and the menu rebuilt on change.
    entry.timer = setInterval(() => void codexLinuxSkysightTrayRefresh(manager), 5000);
    entry.timer?.unref?.();
    void codexLinuxSkysightTrayRefresh(manager);
  }
  const { phase, paused, summaryAgent } = entry.view;
  const title = {
    checking: "Checking",
    unavailable: "Status unavailable",
    stopped: "Stopped",
    running: "Running",
    paused: "Paused",
    unrecognized: "Running",
    recording: "In use by a recording",
    foreign: "In use by another source",
  }[phase];
  const capturing = phase === "running" || ((phase === "recording" || phase === "foreign") && !paused);
  const control = (action, label) => ({
    label,
    enabled: !entry.busy && codexLinuxSkysightTrayAllows(action, phase),
    click: () => void codexLinuxSkysightTrayAct(manager, action),
  });
  const note = (label) => ({ label, enabled: false });
  const submenu = [
    { label: "Capturing", type: "checkbox", checked: capturing, enabled: false },
    ...(summaryAgent == null ? [] : [note(`Summary agent: ${summaryAgent ? "On" : "Off"}`)]),
    { type: "separator" },
    control("start", "Start"),
    control("pause", "Pause"),
    control("resume", "Resume"),
    control("stop", "Stop"),
    ...(entry.busy ? [note("Working…")] : []),
    ...(phase === "recording" ? [note("Controls locked while a recording owns Skysight")] : []),
    ...(phase === "foreign" ? [note("Controls locked for a session started elsewhere")] : []),
    ...(entry.notice == null ? [] : [note(entry.notice)]),
  ];
  return [{ label: `Skysight: ${title}`, submenu }, { type: "separator" }];
}

function codexLinuxSkysightTrayDispose(manager) {
  const entry = codexLinuxSkysightTrayStates.get(manager);
  if (entry == null) return;
  entry.disposed = true;
  clearInterval(entry.timer);
}

const TRAY_CONTROLS_MARKER = "/*codexLinuxSkysightTrayControlsV1*/";
const TRAY_METHOD_ANCHOR = /getNativeTrayMenuItems\(\)\{(?=let\{pinnedThreads:)/g;
const NEW_CHAT_ITEM =
  /,(\.\.\.codexLinuxSkysightTrayItems\(this\),)?(?=\{label:this\.nativeIntl\.formatMessage\(\{messageId:(?:"trayMenu\.newChat"|`trayMenu\.newChat`),)/g;
const TRAY_DESTROY_ANCHOR =
  /destroy\(\)\{(codexLinuxSkysightTrayDispose\(this\),)?(?=null!=this\.pendingLinuxMenuUpdate&&clearImmediate\(this\.pendingLinuxMenuUpdate\),this\.tray\.destroy\(\)\})/g;
const BRIDGE_RUNNER_DECLARATION = "function codexLinuxRecordReplayRun(";

function skysightTrayHelperSource() {
  return [
    `${TRAY_CONTROLS_MARKER}var codexLinuxSkysightTrayStates=new WeakMap;`,
    ...[
      codexLinuxSkysightTrayView,
      codexLinuxSkysightTrayAllows,
      codexLinuxSkysightTrayRead,
      codexLinuxSkysightTrayWarn,
      codexLinuxSkysightTrayRender,
      codexLinuxSkysightTrayObserve,
      codexLinuxSkysightTrayRefresh,
      codexLinuxSkysightTrayAct,
      codexLinuxSkysightTrayItems,
      codexLinuxSkysightTrayDispose,
    ].map(String),
    "",
  ].join("\n");
}

// Returns the insertion points inside the single native tray class, or null
// when any of its anchors drifted.
function skysightTrayAnchors(source) {
  const methods = [...source.matchAll(TRAY_METHOD_ANCHOR)];
  const destroys = [...source.matchAll(TRAY_DESTROY_ANCHOR)];
  if (methods.length !== 1 || destroys.length !== 1) return null;
  const open = methods[0].index + methods[0][0].length - 1;
  const close = findMatchingBrace(source, open);
  if (close === -1 || destroys[0].index >= open) return null;
  const between = source.slice(destroys[0].index, methods[0].index);
  if (!between.includes("this.tray.setContextMenu(this.cachedMenu.menu)") ||
    /\}class [A-Za-z_$]/.test(between)) return null;
  const items = [...source.slice(open, close + 1).matchAll(NEW_CHAT_ITEM)];
  if (items.length !== 1) return null;
  return {
    destroyAt: destroys[0].index + "destroy(){".length,
    itemAt: open + items[0].index + 1,
    destroyPatched: destroys[0][1] != null,
    itemPatched: items[0][1] != null,
  };
}

function skysightTrayContract(source) {
  if (typeof source !== "string") return "drifted";
  const anchors = skysightTrayAnchors(source);
  if (anchors == null || source.split(BRIDGE_RUNNER_DECLARATION).length !== 2) return "drifted";
  const markers = source.split(TRAY_CONTROLS_MARKER).length - 1;
  if (markers === 0 && !anchors.itemPatched && !anchors.destroyPatched &&
    !source.includes("codexLinuxSkysightTray")) return "current";
  if (markers === 1 && anchors.itemPatched && anchors.destroyPatched &&
    source.split(skysightTrayHelperSource()).length === 2) return "patched";
  return "drifted";
}

function applyChronicleSkysightTrayControlsPatch(source) {
  const skip = (reason) => {
    recordStrategy("linux-chronicle-skysight-tray-controls", "none");
    console.warn(`WARN: ${reason} - skipping Chronicle / Skysight tray controls patch`);
    return source;
  };
  const contract = skysightTrayContract(source);
  if (contract === "patched") {
    recordStrategy("linux-chronicle-skysight-tray-controls", "already-applied");
    return source;
  }
  if (contract !== "current") {
    return skip("Could not find the current native tray and Skysight bridge contracts");
  }
  const { destroyAt, itemAt } = skysightTrayAnchors(source);
  let patched = source;
  // Later offset first so the earlier one stays valid.
  for (const [at, text] of [
    [itemAt, "...codexLinuxSkysightTrayItems(this),"],
    [destroyAt, "codexLinuxSkysightTrayDispose(this),"],
  ]) {
    patched = `${patched.slice(0, at)}${text}${patched.slice(at)}`;
  }
  const prologue = ['"use strict";', "'use strict';"].find((value) => patched.startsWith(value)) ?? "";
  patched = `${prologue}${skysightTrayHelperSource()}${patched.slice(prologue.length)}`;
  if (skysightTrayContract(patched) !== "patched") {
    return skip("The native tray contract changed while patching");
  }
  recordStrategy("linux-chronicle-skysight-tray-controls", "upstream");
  return patched;
}

module.exports = {
  applyChronicleSkysightTrayControlsPatch,
  skysightTrayContract,
  skysightTrayHelperSource,
};
