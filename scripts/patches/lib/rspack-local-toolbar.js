"use strict";

const { rspackModules } = require("./rspack-modules.js");

const LOCAL_SUMMARY_ACTION = 'actionId:"local-thread-summary-panel-toggle"';
const LOCAL_TOOLBAR = new RegExp([
  'null==(?<thread>[\\w$]+)\\|\\|(?<preview>[\\w$]+)\\|\\|(?<fullBleed>[\\w$]+)\\?null:',
  '\\(0,(?<jsx>[\\w$]+)\\.jsxs\\)\\(\\k<jsx>\\.Fragment,\\{children:\\[',
  '[\\w$]+\\?\\(0,\\k<jsx>\\.jsxs\\)\\(\\k<jsx>\\.Fragment,\\{children:\\[',
  '\\(0,\\k<jsx>\\.jsx\\)\\((?<header>[\\w$]+\\.[\\w$]+)\\.HeaderAction,\\{',
  'actionId:"orbit-voice-call",align:"end",order:330,unifiedSlotPosition:"thread",',
  'children:\\(0,\\k<jsx>\\.jsx\\)\\([\\w$]+\\.[\\w$]+,\\{conversationId:\\k<thread>\\}\\)\\}\\),',
  '\\(0,\\k<jsx>\\.jsx\\)\\([\\w$]+,\\{\\}\\)\\]\\}\\):null,',
  '[\\w$]+&&\\(0,\\k<jsx>\\.jsx\\)\\([\\w$]+,\\{conversationId:\\k<thread>,isChatPaneHidden:[\\w$]+,',
  'onOpenBackgroundAgent:[\\w$]+,onOpenPullRequestSidePanel:[\\w$]+,',
  'onOpenSubagentsPanel:[\\w$]+\\}\\)\\]\\}\\)',
].join(""), "g");

function findRspackLocalToolbar(source) {
  if (source.split(LOCAL_SUMMARY_ACTION).length !== 2 || !source.includes("MainContentLayout")) return null;
  let owner = { start: 0, body: source };
  if (source.includes("__webpack_modules__={")) {
    const owners = rspackModules(source).filter(module => module.body.includes(LOCAL_SUMMARY_ACTION));
    if (owners.length !== 1) return null;
    [owner] = owners;
  }

  const matches = [...owner.body.matchAll(LOCAL_TOOLBAR)];
  if (matches.length !== 1) return null;
  const match = matches[0];
  const { thread, preview, fullBleed, jsx, header } = match.groups;
  if (!owner.body.includes("MainContentLayout") ||
      !owner.body.includes(`isReadOnly:${preview},renderComposer:`) ||
      !owner.body.includes(`${fullBleed}?"full-bleed":"thread-edge-scroll"`)) return null;

  return { thread, jsx, header, insertAt: owner.start + match.index + match[0].length - "]})".length };
}

module.exports = { findRspackLocalToolbar, LOCAL_SUMMARY_ACTION };
