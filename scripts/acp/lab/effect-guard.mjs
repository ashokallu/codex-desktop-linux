import childProcess from "node:child_process";
import { register, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

const FIXTURE_PATH = fileURLToPath(new URL("./inert-descendant.mjs", import.meta.url));

function deny(message) {
  const error = new Error(message);
  error.code = "PHASE_A_EFFECT_BOUNDARY";
  throw error;
}

if (!process.permission?.has || process.permission.has("fs.write")) {
  deny("Phase A lab requires the Node permission model with filesystem writes denied");
}
if (Object.keys(process.env).length !== 0) deny("Phase A lab requires an empty ambient environment");

const originalSpawn = childProcess.spawn.bind(childProcess);
childProcess.spawn = (command, args, options) => {
  if (
    command !== process.execPath
    || !Array.isArray(args)
    || args.length < 1
    || args[0] !== FIXTURE_PATH
    || args.some((argument, index) => index > 0 && argument !== "--leaf")
    || options?.detached !== true
    || !options.env
    || Object.keys(options.env).length !== 0
  ) {
    deny("Phase A lab may spawn only its inert process-tree fixture with an empty environment");
  }
  return originalSpawn(command, args, options);
};
syncBuiltinESMExports();

for (const name of ["fetch", "WebSocket", "EventSource"]) {
  Object.defineProperty(globalThis, name, {
    configurable: false,
    value: () => deny(`Phase A lab network API denied: ${name}`),
    writable: false,
  });
}

const originalGetBuiltinModule = process.getBuiltinModule?.bind(process);
if (originalGetBuiltinModule) {
  process.getBuiltinModule = (specifier) => {
    if (
      typeof specifier === "string"
      && /^(?:node:)?(?:child_process|cluster|dgram|dns|fs|http|http2|https|net|tls|worker_threads)$/.test(specifier)
    ) {
      deny(`Phase A lab builtin access denied: ${specifier}`);
    }
    return originalGetBuiltinModule(specifier);
  };
}

register("./effect-loader.mjs", import.meta.url);

Object.defineProperty(globalThis, "__CODEX_ACP_PHASE_A_EFFECT_GUARD__", {
  configurable: false,
  value: Object.freeze({
    ambientEnvironmentEmpty: true,
    childProcessRestricted: true,
    filesystemWritesDenied: true,
    moduleGraphAllowlisted: true,
    networkApisDenied: true,
    providerModulesDenied: true,
  }),
  writable: false,
});
