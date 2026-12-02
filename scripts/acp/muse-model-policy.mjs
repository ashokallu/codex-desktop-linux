// Validate syntax only. The Muse CLI's model/list response owns the catalog.
export const MUSE_MODEL_CATALOG_READ = '_muse-model-catalog/read';
export const validMuseModelId = id => typeof id === 'string' &&
  /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id);

// Effort names, like model names, are advertised by Muse. Bound their syntax
// without maintaining a separate list of tiers in Desktop.
export const validMuseEffortId = id => typeof id === 'string' &&
  /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(id);

// A malformed catalog must not be repaired by inventing a model setting.
export function museAdvertisedEfforts(variants) {
  if (!Array.isArray(variants) || variants.length < 1 || variants.length > 64 ||
      variants.some(value => !validMuseEffortId(value)) || new Set(variants).size !== variants.length)
    throw Error('Muse returned invalid model variants');
  return variants.slice();
}

export function usableMuseModels(rows) {
  const seen = new Set(), models = [];
  for (const row of rows) {
    if (row?.providerId !== 'meta' || !validMuseModelId(row.modelId) ||
        typeof row.displayLabel !== 'string' || !row.displayLabel.trim() || row.displayLabel.length > 256 ||
        seen.has(row.modelId)) continue;
    let efforts;
    try { efforts = museAdvertisedEfforts(row.variants); } catch { continue; }
    seen.add(row.modelId);
    models.push({ id: row.modelId, label: row.displayLabel.trim(), efforts,
      default: row.isDefault === true, defaultEffort: row.defaultReasoningEffort });
  }
  return models;
}
