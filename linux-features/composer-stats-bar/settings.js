"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { findWebviewAssetsContaining } = require("../../scripts/patches/lib/assets.js");
const { GENERAL_SETTINGS_NEEDLES, settingsContract } = require("../../scripts/patches/lib/general-settings.js");
const { patchBreaksJavaScriptSyntax } = require("../../scripts/patches/lib/javascript-syntax.js");
const { escapeRegExp } = require("../../scripts/patches/lib/minified-js.js");

const COMPONENT = "codexLinuxComposerStatsSettings";

function renderComposerStatsSettings(React, Section, Stack, Row, Toggle) {
  const h = React.createElement;
  const options = [
    ["codex-linux-show-composer-acp", "ACP Agents", "Show ACP status badges below the composer."],
    ["codex-linux-show-composer-metrics", "Performance metrics", "Show cache, tokens, execution, and pace below the composer."],
  ];
  const eventName = "codex-linux-composer-stats-change";
  function read() {
    return options.map(([key]) => {
      try { return window.localStorage.getItem(key) === "true"; }
      catch { return false; }
    });
  }
  const [checked, setChecked] = React.useState(read);
  React.useEffect(() => {
    const sync = () => setChecked(read());
    window.addEventListener(eventName, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(eventName, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  const rows = options.map(([key, label, description], index) => h(Row, {
    key,
    entry: { id: key, title: { localizedText: label } },
    description,
    control: h(Toggle, {
      ariaLabel: label,
      checked: checked[index],
      onChange(enabled) {
        try { window.localStorage.setItem(key, String(enabled)); }
        catch { setChecked(read()); return; }
        setChecked(read());
        window.dispatchEvent(new Event(eventName));
      },
    }),
  }));
  return h(Section, null, h(Section.Header, { title: "Composer stats" }),
    h(Section.Content, null, h(Stack, null, rows)));
}

function patchComposerStatsSettings(source) {
  const context = settingsContract(source);
  if (!context) throw Error("composer-stats-bar: native General settings contract missing");
  const { jsx, react, section, stack, row, moduleStartAt,
    componentInsertAt, renderInsertAt, pageEndAt } = context;
  const ref = "[\\w$]+(?:\\.[\\w$]+)*";
  const nativeToggle = new RegExp(
    `\\(0,${escapeRegExp(jsx)}\\.jsx\\)\\(${escapeRegExp(row)},\\{entry:${ref}\\.composerTips,control:\\(0,${escapeRegExp(jsx)}\\.jsx\\)\\((${ref}),\\{checked:`,
    "g");
  const matches = [...source.slice(moduleStartAt, componentInsertAt).matchAll(nativeToggle)];
  if (matches.length !== 1) throw Error("composer-stats-bar: native General switch contract missing or ambiguous");
  const toggle = matches[0][1];
  const render = `(0,${jsx}.jsx)(${COMPONENT},{}),`;
  const component = `;function ${COMPONENT}(){return (${renderComposerStatsSettings})(${react},${section},${stack},${row},${toggle})}`;
  if (source.includes(COMPONENT)) {
    if (source.split(component).length !== 2 || source.split(render).length !== 2 ||
        !source.slice(renderInsertAt, pageEndAt).includes(render) ||
        !source.slice(moduleStartAt, componentInsertAt).includes(component))
      throw Error("composer-stats-bar: incomplete General settings patch");
    return source;
  }
  const patched = source.slice(0, renderInsertAt) + render + source.slice(renderInsertAt, componentInsertAt)
    + component + source.slice(componentInsertAt);
  if (patchBreaksJavaScriptSyntax(source, patched))
    throw Error("composer-stats-bar: General settings patch breaks the settings chunk");
  return patched;
}

const settingsDescriptor = {
  id: "stats-bar-visibility-settings", phase: "extracted-app:post-webview", order: 20_989, ciPolicy: "optional",
  apply(extractedDir) {
    const candidates = findWebviewAssetsContaining(extractedDir, GENERAL_SETTINGS_NEEDLES);
    if (candidates.length !== 1) throw Error("composer-stats-bar: General settings asset missing or ambiguous");
    const file = path.join(extractedDir, "webview", "assets", candidates[0]);
    const source = fs.readFileSync(file, "utf8");
    const patched = patchComposerStatsSettings(source);
    if (patched !== source) fs.writeFileSync(file, patched);
    return { changed: patched !== source };
  },
};

module.exports = { renderComposerStatsSettings, patchComposerStatsSettings, settingsDescriptor };
