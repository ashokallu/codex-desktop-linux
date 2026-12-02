"use strict";

// The build-time slices that keep the recorded thread menu stable: the
// toolbar entry, the refresh callback, the kept items and the copy hover.

const { recordStrategy } = require("../../../scripts/patches/strategy-telemetry.js");

function menuPatchStrategy(source, next, marker) {
  if (next !== source) return "upstream";
  return typeof source === "string" && source.includes(marker) ? "already-applied" : "none";
}

function applyRecordedThreadMenuRefreshOptIn(source) {
  const menu = require("../chat-menu.js");
  const next = menu.applyThreadMenuRefreshOptIn(source);
  recordStrategy("acp-thread-menu-refresh-opt-in", menuPatchStrategy(source, next, menu.THREAD_REFRESH_MARKER));
  return next;
}

function applyRecordedMenuRefreshKeepsItemsPatch(source) {
  const menu = require("../chat-menu.js");
  const next = menu.applyMenuRefreshKeepsItemsPatch(source);
  recordStrategy("acp-thread-menu-refresh-keeps-items", menuPatchStrategy(source, next, menu.REFRESH_MARKER));
  return next;
}

function applyRecordedCopyHoverPatch(source) {
  const menu = require("../chat-menu.js");
  const next = menu.applyCopyHoverPatch(source);
  recordStrategy("acp-thread-menu-copy-hover", menuPatchStrategy(source, next, menu.COPY_HOVER_MARKER));
  return next;
}

module.exports = {
  menuPatchStrategy,
  applyRecordedThreadMenuRefreshOptIn,
  applyRecordedMenuRefreshKeepsItemsPatch,
  applyRecordedCopyHoverPatch,
};
