"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { findMatchingBrace } = require("./minified-js.js");
const { patchBreaksJavaScriptSyntax } = require("./javascript-syntax.js");
const { rspackModules } = require("./rspack-modules.js");
const { adaptRspackIpcRequest, verifyRspackIpcRequest, REQUEST_EXPORT } = require("./rspack-ipc-request.js");

function readDirectoryNames(dir) {
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs.readdirSync(dir);
}

// The official main process is an rspack build: the `early-bootstrap.js`
// entry plus numbered `early-bootstrap-<id>-<hash>.js` chunks. Main-process
// code is spread across several chunks, so patches search all of them.
const MAIN_PROCESS_CHUNK_PATTERN = /^early-bootstrap(?:-\d+-[0-9a-f]+)?\.js$/;

function findMainProcessChunks(extractedDir) {
  const buildDir = path.join(extractedDir, ".vite", "build");
  const chunks = readDirectoryNames(buildDir)
    .filter((name) => MAIN_PROCESS_CHUNK_PATTERN.test(name))
    .sort();

  return chunks.length === 0 ? null : { buildDir, chunks };
}

function findIconAsset(extractedDir) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  return readDirectoryNames(assetsDir).find((name) => /^app-.*\.png$/.test(name)) ?? null;
}

function regexpTest(filenamePattern, name) {
  filenamePattern.lastIndex = 0;
  return filenamePattern.test(name);
}

const JAVASCRIPT_ASSET_PATTERN = /\.(?:c|m)?js$/;

function rejectsSyntaxBreak(assetName, original, patched) {
  if (!JAVASCRIPT_ASSET_PATTERN.test(assetName) || !patchBreaksJavaScriptSyntax(original, patched)) {
    return false;
  }
  console.warn(
    `WARN: Patched webview asset ${assetName} no longer parses as JavaScript — keeping the original asset`,
  );
  return true;
}

// The official webview is an rspack build: entry chunks live in
// webview/assets and lazily loaded chunks in webview/assets/async, all with
// numeric content-hashed names. Asset names below are relative to
// webview/assets (for example "async/24191.7b05d5cf83.js").
const WEBVIEW_SCRIPT_DIRECTORIES = ["", "async"];

function listWebviewAssets(extractedDir) {
  const webviewAssetsDir = path.join(extractedDir, "webview", "assets");
  const names = [];
  for (const directory of WEBVIEW_SCRIPT_DIRECTORIES) {
    for (const entry of readDirectoryEntries(path.join(webviewAssetsDir, directory))) {
      if (entry.isFile()) {
        names.push(directory === "" ? entry.name : `${directory}/${entry.name}`);
      }
    }
  }
  return names.sort();
}

function listWebviewScriptAssets(extractedDir) {
  return listWebviewAssets(extractedDir).filter((name) => /\.js$/.test(name));
}

function readDirectoryEntries(dir) {
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs.readdirSync(dir, { withFileTypes: true });
}

// Returns the webview script assets whose source contains every needle.
function findWebviewAssetsContaining(extractedDir, needles) {
  const webviewAssetsDir = path.join(extractedDir, "webview", "assets");
  return listWebviewScriptAssets(extractedDir).filter((assetName) => {
    const source = fs.readFileSync(path.join(webviewAssetsDir, assetName), "utf8");
    return needles.every((needle) => source.includes(needle));
  });
}

function assetBaseName(assetName) {
  return assetName.slice(assetName.lastIndexOf("/") + 1);
}

function selectAssetCandidates(extractedDir, filenamePattern, candidates) {
  if (candidates != null) {
    return [...candidates].sort();
  }
  return listWebviewAssets(extractedDir)
    .filter((name) => regexpTest(filenamePattern, assetBaseName(name)));
}

function patchAssetFiles(extractedDir, filenamePattern, patchFn, missingWarnMessage, candidates = null) {
  const webviewAssetsDir = path.join(extractedDir, "webview", "assets");
  if (!fs.existsSync(webviewAssetsDir)) {
    console.warn(
      `WARN: Could not find webview assets directory in ${webviewAssetsDir} — skipping asset patch`,
    );
    return { matched: 0, changed: 0, changedAssets: [] };
  }

  const selected = selectAssetCandidates(extractedDir, filenamePattern, candidates);
  if (selected.length === 0) {
    console.warn(missingWarnMessage);
    return { matched: 0, changed: 0, changedAssets: [] };
  }

  const pendingWrites = [];
  for (const candidate of selected) {
    const filePath = path.join(webviewAssetsDir, candidate);
    const currentSource = fs.readFileSync(filePath, "utf8");
    const patchedSource = patchFn(currentSource);
    if (patchedSource !== currentSource) {
      if (rejectsSyntaxBreak(candidate, currentSource, patchedSource)) {
        return { matched: selected.length, changed: 0, changedAssets: [] };
      }
      pendingWrites.push({ candidate, filePath, patchedSource });
    }
  }
  for (const { filePath, patchedSource } of pendingWrites) {
    fs.writeFileSync(filePath, patchedSource, "utf8");
  }

  return {
    matched: selected.length,
    changed: pendingWrites.length,
    changedAssets: pendingWrites.map(({ candidate }) => candidate),
  };
}

function patchUniqueAssetFile(
  extractedDir,
  filenamePattern,
  assetMatch,
  patchFn,
  missingWarnMessage,
  ambiguousWarnMessage,
  candidates = null,
  allowMultiple = false,
) {
  const webviewAssetsDir = path.join(extractedDir, "webview", "assets");
  if (!fs.existsSync(webviewAssetsDir)) {
    console.warn(
      `WARN: Could not find webview assets directory in ${webviewAssetsDir} — skipping asset patch`,
    );
    return { matched: 0, changed: 0, assetName: null, changedAssets: [] };
  }

  const matches = selectAssetCandidates(extractedDir, filenamePattern, candidates)
    .map((assetName) => ({
      assetName,
      source: fs.readFileSync(path.join(webviewAssetsDir, assetName), "utf8"),
    }))
    .filter(({ assetName, source }) => assetMatch(source, assetName));

  if (matches.length === 0) {
    console.warn(missingWarnMessage);
    return { matched: 0, changed: 0, assetName: null, changedAssets: [] };
  }
  if (matches.length !== 1 && !allowMultiple) {
    console.warn(`${ambiguousWarnMessage}: ${matches.map(({ assetName }) => assetName).join(", ")}`);
    return { matched: matches.length, changed: 0, assetName: null, changedAssets: [] };
  }

  const pendingWrites = [];
  for (const { assetName, source } of matches) {
    const patchedSource = patchFn(source);
    if (patchedSource === source) continue;
    if (rejectsSyntaxBreak(assetName, source, patchedSource)) {
      return { matched: matches.length, changed: 0,
        assetName: matches.length === 1 ? matches[0].assetName : null, changedAssets: [] };
    }
    pendingWrites.push({ assetName, patchedSource });
  }
  for (const { assetName, patchedSource } of pendingWrites) {
    fs.writeFileSync(path.join(webviewAssetsDir, assetName), patchedSource, "utf8");
  }
  return { matched: matches.length, changed: pendingWrites.length,
    assetName: matches.length === 1 ? matches[0].assetName : null,
    changedAssets: pendingWrites.map(({ assetName }) => assetName) };
}

function readWebviewAsset(webviewAssetsDir, assetName) {
  return fs.readFileSync(path.join(webviewAssetsDir, assetName), "utf8");
}

// Keep dependent edits on one view of each chunk until the descriptor's
// anchors have all been verified. Only staged assets retain snapshots.
function createWebviewAssetEdits(assetsDir) {
  const pending = new Map();
  const read = name => pending.get(name)?.next ?? readWebviewAsset(assetsDir, name);
  function stage(name, source, next) {
    if (source === next) return;
    const prior = pending.get(name);
    if (prior && prior.next !== source) throw new Error(`Stale webview asset edit: ${name}`);
    pending.set(name, { source: prior ? prior.source : source, next });
  }
  function commit() {
    const writes = [...pending].map(([name, edit]) => ({ ...edit, file: path.join(assetsDir, name), name }));
    for (const { file, name, source, next } of writes) {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if ((stat && !stat.isFile()) || (stat ? readWebviewAsset(assetsDir, name) : null) !== source)
        throw new Error(`Webview asset changed before commit: ${name}`);
      if (source !== null && patchBreaksJavaScriptSyntax(source, next))
        throw new Error(`Webview asset patch failed syntax validation: ${name}`);
    }
    const attempted = [];
    try {
      for (const edit of writes) {
        attempted.push(edit);
        fs.writeFileSync(edit.file, edit.next, "utf8");
      }
    } catch (error) {
      const errors = [error];
      for (const { file, source } of attempted.reverse()) {
        try {
          if (source === null) fs.rmSync(file, { force: true });
          else fs.writeFileSync(file, source, "utf8");
        } catch (rollbackError) { errors.push(rollbackError); }
      }
      if (errors.length > 1) throw new AggregateError(errors, "Webview asset edit rollback failed");
      throw error;
    }
    pending.clear();
    return writes.length;
  }
  return { read, stage, commit };
}

function findRequiredWebviewAsset(webviewAssetsDir, filenamePattern, marker, description) {
  if (!fs.existsSync(webviewAssetsDir)) {
    throw new Error(`Missing webview assets directory ${webviewAssetsDir}`);
  }

  const candidates = listWebviewScriptAssets(path.dirname(path.dirname(webviewAssetsDir)))
    .filter((name) => regexpTest(filenamePattern, assetBaseName(name)));
  const matches = marker == null
    ? candidates
    : candidates.filter((name) => readWebviewAsset(webviewAssetsDir, name).includes(marker));

  if (matches.length === 0) {
    throw new Error(`Could not find ${description} in ${webviewAssetsDir}`);
  }

  return matches[0];
}

// The rspack webview wraps `vscode://codex/<method>` requests in a module such as
//   M8aW(e,t,n){n.d(t,{vF:()=>"vscode",Xb:()=>s,IF:()=>a});...
//     async function s(...e){let[t,n]=e,{params:r,select:i,signal:a,source:l,responsePriority:u}=n??{};
//       return o(t,r,i,a,l,u)}
//     async function o(e,t,n,a,s,o){let l=(await i._n.getInstance().post(`vscode://codex/${e}`,...
// Newer bundles inline `o` as an immediately invoked anonymous async function.
// There are no ESM exports between app chunks any more: injected code reaches
// the wrapper through the webpack require of a module factory, as
// `require(moduleId)[exportName]`, after loading `chunkId` when needed.
function findCodexRequestExportName(source) {
  const ID = "[A-Za-z_$][\\w$]*";
  const escape = (value) => value.replace(/\$/g, "\\$");
  const matches = [];
  for (const { id: moduleId, params, body } of rspackModules(source)) {
    const [, exportsParam, requireParam] = params;
    if (requireParam == null || !body.includes("vscode://codex/${")) continue;
    const raw = [...body.matchAll(new RegExp(
      `async function (${ID})\\(${ID}(?:,${ID})*\\)\\{let ${ID}=\\(await ${ID}(?:\\.${ID})*\\.getInstance\\(\\)\\.post\\(\`vscode://codex/\\$\\{`,
      "gu",
    ))];
    if (raw.length > 1) continue;
    const wrapperPrefix =
      `async function (${ID})\\(\\.\\.\\.(${ID})\\)\\{let\\[(${ID}),(${ID})\\]=\\2,` +
        `\\{params:(${ID}),select:(${ID}),signal:(${ID}),source:(${ID})(?:,responsePriority:(${ID}))?\\}=\\4\\?\\?\\{\\};` +
        "return ";
    const wrappers = raw.length === 1 ? [...body.matchAll(new RegExp(
      `${wrapperPrefix}${escape(raw[0][1])}\\(\\3,\\5,\\6,\\7,\\8(?:,\\9)?\\)\\}`,
      "gu",
    ))] : [];
    const inline = [...body.matchAll(new RegExp(
      `${wrapperPrefix}async function\\((${ID}(?:,${ID})*)\\)\\{`, "gu",
    ))].filter((match) => {
      const open = match.index + match[0].length - 1;
      const close = findMatchingBrace(body, open);
      if (close < 0) return false;
      const args = [match[3], match[5], match[6], match[7], match[8]];
      if (match[9] != null) args.push(match[9]);
      if (!body.startsWith(`(${args.join(",")})}`, close + 1)) return false;
      const params = match[10].split(",");
      if (params.length !== args.length || new Set(params).size !== params.length) return false;
      const inlineBody = body.slice(open + 1, close).replace(/;$/, "");
      const post = new RegExp(
        `^let (${ID})=\\(await ${ID}(?:\\.${ID})*\\.getInstance\\(\\)\\.post\\(\`vscode://codex/\\$\\{${escape(params[0])}\\}\`,JSON\\.stringify\\(${escape(params[1])}\\),`,
        "u",
      ).exec(inlineBody);
      if (post == null) return false;
      const priority = params[5] == null ? "" : `,${params[5]}`;
      const tail = `,${params[3]}${priority})).body;return ${params[2]}?${params[2]}(${post[1]}):${post[1]}`;
      if (!inlineBody.endsWith(tail)) return false;
      const sourceArg = inlineBody.slice(post[0].length, inlineBody.length - tail.length);
      return sourceArg === params[4] || sourceArg.endsWith(`(${params[4]})`);
    });
    if (raw.length !== 0 && inline.length !== 0) continue;
    wrappers.push(...inline);
    if (wrappers.length !== 1) continue;
    const exportNames = [...body.matchAll(new RegExp(
      `(?<![\\w$.])${escape(requireParam)}\\.d\\(${escape(exportsParam)},\\{(?:[^{}]*?,)?(${ID}):\\(\\)=>${escape(wrappers[0][1])}(?=[,}])`,
      "gu",
    ))];
    if (exportNames.length !== 1) continue;
    matches.push({ moduleId, exportName: exportNames[0][1] });
  }
  return matches.length === 1 ? matches[0] : null;
}

function findRspackChunkId(source) {
  const scalar = [...source.matchAll(/(?:^|[;\n])export const __rspack_esm_id=(\d+)(?=;)/g)];
  const arrays = [...source.matchAll(/(?:^|[;\n])export const __rspack_esm_ids=\[([^\]]*)\](?=;)/g)];
  if (scalar.length > 1 || arrays.length > 1 ||
      (scalar.length === 0 && arrays.length === 0) ||
      (arrays.length === 1 && !/^\d+$/.test(arrays[0][1]))) return null;
  const scalarId = scalar.length ? Number(scalar[0][1]) : null;
  const arrayId = arrays.length ? Number(arrays[0][1]) : null;
  if ((scalarId != null && !Number.isSafeInteger(scalarId)) ||
      (arrayId != null && !Number.isSafeInteger(arrayId)) ||
      (scalarId != null && arrayId != null && scalarId !== arrayId)) return null;
  return scalarId ?? arrayId;
}

function resolveCodexRequestWebviewAsset(webviewAssetsDir, edits = null) {
  if (!fs.existsSync(webviewAssetsDir)) {
    throw new Error(`Missing webview assets directory ${webviewAssetsDir}`);
  }

  const candidates = listWebviewScriptAssets(path.dirname(path.dirname(webviewAssetsDir)));
  const matches = [];
  const compatible = [];
  for (const candidate of candidates) {
    const source = edits ? edits.read(candidate) : readWebviewAsset(webviewAssetsDir, candidate);
    if (!source.includes("vscode://codex/${")) {
      if (edits && source.includes('"/codex/dictation-stream-connect-info"')) {
        const adapter = adaptRspackIpcRequest(source, candidate);
        const chunkId = adapter && findRspackChunkId(source);
        if (chunkId != null && adapter) compatible.push({ assetName: candidate, chunkId, original: source, ...adapter });
      }
      continue;
    }
    const requestModule = findCodexRequestExportName(source);
    const chunkId = findRspackChunkId(source);
    if (requestModule != null && chunkId != null) {
      if (requestModule.exportName === REQUEST_EXPORT && !verifyRspackIpcRequest(source, requestModule.moduleId)) {
        throw new Error(`Incomplete Codex IPC request adapter in ${candidate}`);
      }
      matches.push({ assetName: candidate, chunkId, ...requestModule,
        ...(requestModule.exportName === REQUEST_EXPORT ? { ipcAdapter: true } : {}) });
    }
  }

  if (matches.length > 1) {
    throw new Error(
      `Found multiple Codex request API assets (${matches.map(({ assetName }) => assetName).join(", ")})`,
    );
  }

  if (matches.length === 1) {
    return matches[0];
  }

  if (compatible.length === 1) {
    const { source, original, ...request } = compatible[0];
    edits.stage(request.assetName, original, source);
    return { ...request, ipcAdapter: true };
  }
  if (compatible.length > 1) throw new Error("Found multiple Codex IPC request clients");
  const error = new Error(`Could not find Codex request API asset in ${webviewAssetsDir}`);
  error.code = "CODEX_REQUEST_ASSET_NOT_FOUND";
  throw error;
}

function findCodexRequestWebviewAsset(webviewAssetsDir) {
  return resolveCodexRequestWebviewAsset(webviewAssetsDir);
}

function stageCodexRequestWebviewAsset(webviewAssetsDir, edits) {
  return resolveCodexRequestWebviewAsset(webviewAssetsDir, edits);
}

function findImportedAsset(webviewAssetsDir, importerAsset, description) {
  const importedAsset = readWebviewAsset(webviewAssetsDir, importerAsset).match(/from"\.\/([^"]+)"/)?.[1];
  if (!importedAsset || !fs.existsSync(path.join(webviewAssetsDir, importedAsset))) {
    throw new Error(`Could not find ${description} imported by ${importerAsset}`);
  }
  return importedAsset;
}

module.exports = {
  findWebviewAssetsContaining,
  listWebviewAssets,
  listWebviewScriptAssets,
  findCodexRequestWebviewAsset,
  createWebviewAssetEdits,
  stageCodexRequestWebviewAsset,
  findIconAsset,
  findImportedAsset,
  MAIN_PROCESS_CHUNK_PATTERN,
  findMainProcessChunks,
  findRequiredWebviewAsset,
  patchAssetFiles,
  patchUniqueAssetFile,
  readDirectoryNames,
  readWebviewAsset,
};
