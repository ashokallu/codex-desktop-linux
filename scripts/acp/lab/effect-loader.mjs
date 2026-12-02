const musePolicy = new URL('../muse-approval-policy.mjs', import.meta.url).href;
const deniedFilesystem = 'data:text/javascript,' + encodeURIComponent(`
  async function denied() { const error = new Error('Phase A lab filesystem effect denied');
    error.code = 'PHASE_A_EFFECT_BOUNDARY'; throw error; }
  export { denied as lstat, denied as realpath };
`);
const allowedFiles = new Set([
  musePolicy,
  new URL("../run-lab.mjs", import.meta.url).href,
  new URL("../core.mjs", import.meta.url).href,
  new URL("../evidence.mjs", import.meta.url).href,
  new URL("../in-memory-transport.mjs", import.meta.url).href,
  new URL("../protocol-v1.mjs", import.meta.url).href,
  new URL("../schema-v1-validator.mjs", import.meta.url).href,
  new URL("../schema/v1/meta.json", import.meta.url).href,
  new URL("../schema/v1/schema.json", import.meta.url).href,
  new URL("../verify-schema-pin.mjs", import.meta.url).href,
  new URL("./manual-clock.mjs", import.meta.url).href,
  new URL("./required-scenarios.mjs", import.meta.url).href,
  new URL("./scenarios.mjs", import.meta.url).href,
  new URL("./scripted-agent.mjs", import.meta.url).href,
  new URL("./supervisor.mjs", import.meta.url).href,
]);

const builtinParents = new Map([
  ["node:assert/strict", new Set([new URL("./scenarios.mjs", import.meta.url).href])],
  ["node:async_hooks", new Set([new URL("../core.mjs", import.meta.url).href])],
  ["node:child_process", new Set([new URL("./supervisor.mjs", import.meta.url).href])],
  ["node:crypto", new Set([
    new URL("../core.mjs", import.meta.url).href,
    new URL("../evidence.mjs", import.meta.url).href,
    new URL("../run-lab.mjs", import.meta.url).href,
    new URL("../verify-schema-pin.mjs", import.meta.url).href,
    musePolicy,
  ])],
  ["node:fs", new Set([
    new URL("../verify-schema-pin.mjs", import.meta.url).href,
    new URL("./supervisor.mjs", import.meta.url).href,
  ])],
  ["node:path", new Set([new URL("../verify-schema-pin.mjs", import.meta.url).href, musePolicy])],
  ['node:util', new Set([musePolicy])],
  ["node:url", new Set([
    new URL("../verify-schema-pin.mjs", import.meta.url).href,
    new URL("./supervisor.mjs", import.meta.url).href,
  ])],
]);

function reject(message) {
  const error = new Error(message);
  error.code = "PHASE_A_EFFECT_BOUNDARY";
  throw error;
}

export async function resolve(specifier, context, nextResolve) {
  // Core uses the policy's pure diagnostic guards. Its filesystem helpers
  // remain unavailable in this provider-free lab, even if accidentally called.
  if (specifier === 'node:fs/promises' && context.parentURL === musePolicy)
    return { url: deniedFilesystem, shortCircuit: true };
  if (specifier.startsWith("node:")) {
    if (!builtinParents.get(specifier)?.has(context.parentURL)) {
      reject(`Phase A lab import denied: ${specifier} from ${String(context.parentURL)}`);
    }
    return nextResolve(specifier, context);
  }
  const resolved = await nextResolve(specifier, context);
  if (!resolved.url.startsWith("file:") || !allowedFiles.has(resolved.url)) {
    reject(`Phase A lab module denied: ${resolved.url}`);
  }
  return resolved;
}
