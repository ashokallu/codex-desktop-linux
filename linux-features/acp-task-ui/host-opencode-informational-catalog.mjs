// The CLI listing is informational. It never admits a provider, model, or
// credential route; only the separately verified ACP session catalog can do so.

const MAX_MODELS = 512;
const MAX_AGE_MS = 24 * 60 * 60_000;
const RETRY_DELAY_MS = 60_000;

export function createOpenCodeInformationalCatalog({ load, now = Date.now } = {}) {
  if (typeof load !== "function" || typeof now !== "function") {
    throw new TypeError("OpenCode informational catalog needs a loader and clock");
  }
  let catalog = null;
  let pending = null;
  let retryAfter = 0;

  function snapshot() {
    const age = now() - Date.parse(catalog?.observedAt);
    return catalog && Number.isFinite(age) && age >= -5_000 && age <= MAX_AGE_MS
      ? structuredClone(catalog) : null;
  }

  async function refresh({ force = false } = {}) {
    if (pending) { await pending; return snapshot(); }
    if (!force && (snapshot() || now() < retryAfter)) return snapshot();
    pending = (async () => {
      try {
        const loaded = await load();
        if (!Array.isArray(loaded?.models) || loaded.models.length > MAX_MODELS) {
          throw new Error("OpenCode returned an invalid informational catalog");
        }
        const models = [];
        const ids = new Set();
        for (const model of loaded.models) {
          if (typeof model?.id !== "string" || typeof model?.label !== "string" ||
              model.id.length === 0 || model.id.length > 256 ||
              model.label.length === 0 || model.label.length > 256 ||
              !/^[A-Za-z0-9._~:/-]+$/.test(model.id) || ids.has(model.id)) {
            throw new Error("OpenCode returned an invalid informational model");
          }
          ids.add(model.id);
          models.push({ id: model.id, label: model.label });
        }
        const observedAt = loaded.observedAt;
        const age = now() - Date.parse(observedAt);
        if (!Number.isFinite(age) || age < -5_000 || age > MAX_AGE_MS) {
          throw new Error("OpenCode returned a stale informational catalog");
        }
        catalog = { models, observedAt };
        retryAfter = 0;
      } catch {
        retryAfter = now() + RETRY_DELAY_MS;
      }
    })().finally(() => { pending = null; });
    await pending;
    return snapshot();
  }

  return Object.freeze({ refresh, snapshot });
}
