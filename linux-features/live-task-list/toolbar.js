"use strict";

// Serialized into the task-header module beside the existing task-list runtime.
function taskListToolbarFactory({ draftOnly = false, draftReminders, createViewModule } = {}) {
  // The editable element focused before the trigger took focus. The panel returns
  // focus there, so opening it does not take the composer's caret.
  let returnEditor = null;
  let dockedDraft = null;
  // Each window keeps its own in-memory request map, so the request and its completion
  // also travel through shared storage that the primary window reads and writes.
  function sharedStorage() {
    try { return globalThis.localStorage ?? null; } catch { return null; }
  }
  function readShared(key) {
    try { return sharedStorage()?.getItem(key) ?? null; } catch { return null; }
  }
  function writeShared(key, value) {
    try { sharedStorage()?.setItem(key, value); } catch { /* Shared storage is optional. */ }
  }
  function forgetHandoff(requests, path) {
    requests.delete(path);
    for (const prefix of [SHARED_REQUEST_PREFIX, DONE_PREFIX]) {
      try { sharedStorage()?.removeItem(prefix + path); } catch { /* Shared storage is optional. */ }
    }
  }
  function handoffCompleted(requests, path) {
    return !requests.has(path) || readShared(DONE_PREFIX + path) !== null;
  }
  // The primary window opens a Tasks tab only while its route shows the chat. Its route change lands after the
  // navigation request returns, so the open retries on a fixed budget.
  const PRIMARY_ROUTE_RETRY_MS = 250;
  const PRIMARY_ROUTE_RETRY_LIMIT = 16;
  // Both messages come from the primary window's windows.tabs.open gate. No other failure navigates.
  function primaryDoesNotShowChat(error) {
    return /is not visible in the targeted main window|requires a visible thread/.test(String(error?.message ?? error));
  }
  function primaryRoutePending(error) {
    return primaryDoesNotShowChat(error) || /workbench component is not ready/i.test(String(error?.message ?? error));
  }
  // A failed primary-window handoff reports the reason that actually blocked it
  // instead of a generic retry prompt, and never reports a tab opened for a
  // different chat as this panel's success.
  function workbenchFailureText(error) {
    const text = String(error?.message ?? error ?? "");
    if (/different chat/i.test(text)) return "Tasks could not open in Workbench: the primary window opened a different chat.";
    if (primaryDoesNotShowChat(text)) return "Tasks could not open in Workbench: the primary window is not showing this chat.";
    if (/workbench component is not ready/i.test(text)) return "Tasks could not open in Workbench: the Tasks tab view is not ready in the primary window. Try again.";
    if (/request is unavailable/i.test(text)) return "Tasks could not open in Workbench: the open request was not accepted.";
    if (/No primary app window|primary app window is not ready/i.test(text)) return "Tasks could not open in Workbench: the primary window is not available.";
    return "Tasks could not open in Workbench. Please try again.";
  }
  // The panel keeps its own scroll position, apart from the chat cards that share the
  // thread's uiState. Its groups and scroll survive dismissal and reopening.
  const PANEL_STATES_KEY = "__codexLinuxLiveTaskListPanelStatesV1";
  function retainedPanelState(threadId, shared) {
    const record = (globalThis[PANEL_STATES_KEY] ||= new Map()).get(threadId);
    if (record && shared?.groups) Object.assign(shared.groups, record.groups);
    if (record && shared && typeof record.remindersOpen === "boolean") shared.remindersOpen = record.remindersOpen;
    if (record && shared && record.detailsOpen && typeof record.detailsOpen === "object") {
      shared.detailsOpen = { ...(shared.detailsOpen || {}), ...record.detailsOpen };
    }
    return {
      threadId,
      groups: shared?.groups ?? {},
      scrollTop: record?.scrollTop ?? 0,
      remindersOpen: shared ? Boolean(shared.remindersOpen) : Boolean(record?.remindersOpen),
      detailsOpen: shared ? (shared.detailsOpen ||= {}) : { ...(record?.detailsOpen || {}) },
    };
  }
  const MAX_PANEL_STATES = 50;
  function rememberPanelState(threadId, panel, shared) {
    const map = (globalThis[PANEL_STATES_KEY] ||= new Map());
    if (map.size >= MAX_PANEL_STATES && !map.has(threadId)) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(threadId, {
      groups: { ...(shared?.groups ?? {}) },
      scrollTop: panel?.scrollTop || 0,
      remindersOpen: Boolean(panel?.remindersOpen ?? shared?.remindersOpen),
      detailsOpen: { ...(panel?.detailsOpen ?? shared?.detailsOpen ?? {}) },
    });
  }
  // The floating panel keeps the rectangle the owner chose. Without this the
  // panel fell back to its default corner every time it was reopened, so a drag
  // or a corner resize looked like it had never been applied.
  const PANEL_GEOMETRY_KEY = "__codexLinuxLiveTaskListPanelGeometryV1";
  const MAX_PANEL_GEOMETRIES = 50;
  function panelGeometryMap() {
    return (globalThis[PANEL_GEOMETRY_KEY] ||= new Map());
  }
  function rememberPanelGeometry(threadId, geometry) {
    if (!threadId || !geometry) return;
    const map = panelGeometryMap();
    if (map.size >= MAX_PANEL_GEOMETRIES && !map.has(threadId)) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(threadId, { left: geometry.left, top: geometry.top,
      width: geometry.width, height: geometry.height });
  }
  function retainedPanelGeometry(threadId) {
    const record = panelGeometryMap().get(threadId);
    if (!record) return null;
    const left = Number(record.left);
    const top = Number(record.top);
    const width = Number(record.width);
    const height = Number(record.height);
    if (![left, top, width, height].every((value) => Number.isFinite(value))) return null;
    if (!(width > 0) || !(height > 0)) return null;
    return { left, top, width, height };
  }
  function isEditable(element) {
    if (!element || element.isConnected === false) return false;
    const tag = String(element.tagName || "").toUpperCase();
    return tag === "TEXTAREA" || tag === "INPUT" || element.isContentEditable === true;
  }
  const PANEL_KEY = "__codexLinuxLiveTaskListToolbarPanelV1";
  const REQUESTS_KEY = "__codexLinuxLiveTaskListWorkbenchRequestsV1";
  // Mirrors the primary window's injected open action; both sides must use the same keys.
  const SHARED_REQUEST_PREFIX = "__codexLinuxLiveTaskListWorkbenchSharedRequestV1:";
  const DONE_PREFIX = "__codexLinuxLiveTaskListWorkbenchDoneV1:";

  function prepareWorkbenchOpen(threadId) {
    let appActions;
    for (const service of [globalThis.__codexLinuxLiveTaskListWorkbenchServicesV1, globalThis.__codexLinuxAcpWorkbenchServices]) {
      const actions = service?.appServices?.appActions ?? service?.appActions;
      if (typeof actions?.runInPrimaryWindow === "function") { appActions = actions; break; }
    }
    const crypto = globalThis.crypto;
    if (!appActions ||
        (typeof crypto?.randomUUID !== "function" && typeof crypto?.getRandomValues !== "function")) return null;
    const nonce = typeof crypto.randomUUID === "function" ? crypto.randomUUID() :
      [...crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, "0")).join("");
    const path = ":codex-live-tasks:" + nonce;
    const requests = (globalThis[REQUESTS_KEY] ||= new Map());
    requests.set(path, { threadId });
    writeShared(SHARED_REQUEST_PREFIX + path, JSON.stringify({ threadId }));
    return { appActions, path, requests, open: () => appActions.runInPrimaryWindow({
      action: { type: "windows.tabs.open", windowId: "current", threadId,
        target: { type: "file", path }, placement: "right" },
      sourceHostId: "local", sourceThreadId: threadId,
    }) };
  }

  async function reopenDraftTasks(draftId, threadId) {
    const closed = () => globalThis.__codexLinuxAcpWorkbenchV1?.readClosed?.(draftId, "reminders");
    if (closed()) return;
    const request = prepareWorkbenchOpen(threadId);
    if (!request) return;
    const { requests, path, open } = request;
    const expires = setTimeout(() => forgetHandoff(requests, path),
      (PRIMARY_ROUTE_RETRY_LIMIT + 1) * PRIMARY_ROUTE_RETRY_MS);
    let queued = false;
    try {
      for (let attempt = 0; attempt <= PRIMARY_ROUTE_RETRY_LIMIT && !closed(); attempt++) {
        if (handoffCompleted(requests, path)) return;
        if (!queued) {
          try {
            const response = await open();
            const outcome = response?.status === undefined ? response?.result : response;
            if (outcome?.threadId && outcome.threadId !== threadId) return;
            queued = outcome?.status === "queued";
            if (!queued) return;
          } catch (error) {
            // Wait for native navigation to the confirmed chat. This handoff
            // never navigates the user back if they have already left it.
            if (!primaryRoutePending(error)) return;
          }
        }
        if (attempt < PRIMARY_ROUTE_RETRY_LIMIT)
          await new Promise(resolve => setTimeout(resolve, PRIMARY_ROUTE_RETRY_MS));
      }
    } finally {
      clearTimeout(expires);
      forgetHandoff(requests, path);
    }
  }

  // A workbench tab renders in the primary window, which can be another renderer than the chat's panel. It acquires
  // the chat's host-backed live controller in the renderer that shows it, and keeps its own scroll and group state.
  function WorkbenchEntry(props) {
    const react = codexLinuxLiveTaskListGetReact();
    const jsx = codexLinuxLiveTaskListGetJsxRuntime();
    const mount = react.useRef(null);
    const threadId = props?.threadId || props?.props?.threadId || props?.tab?.props?.threadId || null;
    react.useEffect(() => {
      if (!mount.current || !threadId) return undefined;
      const root = mount.current;
      const viewMod = codexLinuxLiveTaskListGetViewMod();
      const view = viewMod.taskListViewFactory({
        document: root.ownerDocument,
        mounted: true,
        perf: viewMod.liveTaskListPerf?.(),
      });
      const uiState = { threadId, groups: {}, scrollTop: 0, remindersOpen: false, detailsOpen: {} };
      let lease = null, pending = null, disposed = false;
      const paint = state => {
        pending = state;
        if (!lease || disposed) return;
        const mutate = op => { void lease.controller.mutateReminders([op]); };
        view(root, { ...state, threadId, collapsible: false, placement: "workbench", uiState,
          onRefresh: () => lease.controller.refresh({ immediate: true }),
          onReminderAdd: text => mutate({ type: "create", text }),
          onReminderEdit: (itemId, text) => mutate({ type: "update", itemId, text }),
          onReminderDelete: itemId => mutate({ type: "delete", itemId }),
          onReminderReset: () => mutate({ type: "reset" }),
          onReminderArchive: () => mutate({ type: "archive-all" }),
          onReminderRestore: itemId => mutate({ type: "restore", itemId }),
          onReminderPin: (itemId, pinned) => mutate({ type: "pin", itemId, pinned }),
          onReminderMove: (itemId, afterId) => mutate({ type: "move", itemId, afterId }),
          onReminderLoadDefaults: () => mutate({ type: "load-defaults" }) });
      };
      lease = codexLinuxLiveTaskListAcquireController(threadId, paint);
      paint(pending || lease.controller.getState());
      return () => { disposed = true; lease.release(); };
    }, [threadId]);
    return jsx.jsx("div", { ref: mount, "data-codex-task-list-workbench": "", style: { boxSizing: "border-box", display: "flex",
      flex: "1 1 auto", flexDirection: "column", height: "100%", maxHeight: "100%", minWidth: 0, minHeight: 0, overflow: "hidden", overscrollBehaviorY: "contain", padding: "12px" } });
  }
  if (!draftOnly) globalThis.__codexLinuxLiveTaskListWorkbenchComponentV1 = WorkbenchEntry;

  function closePanel() {
    const current = globalThis[PANEL_KEY];
    if (current && typeof current.close === "function") current.close();
  }

  function mountDraftReminders(mount, placement) {
    const renderer = createViewModule().taskListViewFactory({ document: mount.ownerDocument, mounted: true });
    const uiState = { threadId: null, remindersOpen: true };
    const paint = () => renderer(mount, {
      status: "ready", items: [], threadId: null, placement,
      remindersOnly: true, uiState,
      reminders: { status: "ready", items: draftReminders.snapshot() },
      onReminderAdd: draftReminders.add,
      onReminderEdit: draftReminders.edit,
      onReminderDelete: draftReminders.remove,
      onReminderReset: draftReminders.reset,
      onReminderPin: draftReminders.pin,
      onReminderMove: draftReminders.move,
      onReminderLoadDefaults: draftReminders.loadDefaults,
    });
    paint();
    return draftReminders.subscribe(paint);
  }

  function openPanel(threadId, origin) {
    const draft = threadId === null;
    if ((draft ? !draftReminders : draftOnly || typeof threadId !== "string" || !threadId) ||
        typeof document === "undefined") return false;
    const current = globalThis[PANEL_KEY];
    if (current && current.threadId === threadId && current.dialog.isConnected) {
      current.dialog.focus();
      return true;
    }
    const returnFocus = isEditable(document.activeElement) ? document.activeElement : returnEditor;
    returnEditor = null;
    closePanel();
    const dialog = document.createElement("dialog");
    const hostWindow = () => dialog.ownerDocument?.defaultView || (typeof window !== "undefined" ? window : null);
    const eventWindow = hostWindow();
    dialog.setAttribute("aria-label", draft ? "Reminders for new chat" : "Desktop task list for this chat");
    dialog.setAttribute("aria-modal", "false");
    dialog.setAttribute("data-codex-task-list-panel", "");
    dialog.style.cssText = "box-sizing:border-box;position:fixed;inset:auto;top:64px;right:16px;bottom:auto;left:auto;margin:0;transform:none;translate:none;z-index:calc(var(--max-app-overlay-z-index,2147483000) + 1);display:flex;flex-direction:column;width:min(560px,max(1px,calc(100vw - 32px)));height:min(" + (draft ? 420 : 680) + "px,max(1px,calc(100vh - 180px)));min-width:min(340px,max(1px,calc(100vw - 32px)));min-height:min(240px,max(1px,calc(100vh - 80px)));max-width:max(1px,calc(100vw - 32px));max-height:max(1px,calc(100vh - 80px));padding:10px;border:1px solid light-dark(#7d8f9f,#47586c);border-radius:16px;background:light-dark(#f8f4ec,#11171f);color:light-dark(#23262b,#e9e4d7);box-shadow:0 30px 70px rgba(3,8,14,0.55);overflow:hidden;resize:none;pointer-events:auto;-webkit-app-region:no-drag;app-region:no-drag";
    const topbar = document.createElement("div");
    topbar.className = "ctl-panel-topbar";
    topbar.style.cssText = "display:flex;flex:0 0 auto;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px;padding:10px 12px 8px;min-width:0;-webkit-app-region:no-drag;app-region:no-drag";
    const header = document.createElement("div");
    header.setAttribute("data-codex-task-list-drag-handle", "");
    header.style.cssText = "display:flex;flex:1 1 200px;position:relative;z-index:1;align-items:flex-start;gap:8px;min-height:28px;min-width:0;margin:0;cursor:move;touch-action:none;user-select:none;pointer-events:auto;-webkit-app-region:no-drag;app-region:no-drag";
    const heading = document.createElement("div");
    heading.style.cssText = "display:flex;flex-direction:column;gap:2px;min-width:0";
    const title = document.createElement("strong");
    title.textContent = draft ? "Draft reminders" : "Desktop task list";
    title.style.cssText = "font-size:17px;font-weight:650;line-height:1.25;letter-spacing:-0.005em";
    const hint = document.createElement("small");
    hint.textContent = draft ? "Set up reminders before your first message" : "Drag top bar to move · resize from corners";
    hint.style.cssText = "color:light-dark(#7b818a,#7f8996);font-size:12px;line-height:1.35";
    const grip = document.createElement("span");
    grip.setAttribute("aria-hidden", "true");
    grip.textContent = "⋮⋮";
    grip.style.cssText = "order:-1;flex:none;color:light-dark(#7b818a,#7f8996);font-size:13px;line-height:1;letter-spacing:-2px;padding-top:3px;user-select:none";
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "Close";
    close.setAttribute("aria-label", draft ? "Close draft reminders" : "Close task list");
    close.className = "ctl-panel-btn-quiet";
    close.style.cssText = "padding:5px 9px;border:1px solid transparent;border-radius:7px;background:transparent;color:light-dark(#575e67,#a9b2bd);font-size:13px;font-weight:550;line-height:1.3;cursor:pointer;white-space:nowrap";
    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;flex:0 0 auto;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:6px;margin:0;-webkit-app-region:no-drag;app-region:no-drag";
    const workbench = document.createElement("button");
    workbench.type = "button"; workbench.textContent = "Open in Workbench";
    workbench.className = "ctl-panel-btn-primary";
    workbench.style.cssText = "padding:5px 14px;border:1px solid light-dark(#8d6525,#d6ad63);border-radius:999px;background:light-dark(#8d6525,#d6ad63);color:light-dark(#fbf8f1,#171208);font-size:13px;font-weight:650;line-height:1.3;cursor:pointer;white-space:nowrap";
    workbench.disabled = draft ? globalThis.__codexLinuxAcpWorkbenchRouteV1 !== true :
      globalThis.__codexLinuxLiveTaskListWorkbenchRouteV1 !== true;
    if (workbench.disabled) workbench.title = draft ? "The Draft reminders Workbench view is unavailable." :
      "The Tasks workbench view is unavailable in this app version.";
    const status = document.createElement("div");
    status.setAttribute("role", "status");
    status.style.cssText = "flex:0 0 auto;color:light-dark(#9a5b00,#ffc46b);font-size:13.5px;padding:6px 12px;margin:0";
    const mount = document.createElement("div");
    mount.style.cssText = "display:flex;flex:1 1 auto;flex-direction:column;min-width:0;min-height:0";
    heading.append(title, hint);
    if (!draft || typeof globalThis.__codexLinuxAcpWorkbenchV1?.open === "function") actions.appendChild(workbench);
    actions.appendChild(close);
    header.append(heading, grip); topbar.append(header, actions); dialog.append(topbar, status, mount);
    function resizeHandle(side) {
      const handle = document.createElement("button");
      handle.type = "button";
      handle.setAttribute("data-codex-task-list-resize", side);
      handle.setAttribute("aria-label", "Resize task panel from bottom " + side);
      handle.style.cssText = "box-sizing:border-box;position:absolute;bottom:0;" + side + ":0;width:28px;height:28px;min-width:28px;min-height:28px;margin:0;padding:0;border:0;border-radius:0;background:transparent;color:inherit;z-index:10;display:block;pointer-events:auto;touch-action:none;user-select:none;-webkit-app-region:no-drag;app-region:no-drag;cursor:" + (side === "left" ? "nesw-resize" : "nwse-resize");
      const mark = document.createElement("span");
      mark.style.cssText = "box-sizing:border-box;position:absolute;bottom:8px;" + side + ":8px;width:13px;height:13px;opacity:.8;border-bottom:2px solid currentColor;border-" + side + ":2px solid currentColor;border-bottom-" + side + "-radius:3px;pointer-events:none";
      handle.appendChild(mark); dialog.appendChild(handle);
      // The grips are the only resize affordance, so they light up on hover.
      handle.addEventListener?.("pointerenter", () => {
        handle.style.background = "color-mix(in srgb, CanvasText 14%, transparent)";
        mark.style.opacity = "1";
      });
      handle.addEventListener?.("pointerleave", () => {
        handle.style.background = "transparent";
        mark.style.opacity = ".8";
      });
      return handle;
    }
    const resizeLeft = resizeHandle("left"), resizeRight = resizeHandle("right");
    // The installed renderer paints pointer-aware overlays and runs conditional
    // capture-phase pointer interactions, so a pointerdown can be consumed
    // before it reaches the header or a corner handle. Start the gesture from
    // the window capture phase too; target listeners stay as the direct path.
    function gesturePath(event) {
      try {
        if (typeof event.composedPath === "function") {
          const path = event.composedPath();
          if (Array.isArray(path) && path.length > 0) return path;
        }
      } catch { /* fall back to the parent chain */ }
      const chain = [];
      for (let node = event.target; node && chain.length < 64; node = node.parentElement || node.parent || null) chain.push(node);
      return chain;
    }
    function gestureHandleFor(event) {
      for (const node of gesturePath(event)) {
        if (!node || node.nodeType === 3) continue;
        if (node === header) return { mode: "move", element: header };
        if (node === resizeLeft) return { mode: "left", element: resizeLeft };
        if (node === resizeRight) return { mode: "right", element: resizeRight };
        if (node.hasAttribute?.("data-codex-task-list-panel-drag")) {
          return { mode: "move", element: header };
        }
        if (node === dialog) break;
      }
      return null;
    }
    function startPointerFromCapture(event, kind) {
      if (released || !dialog.isConnected || pointer) return;
      if (event.button !== undefined && event.button !== 0) return;
      if (event.isPrimary === false) return;
      const handle = gestureHandleFor(event);
      if (!handle) return;
      if (handle.mode === "move" && isInteractiveTarget(event.target)) return;
      startPointer(event, handle.mode, handle.element, kind);
    }
    function startPointerFromPointerCapture(event) { startPointerFromCapture(event, "pointer"); }
    function startPointerFromMouseCapture(event) { startPointerFromCapture(event, "mouse"); }
    function stopPointerOnLostCapture(event) {
      if (!pointer || !pointer.captured) return;
      // Only the capture we took ends the gesture. A touch pointer that held an
      // implicit capture on another node loses it when the panel takes over.
      if (event.target && pointer.target && event.target !== pointer.target) return;
      stopPointer(event);
    }
    let lease = null, pending = null, released = false, keepFocus = false, panelState = null;
    let observer = null, cleanupHandoff = null, releaseDraft = null;
    let pointer = null;
    const viewMod = draft ? null : codexLinuxLiveTaskListGetViewMod();
    const renderer = viewMod?.taskListViewFactory({
      document,
      mounted: true,
      perf: viewMod.liveTaskListPerf?.(),
    });
    function paint(state) {
      pending = state;
      if (!lease || released) return;
      const mutate = op => { void lease.controller.mutateReminders([op]); };
      renderer(mount, { ...state, threadId, collapsible: false, placement: "floating", uiState: panelState ?? lease.uiState,
        onRefresh: () => lease.controller.refresh({ immediate: true }),
        onReminderAdd: text => mutate({ type: "create", text }),
        onReminderEdit: (itemId, text) => mutate({ type: "update", itemId, text }),
        onReminderDelete: itemId => mutate({ type: "delete", itemId }),
        onReminderReset: () => mutate({ type: "reset" }),
        onReminderArchive: () => mutate({ type: "archive-all" }),
        onReminderRestore: itemId => mutate({ type: "restore", itemId }),
        onReminderPin: (itemId, pinned) => mutate({ type: "pin", itemId, pinned }),
        onReminderMove: (itemId, afterId) => mutate({ type: "move", itemId, afterId }),
        onReminderLoadDefaults: () => mutate({ type: "load-defaults" }) });
      markDragRegions();
    }
    function finish() {
      if (released) return;
      stopPointer();
      released = true;
      releaseDraft?.();
      if (observer) {
        try { observer.disconnect(); } catch {}
        observer = null;
      }
      if (cleanupHandoff) {
        try { cleanupHandoff(); } catch {}
        cleanupHandoff = null;
      }
      origin?.setAttribute?.("aria-expanded", "false");
      const restoreFocus = !keepFocus && (typeof dialog.contains !== "function" || dialog.contains(document.activeElement));
      const win = eventWindow || hostWindow();
      if (win && typeof win.removeEventListener === "function") {
        win.removeEventListener("keydown", handleEscape, true);
        win.removeEventListener("resize", clampPanelToViewport);
        win.removeEventListener("pointerdown", startPointerFromPointerCapture, true);
        win.removeEventListener("mousedown", startPointerFromMouseCapture, true);
        win.removeEventListener("lostpointercapture", stopPointerOnLostCapture, true);
      }
      if (globalThis[PANEL_KEY]?.dialog === dialog) delete globalThis[PANEL_KEY];
      rememberPanelGeometry(threadId, currentPanelGeometry());
      try { dialog.remove(); } catch {}
      if (panelState || lease?.uiState) rememberPanelState(threadId, panelState, lease?.uiState);
      try { if (lease) lease.release(); } catch { /* closing must not leave a blocking panel */ }
      if (restoreFocus && origin?.isConnected && typeof origin.focus === "function") origin.focus();
    }
    function closeDialog(event, options) {
      keepFocus = options?.keepFocus === true;
      event?.preventDefault?.();
      event?.stopPropagation?.();
      try { if (dialog.open && typeof dialog.close === "function") dialog.close(); }
      finally { finish(); }
    }
    // The panel is non-modal. Menus, popovers and other dialogs that are open keep
    // Escape for themselves, so the panel yields to them instead of consuming the key.
    function isPresented(el) {
      if (!el || el === dialog) return false;
      if (el.hidden) return false;
      if (el.hasAttribute?.("inert") || el.inert === true || el.attributes?.has?.("inert")) return false;
      if (el.getAttribute?.("aria-hidden") === "true" || el.attributes?.get?.("aria-hidden") === "true" || el["aria-hidden"] === "true") return false;
      if (typeof el.getClientRects === "function") {
        try {
          const rects = el.getClientRects();
          if (rects && rects.length === 0) return false;
        } catch {}
      }
      return true;
    }
    const HIGHER_LAYER_SELECTOR = '[aria-modal="true"], [role="dialog"], [role="menu"], ' +
      '[role="listbox"], [data-radix-popper-content-wrapper]';
    function higherLayerOpen() {
      try {
        try {
          const modal = document.querySelector?.("dialog:modal");
          if (modal && isPresented(modal)) return true;
        } catch {}
        try {
          const popover = document.querySelector?.(":popover-open");
          if (popover && isPresented(popover)) return true;
        } catch {}
        const overlays = [...(document.querySelectorAll?.(HIGHER_LAYER_SELECTOR) ?? [])];
        return overlays.some(overlay => isPresented(overlay));
      } catch { return false; /* Some DOMs reject these selectors; keep the panel's own Escape. */ }
    }
    function handleEscape(event) {
      if (released) return;
      // A panel removed by its host must not keep a window listener alive.
      if (!dialog.isConnected) { finish(); return; }
      if (event.key !== "Escape" || higherLayerOpen()) return;
      event.preventDefault();
      event.stopPropagation();
      closeDialog();
    }
    function isInteractiveTarget(node) {
      return typeof node?.closest === "function" &&
        Boolean(node.closest("button, a, input, select, textarea, summary, [role='button']"));
    }
    function viewportLimits(win) {
      const viewportWidth = Math.max(1, win?.innerWidth || 1);
      const viewportHeight = Math.max(1, win?.innerHeight || 1);
      const maxWidth = Math.max(1, viewportWidth - 32);
      const maxHeight = Math.max(1, viewportHeight - 80);
      const minWidth = Math.min(340, maxWidth);
      const minHeight = Math.min(240, maxHeight);
      return { viewportWidth, viewportHeight, minWidth, minHeight, maxWidth, maxHeight };
    }
    function currentPanelGeometry() {
      if (typeof dialog.getBoundingClientRect !== "function") return null;
      const bounds = dialog.getBoundingClientRect();
      if (!bounds || !(bounds.width > 0) || !(bounds.height > 0)) return null;
      return { left: Math.round(bounds.left), top: Math.round(bounds.top),
        width: Math.round(bounds.width), height: Math.round(bounds.height) };
    }
    function applyRetainedGeometry(threadId) {
      const saved = retainedPanelGeometry(threadId);
      if (!saved) return;
      const win = hostWindow();
      if (!win || !(win.innerWidth > 0 && win.innerHeight > 0)) return;
      const limits = viewportLimits(win);
      const width = Math.round(Math.max(limits.minWidth, Math.min(limits.maxWidth, saved.width)));
      const height = Math.round(Math.max(limits.minHeight, Math.min(limits.maxHeight, saved.height)));
      const left = Math.round(Math.max(0, Math.min(win.innerWidth - width, saved.left)));
      const top = Math.round(Math.max(0, Math.min(win.innerHeight - height, saved.top)));
      dialog.style.width = width + "px";
      dialog.style.height = height + "px";
      dialog.style.left = left + "px";
      dialog.style.top = top + "px";
      dialog.style.right = "auto";
      dialog.style.bottom = "auto";
    }
    // The task card header is the header the owner reaches for, so it drags the
    // panel as well. Buttons inside it stay clickable.
    function markDragRegions() {
      const cardHeader = mount.querySelector?.(".ctl-header");
      if (!cardHeader || cardHeader.hasAttribute?.("data-codex-task-list-panel-drag")) return;
      cardHeader.setAttribute("data-codex-task-list-panel-drag", "");
      cardHeader.style.cursor = "move";
      cardHeader.style.userSelect = "none";
      cardHeader.style.touchAction = "none";
    }
    function matchesPointer(event) {
      return !event || pointer.id === undefined || event.pointerId === pointer.id ||
        (event.pointerId === pointer.alternateId && event.pointerType === pointer.alternateType &&
          pointer.alternateId !== undefined);
    }
    function stopPointerAtRelease(event) {
      const active = pointer;
      // The pointer can keep reporting positions after the gesture's last
      // movement, so the panel is placed exactly under the released pointer
      // instead of where the last movement left it. It only applies to a
      // gesture that actually tracked the pointer.
      if (active?.moved && event && matchesPointer(event) &&
        Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
        applyBounds(targetBounds(active, event.clientX - active.x, event.clientY - active.y));
      }
      stopPointer(event);
    }
    function stopPointer(event) {
      if (!pointer || !matchesPointer(event)) return;
      const active = pointer; pointer = null;
      if (active.win && typeof active.win.removeEventListener === "function") {
        if (active.kind === "pointer") {
          active.win.removeEventListener("pointermove", movePointer, true);
          active.win.removeEventListener("pointerup", stopPointerAtRelease, true);
          active.win.removeEventListener("pointercancel", stopPointer, true);
        } else {
          active.win.removeEventListener("mousemove", movePointer, true);
          active.win.removeEventListener("mouseup", stopPointerAtRelease, true);
        }
        active.win.removeEventListener("blur", stopPointerOnWindowBlur, true);
      }
      if (typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", stopPointerOnHidden);
      }
      if (active.captured && active.id !== undefined && typeof active.target?.releasePointerCapture === "function") {
        try {
          if (typeof active.target.hasPointerCapture !== "function" || active.target.hasPointerCapture(active.id)) {
            active.target.releasePointerCapture(active.id);
          }
        } catch { /* Capture may have ended already. */ }
      }
    }
    // Element blurs also reach window capture listeners. Only the window's own blur ends a drag.
    function stopPointerOnWindowBlur(event) {
      const win = pointer?.win || hostWindow();
      if (event?.target === win) stopPointer();
    }
    function stopPointerOnHidden() {
      if (document?.hidden) stopPointer();
    }
    function targetBounds(active, dx, dy) {
      const { viewportWidth, viewportHeight, minWidth, minHeight, maxWidth, maxHeight } = viewportLimits(hostWindow());
      if (active.mode === "move") {
        return {
          left: Math.max(0, Math.min(Math.max(0, viewportWidth - active.width), active.left + dx)),
          top: Math.max(0, Math.min(Math.max(0, viewportHeight - active.height), active.top + dy)),
          width: active.width,
          height: active.height,
        };
      }
      let left = active.left;
      let width;
      if (active.mode === "left") {
        const right = active.left + active.width;
        const allowedMaxWidth = Math.min(maxWidth, Math.max(0, right));
        const effectiveMinWidth = Math.min(minWidth, allowedMaxWidth);
        width = Math.max(effectiveMinWidth, Math.min(allowedMaxWidth, active.width - dx));
        left = right - width;
      } else {
        const allowedMaxWidth = Math.min(maxWidth, Math.max(0, viewportWidth - active.left));
        const effectiveMinWidth = Math.min(minWidth, allowedMaxWidth);
        width = Math.max(effectiveMinWidth, Math.min(allowedMaxWidth, active.width + dx));
      }
      const allowedMaxHeight = Math.min(maxHeight, Math.max(0, viewportHeight - active.top));
      const effectiveMinHeight = Math.min(minHeight, allowedMaxHeight);
      const height = Math.max(effectiveMinHeight, Math.min(allowedMaxHeight, active.height + dy));
      return { left, top: active.top, width, height };
    }
    function applyBounds(bounds) {
      dialog.style.left = bounds.left + "px";
      dialog.style.top = bounds.top + "px";
      dialog.style.right = "auto";
      dialog.style.bottom = "auto";
      dialog.style.width = bounds.width + "px";
      dialog.style.height = bounds.height + "px";
    }
    function setPanelBounds(active, dx, dy) {
      applyBounds(targetBounds(active, dx, dy));
    }
    function clampPanelToViewport() {
      if (!dialog.isConnected) { finish(); return; }
      // Reflow changes the rectangle that a pointer gesture was measured from.
      stopPointer();
      const win = hostWindow();
      if (!win || !(win.innerWidth > 0 && win.innerHeight > 0)) return;
      const maxWidth = Math.max(1, win.innerWidth - 32);
      const maxHeight = Math.max(1, win.innerHeight - 80);
      const styledWidth = Number.parseFloat(dialog.style.width);
      if (Number.isFinite(styledWidth) && styledWidth > maxWidth) dialog.style.width = maxWidth + "px";
      const styledHeight = Number.parseFloat(dialog.style.height);
      if (Number.isFinite(styledHeight) && styledHeight > maxHeight) dialog.style.height = maxHeight + "px";
      const bounds = dialog.getBoundingClientRect();
      const left = Math.max(0, Math.min(bounds.left, Math.max(0, win.innerWidth - bounds.width)));
      const top = Math.max(0, Math.min(bounds.top, Math.max(0, win.innerHeight - bounds.height)));
      if (left === bounds.left && top === bounds.top) return;
      dialog.style.left = left + "px";
      dialog.style.top = top + "px";
      dialog.style.right = "auto";
      dialog.style.bottom = "auto";
    }
    // Pointer stacks can report the same physical device with a different
    // pointer id and type for motion than for button events: a stylus reports
    // "mouse" for the press and "pen" for the moves that follow. Those extra
    // positions can be stale, so they only drive the panel until the pointer
    // that started the gesture reports motion of its own.
    function moveBelongsToPointer(event) {
      if (!pointer) return false;
      if (pointer.kind !== "pointer") return true;
      if (pointer.id === undefined) return true;
      if (event.pointerId === pointer.id) {
        pointer.ownerMoved = true;
        pointer.alternateId = undefined;
        pointer.alternateType = undefined;
        return true;
      }
      if (pointer.ownerMoved || event.pointerId === undefined) return false;
      if (pointer.alternateId !== undefined) return matchesPointer(event);
      const moveType = event.pointerType;
      const downType = pointer.type;
      const compatible = (downType === "mouse" && moveType === "pen") ||
        (downType === "pen" && moveType === "mouse");
      if (!compatible || event.isPrimary !== true || (event.buttons & 1) === 0 ||
        !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return false;
      pointer.alternateId = event.pointerId;
      pointer.alternateType = moveType;
      return true;
    }
    function movePointer(event) {
      if (!pointer) return;
      if (!moveBelongsToPointer(event)) return;
      if (pointer.hadPrimaryButton && typeof event.buttons === "number" && (event.buttons & 1) === 0) {
        stopPointer(event);
        return;
      }
      if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
      setPanelBounds(pointer, event.clientX - pointer.x, event.clientY - pointer.y);
      pointer.moved = true;
      event.preventDefault?.(); event.stopPropagation?.();
    }
    function startPointer(event, mode, dragElement, kind = "pointer") {
      if (pointer) return;
      if (event.button !== undefined && event.button !== 0) return;
      if (event.isPrimary === false) return;
      if (mode === "move" && isInteractiveTarget(event.target)) return;
      if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
      stopPointer();
      const bounds = dialog.getBoundingClientRect();
      if (!bounds || !(bounds.width > 0) || !(bounds.height > 0)) return;
      const captureElement = dragElement || event.currentTarget || null;
      const win = hostWindow();
      pointer = { x: event.clientX, y: event.clientY, left: bounds.left, top: bounds.top,
        width: bounds.width, height: bounds.height, id: kind === "pointer" ? event.pointerId : undefined,
        type: kind === "pointer" ? event.pointerType : undefined,
        target: captureElement, mode, kind, win, captured: false, ownerMoved: false, moved: false,
        hadPrimaryButton: typeof event.buttons === "number" && (event.buttons & 1) !== 0 };
      // Freeze the measured geometry before the gesture so the app's CSS zoom
      // and the panel's min/max size functions cannot reflow the origin mid-drag
      // or make a corner resize jump to a new anchor.
      dialog.style.width = bounds.width + "px";
      dialog.style.height = bounds.height + "px";
      dialog.style.left = bounds.left + "px"; dialog.style.top = bounds.top + "px";
      dialog.style.right = "auto"; dialog.style.bottom = "auto";
      if (win && typeof win.addEventListener === "function") {
        if (kind === "pointer") {
          win.addEventListener("pointermove", movePointer, true);
          win.addEventListener("pointerup", stopPointerAtRelease, true);
          win.addEventListener("pointercancel", stopPointer, true);
        } else {
          win.addEventListener("mousemove", movePointer, true);
          win.addEventListener("mouseup", stopPointerAtRelease, true);
        }
        win.addEventListener("blur", stopPointerOnWindowBlur, true);
      }
      if (typeof document.addEventListener === "function") {
        document.addEventListener("visibilitychange", stopPointerOnHidden);
      }
      if (kind === "pointer" && event.pointerId !== undefined && typeof captureElement?.setPointerCapture === "function") {
        try { captureElement.setPointerCapture(event.pointerId); pointer.captured = true; } catch { /* Window listeners keep dragging available. */ }
      }
      event.preventDefault?.(); event.stopPropagation?.();
    }
    header.addEventListener("pointerdown", event => startPointer(event, "move", header, "pointer"));
    header.addEventListener("mousedown", event => startPointer(event, "move", header, "mouse"));
    for (const [handle, side] of [[resizeLeft, "left"], [resizeRight, "right"]]) {
      handle.addEventListener("pointerdown", event => startPointer(event, side, handle, "pointer"));
      handle.addEventListener("mousedown", event => startPointer(event, side, handle, "mouse"));
      handle.addEventListener("keydown", event => {
        const delta = { ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, -10], ArrowDown: [0, 10] }[event.key];
        if (!delta) return;
        const bounds = dialog.getBoundingClientRect();
        dialog.style.left = bounds.left + "px"; dialog.style.top = bounds.top + "px";
        dialog.style.right = "auto"; dialog.style.bottom = "auto";
        setPanelBounds({ mode: side, left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height }, delta[0], delta[1]);
        event.preventDefault(); event.stopPropagation();
      });
    }
    // Header-local handlers also support hosts without window pointer listeners.
    for (const target of [header, resizeLeft, resizeRight]) {
      target.addEventListener("pointermove", event => { if (pointer?.kind === "pointer") movePointer(event); });
      target.addEventListener("mousemove", event => { if (pointer?.kind === "mouse") movePointer(event); });
      target.addEventListener("pointerup", event => { if (pointer?.kind === "pointer") stopPointer(event); });
      target.addEventListener("pointercancel", event => { if (pointer?.kind === "pointer") stopPointer(event); });
      target.addEventListener("lostpointercapture", event => { if (pointer?.kind === "pointer") stopPointer(event); });
      target.addEventListener("mouseup", event => { if (pointer?.kind === "mouse") stopPointer(event); });
      target.addEventListener("dragstart", event => { event?.preventDefault?.(); });
    }
    close.addEventListener("click", closeDialog);
    workbench.addEventListener("click", async event => {
      event.preventDefault(); event.stopPropagation();
      if (workbench.disabled) return;
      if (draft) {
        const draftId = globalThis.__codexLinuxAcpTurnPicker?.getDraftWorkbenchId?.();
        if (!draftId) {
          status.textContent = "Open Reminders from the current draft.";
          return;
        }
        workbench.disabled = true;
        status.textContent = "Opening Draft reminders in Workbench…";
        try {
          await globalThis.__codexLinuxAcpWorkbenchV1.open("reminders", draftId, true);
          if (!released) closeDialog(undefined, { keepFocus: true });
        } catch (error) {
          status.textContent = error instanceof Error ? error.message : "Draft reminders could not open in Workbench.";
          workbench.disabled = false;
        }
        return;
      }
      const request = prepareWorkbenchOpen(threadId);
      if (!request) {
        status.textContent = "Tasks could not open in Workbench. Try again when the chat is ready.";
        return;
      }
      const { appActions, requests, path, open: openTasks } = request;
      workbench.disabled = true;
      status.textContent = "Opening Tasks in Workbench…";

      let done = false;
      let timeoutId = null;
      let pollInterval = null;
      const storageWin = eventWindow || hostWindow();

      function onComplete() {
        if (done || released) return;
        done = true;
        cleanupHandoff?.();
        cleanupHandoff = null;
        forgetHandoff(requests, path);
        closeDialog(undefined, { keepFocus: true });
      }

      function onFail(error) {
        if (done || released) return;
        done = true;
        cleanupHandoff?.();
        cleanupHandoff = null;
        forgetHandoff(requests, path);
        if (!released) {
          status.textContent = workbenchFailureText(error);
          workbench.disabled = false;
        }
      }

      function onStorage(e) {
        if (e?.key === DONE_PREFIX + path && e?.newValue !== null) {
          onComplete();
        }
      }

      if (storageWin && typeof storageWin.addEventListener === "function") {
        storageWin.addEventListener("storage", onStorage);
      }
      const scheduleInterval = typeof setInterval === "function"
        ? setInterval
        : (storageWin && typeof storageWin.setInterval === "function" ? storageWin.setInterval : null);
      const cancelInterval = typeof clearInterval === "function"
        ? clearInterval
        : (storageWin && typeof storageWin.clearInterval === "function" ? storageWin.clearInterval : null);

      if (scheduleInterval) {
        pollInterval = scheduleInterval(() => {
          if (handoffCompleted(requests, path)) {
            onComplete();
          }
        }, 250);
      }

      timeoutId = setTimeout(() => {
        if (handoffCompleted(requests, path)) onComplete();
        else onFail();
      }, 30000);

      const cancelTimeout = typeof clearTimeout === "function"
        ? clearTimeout
        : (storageWin && typeof storageWin.clearTimeout === "function" ? storageWin.clearTimeout : null);

      cleanupHandoff = () => {
        done = true;
        if (timeoutId && cancelTimeout) { cancelTimeout(timeoutId); timeoutId = null; }
        if (pollInterval && cancelInterval) { cancelInterval(pollInterval); pollInterval = null; }
        if (storageWin && typeof storageWin.removeEventListener === "function") {
          storageWin.removeEventListener("storage", onStorage);
        }
        // Revoke both local and shared handoff records immediately on disposal so a
        // delayed primary window cannot consume a cancelled Workbench request.
        forgetHandoff(requests, path);
      };

      try {
        const outcomeOf = result => result && typeof result === "object" && result.result &&
          typeof result.result === "object" && result.status === undefined ? result.result : result;
        const assertSameChat = outcome => {
          if (outcome && typeof outcome.threadId === "string" && outcome.threadId !== threadId)
            throw new Error("The primary window opened a different chat");
        };
        let outcome = null;
        let lastError = null;
        let navigated = false;
        // A detached chat window keeps its own route, so ask the primary window
        // to show this chat, then retry until the route and the Workbench
        // component land. Both "not showing the chat" and "component not ready"
        // are transient; every other failure is final. A route that opens a tab
        // for a different chat is never accepted as this panel's success.
        for (let attempt = 0; !done && !released && attempt <= PRIMARY_ROUTE_RETRY_LIMIT; attempt++) {
          if (attempt > 0) {
            await new Promise(resolve => setTimeout(resolve, PRIMARY_ROUTE_RETRY_MS));
            if (done || released || handoffCompleted(requests, path)) break;
          }
          try {
            const result = await openTasks();
            if (done || released) return;
            outcome = outcomeOf(result);
            if (outcome?.status === "opened" || outcome?.status === "existing") {
              assertSameChat(outcome);
              onComplete();
              return;
            }
            if (outcome && outcome.status !== "queued") throw new Error("Workbench open was not confirmed");
            break;
          } catch (error) {
            if (done || released) return;
            lastError = error;
            const message = String(error?.message ?? error);
            if (!primaryRoutePending(message)) throw error;
            if (primaryDoesNotShowChat(message) && !navigated) {
              navigated = true;
              await appActions.runInPrimaryWindow({
                action: { type: "windows.show_thread", windowId: "current", threadId },
                sourceHostId: "local", sourceThreadId: threadId,
              });
            }
          }
        }
        if (done || released) return;
        if (handoffCompleted(requests, path)) { onComplete(); return; }
        // A queued action is consumed later by the primary window; the storage
        // listener and the poll/timeout finish it.
        if (outcome?.status === "queued") return;
        throw lastError || new Error("Workbench open was not confirmed");
      } catch (error) {
        onFail(error);
      }
    });
    dialog.addEventListener("click", event => event.stopPropagation());
    dialog.addEventListener("close", finish);
    document.body.appendChild(dialog);
    if (typeof MutationObserver === "function" && dialog.parentElement) {
      observer = new MutationObserver(() => {
        if (!dialog.isConnected) {
          if (observer) {
            try { observer.disconnect(); } catch {}
            observer = null;
          }
          finish();
        }
      });
      try { observer.observe(dialog.parentElement, { childList: true }); }
      catch { if (observer) observer.disconnect(); observer = null; }
    }
    globalThis[PANEL_KEY] = { threadId, dialog, close: closeDialog };
    origin?.setAttribute?.("aria-expanded", "true");
    try {
      if (eventWindow && typeof eventWindow.addEventListener === "function") {
        eventWindow.addEventListener("keydown", handleEscape, true);
        eventWindow.addEventListener("resize", clampPanelToViewport);
        eventWindow.addEventListener("pointerdown", startPointerFromPointerCapture, true);
        eventWindow.addEventListener("mousedown", startPointerFromMouseCapture, true);
        eventWindow.addEventListener("lostpointercapture", stopPointerOnLostCapture, true);
      }
      if (typeof dialog.show === "function") dialog.show();
      else { dialog.setAttribute("open", ""); dialog.setAttribute("role", "dialog"); }
      applyRetainedGeometry(threadId);
      if (draft) {
        releaseDraft = mountDraftReminders(mount, "floating");
      } else {
        lease = codexLinuxLiveTaskListAcquireController(threadId, paint);
        panelState = retainedPanelState(threadId, lease.uiState);
        paint(pending || lease.controller.getState());
      }
      if (isEditable(returnFocus)) returnFocus.focus(); else close.focus();
      return true;
    } catch (error) {
      if (lease) { lease.release(); lease = null; }
      mount.textContent = "The task list could not be opened. Close this panel and try again.";
      close.focus();
      return true;
    }
  }

  function Entry(props) {
    const react = codexLinuxLiveTaskListGetReact();
    const threadId = props.threadId || null;
    react.useEffect(() => () => {
      if (globalThis[PANEL_KEY]?.threadId === threadId) closePanel();
    }, [threadId]);
    const button = props.jsx("button", { type: "button", disabled: !threadId,
      title: threadId ? "Open tasks for this chat" : "Tasks are available after the chat starts",
      "aria-label": "Open Desktop task list", "aria-haspopup": "dialog", "aria-expanded": "false",
      onMouseDown: () => { if (isEditable(document.activeElement)) returnEditor = document.activeElement; },
      onClick: event => {
        const current = globalThis[PANEL_KEY];
        if (current?.threadId === threadId && current.dialog.isConnected) closePanel();
        else openPanel(threadId, event.currentTarget);
      },
      style: { marginLeft: "4px", padding: "5px 11px", borderRadius: "7px", cursor: "pointer" },
      children: "Tasks" });
    return props.jsx(props.HeaderAction, { actionId: "codex-linux-task-list", align: "end", order: 102, children: button });
  }
  function closeDraftPanel() {
    if (globalThis[PANEL_KEY]?.threadId === null) closePanel();
    draftReminders?.clear();
  }
  function captureDraft() {
    const save = draftReminders.capture();
    const draft = dockedDraft;
    if (!save && !draft) return null;
    let handedOff = false;
    return async (threadId, mutate) => {
      if (save) await save(threadId, mutate);
      if (draft && !handedOff) {
        handedOff = true;
        void reopenDraftTasks(draft.id, threadId).catch(() => {});
      }
    };
  }
  return Object.freeze({
    Entry, openPanel, closePanel, closeDraftPanel, capture: draftReminders && captureDraft,
    mountWorkbench: draftReminders && ((mount, draftId) => {
      mount.setAttribute("data-codex-task-list-workbench", "");
      const binding = { id: draftId };
      const release = mountDraftReminders(mount, "workbench");
      dockedDraft = binding;
      return () => {
        if (dockedDraft === binding) dockedDraft = null;
        release();
      };
    }),
  });
}
module.exports = { taskListToolbarFactory };
