"use strict";

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const {
  linuxComputerUseCursorBridgeRuntimeSource,
} = require("../../scripts/patches/impl/computer-use.js");

// Upstream marker strings owned by the shared Computer Use implementation.
// Duplicated here because the implementation does not export them.
const COMPUTER_USE_CURSOR_HANDLER_MARKER =
  "setRemoteHostedPIPContentComputerUseCursorLocationHandler";
const LINUX_COMPUTER_USE_CURSOR_BRIDGE_MARKER =
  "codexLinuxRegisterComputerUseCursorHandler";

// 26.1201 wraps every PIP setter in `lg(options, addon => addon.setX(handler))`;
// `lg` itself returns false off darwin, so the avatar registration is
// `function(handler, options = {}) { lg(options, addon => addon.setX(handler)) }`
// (optionally `return`ing the helper result). The Linux branch must return
// before that helper call, using the same socket bridge as before.
const COMPUTER_USE_CURSOR_REGISTRATION_PATTERN = new RegExp(
  String.raw`function(?: [\w$]+)?\((?<handler>[\w$]+),\s*(?<options>[\w$]+)\s*=\s*\{\s*\}\s*\)\{` +
    String.raw`(?<linux>if\("linux"===\(\k<options>\.platform\?\?process\.platform\)\)return ${LINUX_COMPUTER_USE_CURSOR_BRIDGE_MARKER}\(\k<handler>\);)?` +
    String.raw`(?:return )?` +
    String.raw`(?<bridgeHelper>[\w$]+)\(\k<options>\s*,\s*(?<addon>[\w$]+)\s*=>\s*\k<addon>\.${COMPUTER_USE_CURSOR_HANDLER_MARKER}\(\k<handler>\)\s*\)\s*\}`,
  "g",
);

function countOccurrences(source, needle) {
  return source.split(needle).length - 1;
}

function applyLinuxComputerUseAvatarCursorBridgePatch(currentSource) {
  const skip = (reason) => {
    console.warn(`WARN: ${reason} - skipping Linux avatar cursor bridge patch`);
    recordStrategy("avatar-cursor", "none");
    return currentSource;
  };
  const markerCount = countOccurrences(currentSource, COMPUTER_USE_CURSOR_HANDLER_MARKER);
  if (markerCount === 0) {
    return skip("Could not find the Computer Use cursor handler marker");
  }
  const registrations = [...currentSource.matchAll(COMPUTER_USE_CURSOR_REGISTRATION_PATTERN)];
  if (markerCount !== 1 || registrations.length !== 1) {
    return skip("Could not identify the Computer Use cursor registration function");
  }

  const runtime = linuxComputerUseCursorBridgeRuntimeSource();
  const runtimeCount = countOccurrences(currentSource, runtime);
  const bridgeCount = countOccurrences(currentSource, LINUX_COMPUTER_USE_CURSOR_BRIDGE_MARKER);
  const [registration] = registrations;
  if (registration.groups.linux != null) {
    // Runtime: two declarations plus three self references; guard: one call.
    if (runtimeCount === 1 && bridgeCount === countOccurrences(runtime, LINUX_COMPUTER_USE_CURSOR_BRIDGE_MARKER) + 1) {
      recordStrategy("avatar-cursor", "already-applied");
      return currentSource;
    }
    return skip("Computer Use cursor bridge is partially applied");
  }
  if (runtimeCount !== 0 || bridgeCount !== 0) {
    return skip("Computer Use cursor bridge is partially applied");
  }

  const { handler, options } = registration.groups;
  const bodyStart = registration.index + registration[0].lastIndexOf("{") + 1;
  const patched = currentSource.slice(0, bodyStart) +
    `if("linux"===(${options}.platform??process.platform))return ${LINUX_COMPUTER_USE_CURSOR_BRIDGE_MARKER}(${handler});` +
    currentSource.slice(bodyStart);
  // Chunk files are CommonJS modules; top-level declarations are visible to
  // every module factory in the chunk and may use Node's require directly.
  recordStrategy("avatar-cursor", "upstream");
  return runtime + patched;
}

module.exports = { applyLinuxComputerUseAvatarCursorBridgePatch };
