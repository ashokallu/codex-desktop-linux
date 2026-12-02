"use strict";

// The markers and small helpers every ACP patch slice shares. A marker is
// the string the build looks for in an upstream bundle, so the markers live
// in one place instead of being repeated per slice.

var PATCH_MARKER = "codexLinuxAcpTaskUiV1";
var SHARE_ANCHOR = "actionId:`codex-conversation-share`";
var RSPACK_SHARE_ANCHOR = 'actionId:"codex-conversation-share"';
var HOME_PATCH_MARKER = "codexLinuxAcpHomeTaskUiV1";
var HOME_HEADER_ANCHOR = "actionId:`chatgpt-temporary-chat`";
var ACP_ACTION_ID = "codex-acp-child-task";
var MAX_PROPS_SCAN = 8000;
var COMPOSER_PATCH_MARKER = "codexLinuxAcpTurnPickerV1";
var COMPOSER_ROOT_ANCHOR = '"data-codex-composer-root":``';
// Official 26.915 added a Home-only composer wrapper whose placement is the
// literal `home`, so the bare attribute is no longer unique. The shared
// composer is the one whose placement comes from the rendered kind; the Home
// wrapper is matched by its literal instead.
var SHARED_COMPOSER_ROOT_PATTERN = /"data-codex-composer-root":``,"data-composer-placement":(?!`)/g;
var HOME_COMPOSER_ROOT_ANCHOR = '"data-codex-composer-root":``,"data-composer-placement":`home`';

function sharedComposerRootMatches(source) {
  SHARED_COMPOSER_ROOT_PATTERN.lastIndex = 0;
  return [...source.matchAll(SHARED_COMPOSER_ROOT_PATTERN)];
}
var INLINE_PATCH_MARKER = "codexLinuxAcpTaskInlineV1";
var LATEST_FOOTER_ANCHOR = /latestTurnFooter:([A-Za-z_$][\w$]*),latestTurnFooterKey:([A-Za-z_$][\w$]*)/g;
function countOccurrences(source, needle) {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = 0;
  while ((index = source.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

// Markdown renderer factory. Serialized via toString() alongside the panel
// and inline factories, so it must stay fully self-contained with line
// comments only. It builds DOM exclusively with createElement and text
// nodes: raw HTML in a message is rendered as literal text, never parsed,
// and links are limited to http, https, and mailto targets. Anything it
// cannot handle falls back to the exact original text.

module.exports = {
  PATCH_MARKER,
  SHARE_ANCHOR,
  RSPACK_SHARE_ANCHOR,
  HOME_PATCH_MARKER,
  HOME_HEADER_ANCHOR,
  ACP_ACTION_ID,
  MAX_PROPS_SCAN,
  COMPOSER_PATCH_MARKER,
  COMPOSER_ROOT_ANCHOR,
  SHARED_COMPOSER_ROOT_PATTERN,
  HOME_COMPOSER_ROOT_ANCHOR,
  INLINE_PATCH_MARKER,
  LATEST_FOOTER_ANCHOR,
  sharedComposerRootMatches,
  countOccurrences,
};
