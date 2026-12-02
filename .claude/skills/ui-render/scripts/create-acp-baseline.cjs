#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "../../../..");
const generatorPath = "scripts/ui/preview.cjs";
const { createPreviewHtml } = require(path.join(root, generatorPath));

// Each prepare function is serialized into the preview page, so it carries
// its own helpers. Fixture updates and disclosure clicks rerender
// asynchronously: wait until the canvas stops changing before acting again or
// letting the capture start, and fail rather than capture an unsettled state.
function prepareControls() {
  const settle = async (root, label) => {
    let last = "", stable = 0;
    for (let i = 0; i < 100; i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      const now = `${root.querySelectorAll("*").length}:${root.textContent.length}`;
      stable = now === last ? stable + 1 : 0;
      last = now;
      if (stable >= 4) return;
    }
    throw new Error(`${label} did not settle`);
  };
  window.setPreviewState = async () => {
    await window.setCouncilFixture("ready");
    const root = document.querySelector("#council");
    await settle(root, "ACP Agents");
    const panel = [...root.querySelectorAll("summary")]
      .find(summary => /^ACP Agents\b/.test(summary.textContent.trim()));
    if (!panel) throw new Error("ACP Agents disclosure is missing");
    if (!panel.parentElement.open) panel.click();
    const loadCouncil = [...panel.parentElement.querySelectorAll("button")]
      .find(button => button.textContent.trim() === "Load project council");
    if (loadCouncil && !loadCouncil.disabled) loadCouncil.click();
    await settle(root, "ACP Agents council");
  };
}

function prepareSessions() {
  const setFixtureState = window.setPreviewState;
  const settle = async (root, label) => {
    let last = "", stable = 0;
    for (let i = 0; i < 100; i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      const now = `${root.querySelectorAll("*").length}:${root.textContent.length}`;
      stable = now === last ? stable + 1 : 0;
      last = now;
      if (stable >= 4) return;
    }
    throw new Error(`${label} did not settle`);
  };
  const ensureOpen = disclosure => {
    if (!disclosure.open) disclosure.querySelector(":scope > summary").click();
  };
  window.setPreviewState = async () => {
    await setFixtureState("activity");
    const root = document.querySelector("#activity");
    await settle(root, "ACP activity fixture");
    const findSummary = (parent, label) =>
      [...parent.querySelectorAll("summary")].find(summary =>
        summary.textContent.trim().startsWith(label));
    const activity = findSummary(root, "ACP activity")?.parentElement;
    if (!activity) throw new Error("ACP activity disclosure is missing");
    ensureOpen(activity);
    const filters = findSummary(activity, "Session filters")?.parentElement;
    if (filters?.open) filters.querySelector(":scope > summary").click();
    const sessions = activity.querySelector("details[data-acp-sessions-section]");
    if (!sessions) throw new Error("Retained Sessions disclosure is missing");
    ensureOpen(sessions);
    await settle(root, "Sessions");
    // Retained session cards carry data-acp-session-card. Picker agent cards
    // and role chips in ACP Agents are a different surface.
    const first = sessions.querySelector("details[data-acp-session-card]");
    if (!first) throw new Error("Retained session card is missing");
    const key = first.getAttribute("data-acp-session-card");
    const card = () => [...sessions.querySelectorAll("details[data-acp-session-card]")]
      .find(candidate => candidate.getAttribute("data-acp-session-card") === key);
    // Click the real summary: a property write can be reset by the next render.
    ensureOpen(first);
    await settle(root, "session card");
    if (!card()?.open) throw new Error("Retained session card did not stay open");
    // Session details shows IDs; keep it closed in shared captures.
    const details = card().querySelector("details[data-acp-session-details]");
    if (details?.open) details.querySelector(":scope > summary").click();
    const messages = card().querySelector("details[data-acp-conversation]");
    if (!messages) throw new Error("Retained session message disclosure is missing");
    ensureOpen(messages);
    await settle(root, "Read messages");
    if (!card()?.querySelector("details[data-acp-conversation]")?.open) {
      throw new Error("Read messages did not stay open");
    }
  };
}

function ensureCanonicalDirectory(directory) {
  if (!fs.existsSync(directory)) fs.mkdirSync(directory);
  if (fs.realpathSync(directory) !== directory || !fs.statSync(directory).isDirectory()) {
    throw new Error(`Preview parent must be a canonical directory: ${directory}`);
  }
}

function writeSurface(directory, { name, surface, fixture, canvas, prepare }) {
  const target = path.join(directory, name);
  fs.mkdirSync(target);
  const html = path.join(target, "baseline.html");
  const manifest = path.join(target, "manifest.json");
  fs.writeFileSync(html, `${createPreviewHtml(surface)}\n<script>(${prepare})();</script>\n`,
    { flag: "wx", mode: 0o600 });

  const relative = file => path.relative(root, file);
  fs.writeFileSync(manifest, JSON.stringify({
    schemaVersion: 1,
    synthetic: true,
    html: relative(html),
    output: relative(path.join(target, "captures")),
    canvas,
    sourceFiles: [
      generatorPath,
      "linux-features/acp-task-ui/patch.js",
      `linux-features/acp-task-ui/${fixture}`,
      relative(__filename),
    ],
    cases: [{
      id: `existing-${name}`, width: 1440, height: 1100, theme: "dark", state: "existing",
    }],
  }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  return relative(manifest);
}

try {
  const [slug, ...extra] = process.argv.slice(2);
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(slug ?? "") || extra.length) {
    throw new Error("Usage: node create-acp-baseline.cjs <unique-task-slug>");
  }
  const output = path.join(root, "output");
  const previews = path.join(output, "playwright");
  ensureCanonicalDirectory(output);
  ensureCanonicalDirectory(previews);
  const directory = path.join(previews, slug);
  fs.mkdirSync(directory);
  const surfaces = [
    { name: "controls", surface: "council", fixture: "council-preview.cjs",
      canvas: "#council", prepare: prepareControls },
    { name: "sessions", surface: "acp", fixture: "preview.cjs",
      canvas: "#activity", prepare: prepareSessions },
  ];
  for (const surface of surfaces) process.stdout.write(`${writeSurface(directory, surface)}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
