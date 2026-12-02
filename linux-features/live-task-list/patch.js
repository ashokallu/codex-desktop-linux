"use strict";

// Feature patchDescriptors entrypoint. Only patch wiring lives here; the
// runtime host composition (bindProfile/authorizePolicy) and the visible
// task view layout remain Main-owned integration steps and are not faked.

const { descriptors } = require("./host-descriptors.js");

module.exports = { descriptors };
