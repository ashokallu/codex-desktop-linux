"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  TRIGGER_ATTRIBUTE,
  HOVER_ATTRIBUTE,
  SCROLL_MARKER,
  patchFilesChangedTrigger,
  patchTooltipScrollClose,
  descriptors,
} = require("./patches/hover-persistence.js");
const { drainStrategies } = require("../../scripts/patches/strategy-telemetry.js");

const triggerSource = '(0,a.jsx)(t.m.Trigger,{children:(0,a.jsxs)("button",{type:"button",className:"test",children:[x.formatMessage(m.filesChanged,{fileCount:k})]})}),(0,a.jsx)(t.m.Content,{align:"center",side:"top",sideOffset:4,onMouseDown:stop,children:content})';
const scrollSource = 'function onScroll(e,p,close,Node){e.target instanceof Node&&e.target.contains(p.trigger)&&close()}\n"TooltipContentImpl"';

test("only the identified files-changed trigger is marked, once", () => {
  const patched = patchFilesChangedTrigger(triggerSource);
  assert.ok(patched.includes(TRIGGER_ATTRIBUTE));
  assert.equal(patchFilesChangedTrigger(patched), patched);
  assert.equal(patchFilesChangedTrigger(triggerSource + triggerSource), triggerSource + triggerSource);
  assert.equal(patchFilesChangedTrigger(triggerSource.replace("filesChanged", "other")), triggerSource.replace("filesChanged", "other"));
});

test("ancestor scrolling keeps the files-changed tooltip open only while hovered", () => {
  const patched = patchTooltipScrollClose(scrollSource);
  assert.ok(patched.includes(SCROLL_MARKER));
  const onScroll = new Function(`${patched};return onScroll`)();
  class Node { contains(element) { return element === this.contained; } }
  const target = new Node();
  let marked = true, triggerHovered = false, contentHovered = false, closes = 0;
  const content = { hasAttribute: name => name === HOVER_ATTRIBUTE && contentHovered };
  const trigger = {
    hasAttribute: name => name === TRIGGER_ATTRIBUTE ? marked : name === HOVER_ATTRIBUTE && triggerHovered,
    ownerDocument: { getElementById: () => content },
  };
  const tooltip = { trigger, contentId: "tooltip" };
  target.contained = trigger;
  const scroll = () => onScroll({ target }, tooltip, () => { closes += 1; }, Node);

  triggerHovered = true;
  scroll();
  assert.equal(closes, 0);
  triggerHovered = false;
  contentHovered = true;
  scroll();
  assert.equal(closes, 0);
  contentHovered = false;
  scroll();
  assert.equal(closes, 1);
  marked = false;
  contentHovered = true;
  scroll();
  assert.equal(closes, 2);
  target.contained = null;
  scroll();
  assert.equal(closes, 2);
});

test("tooltip scroll patch declines drift and ambiguous handlers", () => {
  const patched = patchTooltipScrollClose(scrollSource);
  assert.equal(patchTooltipScrollClose(patched), patched);
  assert.equal(patchTooltipScrollClose(scrollSource.replace('"TooltipContentImpl"', '"other"')), scrollSource.replace('"TooltipContentImpl"', '"other"'));
  assert.equal(patchTooltipScrollClose(scrollSource + scrollSource), scrollSource + scrollSource);
});

test("each files-changed patch outcome records its own match strategy", () => {
  drainStrategies();
  const patched = patchFilesChangedTrigger(triggerSource);
  assert.deepEqual(drainStrategies(), [{ group: "files-changed-hover-trigger", strategy: "upstream" }]);
  patchFilesChangedTrigger(patched);
  assert.deepEqual(drainStrategies(), [{ group: "files-changed-hover-trigger", strategy: "already-applied" }]);
  patchFilesChangedTrigger(triggerSource.replace("filesChanged", "other"));
  assert.deepEqual(drainStrategies(), [{ group: "files-changed-hover-trigger", strategy: "none" }]);

  const scrollPatched = patchTooltipScrollClose(scrollSource);
  assert.deepEqual(drainStrategies(), [{ group: "files-changed-hover-scroll", strategy: "upstream" }]);
  patchTooltipScrollClose(scrollPatched);
  assert.deepEqual(drainStrategies(), [{ group: "files-changed-hover-scroll", strategy: "already-applied" }]);
  patchTooltipScrollClose(scrollSource.replace('"TooltipContentImpl"', '"other"'));
  assert.deepEqual(drainStrategies(), [{ group: "files-changed-hover-scroll", strategy: "none" }]);
});

test("the files-changed trigger clears its hover marker when it loses focus", () => {
  const patched = patchFilesChangedTrigger(triggerSource);
  const onBlur = patched.match(/onBlur:(e=>[^,]+)/);
  assert.ok(onBlur, "the trigger carries a blur handler");
  const cleared = [];
  new Function(`return (${onBlur[1]})`)()({ currentTarget: { removeAttribute: name => cleared.push(name) } });
  assert.deepEqual(cleared, [HOVER_ATTRIBUTE]);
});

test("descriptor assetMatch does not record strategy none on nonmatching assets, and scan with matching asset records only success", () => {
  drainStrategies();
  const triggerDesc = descriptors.find(d => d.id === "files-changed-hover-trigger");
  const scrollDesc = descriptors.find(d => d.id === "files-changed-hover-scroll");

  // Nonmatching assets return false and do NOT pollute strategy telemetry with "none"
  assert.equal(triggerDesc.assetMatch("unrelated chunk 1"), false);
  assert.equal(triggerDesc.assetMatch("unrelated chunk 2"), false);
  assert.deepEqual(drainStrategies(), [], "nonmatching assets must not record strategy");

  assert.equal(scrollDesc.assetMatch("unrelated chunk 1"), false);
  assert.equal(scrollDesc.assetMatch("unrelated chunk 2"), false);
  assert.deepEqual(drainStrategies(), [], "nonmatching assets must not record strategy");

  // Simulated scan: multiple nonmatching chunks followed by matching chunk
  const chunks = [
    "console.log('chunk 1');",
    "console.log('chunk 2');",
    triggerSource,
    "console.log('chunk 4');",
  ];

  let matchedTrigger = null;
  for (const chunk of chunks) {
    if (triggerDesc.assetMatch(chunk)) {
      matchedTrigger = triggerDesc.apply(chunk);
    }
  }
  assert.ok(matchedTrigger, "matching trigger chunk must be found and patched");
  // Telemetry must ONLY contain the successful strategy, no "none" strategies
  assert.deepEqual(drainStrategies(), [{ group: "files-changed-hover-trigger", strategy: "upstream" }]);

  const scrollChunks = [
    "console.log('scroll chunk 1');",
    scrollSource,
    "console.log('scroll chunk 3');",
  ];
  let matchedScroll = null;
  for (const chunk of scrollChunks) {
    if (scrollDesc.assetMatch(chunk)) {
      matchedScroll = scrollDesc.apply(chunk);
    }
  }
  assert.ok(matchedScroll, "matching scroll chunk must be found and patched");
  assert.deepEqual(drainStrategies(), [{ group: "files-changed-hover-scroll", strategy: "upstream" }]);
});

test('tooltip patch accepts matching bundles but rejects ambiguity inside a bundle', () => {
  const descriptor = descriptors.find(item => item.id === 'files-changed-hover-scroll');
  assert.equal(descriptor.allowMultipleAssets, true);
  assert.equal(descriptor.assetMatch(scrollSource), true);
  assert.throws(() => descriptor.assetMatch(scrollSource + scrollSource), /Ambiguous tooltip scroll handlers/);
  const patched = descriptor.apply(scrollSource);
  assert.throws(() => descriptor.assetMatch(patched + scrollSource), /Partially patched tooltip scroll handlers/);
});
