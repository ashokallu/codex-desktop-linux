"use strict";

const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");

const THORIUM_INSTALLATION = JSON.stringify({
  commands: ["thorium-browser-avx2", "thorium-browser", "thorium"],
  userDataDirName: "thorium",
});

function applyThoriumChromeExtensionStatusPatch(source) {
  const candidates = [...source.matchAll(/\bchrome:\{backendCompatibilityKey:"chrome",/g)];
  if (candidates.length === 0) return source;
  if (candidates.length !== 1) {
    throw new Error("Thorium Chrome extension status patch expected one Chrome registry entry");
  }

  const chromeOpen = candidates[0].index + "chrome:".length;
  const chromeEnd = findMatchingBrace(source, chromeOpen);
  const chrome = source.slice(chromeOpen + 1, chromeEnd);
  const linux = [...chrome.matchAll(/\bextensionChannels:[A-Za-z_$][\w$.]*,linux:\{/g)];
  if (chromeEnd < 0 || linux.length !== 1) {
    throw new Error("Thorium Chrome extension status patch expected one Chrome Linux registry");
  }

  const linuxOpen = chromeOpen + linux[0].index + linux[0][0].length;
  const linuxEnd = findMatchingBrace(source, linuxOpen);
  const registry = source.slice(linuxOpen + 1, linuxEnd);
  const installations = /^installations:\[([\s\S]*?)\],nativeMessagingManifestDirectories:/.exec(registry);
  if (linuxEnd < 0 || installations == null) {
    throw new Error("Thorium Chrome extension status patch could not find Chrome Linux installations");
  }

  const entries = installations[1];
  const chromium = [...entries.matchAll(
    /\{commands:\[(?:"chromium","chromium-browser"|"chromium-browser","chromium")\],userDataDirName:"chromium"\}/g,
  )];
  if (chromium.length !== 1) {
    throw new Error("Thorium Chrome extension status patch expected one Chromium installation");
  }

  const thorium = [...entries.matchAll(/(["'`])(?:thorium|thorium-browser|thorium-browser-avx2)\1/g)];
  if (thorium.length > 0) {
    if (thorium.length === 4 && entries.includes(THORIUM_INSTALLATION)) return source;
    throw new Error("Thorium Chrome extension status patch found an unexpected Thorium installation");
  }

  const insertAt = linuxOpen + 1 + "installations:[".length + entries.length;
  // Keep all existing Chrome choices ahead of the Thorium fallback.
  return `${source.slice(0, insertAt)},${THORIUM_INSTALLATION}${source.slice(insertAt)}`;
}

module.exports = {
  descriptors: [
    {
      id: "chrome-extension-status",
      phase: "main-bundle",
      order: 20500,
      ciPolicy: "optional",
      apply: applyThoriumChromeExtensionStatusPatch,
    },
  ],
  applyThoriumChromeExtensionStatusPatch,
};
