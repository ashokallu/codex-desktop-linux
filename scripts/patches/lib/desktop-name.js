"use strict";

const APP_ID_PATTERN = /^[A-Za-z0-9._-]+$/u;

function resolveDesktopName(env = process.env) {
  const appId = env.CODEX_APP_ID || "rosterloom";
  if (!APP_ID_PATTERN.test(appId)) {
    throw new Error("CODEX_APP_ID must contain only letters, numbers, dots, underscores, and hyphens");
  }
  return `${appId}.desktop`;
}

module.exports = { resolveDesktopName };
