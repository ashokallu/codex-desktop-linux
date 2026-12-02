export const MIMO_CLI_VERSION = "0.1.18";
export const MIMO_CLI_SHA256 =
  "24d1ca8b2a67d2ce4b3d2d5017d4a29b60acd7563cc588e67118bf4b1f864cd7";
export const MIMO_READ_ROLE = "mimo-native-readonly-contributor";
export const MIMO_API_BASE = "https://token-plan-sgp.xiaomimimo.com/v1";
// https://mimo.mi.com/docs/en-US/api/chat (reasoning and visible output).
export const MIMO_MAX_OUTPUT_TOKENS = 131072;
export const MIMO_CONTEXT_TOKENS = 1048576;
// The trusted full-host route. It launches the same pinned executable without
// Bubblewrap; its provider traffic still goes through the parent broker.
export const MIMO_TRUSTED_HOST_ROUTE_ID = "mimo-trusted-host";
export const MIMO_TRUSTED_HOST_CLOSURE_SCHEMA = 1;
export const MIMO_TRUSTED_HOST_TARGET_MODES = Object.freeze([
  "read-only", "isolated-worktree", "current-branch",
]);

export const validMimoModel = id => typeof id === 'string' && /^xiaomi\/[A-Za-z0-9._:-]{1,128}$/.test(id);

// The system CLI emits a heading followed by a JSON description per model.
// Retain only catalog fields used for selection, never provider options or auth.
export function parseMimoCliCatalog(output) {
  if (typeof output !== 'string' || Buffer.byteLength(output) > 1024 * 1024)
    throw Error('MIMO_CATALOG_INVALID');
  const rows = [], seen = new Set();
  for (const chunk of output.replace(/\x1b\[[0-9;]*m/g, '').split(/(?=^xiaomi\/)/m)) {
    const newline = chunk.indexOf('\n');
    if (newline < 0) continue;
    const heading = /^xiaomi\/([A-Za-z0-9._:-]+)(?:\s|$)/.exec(chunk.slice(0, newline));
    if (!heading) continue;
    let data;
    try { data = JSON.parse(chunk.slice(newline + 1).trim()); } catch { throw Error('MIMO_CATALOG_INVALID'); }
    const id = `xiaomi/${heading[1]}`;
    if (!validMimoModel(id) || data?.providerID !== 'xiaomi' || data.id !== heading[1] || seen.has(id))
      throw Error('MIMO_CATALOG_INVALID');
    const variants = Object.create(null);
    for (const [name, value] of Object.entries(data.variants ?? {})) {
      if (!/^[A-Za-z0-9._:-]{1,128}$/.test(name) || ['__proto__', 'constructor', 'prototype'].includes(name) ||
          !value || typeof value !== 'object' || Array.isArray(value)) continue;
      variants[name] = typeof value.reasoningEffort === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value.reasoningEffort)
        ? { reasoningEffort: value.reasoningEffort } : {};
    }
    if (!Object.keys(variants).length) variants.default = {};
    const contextLimit = Number.isSafeInteger(data.limit?.context) && data.limit.context > 0 ? data.limit.context : null;
    const outputLimit = Number.isSafeInteger(data.limit?.output) && data.limit.output > 0 ? data.limit.output : null;
    rows.push({ id, label: typeof data.name === 'string' && data.name.trim() ? data.name.trim().slice(0, 256) : id,
      reasoning: data.capabilities?.reasoning === true, variants, contextLimit, outputLimit });
    seen.add(id);
    if (rows.length > 512) throw Error('MIMO_CATALOG_INVALID');
  }
  if (!rows.length) throw Error('MIMO_CATALOG_EMPTY');
  return rows;
}

export function mimoCancellationComplete(terminal) {
  return (
    terminal?.outcome === "CANCELLED" &&
    terminal.completeness === "COMPLETE" &&
    terminal.reason === "CANCELLED_BY_PARENT" &&
    terminal.stopReason === "CANCEL_REQUESTED" &&
    terminal.admissible === false
  );
}

export function mimoModelOptions(job) {
  const selectors = job.configSelections?.filter(
    (row) => row.id === "model" && row.type === "select",
  );
  if (selectors?.length !== 1 || selectors[0].options.length > 512)
    throw Error("MIMO_MODEL_SELECTOR_INVALID");
  const models = new Map();
  for (const option of selectors[0].options) {
    const match = typeof option?.value === 'string' &&
      /^(xiaomi\/[A-Za-z0-9._:-]+)(?:\/([A-Za-z0-9._:-]+))?$/.exec(option.value);
    if (!match) throw Error('MIMO_MODEL_SELECTOR_INVALID');
    const id = match[1], effort = match[2] ?? 'default';
    let model = models.get(id);
    if (!model) { model = { id, label: id, wireValues: Object.create(null), effortOptions: [] }; models.set(id, model); }
    if (['__proto__', 'constructor', 'prototype'].includes(effort) || Object.hasOwn(model.wireValues, effort) || model.effortOptions.length >= 32)
      throw Error('MIMO_MODEL_SELECTOR_INVALID');
    model.wireValues[effort] = option.value;
    model.effortOptions.push({ id: effort, label: effort === 'default' ? 'Provider default' : effort.charAt(0).toUpperCase() + effort.slice(1) });
  }
  if (!models.size) throw Error('MIMO_MODEL_SELECTOR_INVALID');
  return [...models.values()];
}

export function assertMimoSelection(job, wireValue) {
  if (
    typeof wireValue !== 'string' || !/^xiaomi\/[A-Za-z0-9._:-]+(?:\/[A-Za-z0-9._:-]+)?$/.test(wireValue) ||
    job.configSelections?.filter(
      (row) => row.id === "model" && row.currentValue === wireValue,
    ).length !== 1 ||
    job.configSelections?.filter(
      (row) => row.id === "mode" && row.currentValue === "build",
    ).length !== 1
  )
    throw Error("MIMO_SELECTION_ECHO_CHANGED");
}
