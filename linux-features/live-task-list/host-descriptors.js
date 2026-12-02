"use strict";

// Single wiring point for the live-task-list patch slice. patch.js spreads
// these descriptors; the runner orders them by `order` within their phase.
//
// The main bridge (order 20763, main-bundle phase) runs after the ACP
// host bridge (20762) and installs the host loader plus view routes.
// Orders 20771-20775 (post-webview) sit after all ACP native-tool and
// core-origin descriptors (20766-20770) so the task-list families compose
// with terminal and ACP tools instead of replacing them. Memory access follows
// at 20776. The core hook
// applies after the ACP core hook and inserts before it, so task-list tools
// get first refusal only for their own names and every other tool keeps
// its existing route.

const nativeTools = require("./native-tools.js");
const coreHook = require("./core-hook.js");
const mainBridge = require("./main-bridge.js");
const mcpHook = require("./mcp-hook.js");
const rendererUi = require("./renderer-ui.js");
const workbench = require("./workbench-patch.js");

const descriptors = [...mainBridge.descriptors, ...nativeTools.descriptors, ...coreHook.descriptors, ...mcpHook.descriptors, ...rendererUi.descriptors, ...workbench.descriptors];

module.exports = { descriptors };
