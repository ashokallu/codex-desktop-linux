"use strict";

// Bootstrap ordering contract for the renderer bundles: every bundle that can
// mount the Activity surface registers the session slash menu factory before
// the Activity factories. A factory registered after the Activity slice is
// too late for a mount that happens during bootstrap, and that composer
// silently loses its menu.
const assert = require("node:assert/strict");
const test = require("node:test");
const { rendererSource, inlineRendererSource } = require("./source.js");

// Semantic anchors: each factory registers with a guarded global assignment,
// so the first assignment position of each name is the registration point.
function registrationOrder(source, activityName) {
  return {
    slash: source.indexOf("globalThis.__codexLinuxAcpSlashMenu="),
    activity: source.indexOf("globalThis." + activityName + "="),
  };
}

test("the panel bundle registers the slash menu factory before the Activity factory", () => {
  const { slash, activity } = registrationOrder(rendererSource(), "__codexLinuxAcpTaskUi");
  assert.ok(slash >= 0 && activity >= 0, "both factories are registered");
  assert.ok(slash < activity,
    "the slash menu factory is registered before the Activity slice can mount");
});

test("the inline bundle registers the slash menu factory before the inline Activity factory", () => {
  const { slash, activity } = registrationOrder(inlineRendererSource(), "__codexLinuxAcpTaskInline");
  assert.ok(slash >= 0 && activity >= 0, "both factories are registered");
  assert.ok(slash < activity,
    "the slash menu factory is registered before the Activity slice can mount");
});
