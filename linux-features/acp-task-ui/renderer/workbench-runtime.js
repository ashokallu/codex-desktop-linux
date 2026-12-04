"use strict";

// Renderer runtime for the ACP Workbench tabs.
//
// The ACP control panel (the council picker) and the ACP activity are inline
// disclosures that live in the conversation renderer. The Desktop task list can
// already open itself in the right-hand Workbench tab, and this runtime gives
// the two ACP surfaces the same affordance: a button asks the primary window to
// open a Workbench tab, and the tab renders the very same surface.
//
// Two globals are published:
//   __codexLinuxAcpWorkbenchV1          - the request helper used by the buttons
//   __codexLinuxAcpWorkbenchComponentsV1 - the React tab components (see below)
//
// The helper is injected next to each surface, so a surface always finds the
// helper even when the rest of the conversation bundle did not load.

const RUNTIME_MARKER = "codexLinuxAcpWorkbenchRuntimeV1";
const COMPONENT_MARKER = "codexLinuxAcpWorkbenchComponentsV1";
const HELPER_GLOBAL = "__codexLinuxAcpWorkbenchV1";
const COMPONENT_GLOBAL = "__codexLinuxAcpWorkbenchComponentsV1";

// The request helper. It is stringified and injected into the renderer, so it
// carries its own copies of every key it needs.
function acpWorkbenchRuntimeFactory() {
  var REQUESTS_GLOBAL = "__codexLinuxAcpWorkbenchRequestsV1";
  var SHARED_REQUEST_PREFIX = "__codexLinuxAcpWorkbenchSharedRequestV1:";
  var DONE_PREFIX = "__codexLinuxAcpWorkbenchDoneV1:";
  var ROUTE_GLOBAL = "__codexLinuxAcpWorkbenchRouteV1";
  var CLOSED_GLOBAL = "__codexLinuxAcpWorkbenchClosedV1";
  var CLOSED_PREFIX = "__codexLinuxAcpWorkbenchClosedV1:";
  var PATHS = { activity: ":codex-acp-activity:", council: ":codex-acp-council:", reminders: ":codex-draft-reminders:" };

  function appActions() {
    var services = [globalThis.__codexLinuxAcpWorkbenchServicesV1, globalThis.__codexLinuxAcpWorkbenchServices];
    for (var i = 0; i < services.length; i++) {
      var service = services[i];
      var actions = service && (service.appServices ? service.appServices.appActions : service.appActions);
      if (actions && typeof actions.runInPrimaryWindow === "function") return actions;
    }
    return null;
  }

  function nonce() {
    var crypto = globalThis.crypto;
    if (crypto && typeof crypto.randomUUID === "function") return crypto.randomUUID();
    if (crypto && typeof crypto.getRandomValues === "function") {
      var bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      var out = "";
      for (var i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
      return out;
    }
    return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
  }

  function storage() {
    try { return globalThis.localStorage || null; } catch (err) { return null; }
  }

  function readShared(path) {
    var store = storage();
    if (!store) return null;
    try {
      var raw = store.getItem(SHARED_REQUEST_PREFIX + path);
      return raw ? JSON.parse(raw) : null;
    } catch (err) { return null; }
  }

  function writeShared(path, request) {
    var store = storage();
    if (!store) return;
    try { store.setItem(SHARED_REQUEST_PREFIX + path, JSON.stringify(request)); } catch (err) { }
  }

  function dropShared(path) {
    var store = storage();
    if (!store) return;
    try { store.removeItem(SHARED_REQUEST_PREFIX + path); } catch (err) { }
  }

  function markDone(path, error) {
    var store = storage();
    if (!store) return;
    try { store.setItem(DONE_PREFIX + path, error ? JSON.stringify({ error: error }) : "1"); } catch (err) { }
  }

  function readDone(path) {
    var store = storage();
    if (!store) return null;
    try {
      var raw = store.getItem(DONE_PREFIX + path);
      if (raw === "1") return { error: null };
      var status = raw ? JSON.parse(raw) : null;
      return typeof status?.error === "string" ? status : null;
    } catch (err) { return null; }
  }

  // A native tab record can exist before React mounts the requested surface.
  var surfaces = new Map();
  function surfaceKey(threadId, surface) { return JSON.stringify([threadId, surface]); }

  function watchSurface(threadId, surface, path) {
    var key = surfaceKey(threadId, surface);
    var entry = surfaces.get(key);
    if (entry?.status) { markDone(path, entry.status.error); return; }
    if (!entry) { entry = { paths: new Set() }; surfaces.set(key, entry); }
    entry.paths.add(path);
    var timeout = setTimeout(function () {
      entry.paths.delete(path);
      if (surfaces.get(key) === entry && !entry.status && !entry.paths.size) surfaces.delete(key);
    }, 8000);
    if (typeof timeout?.unref === "function") timeout.unref();
  }

  function reportSurface(threadId, surface, error) {
    var key = surfaceKey(threadId, surface);
    var entry = surfaces.get(key) || { paths: new Set() };
    var status = { error: error || null };
    entry.status = status;
    surfaces.set(key, entry);
    entry.paths.forEach(function (path) { markDone(path, status.error); });
    entry.paths.clear();
    return function () {
      if (surfaces.get(key)?.status === status) surfaces.delete(key);
    };
  }

  function previewFor(threadId) {
    var actions = appActions();
    if (!actions) return undefined;
    return function (path) {
      return actions.runInPrimaryWindow({
        action: { type: "windows.tabs.open", windowId: "current", threadId: threadId,
          target: { type: "file", path: path }, placement: "right" },
        sourceHostId: "local", sourceThreadId: threadId
      });
    };
  }

  function dropDone(path) {
    var store = storage();
    if (!store) return;
    try { store.removeItem(DONE_PREFIX + path); } catch (err) { }
  }

  function requests() {
    if (!globalThis[REQUESTS_GLOBAL]) globalThis[REQUESTS_GLOBAL] = new Map();
    return globalThis[REQUESTS_GLOBAL];
  }

  function routeReady() {
    return globalThis[ROUTE_GLOBAL] === true;
  }

  function describe(error) {
    var text = error && error.message ? String(error.message) : String(error || "");
    if (/request is unavailable/i.test(text))
      return "ACP could not open in Workbench: the open request was not accepted.";
    if (/workbench component is not ready|not ready in this window/i.test(text))
      return "ACP could not open in Workbench: the ACP tab view is not ready in this window. Try again.";
    if (/No primary app window|primary app window is not ready/i.test(text))
      return "ACP could not open in Workbench: the primary window is not available.";
    if (/council view is not available for this chat/i.test(text))
      return "ACP could not open in Workbench: the council is unavailable for this chat.";
    if (/requires a visible thread|is not visible in the targeted main window/i.test(text))
      return "ACP could not open in Workbench: the primary window is showing a different chat.";
    return "ACP could not open in Workbench. Please try again.";
  }

  function waitForDone(path) {
    return new Promise(function (resolve) {
      var deadline = Date.now() + 8000;
      var timer = setInterval(function () {
        var outcome = readDone(path);
        if (outcome) { clearInterval(timer); resolve(outcome); return; }
        if (Date.now() >= deadline) { clearInterval(timer); resolve(null); }
      }, 120);
      if (timer && typeof timer.unref === "function") timer.unref();
    });
  }

  // The primary window owns the Workbench tabs, so the request travels through
  // the app action service. The request itself is handed over in localStorage
  // because the two windows do not share a renderer.
  function open(surface, threadId, draft) {
    if (!PATHS[surface]) return Promise.reject(new Error("Unknown ACP workbench surface."));
    if (typeof threadId !== "string" || !threadId)
      return Promise.reject(new Error("ACP workbench needs a conversation id."));
    if (draft === true && surface === "activity")
      return Promise.reject(new Error("ACP activity is available after the first Send."));
    if (surface === "reminders" && draft !== true)
      return Promise.reject(new Error("Open draft reminders from a new chat."));
    var actions = appActions();
    if (!actions) return Promise.reject(new Error("The workbench is unavailable."));
    var path = PATHS[surface] + nonce();
    var request = { threadId: threadId, surface: surface, createdAt: Date.now() };
    if (draft === true) request.draft = true;
    requests().set(path, request);
    writeShared(path, request);
    var call;
    try {
      call = actions.runInPrimaryWindow({
        action: {
          type: "windows.tabs.open", windowId: "current",
          ...(draft === true ? {} : { threadId: threadId }),
          target: { type: "file", path: path }, placement: "right"
        },
        sourceHostId: "local", ...(draft === true ? {} : { sourceThreadId: threadId })
      });
    } catch (error) {
      requests().delete(path);
      dropShared(path);
      return Promise.reject(error);
    }
    return Promise.resolve(call).then(function (result) {
      // The action result only proves the request was accepted; the primary
      // window confirms the mounted surface by writing the done marker.
      return waitForDone(path).then(function (done) {
        requests().delete(path);
        dropShared(path);
        dropDone(path);
        if (!done) throw new Error("Workbench open was not confirmed.");
        if (done.error) throw new Error(done.error);
        return {
          threadId: threadId, surface: surface,
          status: result && result.status ? result.status : "opened"
        };
      });
    }, function (error) {
      requests().delete(path);
      dropShared(path);
      throw error;
    });
  }

  function markClosed(threadId, surface) {
    var key = threadId + ":" + surface;
    var at = Date.now();
    var closed = globalThis[CLOSED_GLOBAL] || (globalThis[CLOSED_GLOBAL] = new Map());
    closed.set(key, at);
    try { globalThis.sessionStorage?.setItem(CLOSED_PREFIX + key, String(at)); } catch (err) { }
    // A close supersedes every earlier open signal for this surface.
    if (globalThis[EXPLICIT_GLOBAL]) globalThis[EXPLICIT_GLOBAL].delete(key);
  }

  // An explicit open the native block confirmed. It stays recorded until a
  // council mount consumes it, so a background tab re-render that happens to
  // carry a new request path cannot re-expand a user-collapsed council.
  var EXPLICIT_GLOBAL = "__codexLinuxAcpWorkbenchExplicitOpenV1";
  var EXPANDED_GLOBAL = "__codexLinuxAcpWorkbenchExpandedRequestsV1";
  function explicitOpens() {
    if (!globalThis[EXPLICIT_GLOBAL]) globalThis[EXPLICIT_GLOBAL] = new Map();
    return globalThis[EXPLICIT_GLOBAL];
  }
  function expandedRequests() {
    if (!globalThis[EXPANDED_GLOBAL]) globalThis[EXPANDED_GLOBAL] = new Set();
    return globalThis[EXPANDED_GLOBAL];
  }
  function hasExplicitOpen(threadId, surface, path) {
    var marker = explicitOpens().get(threadId + ":" + surface);
    return !!marker && marker.requestPath === path;
  }
  function consumeExplicitOpen(threadId, surface, path) {
    if (!hasExplicitOpen(threadId, surface, path)) return false;
    explicitOpens().delete(threadId + ":" + surface);
    var expanded = expandedRequests();
    if (expanded.size >= 64) expanded.delete(expanded.values().next().value);
    expanded.add(threadId + ":" + surface + ":" + String(path));
    return true;
  }
  function announceOpen(threadId, surface, path) {
    var key = threadId + ":" + surface;
    // Duplicate check first: a repeated background announcement of a request
    // that already expanded must leave the close fence and explicit marker
    // untouched.
    if (expandedRequests().has(key + ":" + String(path))) return { threadId: threadId, surface: surface, requestPath: path, duplicate: true };
    // A fresh explicit open clears the closed state first, so even a
    // synchronous mount that follows it is not mistaken for a stale one.
    var closed = globalThis[CLOSED_GLOBAL];
    if (closed && closed.has(key)) closed.delete(key);
    try { globalThis.sessionStorage?.removeItem(CLOSED_PREFIX + key); } catch (err) { }
    explicitOpens().set(key, { requestPath: path });
    var detail = { threadId: threadId, surface: surface, requestPath: path };
    try {
      if (typeof globalThis.CustomEvent === "function" && typeof globalThis.dispatchEvent === "function")
        globalThis.dispatchEvent(new globalThis.CustomEvent("codex-acp-workbench-open", { detail: detail }));
    } catch (err) { }
    return detail;
  }
  function readClosed(threadId, surface) {
    var key = threadId + ":" + surface;
    var closed = globalThis[CLOSED_GLOBAL];
    if (closed && closed.has(key)) return Number(closed.get(key)) || 0;
    try { return Number(globalThis.sessionStorage?.getItem(CLOSED_PREFIX + key) || 0) || 0; }
    catch (err) { return 0; }
  }

  // The button that both ACP surfaces carry. It lives in the disclosure
  // summary, so the click has to stop the disclosure from toggling.
  //
  // The confirmation follows the ACP convention: a green that reads the same
  // in light and dark as the availability and current-access labels.
  var STATUS_COLOR_MUTED = "color-mix(in srgb,CanvasText 70%,Canvas)";
  var STATUS_COLOR_OPENED = "light-dark(#166534,#86efac)";
  // The success confirmation is a transient receipt, not a persistent state:
  // it stays readable for five seconds and then the row goes quiet. Errors keep
  // their message until the next attempt.
  var STATUS_DISMISS_MS = 5000;
  function action(surface, threadId, onOpened, draft) {
    if (typeof threadId !== "string" || !threadId) return null;
    var row = document.createElement("span");
    row.setAttribute("data-acp-workbench-action", surface);
    row.style.cssText = "display:inline-flex;align-items:center;gap:6px;margin-left:8px";
    var button = document.createElement("button");
    button.type = "button";
    button.textContent = "Open in Workbench";
    button.setAttribute("data-acp-workbench-button", surface);
    button.style.cssText = "display:inline-flex;align-items:center;justify-content:center;padding:4px 12px;border:1.2px solid light-dark(#8d74cc,#9275cf);" +
      "border-radius:999px;background:light-dark(#f5f3ff,#2e2444);color:light-dark(#5b21b6,#ddd0ff);" +
      "font:inherit;font-size:11.5px;font-weight:600;line-height:1.3;min-height:28px;white-space:nowrap;cursor:pointer";
    var status = document.createElement("small");
    status.setAttribute("data-acp-workbench-status", surface);
    status.setAttribute("role", "status");
    status.style.cssText = "color:" + STATUS_COLOR_MUTED + ";font-size:11px";
    var dismissTimer = null;
    function cancelDismiss() {
      if (dismissTimer === null) return;
      clearTimeout(dismissTimer);
      dismissTimer = null;
    }
    function dismissSuccessAfterFiveSeconds() {
      cancelDismiss();
      dismissTimer = setTimeout(function () {
        dismissTimer = null;
        status.style.color = STATUS_COLOR_MUTED;
        status.textContent = "";
      }, STATUS_DISMISS_MS);
      if (dismissTimer && typeof dismissTimer.unref === "function") dismissTimer.unref();
    }
    button.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      cancelDismiss();
      if (button.disabled) return;
      if (!routeReady()) {
        status.style.color = STATUS_COLOR_MUTED;
        status.textContent = "ACP could not open in Workbench: this app build has no ACP Workbench tabs.";
        return;
      }
      button.disabled = true;
      status.style.color = STATUS_COLOR_MUTED;
      status.textContent = "Opening ACP in Workbench…";
      open(surface, threadId, draft).then(function (confirmation) {
        button.disabled = false;
        status.style.color = STATUS_COLOR_OPENED;
        status.textContent = "Opened in Workbench.";
        dismissSuccessAfterFiveSeconds();
        if (typeof onOpened === "function") onOpened(confirmation);
      }, function (error) {
        button.disabled = false;
        cancelDismiss();
        status.style.color = STATUS_COLOR_MUTED;
        status.textContent = describe(error);
      });
    });
    row.appendChild(button);
    row.appendChild(status);
    return row;
  }

  return {
    surfaces: Object.keys(PATHS),
    routeReady: routeReady,
    open: open,
    markClosed: markClosed,
    announceOpen: announceOpen,
    describe: describe,
    action: action,
    watchSurface: watchSurface,
    reportSurface: reportSurface,
    previewFor: previewFor,
    readClosed: readClosed,
    hasExplicitOpen: hasExplicitOpen,
    consumeExplicitOpen: consumeExplicitOpen,
    alreadyExpanded: function (threadId, surface, path) {
      return expandedRequests().has(threadId + ":" + surface + ":" + String(path));
    }
  };
}

// The Workbench tab component. It renders the ACP surface that the tab was
// opened for, in the renderer that owns the Workbench.
function acpWorkbenchComponentFactory(jsxRuntime, React) {
  var COUNCIL_STATE_PREFIX = "__codexLinuxAcpWorkbenchCouncilStateV1:";
  var ACTIVITY_STATE_PREFIX = "__codexLinuxAcpWorkbenchActivityStateV1:";
  function sessionStore() {
    try { return globalThis.sessionStorage || null; } catch (err) { return null; }
  }
  function readCouncilState(threadId) {
    var store = sessionStore();
    if (!store) return null;
    try {
      var value = JSON.parse(store.getItem(COUNCIL_STATE_PREFIX + threadId) || "null");
      return value && typeof value.open === "boolean" ? value : null;
    } catch (err) { return null; }
  }
  function writeCouncilState(threadId, value) {
    var store = sessionStore();
    if (!store) return;
    try { store.setItem(COUNCIL_STATE_PREFIX + threadId, JSON.stringify(value)); } catch (err) { }
  }
  // The activity disclosure is not the council, but it is the same kind of
  // choice: the user collapsed it, so a remount must not expand it again.
  function readActivityState(threadId) {
    var store = sessionStore();
    if (!store) return null;
    try {
      var value = JSON.parse(store.getItem(ACTIVITY_STATE_PREFIX + threadId) || "null");
      return value && typeof value.open === "boolean" ? value : null;
    } catch (err) { return null; }
  }
  function writeActivityState(threadId, open) {
    var store = sessionStore();
    if (!store) return;
    try { store.setItem(ACTIVITY_STATE_PREFIX + threadId, JSON.stringify({ open: open === true })); } catch (err) { }
  }
  function councilState(threadId, requestPath) {
    var current = readCouncilState(threadId);
    var fresh = typeof requestPath === "string" && requestPath.length > 0 &&
      (!current || current.requestPath !== requestPath);
    if (current) {
      // A stored choice stays authoritative across request-path churn: a
      // new tab nonce is not evidence of a new explicit open, so it must not
      // re-expand a user-collapsed council. Only an explicit-open marker
      // recorded by the native open block expands it.
      var explicit = typeof requestPath === "string" && requestPath.length > 0 &&
        globalThis.__codexLinuxAcpWorkbenchV1?.consumeExplicitOpen(threadId, "council", requestPath) === true;
      if (explicit) current = { open: true, requestPath: requestPath };
      else if (fresh) current = { open: current.open === true, requestPath: requestPath };
    } else {
      current = { open: true, requestPath: typeof requestPath === "string" ? requestPath : null };
      if (typeof requestPath === "string" && requestPath.length > 0)
        globalThis.__codexLinuxAcpWorkbenchV1?.consumeExplicitOpen(threadId, "council", requestPath);
    }
    writeCouncilState(threadId, current);
    return { open: current.open === true, fresh: fresh };
  }
  function rememberCouncilState(threadId, open, requestPath) {
    var current = readCouncilState(threadId) || { open: true, requestPath: null };
    writeCouncilState(threadId, { open: open === true, requestPath: requestPath || current.requestPath || null });
  }

  function mountActivity(threadId, node) {
    var inline = globalThis.__codexLinuxAcpTaskInline;
    if (!inline || typeof inline.mount !== "function")
      return { error: "The ACP activity view is not ready in this window." };
    var host = node.ownerDocument.createElement("div");
    node.appendChild(host);
    var openPreview = globalThis.__codexLinuxAcpWorkbenchV1?.previewFor(threadId);
    var release = inline.mount(host, threadId, undefined, openPreview, "workbench");
    // The inline row starts collapsed; the Workbench tab owns the full canvas,
    // so the disclosure is opened once the surface is mounted. A collapse the
    // user made is kept: a surface that remounts under a new request path
    // must not expand the panel on its own.
    var details = host.querySelector("details");
    if (details) {
      var remembered = readActivityState(threadId);
      details.open = remembered ? remembered.open === true : true;
      details.addEventListener("toggle", function () {
        writeActivityState(threadId, details.open === true);
      });
    }
    return {
      release: function () {
        try { if (typeof release === "function") release(); } finally { host.remove?.(); }
      }
    };
  }

  function mountCouncil(threadId, node, requestPath, draft) {
    var picker = globalThis.__codexLinuxAcpTurnPicker;
    if (!picker || typeof picker.mountTaskPicker !== "function")
      return { error: "The ACP council view is not ready in this window." };
    if (draft && typeof picker.getDraftWorkbenchId === "function") {
      var activeDraft = picker.getDraftWorkbenchId();
      if (!activeDraft) return { pending: true };
      if (activeDraft !== threadId) return { error: "This tab belongs to an earlier draft. Open the council from the current chat.", stale: true };
    }
    if (!draft && typeof picker.hasTaskComposer === "function" && !picker.hasTaskComposer(threadId))
      return { pending: true };
    var host = node.ownerDocument.createElement("div");
    node.appendChild(host);
    var disclosure = councilState(threadId, requestPath);
    // The composer caps the council disclosure so it stays a small popover.
    // The Workbench tab owns the whole panel and scrolls it, so the copy
    // there is marked and the cap is lifted, which shows the entire council
    // instead of clipping it into a short box.
    host.setAttribute("data-codex-acp-workbench", "");
    // The picker keeps its open state across rebuilds by reading the previous
    // disclosure, so an open placeholder makes the Workbench copy start open.
    var placeholder = node.ownerDocument.createElement("details");
    placeholder.open = disclosure.open;
    host.appendChild(placeholder);
    var release = picker.mountTaskPicker(threadId, host, {
      ...(draft ? { draft: true } : {}),
      open: disclosure.open,
      onOpenChange: function (open) { rememberCouncilState(threadId, open, requestPath); }
    });
    if (typeof release !== "function") {
      try { host.remove(); } catch (err) { }
      return { error: "The ACP council view is not available for this chat." };
    }
    return {
      open: function () {
        rememberCouncilState(threadId, true, requestPath);
        if (typeof picker.setTaskPickerOpen === "function") picker.setTaskPickerOpen(threadId, true, host);
      },
      release: function () {
        try { release(); } catch (err) { }
        try { host.remove(); } catch (err) { }
      }
    };
  }

  function mountReminders(threadId, node, draft) {
    if (!draft) return { error: "This reminders tab requires a new chat draft." };
    var activeDraft = globalThis.__codexLinuxAcpTurnPicker?.getDraftWorkbenchId?.();
    if (!activeDraft) return { pending: true };
    if (activeDraft !== threadId) return { error: "This reminders tab belongs to an earlier draft.", stale: true };
    var mount = globalThis.__codexLinuxLiveTaskListDraftV1?.mountWorkbench;
    if (typeof mount !== "function") return { error: "Draft reminders are unavailable." };
    var release = mount(node, threadId);
    return { release: release };
  }

  function WorkbenchSurface(props) {
    var source = props || {};
    var nested = source.props || {};
    var tab = source.tab || {};
    var tabProps = tab.props || {};
    var threadId = source.threadId || nested.threadId || tabProps.threadId || null;
    var surface = source.surface || nested.surface || tabProps.surface || null;
    var requestPath = source.requestPath || nested.requestPath || tabProps.requestPath || null;
    var draft = source.draft === true || nested.draft === true || tabProps.draft === true;
    var draftTab = draft && (surface === "council" || surface === "reminders");
    var closeStaleDraft = draftTab
      ? source.closeStaleDraft || nested.closeStaleDraft || tabProps.closeStaleDraft
      : source.closeStaleDraft;
    var hostRef = React.useRef(null);
    var releaseRef = React.useRef(null);
    var openRef = React.useRef(null);
    React.useEffect(function () {
      var node = hostRef.current;
      if (!node || !threadId || !surface) return undefined;
      var helper = globalThis.__codexLinuxAcpWorkbenchV1;
      var releaseStatus = null;
      var composerEvents = node.ownerDocument;
      var pendingPath = null;
      var disposed = false;
      var staleCloseQueued = false;
      var skip = function () { return !releaseRef.current && !openRef.current; };
      // A tab the user closed must stay closed until a fresh explicit open:
      // if the closed stamp is still standing and this mount carries no
      // unconsumed explicit-open marker, leave the region empty. The open
      // listener is registered before the skip, so a fresh explicit-open
      // event on this same mounted (closed) region is still consumed and
      // mounts the surface without a full remount.
      function mountNow(pathOverride) {
        composerEvents.removeEventListener?.("codex-acp-draft-change", onComposerReady);
        node.textContent = "";
        var mountPath = typeof pathOverride === "string" && pathOverride.length > 0 ? pathOverride : requestPath;
        var mounted;
        try {
          if (surface === "reminders") mounted = mountReminders(threadId, node, draft);
          else if (surface === "council") mounted = mountCouncil(threadId, node, mountPath, draft);
          else mounted = mountActivity(threadId, node);
        } catch (err) {
          mounted = { error: "The ACP tab view is not ready in this window." };
        }
        if (mounted.pending) {
          pendingPath = mountPath;
          node.textContent = "Waiting for the chat composer…";
          composerEvents.addEventListener?.("codex-acp-draft-change", onComposerReady);
          return;
        }
        if (mounted.stale) {
          if (draftTab) {
            // The composer can change again before the native close runs.
            // Keep listening, and let the tab owner recheck before removal.
            composerEvents.addEventListener?.("codex-acp-draft-change", onComposerReady);
            if (!staleCloseQueued && typeof closeStaleDraft === "function") {
              staleCloseQueued = true;
              queueMicrotask(function () {
                staleCloseQueued = false;
                if (!disposed && !releaseRef.current) closeStaleDraft();
              });
            }
          } else {
            helper?.markClosed?.(threadId, surface);
            releaseStatus = helper?.reportSurface(threadId, surface, mounted.error);
            if (typeof closeStaleDraft === "function") queueMicrotask(closeStaleDraft);
          }
          return;
        }
        releaseStatus = helper?.reportSurface(threadId, surface, mounted.error);
        if (mounted.error) node.textContent = mounted.error;
        releaseRef.current = mounted.release;
        openRef.current = typeof mounted.open === "function" ? mounted.open : null;
        if (draft) composerEvents.addEventListener?.("codex-acp-draft-change", onComposerReady);
      }
      function onComposerReady() {
        if (!releaseRef.current) { mountNow(pendingPath); return; }
        var activeDraft = globalThis.__codexLinuxAcpTurnPicker?.getDraftWorkbenchId?.();
        if (activeDraft === threadId || (!activeDraft && !draftTab)) return;
        releaseRef.current();
        releaseRef.current = null;
        openRef.current = null;
        if (typeof releaseStatus === "function") releaseStatus();
        releaseStatus = null;
        mountNow(pendingPath);
      }
      var explicit = helper && typeof helper.hasExplicitOpen === "function" &&
        helper.hasExplicitOpen(threadId, surface, requestPath) === true;
      if (explicit || !(helper && typeof helper.readClosed === "function" && helper.readClosed(threadId, surface)))
        mountNow();
      var onOpenRequest = function (event) {
        var detail = event && event.detail;
        if (!detail || detail.threadId !== threadId || detail.surface !== surface) return;
        // A repeated background announcement of a request that already
        // expanded must not masquerade as a fresh explicit open.
        if (helper && typeof helper.alreadyExpanded === "function" && helper.alreadyExpanded(threadId, surface, detail.requestPath)) return;
        // Consume the explicit marker even when the effect mounted after the
        // event, so a later remount is not re-expanded by it. When the tab is
        // already mounted, the open itself is the consumption.
        if (skip()) { mountNow(detail.requestPath); return; }
        helper?.consumeExplicitOpen(threadId, surface, detail.requestPath);
        openRef.current?.();
      };
      if (typeof globalThis.addEventListener === "function")
        globalThis.addEventListener("codex-acp-workbench-open", onOpenRequest);
      return function () {
        disposed = true;
        try {
          composerEvents.removeEventListener?.("codex-acp-draft-change", onComposerReady);
          if (typeof globalThis.removeEventListener === "function")
            globalThis.removeEventListener("codex-acp-workbench-open", onOpenRequest);
          if (releaseRef.current) releaseRef.current();
        } finally {
          releaseRef.current = null;
          openRef.current = null;
          if (typeof releaseStatus === "function") releaseStatus();
        }
      };
    }, [threadId, surface, requestPath, draft]);
    return jsxRuntime.jsx("div", {
      // A callback ref keeps the mounted node reachable from the effect; the
      // ref object itself would need a React version that supports it.
      ref: function (node) { hostRef.current = node; },
      "data-acp-workbench-scroll": surface,
      role: "region",
      "aria-label": surface === "reminders" ? "Draft reminders" :
        surface === "council" ? "ACP council" : "ACP activity and session messages",
      tabIndex: 0,
      style: {
        boxSizing: "border-box", display: "flex", flexDirection: "column",
        flex: "1 1 0%", height: "100%", minHeight: 0, minWidth: 0, overflow: "auto",
        overscrollBehaviorY: "contain", scrollbarGutter: "stable", padding: "16px"
      }
    });
  }

  return { activity: WorkbenchSurface, council: WorkbenchSurface, reminders: WorkbenchSurface };
}

// The helper source, injected next to each ACP surface.
function workbenchRuntimeSource() {
  return "\n;/*" + RUNTIME_MARKER + "*/" +
    "if(!globalThis." + HELPER_GLOBAL + ")globalThis." + HELPER_GLOBAL + "=(" +
    acpWorkbenchRuntimeFactory.toString() + ")();";
}

// The component source, injected into the conversation module so the tab
// component can reach React and the jsx runtime.
function workbenchComponentSource(jsxExpr, reactExpr) {
  return "\n;/*" + COMPONENT_MARKER + "*/" +
    "if(!globalThis." + COMPONENT_GLOBAL + ")globalThis." + COMPONENT_GLOBAL + "=(" +
    acpWorkbenchComponentFactory.toString() + ")((" + jsxExpr + "),(" + reactExpr + "));";
}

module.exports = {
  RUNTIME_MARKER,
  COMPONENT_MARKER,
  HELPER_GLOBAL,
  COMPONENT_GLOBAL,
  acpWorkbenchRuntimeFactory,
  acpWorkbenchComponentFactory,
  workbenchRuntimeSource,
  workbenchComponentSource,
};
