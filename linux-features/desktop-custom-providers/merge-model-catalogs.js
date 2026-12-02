#!/usr/bin/env node
"use strict";

const fs = require("node:fs");

// Read catalogs supplied by the owner. No downloads, credentials, shared
// configuration writes, or provider calls. Exclusive creation protects an
// existing catalog, including symlinks.
function mergeCatalogs(bundled, ...customs) {
  if (!Array.isArray(bundled?.models) || !customs.length || customs.some((custom) => !Array.isArray(custom?.models))) {
    throw Error("Every catalog must contain a models array");
  }
  const models = [...bundled.models, ...customs.flatMap((custom) => custom.models)];
  const seen = new Set();
  for (const model of models) {
    if (typeof model?.slug !== "string" || !model.slug || seen.has(model.slug)) {
      throw Error("Catalog model slugs must be nonempty and unique");
    }
    seen.add(model.slug);
  }
  return { ...bundled, models };
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (args.length < 3) throw Error("Usage: merge-model-catalogs.js bundled.json custom.json [custom.json ...] output.json");
    const result = mergeCatalogs(...args.slice(0, -1).map((file) => JSON.parse(fs.readFileSync(file, "utf8"))));
    fs.writeFileSync(args.at(-1), JSON.stringify(result, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  } catch (error) {
    console.error(error.code === "EEXIST" ? "Output already exists; choose a new catalog path" : "Could not merge model catalogs; check inputs and output path");
    process.exitCode = 1;
  }
}

module.exports = { mergeCatalogs };
