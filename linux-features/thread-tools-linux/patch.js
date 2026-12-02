"use strict";

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");

const THREAD_TOOLS_GATE = "2395575782";
// Official 26.924 exposes the thread tools as a direct app-tool group and no
// longer has the feature override this patch used to lift. Prove that native
// group semantically (unique tool-name constants, unique definitions, and one
// direct group containing all of them) before accepting it as already enabled.
const IDENT = "[A-Za-z_$][\\w$]*";

function uniqueCapture(source, pattern) {
  const matches = [...source.matchAll(pattern)];
  return matches.length === 1 ? matches[0][1] : null;
}

function escapeIdent(name) {
  return name.replace(/\$/g, "\\$");
}


function hasNativeThreadTools(source, groupSource = source, resolve = name => name) {
  if (source.includes("thread_tools") || source.includes(THREAD_TOOLS_GATE)) return false;
  const definitions = {};
  for (const tool of ["create_thread", "read_thread", "send_message_to_thread", "list_projects"]) {
    const nameVar = uniqueCapture(source, new RegExp(`(${IDENT})=\`${tool}\``, "g"));
    if (nameVar == null) return false;
    const definition = uniqueCapture(
      source,
      new RegExp(`(?<![\\w$])(${IDENT})=\\{name:${escapeIdent(nameVar)},`, "g"),
    );
    if (definition == null) return false;
    definitions[tool] = resolve(definition);
    if (definitions[tool] == null) return false;
  }
  const groups = [...groupSource.matchAll(
    new RegExp(`function ${IDENT}\\(${IDENT},\\{availableHandoffHosts:[^}]*forkThreadEnabled:[^}]*\\}=\\{\\}\\)\\{return ${IDENT}\\?\\[([^\\n]*?)\\]\\.map\\(`, "g"),
  )];
  if (groups.length !== 1) return false;
  const members = `,${groups[0][1]},`;
  const direct = (name) => members.includes(`,${name},`);
  const withModels = (name) => new RegExp(`,${IDENT}\\(${escapeIdent(name)},${IDENT}\\),`).test(members);
  return direct(definitions.list_projects) &&
    direct(definitions.read_thread) &&
    withModels(definitions.create_thread) &&
    withModels(definitions.send_message_to_thread);
}

function hasRspackNativeThreadTools(definition, group) {
  const id = definition?.id;
  const source = definition?.body;
  const body = group?.body;
  if (typeof id !== "string" || typeof source !== "string" || typeof body !== "string") return false;
  const requireName = group.params?.[2];
  const exportName = definition.params?.[1];
  const exportRequire = definition.params?.[2];
  if (!requireName || !exportName || !exportRequire) return false;
  const exportStart = source.lastIndexOf(`${exportRequire}.d(${exportName},`);
  if (exportStart < 0) return false;
  const exports = source.slice(exportStart);
  const refs = {};
  for (const tool of ["create_thread", "read_thread", "send_message_to_thread", "list_projects"]) {
    const name = uniqueCapture(source, new RegExp(`(${IDENT})="${tool}"`, "g"));
    if (!name) return false;
    const local = uniqueCapture(source, new RegExp(`(?<![\\w$])(${IDENT})=\\{name:${escapeIdent(name)},`, "g"));
    const inline = uniqueCapture(exports, new RegExp(`(?:\\{|,)(${IDENT}):\\{name:${escapeIdent(name)},`, "g"));
    const exported = local && uniqueCapture(exports, new RegExp(`(?:\\{|,)(${IDENT}):${escapeIdent(local)}(?=[,}])`, "g"));
    if (Boolean(inline) === Boolean(exported)) return false;
    refs[tool] = inline || exported;
  }
  const imports = [...body.matchAll(new RegExp(`(?<![\\w$])(${IDENT})=${escapeIdent(requireName)}\\(${JSON.stringify(id)}\\)`, "g"))];
  if (imports.length !== 1) return false;
  const alias = imports[0][1];
  const groups = [...body.matchAll(new RegExp(
    `function(?: ${IDENT})?\\(${IDENT},\\{availableHandoffHosts:[^}]*forkThreadEnabled:[^}]*\\}=\\{\\}\\)\\{return ${IDENT}\\?\\[([\\s\\S]{0,5000}?)\\]\\.map\\(`, "g",
  ))];
  if (groups.length !== 1) return false;
  const members = groups[0][1];
  return ["create_thread", "read_thread", "send_message_to_thread", "list_projects"].every(tool =>
    new RegExp(`(?<![\\w$])${escapeIdent(alias)}\\.${escapeIdent(refs[tool])}(?![\\w$])`).test(members));
}

function inspectThreadToolsAssets(extractedDir) {
  const fs = require("node:fs"), path = require("node:path");
  const root = path.join(extractedDir, "webview", "assets");
  const read = pattern => fs.readdirSync(root).filter(name => pattern.test(name)).map(name => ({
    name, source: fs.readFileSync(path.join(root, name), "utf8"),
  }));
  const tools = read(/^initialize-app-host-services-[^.]+\.js$/).filter(chunk =>
    chunk.source.includes("availableHandoffHosts:") && chunk.source.includes("forkThreadEnabled:"));
  const definitions = read(/^thread-handoff-dynamic-tool-progress-[^.]+\.js$/).filter(chunk =>
    chunk.source.includes("`create_thread`") && chunk.source.includes("`read_thread`"));
  let valid = false;
  if (tools.length === 1 && definitions.length === 1) {
    const support = require("../computer-use-linux/native-parent-child-relationships.js").nativeChunkSupport;
    const exports = support.moduleExports(definitions[0].source)?.exported ?? new Map();
    const escaped = definitions[0].name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const imports = [...tools[0].source.matchAll(new RegExp(`import\\{([^{}]*)\\}from"\\./${escaped}"`, "g"))];
    if (imports.length === 1) {
      const aliases = new Map(imports[0][1].split(",").map(entry => {
        const [name, local = name] = entry.split(" as "); return [name, local];
      }));
      valid = hasNativeThreadTools(definitions[0].source, tools[0].source, local => {
        const names = [...exports].filter(([, value]) => value === local);
        return names.length === 1 ? aliases.get(names[0][0]) : null;
      });
    }
  }
  if (!valid) {
    const { listWebviewScriptAssets } = require("../../scripts/patches/lib/assets.js");
    const modules = listWebviewScriptAssets(extractedDir).flatMap(name => {
      const source = fs.readFileSync(path.join(root, name), "utf8");
      return source.includes('"create_thread"') || source.includes("availableHandoffHosts:")
        ? rspackModules(source) : [];
    });
    const rspackDefinitions = modules.filter(module => module.body.includes('"create_thread"') &&
      module.body.includes('"read_thread"') && module.body.includes('"list_projects"'));
    const rspackGroups = modules.filter(module => module.body.includes("availableHandoffHosts:") &&
      module.body.includes("forkThreadEnabled:"));
    valid = rspackDefinitions.length === 1 && rspackGroups.length === 1 &&
      hasRspackNativeThreadTools(rspackDefinitions[0], rspackGroups[0]);
  }
  recordStrategy("thread-tools-override", valid ? "upstream-native" : "none");
  return { matched: valid ? 1 : 0, changed: 0, reason: valid ? null : "native thread-tool imports and group not proved" };
}

function applyThreadToolsLinuxPatch(source) {
  if (hasNativeThreadTools(source)) {
    recordStrategy("thread-tools-override", "upstream-native");
    return source;
  }
  recordStrategy("thread-tools-override", "none");
  console.warn(
    "WARN: Could not prove the native thread-tools contract - skipping Linux thread-tools override patch",
  );
  return source;
}

const descriptors = [
  {
    id: "thread-tools-override",
    phase: "extracted-app:post-webview",
    order: 20_760,
    ciPolicy: "optional",
    missingDescription: "current thread-tools app-initial bundle",
    skipDescription: "Linux thread-tools override patch",
    apply: inspectThreadToolsAssets,
    status: result => ({ status: result?.reason == null ? "already-applied" : "skipped-optional", reason: result?.reason }),
  },
];

module.exports = {
  THREAD_TOOLS_GATE,
  applyThreadToolsLinuxPatch,
  hasNativeThreadTools,
  hasRspackNativeThreadTools,
  inspectThreadToolsAssets,
  descriptors,
};
