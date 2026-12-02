#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { loadLinuxFeaturePatchDescriptors } = require("../../scripts/lib/linux-features.js");
const { drainStrategies } = require("../../scripts/patches/strategy-telemetry.js");
const { findWebviewAssetsContaining, patchAssetFiles } = require("../../scripts/patches/lib/assets.js");
const { javascriptSourceParses } = require("../../scripts/patches/lib/javascript-syntax.js");
const {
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
} = require("./patch.js");

const FEATURE_ID = "vibe-check-status-bar";
const BAR_ATTR = "data-codex-vibe-status-bar";
const MOUNT_ATTR = "data-codex-vibe-status-mount";
const LABEL_CLASS = "codex-vibe-status-label";
const TEXT_CLASS = "codex-vibe-status-text";
const STYLE_ID = "codex-linux-vibe-status-bar-style";
const STATUS = "Quick vibe check: we’re in a good spot. Ledger’s heading pass is the only thing still cooking.";

// A parseable stand-in for the current signed conversation history wrapper.
// The wrapper is only ever inspected as text by the patch; this fixture keeps
// the key order and shape the content matcher requires.
function conversationChunk() {
  return 'function se(){var r={jsx:function(){}},V=4,W=0,X=1,Y=2,Z=3,t="c",E=[],q=null,L=null,C=null,H=!0,B=!1,z=0,s=0,w=0;' +
    "return(0,r.jsx)(V,{children:[(0,r.jsx)(W,{status:s,waiting:B&&E.length>0,children:(0,r.jsx)(X,{ref:q,entries:E,listRef:L," +
    'scrollController:C,usesNativeHistoryTimeline:H,children:B?(0,r.jsx)(Y,{conversationId:t,entries:E,initialScrollOffset:z,foo:1})' +
    ':(0,r.jsx)(Z,{mode:"virtualized",rows:E,bar:2})},t)})]})}';
}

function captureWarns(fn) {
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (message) => { warnings.push(message); };
  try {
    return { value: fn(), warnings };
  } finally {
    console.warn = originalWarn;
  }
}

function withFeatureConfig(enabled, fn) {
  const originalConfig = process.env.CODEX_LINUX_FEATURES_CONFIG;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-check-status-bar-"));
  process.env.CODEX_LINUX_FEATURES_CONFIG = path.join(tempDir, "features.json");
  try {
    fs.writeFileSync(process.env.CODEX_LINUX_FEATURES_CONFIG, JSON.stringify({ enabled }));
    return fn();
  } finally {
    if (originalConfig == null) delete process.env.CODEX_LINUX_FEATURES_CONFIG;
    else process.env.CODEX_LINUX_FEATURES_CONFIG = originalConfig;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function signedWebviewAsset() {
  const extracted = process.env.CODEX_SIGNED_EXTRACTED_APP;
  if (extracted == null) return null;
  const assets = findWebviewAssetsContaining(extracted, ["usesNativeHistoryTimeline:", "scrollController:"]);
  assert.equal(assets.length, 1, "the signed package must carry exactly one conversation thread bundle");
  return fs.readFileSync(path.join(extracted, "webview", "assets", assets[0]), "utf8");
}

// The smallest DOM surface the feature runtime uses. It intentionally supports
// only appendChild/setAttribute/textContent so the runtime cannot quietly rely
// on the full browser API.
class FakeElement {
  constructor(doc, tagName) {
    this.ownerDocument = doc;
    this.tagName = tagName.toUpperCase();
    this.attributes = new Map();
    this.children = [];
    this.className = "";
    this.id = "";
    this.textContent = "";
    this.hidden = false;
    this.title = "";
  }
  setAttribute(name, value) { this.attributes.set(String(name), String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  appendChild(child) { this.children.push(child); child.parentNode = this; return child; }
}

function fakeDocument() {
  const created = [];
  const doc = {
    head: null,
    documentElement: null,
    created,
    createElement(tagName) {
      const element = new FakeElement(doc, tagName);
      created.push(element);
      return element;
    },
    getElementById(id) { return created.find((element) => element.id === id) ?? null; },
  };
  doc.head = doc.createElement("head");
  doc.documentElement = doc.createElement("html");
  return doc;
}

function agentMessage(text, { phase = "commentary", type = "agentMessage" } = {}) {
  return { type, phase, text, id: "message-" + text.length };
}

function turn(status, items) {
  return { turn: { turnId: "turn-1", status, items } };
}

function entriesFor(items, status = "inProgress") {
  return [turn(status, items)];
}

function findBars(doc) {
  return doc.created.filter((element) => element.getAttribute(BAR_ATTR) !== null);
}

function findBar(doc) {
  const bars = findBars(doc);
  assert.equal(bars.length, 1, `expected exactly one status bar, found ${bars.length}`);
  return bars[0];
}

function childByClass(element, className) {
  const child = element.children.find((candidate) => candidate.className === className);
  assert.ok(child, `missing ${className} element`);
  return child;
}

function mountFactory(factory, doc) {
  const render = (entries) => {
    const jsx = (tagName, props) => {
      // React reuses the host element across renders and re-invokes a changed
      // callback ref with that same node; mirror both behaviours.
      if (render.root == null) {
        render.root = doc.createElement(tagName);
        for (const key of Object.keys(props ?? {})) {
          if (key === "ref" || key === "children") continue;
          render.root.setAttribute(key, String(props[key]));
        }
      }
      if (props && typeof props.ref === "function") props.ref(render.root);
      return render.root;
    };
    factory.Entry({ jsx, entries });
    return render.root;
  };
  return render;
}

test("feature is disabled until selected", () => {
  const featuresRoot = path.resolve(__dirname, "..");
  withFeatureConfig([], () => {
    assert.equal(
      loadLinuxFeaturePatchDescriptors({ featuresRoot }).some((descriptor) => descriptor.id === `feature:${FEATURE_ID}:${DESCRIPTOR_ID}`),
      false,
    );
  });
  withFeatureConfig([FEATURE_ID], () => {
    const loaded = loadLinuxFeaturePatchDescriptors({ featuresRoot });
    assert.equal(loaded.filter((descriptor) => descriptor.id === `feature:${FEATURE_ID}:${DESCRIPTOR_ID}`).length, 1);
  });
});

test("descriptor claims the current conversation thread bundle", () => {
  assert.equal(descriptors.length, 1);
  const [descriptor] = descriptors;
  assert.equal(descriptor.id, DESCRIPTOR_ID);
  assert.equal(descriptor.phase, "webview-asset");
  assert.equal(descriptor.ciPolicy, "optional");
  assert.equal(typeof descriptor.order, "number");
  assert.deepEqual(descriptor.assetNeedles, ["usesNativeHistoryTimeline:", "scrollController:"]);
  assert.equal(descriptor.apply, applyVibeCheckStatusBarPatch);
  assert.equal(descriptor.pattern.test("728869.3fb9466725.js"), true);
  assert.equal(descriptor.pattern.test("728869.3fb9466725.css"), false);
});

test("conversation seam is found in the current signed thread bundle", { skip: process.env.CODEX_SIGNED_EXTRACTED_APP == null }, () => {
  const source = signedWebviewAsset();
  assert.ok(source.includes("usesNativeHistoryTimeline:"));
  assert.equal(conversationStatusSeams(source).length, 1);
  drainStrategies();
  const patched = applyVibeCheckStatusBarPatch(source);
  assert.notEqual(patched, source);
  assert.ok(javascriptSourceParses(patched));
  assert.equal(patched.split(RUNTIME_MARKER).length - 1, 1);
  assert.equal(patched.split(ENTRY_NEEDLE).length - 1, 1);
  assert.deepEqual(drainStrategies(), [{ group: DESCRIPTOR_ID, strategy: "upstream" }]);
});

test("patch splices one status-bar entry and keeps the bundle parseable", () => {
  const source = conversationChunk();
  drainStrategies();
  const patched = applyVibeCheckStatusBarPatch(source);

  assert.notEqual(patched, source);
  assert.ok(patched.startsWith(runtimeSource() + "\n"));
  assert.equal(conversationStatusSeams(source).length, 1);
  assert.equal(patched.split(RUNTIME_MARKER).length - 1, 1);
  assert.equal(patched.split(ENTRY_NEEDLE).length - 1, 1);
  assert.match(patched, /globalThis\.__codexLinuxVibeStatusBar\.Entry,\{entries:E,jsx:r\.jsx\}/);
  assert.ok(javascriptSourceParses(patched));
  assert.deepEqual(drainStrategies(), [{ group: DESCRIPTOR_ID, strategy: "upstream" }]);
});

test("patch is idempotent and reports already-applied", () => {
  const patched = applyVibeCheckStatusBarPatch(conversationChunk());
  drainStrategies();
  assert.equal(applyVibeCheckStatusBarPatch(patched), patched);
  assert.deepEqual(drainStrategies(), [{ group: DESCRIPTOR_ID, strategy: "already-applied" }]);
});

test("patch tolerates the ACP activity sibling at the same seam", () => {
  const source = conversationChunk();
  const [seam] = conversationStatusSeams(source);
  const sibling = ",(0,r.jsx)(globalThis.__codexLinuxAcpTaskInline.Entry,{conversationId:t,entries:E,jsx:r.jsx})";
  const insertAt = seam.index + seam[0].length;
  const withSibling = source.slice(0, insertAt) + sibling + source.slice(insertAt);

  assert.equal(conversationStatusSeams(withSibling).length, 1);
  const patched = applyVibeCheckStatusBarPatch(withSibling);
  assert.notEqual(patched, withSibling);
  assert.equal(patched.split(RUNTIME_MARKER).length - 1, 1);
  assert.equal(patched.split(ENTRY_NEEDLE).length - 1, 1);
  assert.equal(patched.split("__codexLinuxAcpTaskInline.Entry").length - 1, 1);
  assert.ok(patched.indexOf(ENTRY_NEEDLE) < patched.indexOf("__codexLinuxAcpTaskInline.Entry"));
  assert.ok(javascriptSourceParses(patched));
});

test("patch leaves an unknown bundle unchanged and reports drift", () => {
  const source = "const unrelated=true;";
  const { value: patched, warnings } = captureWarns(() => applyVibeCheckStatusBarPatch(source));
  assert.equal(patched, source);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /expected one conversation history wrapper, found 0/);
});

test("patch refuses a half-applied runtime", () => {
  const { value: patched, warnings } = captureWarns(() => applyVibeCheckStatusBarPatch(runtimeSource()));
  assert.equal(patched, runtimeSource());
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /half of the status-bar runtime and entry/);
});

test("descriptor selects the content-addressed thread chunk", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-check-status-bar-assets-"));
  try {
    const assetsDir = path.join(tempDir, "webview", "assets");
    const assetName = "async/728869.3fb9466725.js";
    fs.mkdirSync(path.join(assetsDir, "async"), { recursive: true });
    fs.writeFileSync(path.join(assetsDir, assetName), conversationChunk());
    fs.writeFileSync(path.join(assetsDir, "async", "127249.5ba5cd61c0.js"), "const unrelated=true;");

    const [descriptor] = descriptors;
    const candidates = findWebviewAssetsContaining(tempDir, descriptor.assetNeedles);
    assert.deepEqual(candidates, [assetName]);
    const result = patchAssetFiles(tempDir, descriptor.pattern, descriptor.apply, "missing", candidates);
    assert.deepEqual(result, { matched: 1, changed: 1, changedAssets: [assetName] });
    const patched = fs.readFileSync(path.join(assetsDir, assetName), "utf8");
    assert.equal(patched.split(RUNTIME_MARKER).length - 1, 1);
    assert.equal(patched.split(ENTRY_NEEDLE).length - 1, 1);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("classification requires the upstream commentary phase", () => {
  const factory = vibeCheckStatusFactory();
  const status = factory.intentionalStatus(agentMessage(STATUS));
  assert.deepEqual(status, {
    label: STATUS_PREFIX,
    body: STATUS.slice(STATUS_PREFIX.length).trim(),
    streaming: false,
    text: STATUS,
  });
  assert.equal(factory.intentionalStatus(agentMessage(STATUS, { phase: "final_answer" })), null);
  assert.equal(factory.intentionalStatus(agentMessage(STATUS, { phase: null })), null);
  assert.equal(factory.intentionalStatus({ ...agentMessage(STATUS), phase: undefined }), null);
});

test("classification rejects user, final, tool, quoted, fenced and mid-prose markers", () => {
  const factory = vibeCheckStatusFactory();
  assert.equal(factory.intentionalStatus(agentMessage(STATUS, { type: "userMessage" })), null);
  assert.equal(factory.intentionalStatus(agentMessage(STATUS, { type: "mcpToolCall" })), null);
  assert.equal(factory.intentionalStatus(agentMessage(STATUS, { type: "commandExecution" })), null);
  assert.equal(factory.intentionalStatus(agentMessage("> " + STATUS)), null);
  assert.equal(factory.intentionalStatus(agentMessage("```text\n" + STATUS + "\n```")), null);
  assert.equal(factory.intentionalStatus(agentMessage("Sure. " + STATUS)), null);
  assert.equal(factory.intentionalStatus(agentMessage("**" + STATUS + "**")), null);
  assert.equal(factory.intentionalStatus(agentMessage("quick vibe check: lower case")), null);
  assert.equal(factory.intentionalStatus(agentMessage("Quick vibe check:")), null);
  assert.equal(factory.intentionalStatus(agentMessage("Quick vibe check:   ")), null);
  assert.equal(factory.intentionalStatus(agentMessage(42)), null);
  assert.equal(factory.intentionalStatus(null), null);
});

test("classification trims leading whitespace and collapses streamed text", () => {
  const factory = vibeCheckStatusFactory();
  const status = factory.intentionalStatus(agentMessage("\n\n  " + STATUS + "  \n"));
  assert.equal(status.text, STATUS);
  assert.equal(status.body, STATUS.slice(STATUS_PREFIX.length).trim());
});

test("only the newest turn and its newest intentional item drive the bar", () => {
  const factory = vibeCheckStatusFactory();
  assert.equal(factory.statusFromEntries(entriesFor([agentMessage(STATUS), agentMessage(STATUS + " newer")])).text,
    STATUS + " newer");
  assert.equal(factory.statusFromEntries([
    turn("completed", [agentMessage(STATUS)]),
    turn("inProgress", [agentMessage("Quick vibe check: current state.")]),
  ]).body, "current state.");
  assert.equal(factory.statusFromEntries([
    turn("completed", [agentMessage(STATUS)]),
    turn("inProgress", [agentMessage("The answer is ready.")]),
  ]), null);
  assert.equal(factory.statusFromEntries([
    turn("completed", [agentMessage(STATUS)]),
    { kind: "separator" },
  ]).body, STATUS.slice(STATUS_PREFIX.length).trim());
  assert.equal(factory.statusFromEntries([]), null);
  assert.equal(factory.statusFromEntries(null), null);
  assert.equal(factory.statusFromEntries([{ turn: { status: "inProgress" } }]), null);
});

test("bar mounts once and updates in place while commentary streams", () => {
  const factory = vibeCheckStatusFactory();
  const doc = fakeDocument();
  const render = mountFactory(factory, doc);

  const root = render(entriesFor([agentMessage("Quick vibe check: we’re in a good spot.")]));
  assert.equal(findBars(doc).length, 1);
  const bar = findBar(doc);
  assert.equal(bar.hidden, false);
  assert.equal(bar.getAttribute("data-state"), "streaming");
  assert.equal(childByClass(bar, LABEL_CLASS).textContent, STATUS_PREFIX);
  assert.equal(childByClass(bar, TEXT_CLASS).textContent, "we’re in a good spot.");
  assert.equal(bar.title, "Quick vibe check: we’re in a good spot.");

  render(entriesFor([agentMessage("Quick vibe check: we’re in a good spot. Recovery tests passed.")]));
  assert.equal(findBars(doc).length, 1, "a streamed update must not add a duplicate bar");
  assert.equal(findBar(doc), bar, "the streamed update must reuse the mounted bar");
  assert.equal(childByClass(bar, TEXT_CLASS).textContent, "we’re in a good spot. Recovery tests passed.");

  render(entriesFor([agentMessage("Quick vibe check: we’re in a good spot. Recovery tests passed.")], "completed"));
  assert.equal(findBar(doc), bar);
  assert.equal(bar.getAttribute("data-state"), "settled");
  assert.equal(bar.getAttribute("aria-live"), "polite");
  assert.equal(doc.created.filter((element) => element.id === STYLE_ID).length, 1);
  assert.equal(doc.created.filter((element) => element.getAttribute(MOUNT_ATTR) !== null).length, 1);
  assert.equal(root.children.length, 1, "the bar is appended once to the mount root");
});

test("bar hides for every state that does not qualify", () => {
  const factory = vibeCheckStatusFactory();
  const doc = fakeDocument();
  const render = mountFactory(factory, doc);
  const root = render([turn("inProgress", [agentMessage("Recovery is still running.")])]);
  const upstreamText = doc.createElement("p");
  upstreamText.textContent = "Upstream transcript text";
  root.appendChild(upstreamText);
  assert.equal(root.children.length, 1, "no DOM is added when the status does not qualify");
  assert.equal(upstreamText.textContent, "Upstream transcript text");

  render(entriesFor([agentMessage(STATUS)]));
  assert.equal(root.children.length, 2);
  render(entriesFor([agentMessage("The answer is ready.")], "completed"));
  assert.equal(findBars(doc).length, 1);
  assert.equal(findBar(doc).hidden, true);
  assert.equal(upstreamText.textContent, "Upstream transcript text");
  assert.equal(findBar(doc).title, "Quick vibe check: we’re in a good spot. Ledger’s heading pass is the only thing still cooking.");
});

test("bar keeps streaming state for a finished commentary item while the turn works", () => {
  const factory = vibeCheckStatusFactory();
  const doc = fakeDocument();
  const render = mountFactory(factory, doc);
  render(entriesFor([agentMessage(STATUS)], "inProgress"));
  assert.equal(findBar(doc).getAttribute("data-state"), "streaming");
  const live = findBar(doc).getAttribute("aria-live");
  assert.equal(live, "off", "a streaming status must not announce every delta");
  render([turn("failed", [agentMessage(STATUS)])]);
  assert.equal(findBar(doc).getAttribute("data-state"), "settled");
});

test("runtime is self-contained and writes no upstream DOM or text", () => {
  const doc = fakeDocument();
  const root = doc.createElement("div");
  const upstream = doc.createElement("span");
  upstream.textContent = "upstream";
  root.appendChild(upstream);
  const previous = globalThis[GLOBAL_NAME];
  delete globalThis[GLOBAL_NAME];
  try {
    new Function(runtimeSource())();
    assert.equal(typeof globalThis[GLOBAL_NAME], "object");
    assert.equal(typeof globalThis[GLOBAL_NAME].Entry, "function");
    const factory = globalThis[GLOBAL_NAME];
    factory.Entry({
      jsx: (tagName, props) => {
        assert.equal(tagName, "div");
        assert.equal(props["data-codex-vibe-status-mount"], "");
        props.ref(root);
        return root;
      },
      entries: entriesFor([agentMessage(STATUS)]),
    });
    assert.equal(root.children[0], upstream);
    assert.equal(upstream.textContent, "upstream");
    assert.equal(findBars(doc).length, 1);
  } finally {
    if (previous === undefined) delete globalThis[GLOBAL_NAME];
    else globalThis[GLOBAL_NAME] = previous;
  }
});

test("runtime CSS is compact, responsive, motion-aware and theme-relative", () => {
  const factory = vibeCheckStatusFactory();
  const doc = fakeDocument();
  const render = mountFactory(factory, doc);
  render(entriesFor([agentMessage(STATUS)]));
  const style = doc.created.find((element) => element.id === STYLE_ID);
  assert.ok(style);
  const css = style.textContent;
  assert.match(css, /-webkit-line-clamp:2/);
  assert.match(css, /@media \(max-width:520px\)/);
  assert.match(css, /-webkit-line-clamp:3/);
  assert.match(css, /prefers-reduced-motion:reduce/);
  assert.match(css, /data-state=streaming/);
  assert.match(css, /color-mix\(in srgb,currentColor/);
  assert.match(css, /max-width:100%/);
  assert.match(css, /overflow-wrap:anywhere/);
  assert.match(css, /forced-colors:active/);
  // User, quoted and tool content are never given a bar class or style selector.
  assert.doesNotMatch(css, /user|quote|tool/i);
});

test("Entry is inert without a usable renderer", () => {
  const factory = vibeCheckStatusFactory();
  assert.equal(factory.Entry(null), null);
  assert.equal(factory.Entry({}), null);
  assert.equal(factory.Entry({ jsx: "not-a-function" }), null);
});