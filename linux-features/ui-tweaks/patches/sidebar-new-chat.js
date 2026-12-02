"use strict";

const { recordStrategy } = require("../../../scripts/patches/strategy-telemetry.js");

const PATCH_ID = "sidebar-new-chat";
const ASSET_NEEDLES = [
  'animatedIcon:"sidebar-new-chat"',
  "sidebarElectron.workNewChatNavLink",
];

// The top-level button wraps the generic new-chat helper. The keyboard command
// has a separate callback, and project rows already supply their own target.
const CLICK_ROUTE = /(=>\{"chat"!==[\w$]+\|\|\(0,[\w$]+\.[\w$]+\)\([\w$]+\)\?[\w$]+\(\{selectChat:!0)(,target:\{kind:"projectless",assignment:null\})?(\}\):\(0,[\w$]+\.[\w$]+\)\([\w$]+,[\w$]+\)\})/g;
// Dropping content on the same button previews and forwards a resolved target.
const DROP_ROUTE = /(\.get,\{canStartProjectlessChat:[\w$]+\([\w$]+\.[\w$]+\),currentThreadKey:[\w$]+\([\w$]+\.[\w$]+\),localProjectActionsEnabled:[\w$]+\([\w$]+\.[\w$]+\))(,projectless:!0)?(\}\):null;switch\([\w$]+\?\.kind\)\{case"group":)/g;

function applySidebarNewChatPatch(source) {
  const clickRoutes = [...source.matchAll(CLICK_ROUTE)];
  const dropRoutes = [...source.matchAll(DROP_ROUTE)];
  if (clickRoutes.length !== 1 || dropRoutes.length !== 1) {
    console.warn("WARN: Could not uniquely locate both sidebar New chat routes - skipping ui-tweaks patch");
    recordStrategy(PATCH_ID, "none");
    return source;
  }

  const [click] = clickRoutes;
  const [drop] = dropRoutes;
  if (click[2] && drop[2]) {
    recordStrategy(PATCH_ID, "already-applied");
    return source;
  }

  recordStrategy(PATCH_ID, "upstream");
  return source
    .replace(CLICK_ROUTE, '$1,target:{kind:"projectless",assignment:null}$3')
    .replace(DROP_ROUTE, "$1,projectless:!0$3");
}

const descriptors = [
  {
    id: PATCH_ID,
    phase: "webview-asset",
    order: 20_800,
    ciPolicy: "optional",
    assetNeedles: ASSET_NEEDLES,
    missingDescription: "top-level sidebar New chat bundle",
    skipDescription: "ui-tweaks projectless sidebar New chat patch",
    assetMatch: (source) => ASSET_NEEDLES.every((needle) => source.includes(needle)),
    apply: applySidebarNewChatPatch,
  },
];

module.exports = { descriptors };
