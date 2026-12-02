"use strict";

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");

// Community-owned chat status bar for intentional assistant commentary.
//
// Upstream classifies commentary from the app-server turn item, not from the
// rendered text: a local-thread `agentMessage` carries `phase: "commentary"`
// for progress commentary and `phase: "final_answer"` for the answer. The
// signed webview classifier maps that phase to the conversation row role
// (`"commentary" === phase ? "commentary" : "final"`). This feature reuses the
// same classification: it reads the `entries` prop the conversation thread
// already passes to its virtualized turn list and only accepts items the app
// itself labels commentary. It never re-derives the role from text and never
// inspects upstream DOM.
//
// The bar mounts at the existing Community seam for in-chat surfaces: a sibling
// of the virtualized turn list inside the history wrapper, the same slot the
// ACP activity row uses. The upstream transcript keeps rendering unchanged, so
// user, quoted, and tool content is never styled and the upstream plain-text
// rendering remains the fallback when the bar has no qualifying commentary.

const DESCRIPTOR_ID = "vibe-check-status-bar";
const RUNTIME_MARKER = "codexLinuxVibeStatusBarV1";
const GLOBAL_NAME = "__codexLinuxVibeStatusBar";
const STATUS_PREFIX = "Quick vibe check:";
const ENTRY_NEEDLE = `globalThis.${GLOBAL_NAME}.Entry,{entries:`;
const RECOVERY = "Disable vibe-check-status-bar and rebuild, or update its patch for the current official package.";

const IDENT = String.raw`[A-Za-z_$][\w$]*`;
const MEMBER = String.raw`${IDENT}(?:\.${IDENT})*`;

// Current signed rspack shapes for the conversation history wrapper. The native
// history timeline and the virtualized list are alternative branches inside one
// wrapper; both read the same `entries` list, so one sibling after the wrapper
// survives either branch. Keep this matcher in step with the sibling contract
// in linux-features/acp-task-ui/patches/inline-activity.js; both features mount
// their own surface at this seam.
const VIRTUALIZED_TURN_LIST = new RegExp(
  "\\(0,(?<jsx>" + IDENT + ")\\.jsx\\)\\((?<wrapper>" + MEMBER + "),\\{entries:" + IDENT +
  ",listRef:" + IDENT + ",scrollController:" + IDENT + ",usesNativeHistoryTimeline:[^,]{1,100},children:" + IDENT +
  "\\?\\(0,\\k<jsx>\\.jsx\\)\\(" + MEMBER + ",\\{conversationId:(?<conversation>" + IDENT +
  "),entries:(?<entries>" + IDENT + "),[^}]{1,1200}\\}\\):\\(0,\\k<jsx>\\.jsx\\)\\(" + MEMBER +
  ",\\{collapseEmptyRows:" + IDENT + ",entries:\\k<entries>,[^}]{1,1200}RowComponent:" + IDENT +
  "\\}\\)\\},\\k<conversation>\\)\\]\\}\\)(?=,)", "g");
const NATIVE_TURN_LIST = new RegExp(
  "\\(0,(?<jsx>" + IDENT + ")\\.jsx\\)\\(" + MEMBER +
  ",\\{status:" + IDENT + ",waiting:[^,]{1,200},children:" +
  "\\(0,\\k<jsx>\\.jsx\\)\\(" + MEMBER + ",\\{ref:" + IDENT + ",entries:" + IDENT +
  ",listRef:" + IDENT + ",scrollController:" + IDENT + ",usesNativeHistoryTimeline:" + IDENT +
  ",children:" + IDENT + "\\?\\(0,\\k<jsx>\\.jsx\\)\\(" + MEMBER +
  ",\\{conversationId:(?<conversation>" + IDENT + "),entries:(?<entries>" + IDENT +
  "),initialScrollOffset:" + IDENT + ",[^{}]{1,1200}\\}\\):\\(0,\\k<jsx>\\.jsx\\)\\(" + MEMBER +
  ',\\{mode:"virtualized",rows:\\k<entries>,[^{}]{1,1200}\\}\\)\\},\\k<conversation>\\)\\}\\)(?=,|\\]\\}\\))', "g");

function conversationStatusSeams(source) {
  return [...source.matchAll(VIRTUALIZED_TURN_LIST), ...source.matchAll(NATIVE_TURN_LIST)];
}

function countOccurrences(source, needle) {
  return source.split(needle).length - 1;
}

// The renderer runtime is injected verbatim into the thread bundle ahead of the
// existing module body, so every helper stays self-contained: no imports, no
// network, no storage. It renders one Community-owned DOM bar per mount and
// updates it in place, so a streamed commentary update never duplicates a bar.
function vibeCheckStatusFactory() {
  "use strict";

  var PREFIX = "Quick vibe check:";
  var MOUNT_ATTR = "data-codex-vibe-status-mount";
  var BAR_ATTR = "data-codex-vibe-status-bar";
  var STYLE_ID = "codex-linux-vibe-status-bar-style";
  var LABEL_CLASS = "codex-vibe-status-label";
  var TEXT_CLASS = "codex-vibe-status-text";
  var DOT_CLASS = "codex-vibe-status-dot";
  var mounts = new WeakMap();

  var CSS =
    "[" + MOUNT_ATTR + "]{display:block;max-width:100%;}" +
    "[" + BAR_ATTR + "]{" +
    "display:flex;flex-wrap:wrap;align-items:baseline;column-gap:8px;row-gap:2px;" +
    "box-sizing:border-box;max-width:100%;margin:6px 0 2px;padding:6px 12px;" +
    "border:1px solid color-mix(in srgb,currentColor 16%,transparent);border-radius:12px;" +
    "background:color-mix(in srgb,currentColor 5%,transparent);color:inherit;" +
    "font:500 12px/1.45 ui-sans-serif,-apple-system,BlinkMacSystemFont,\"Segoe UI\",sans-serif;" +
    "letter-spacing:0;overflow:hidden;}" +
    "[" + BAR_ATTR + "][hidden]{display:none!important;}" +
    "[" + BAR_ATTR + "] ." + DOT_CLASS + "{flex:none;width:6px;height:6px;border-radius:50%;" +
    "margin-top:.45em;background:currentColor;opacity:.55;}" +
    "[" + BAR_ATTR + "][data-state=streaming] ." + DOT_CLASS + "{opacity:1;" +
    "animation:codex-vibe-status-pulse 1.5s ease-in-out infinite;}" +
    "[" + BAR_ATTR + "] ." + LABEL_CLASS + "{flex:none;font:600 10px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;" +
    "text-transform:uppercase;letter-spacing:.04em;opacity:.72;white-space:nowrap;}" +
    "[" + BAR_ATTR + "] ." + TEXT_CLASS + "{flex:1 1 160px;min-width:0;display:-webkit-box;" +
    "-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;overflow-wrap:anywhere;}" +
    "@keyframes codex-vibe-status-pulse{0%,100%{opacity:.35}50%{opacity:1}}" +
    "@media (max-width:520px){[" + BAR_ATTR + "]{padding:6px 10px;font-size:11px;border-radius:10px;}" +
    "[" + BAR_ATTR + "] ." + LABEL_CLASS + "{width:100%}" +
    "[" + BAR_ATTR + "] ." + TEXT_CLASS + "{-webkit-line-clamp:3}}" +
    "@media (prefers-reduced-motion:reduce){[" + BAR_ATTR + "][data-state=streaming] ." + DOT_CLASS +
    "{animation:none;opacity:1}}" +
    "@media (forced-colors:active){[" + BAR_ATTR + "]{border:1px solid CanvasText;background:Canvas}}";

  function collapse(value) {
    return String(value).replace(/\s+/g, " ").trim();
  }

  // The app already classified the item. The marker identifies the intentional
  // update and must start the message's own text, so a quoted or fenced marker
  // (a `>` or backtick is the first character) can never match.
  function intentionalStatus(item) {
    if (item == null || typeof item !== "object") return null;
    if (item.type !== "agentMessage" || item.phase !== "commentary") return null;
    if (typeof item.text !== "string") return null;
    var text = item.text.replace(/^\s+/, "");
    if (text.indexOf(PREFIX) !== 0) return null;
    var body = collapse(text.slice(PREFIX.length));
    if (body.length === 0) return null;
    return { label: collapse(PREFIX), body: body, text: collapse(text), streaming: false };
  }

  // Only the newest conversation turn drives the bar. A status from an older
  // turn is stale, and a newer turn without one hides the bar.
  function statusFromEntries(entries) {
    if (!Array.isArray(entries)) return null;
    for (var entryIndex = entries.length - 1; entryIndex >= 0; entryIndex--) {
      var entry = entries[entryIndex];
      var turn = entry != null && typeof entry === "object" ? entry.turn : null;
      if (turn == null || typeof turn !== "object") continue;
      var items = Array.isArray(turn.items) ? turn.items : null;
      if (items == null) return null;
      for (var itemIndex = items.length - 1; itemIndex >= 0; itemIndex--) {
        var status = intentionalStatus(items[itemIndex]);
        if (status == null) continue;
        status.streaming = turn.status === "inProgress";
        return status;
      }
      return null;
    }
    return null;
  }

  function ensureStyle(doc) {
    if (doc.getElementById(STYLE_ID) != null) return;
    var style = doc.createElement("style");
    style.id = STYLE_ID;
    style.textContent = CSS;
    (doc.head || doc.documentElement).appendChild(style);
  }

  function createBar(doc) {
    var bar = doc.createElement("div");
    bar.setAttribute(BAR_ATTR, "");
    bar.setAttribute("data-state", "settled");
    bar.setAttribute("role", "status");
    bar.setAttribute("aria-live", "off");
    bar.hidden = true;
    var dot = doc.createElement("span");
    dot.setAttribute("aria-hidden", "true");
    dot.className = DOT_CLASS;
    var label = doc.createElement("span");
    label.className = LABEL_CLASS;
    label.textContent = PREFIX;
    var text = doc.createElement("span");
    text.className = TEXT_CLASS;
    bar.appendChild(dot);
    bar.appendChild(label);
    bar.appendChild(text);
    return { bar: bar, label: label, text: text };
  }

  function update(root, entries) {
    if (root == null || typeof root !== "object") return;
    var status;
    try { status = statusFromEntries(entries); } catch (error) { status = null; }
    var state = mounts.get(root);
    if (status == null) {
      if (state != null) state.bar.hidden = true;
      return;
    }
    var doc = root.ownerDocument;
    if (doc == null || typeof doc.createElement !== "function") return;
    ensureStyle(doc);
    if (state == null) {
      state = createBar(doc);
      mounts.set(root, state);
      root.appendChild(state.bar);
    }
    if (state.bar.hidden) state.bar.hidden = false;
    var nextState = status.streaming ? "streaming" : "settled";
    if (state.bar.getAttribute("data-state") !== nextState) state.bar.setAttribute("data-state", nextState);
    state.bar.setAttribute("aria-live", status.streaming ? "off" : "polite");
    if (state.label.textContent !== status.label) state.label.textContent = status.label;
    if (state.text.textContent !== status.body) state.text.textContent = status.body;
    if (state.bar.title !== status.text) state.bar.title = status.text;
  }

  function Entry(props) {
    if (props == null || typeof props.jsx !== "function") return null;
    var entries = props.entries;
    return props.jsx("div", {
      "data-codex-vibe-status-mount": "",
      ref: function (root) {
        if (root != null) update(root, entries);
      },
      children: null,
    });
  }

  return { Entry: Entry, intentionalStatus: intentionalStatus, statusFromEntries: statusFromEntries };
}

function runtimeSource() {
  return "\n;/*" + RUNTIME_MARKER + "*/;if(!globalThis." + GLOBAL_NAME + ")globalThis." + GLOBAL_NAME +
    "=(" + vibeCheckStatusFactory.toString() + ")();";
}

function applyVibeCheckStatusBarPatch(source) {
  if (typeof source !== "string" || source === "") return source;
  const marked = source.includes(RUNTIME_MARKER);
  const mounted = source.includes(ENTRY_NEEDLE);
  if (marked && mounted) {
    recordStrategy(DESCRIPTOR_ID, "already-applied");
    return source;
  }
  if (marked || mounted) {
    console.warn(`WARN: vibe-check-status-bar: found half of the status-bar runtime and entry; leaving the bundle unchanged. ${RECOVERY}`);
    recordStrategy(DESCRIPTOR_ID, "none");
    return source;
  }
  const seams = conversationStatusSeams(source);
  if (seams.length !== 1) {
    console.warn(`WARN: vibe-check-status-bar: expected one conversation history wrapper, found ${seams.length}. ${RECOVERY}`);
    recordStrategy(DESCRIPTOR_ID, "none");
    return source;
  }
  const seam = seams[0];
  const { jsx, entries } = seam.groups;
  const entry = "(0," + jsx + ".jsx)(globalThis." + GLOBAL_NAME + ".Entry,{entries:" + entries +
    ",jsx:" + jsx + ".jsx})";
  const insertAt = seam.index + seam[0].length;
  const runtime = runtimeSource();
  const patched = runtime + "\n" + source.slice(0, insertAt) + "," + entry + source.slice(insertAt);
  // Prove the splice: one runtime, one entry, and everything else byte-identical
  // to the current upstream bundle. ACP's activity row shares this seam and may
  // already have inserted its own sibling; removing only our insertion must
  // restore that exact source.
  const body = patched.slice(runtime.length + 1);
  const roundTrip = body.slice(0, insertAt) + body.slice(insertAt + entry.length + 1);
  if (countOccurrences(patched, RUNTIME_MARKER) !== 1 ||
      countOccurrences(patched, ENTRY_NEEDLE) !== 1 ||
      !patched.startsWith(runtime + "\n") || roundTrip !== source) {
    console.warn(`WARN: vibe-check-status-bar: spliced status-bar entry could not be verified; leaving the bundle unchanged. ${RECOVERY}`);
    recordStrategy(DESCRIPTOR_ID, "none");
    return source;
  }
  recordStrategy(DESCRIPTOR_ID, "upstream");
  return patched;
}

const descriptors = [{
  id: DESCRIPTOR_ID,
  phase: "webview-asset",
  order: 20_790,
  ciPolicy: "optional",
  pattern: /^(?:local-conversation-thread-[^.]+|\d+\.[^.]+)\.js$/,
  assetNeedles: ["usesNativeHistoryTimeline:", "scrollController:"],
  missingDescription: "current local-conversation thread bundle",
  skipDescription: "chat status bar for intentional assistant commentary",
  apply: applyVibeCheckStatusBarPatch,
}];

module.exports = {
  DESCRIPTOR_ID,
  ENTRY_NEEDLE,
  GLOBAL_NAME,
  RUNTIME_MARKER,
  STATUS_PREFIX,
  applyVibeCheckStatusBarPatch,
  conversationStatusSeams,
  descriptors,
  runtimeSource,
  vibeCheckStatusFactory,
};