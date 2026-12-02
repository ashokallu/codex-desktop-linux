"use strict";

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { escapeRegExp, findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");

const AUTOMATION_READ_PROJECTION_MARKER = "codexLinuxAutomationReadProjectionV1";
const AUTOMATION_READ_VIEW_MARKER = "codexLinuxAutomationReadViewHandlerV1";
const AUTOMATION_READ_HELPER = "codexLinuxAutomationReadById";
const AUTOMATION_READ_ITEM = "codexLinuxAutomationItem";

const ID = "[A-Za-z_$][\\w$]*";
// The current bundle reaches its schema library through member expressions
// such as `I.string()`, so library references are matched as member paths.
const MEMBER = "[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*";

// Official 26.915 moved automation tool execution out of the webview and into
// the main process, so this contract now spans two sources. Both sides are
// derived structurally: the minified identifiers around them have been renamed
// by every upstream release so far, while the surrounding shapes have not.

// --- main bundle: automation tool response helper ---------------------------
const RESPONSE_HELPER_PATTERN = new RegExp(
  `text:(${ID})==null\\?\`Rendered automation card in the app\\.\`:` +
    "\\1\\.mode===`create`\\?`Created automation in the app\\.`:" +
    "\\1\\.mode===`update`\\?`Updated automation in the app\\.`:" +
    "\\1\\.deleteStatus===`not_found`\\?`Automation already does not exist in the app\\.`:" +
    "`Deleted automation in the app\\.`",
  "g",
);

// --- main bundle: unhandled-mode fall-through, pinned to the failure helper
// that upstream declares immediately after the tool handler closes. Anchoring
// both keeps the injected reader at the handler's own scope, where the store
// namespace is visible and not shadowed by the handler's own parameters.
const TOOL_FALLTHROUGH_PATTERN = new RegExp(
  `return\\{response:(${ID})\\(\\)\\}\\}function (${ID})\\((${ID})\\)\\{` +
    "return\\{response:\\{contentItems:\\[\\{type:`inputText`,text:\\3\\}\\],success:!1\\}\\}\\}",
  "g",
);

// --- main bundle: the handler's validated-arguments identifier -------------
const TOOL_ARGUMENTS_PATTERN = new RegExp(`if\\((${ID})\\.mode===\`delete\`\\)\\{`, "g");

// --- current bundle style -------------------------------------------------
// Upstream changed its minifier conventions after 26.915: strings are
// double-quoted, comparisons put the constant first, and null checks are
// inverted. Each contract below is the current-bundle spelling of the same
// shape; a bundle that matches neither spelling is left untouched.
const RESPONSE_HELPER_PATTERN_QUOTED = new RegExp(
  `text:null==(${ID})\\?"Rendered automation card in the app\\.":` +
    '"create"===\\1\\.mode\\?"Created automation in the app\\.":' +
    '"update"===\\1\\.mode\\?"Updated automation in the app\\.":' +
    '"not_found"!==\\1\\.deleteStatus\\?"Deleted automation in the app\\.":' +
    '"Automation already does not exist in the app\\."',
  "g",
);
const TOOL_FALLTHROUGH_PATTERN_QUOTED = new RegExp(
  `return\\{response:(${ID})\\(\\)\\}\\}function (${ID})\\((${ID})\\)\\{` +
    'return\\{response:\\{contentItems:\\[\\{type:"inputText",text:\\3\\}\\],success:!1\\}\\}\\}',
  "g",
);
const TOOL_ARGUMENTS_PATTERN_QUOTED = new RegExp(`if\\("delete"===(${ID})\\.mode\\)\\{`, "g");
// The current handler is an immediately invoked function inside the guarded
// local-automation method. Keep both upstream host and migration guards ahead
// of the injected view branch.
const TOOL_INLINE_HEADER_PATTERN_QUOTED = new RegExp(
  `#(${ID})\\((${ID}),(${ID})\\)\\{return \\2\\.hostId!==${MEMBER}\\?` +
    'Promise\\.resolve\\(\\{response:\\{success:!1,contentItems:\\[\\{type:"inputText",text:"Automations are only supported for local threads\\."\\}\\]\\}\\}\\):' +
    'this\\.habitatAutomationsService\\?\\.isLocalMigrationActive\\(\\)\\?' +
    'Promise\\.resolve\\(\\{response:\\{success:!1,contentItems:\\[\\{type:"inputText",text:"Local automation changes must use the Automations app after migration consent\\."\\}\\]\\}\\}\\):' +
    `async function\\((${ID}),\\{threadId:(${ID}),argumentsValue:(${ID})\\},(${ID})\\)\\{`,
  "g",
);
const TOOL_FAILURE_HELPER_PATTERN_QUOTED = new RegExp(
  `function (${ID})\\((${ID})\\)\\{return\\{response:\\{contentItems:\\[\\{type:"inputText",text:\\2\\}\\],success:!1\\}\\}\\}`,
  "g",
);
const STORE_READ_PATTERN_QUOTED = new RegExp(
  `async\\s*#(${ID})\\((${ID}),(${ID})\\)\\{\\3\\?\\.assertCurrent\\(\\);` +
    `let\\{item:(${ID}),status:(${ID})\\}=this\\.habitatAutomationsService\\?` +
    `await this\\.habitatAutomationsService\\.delete\\(\\2\\):` +
    `\\{item:\\(0,(${ID})\\.(${ID})\\)\\(\\2\\),status:\\(0,(${ID})\\.(${ID})\\)\\(\\2\\)\\},`,
  "g",
);
const STORE_READ_RPC_PATTERN = new RegExp(
  `async\\s*#(${ID})\\((${ID}),(${ID})\\)\\{\\3\\?\\.assertCurrent\\(\\);` +
    `let\\{item:(${ID}),status:(${ID})\\}=this\\.habitatAutomationsService\\?` +
    `await this\\.habitatAutomationsService\\.delete\\(\\2\\):` +
    `\\{item:await (${ID})\\.(${ID})\\.automations\\.getAutomation\\(\\2\\),status:await \\6\\.\\7\\.automations\\.deleteAutomation\\(\\2\\)\\},`,
  "g",
);

// --- main bundle: the store namespace and its public get-by-id -------------
// Read off the automation service's delete path, which reads the item by id
// before removing it and classifies the removal status.
const STORE_READ_PATTERN = new RegExp(
  `async#(${ID})\\((${ID}),(${ID})\\)\\{\\3\\?\\.assertCurrent\\(\\);` +
    `let (${ID})=(${ID})\\.(${ID})\\(\\2\\),(${ID})=\\5\\.(${ID})\\(\\2\\),` +
    "(" + ID + ")=\\7===`deleted`",
  "g",
);
const STORE_READ_PATTERN_V2 = new RegExp(
  `async#(${ID})\\((${ID}),(${ID})\\)\\{\\3\\?\\.assertCurrent\\(\\);` +
    `let\\{item:(${ID}),status:(${ID})\\}=this\\.habitatAutomationsService\\?` +
    `await this\\.habitatAutomationsService\\.delete\\(\\2\\):` +
    `\\{item:(${ID})\\.(${ID})\\(\\2\\),status:\\6\\.(${ID})\\(\\2\\)\\},` +
    `(${ID})=\\5===\\x60deleted\\x60`,
  "g",
);

// --- webview asset: structured result schema ------------------------------
function resultSchemaPattern(patched) {
  const modes = patched
    ? "\\[`view`,`create`,`update`,`delete`\\]"
    : "\\[`create`,`update`,`delete`\\]";
  const extra = patched
    ? `exists:(${ID})\\(\\)\\.optional\\(\\),` +
      "status:\\4\\(\\[`ACTIVE`,`PAUSED`\\]\\)\\.optional\\(\\)," +
      "hasNextRun:\\5\\(\\)\\.optional\\(\\),"
    : "";
  return new RegExp(
    `(${ID})=(${ID})\\(\\{automationId:(${ID})\\(\\)\\.trim\\(\\)\\.min\\(1\\),` +
      `mode:(${ID})\\(${modes}\\)\\.optional\\(\\),` +
      extra +
      "deleteStatus:\\4\\(\\[`deleted`,`not_found`\\]\\)\\.optional\\(\\)," +
      `snapshot:(${ID})\\.nullable\\(\\)\\.optional\\(\\)\\}\\)\\.strip\\(\\)`,
    "g",
  );
}

// --- webview asset: conversation-item projection ---------------------------
function conversationProjectionPattern(patched) {
  const extra = patched ? "exists:\\1\\.exists,status:\\1\\.status,hasNextRun:\\1\\.hasNextRun," : "";
  return new RegExp(
    `result:(${ID})==null\\?null:\\{automationId:\\1\\.automationId,mode:\\1\\.mode\\?\\?null,` +
      extra +
      "deleteStatus:\\1\\.deleteStatus,snapshot:\\1\\.snapshot\\}",
    "g",
  );
}

// --- current bundle style: webview asset ---------------------------------
function resultSchemaPatternQuoted(patched) {
  const modes = patched
    ? "\\[\"view\",\"create\",\"update\",\"delete\"\\]"
    : "\\[\"create\",\"update\",\"delete\"\\]";
  const extra = patched
    ? `exists:(${MEMBER})\\(\\)\\.optional\\(\\),` +
      "status:\\4\\(\\[\"ACTIVE\",\"PAUSED\"\\]\\)\\.optional\\(\\)," +
      "hasNextRun:\\5\\(\\)\\.optional\\(\\),"
    : "";
  return new RegExp(
    `(${MEMBER})=(${MEMBER})\\(\\{automationId:(${MEMBER})\\(\\)\\.trim\\(\\)\\.min\\(1\\),` +
      `mode:(${MEMBER})\\(${modes}\\)\\.optional\\(\\),` +
      extra +
      "deleteStatus:\\4\\(\\[\"deleted\",\"not_found\"\\]\\)\\.optional\\(\\)," +
      `snapshot:(${MEMBER})\\.nullable\\(\\)\\.optional\\(\\)\\}\\)\\.strip\\(\\)${patched ? `\\/\\*${AUTOMATION_READ_PROJECTION_MARKER}\\*\\/` : ""}`,
    "g",
  );
}

function conversationProjectionPatternQuoted(patched) {
  const extra = patched
    ? "exists:\\1\\.exists,status:\\1\\.status,hasNextRun:\\1\\.hasNextRun,"
    : "";
  return new RegExp(
    `result:null==(${ID})\\?null:\\{automationId:\\1\\.automationId,mode:\\1\\.mode\\?\\?null,` +
      extra +
      "deleteStatus:\\1\\.deleteStatus,snapshot:\\1\\.snapshot\\}",
    "g",
  );
}

// The current bundle builds its boolean schema through a member of the same
// schema library the result schema uses. The library is only provable when
// the module id bound to it inside its own module scope is also bound to an
// identifier that builds a boolean schema somewhere in the same asset.
const MODULE_SCOPE_PATTERN = /[,{]([A-Za-z0-9_$]{2,12})\(e,t,n\)\{/g;
const MODULE_BINDING_PATTERN = /([A-Za-z_$][\w$]*)=n\("([^"]+)"\)/g;

function moduleScopes(source) {
  const modules = rspackModules(source);
  if (modules.length > 0) return modules.map(module => {
    const bindings = new Map();
    const requireName = module.params[2];
    if (requireName) {
      const pattern = new RegExp(`(${ID})=${escapeRegExp(requireName)}\\("([^"]+)"\\)`, "g");
      for (const match of module.body.slice(0, 2048).matchAll(pattern)) bindings.set(match[1], match[2]);
    }
    return { start: module.start, body: module.body, bindings };
  });
  const scopes = [];
  for (const match of source.matchAll(MODULE_SCOPE_PATTERN)) {
    const bodyStart = match.index + match[0].length - 1;
    const bodyEnd = findMatchingBrace(source, bodyStart);
    if (bodyEnd === -1) continue;
    const header = source.slice(bodyStart + 1, Math.min(bodyStart + 2048, bodyEnd));
    const bindings = new Map();
    for (const binding of header.matchAll(MODULE_BINDING_PATTERN)) {
      bindings.set(binding[1], binding[2]);
    }
    scopes.push({ start: match.index, body: source.slice(bodyStart, bodyEnd + 1), bindings });
  }
  return scopes;
}

function scopeAt(scopes, index) {
  let found = null;
  for (const scope of scopes) {
    if (scope.start > index) break;
    found = scope;
  }
  return found;
}

function booleanLibraryFactory(scopes, index, library) {
  const scope = scopeAt(scopes, index);
  const moduleId = scope?.bindings.get(library);
  if (moduleId == null) return null;
  const evidence = new Map();
  for (const other of scopes) {
    for (const [identifier, bound] of other.bindings) {
      if (bound !== moduleId) continue;
      if (other.body.includes(`${identifier}.boolean(`)) return `${library}.boolean`;
      const pattern = new RegExp(`(?:\\{|,)(?<field>writable|enabled):${escapeRegExp(identifier)}\\.(?<factory>${ID})\\(\\)`, "g");
      for (const { groups } of other.body.matchAll(pattern)) {
        if (!evidence.has(groups.factory)) evidence.set(groups.factory, new Set());
        evidence.get(groups.factory).add(groups.field);
      }
    }
  }
  const factories = [...evidence].filter(([, fields]) => fields.size === 2);
  return factories.length === 1 ? `${library}.${factories[0][0]}` : null;
}

// The result schema carries no boolean field of its own, so the schema
// library's boolean factory is read off the MCP tool-annotation booleans in
// the same bundle. Those four field names are fixed by the MCP specification.
const BOOLEAN_ANNOTATION_FIELDS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];

// The structured result schema is located by content needles so the descriptor
// keeps working when the chunk file name changes between upstream releases.
const AUTOMATION_READ_PROJECTION_ASSET_NEEDLES = ["automationId:", "deleteStatus:"];

function countOccurrences(source, needle) {
  return source.split(needle).length - 1;
}

function uniqueMatch(source, pattern) {
  const matches = [];
  const regex = new RegExp(pattern.source, pattern.flags);
  regex.lastIndex = 0;
  let match;
  while ((match = regex.exec(source)) != null) {
    matches.push(match);
    if (matches.length > 1) return null;
  }
  return matches.length === 1 ? matches[0] : null;
}

function booleanSchemaFactory(source) {
  const factories = BOOLEAN_ANNOTATION_FIELDS.map((field) => {
    const match = uniqueMatch(source, new RegExp(`${field}:(${ID})\\(\\)`, "g"));
    return match == null ? null : match[1];
  });
  const [factory] = factories;
  if (factory == null) return null;
  return factories.every((candidate) => candidate === factory) ? factory : null;
}

function templateReadProjectionPoints(source, patched = false) {
  const schema = uniqueMatch(source, resultSchemaPattern(patched));
  if (schema == null) return null;
  const projection = uniqueMatch(source, conversationProjectionPattern(patched));
  if (projection == null) return null;
  const boolean = patched ? schema[5] : booleanSchemaFactory(source);
  if (boolean == null) return null;

  const [, schemaVar, object, string, enumerated] = schema;
  const snapshot = patched ? schema[6] : schema[5];

  const unpatchedSchema =
    `${schemaVar}=${object}({automationId:${string}().trim().min(1),` +
    `mode:${enumerated}([\`create\`,\`update\`,\`delete\`]).optional(),` +
    `deleteStatus:${enumerated}([\`deleted\`,\`not_found\`]).optional(),` +
    `snapshot:${snapshot}.nullable().optional()}).strip()`;
  const patchedSchema =
    `${schemaVar}=${object}({automationId:${string}().trim().min(1),` +
    `mode:${enumerated}([\`view\`,\`create\`,\`update\`,\`delete\`]).optional(),` +
    `exists:${boolean}().optional(),` +
    `status:${enumerated}([\`ACTIVE\`,\`PAUSED\`]).optional(),` +
    `hasNextRun:${boolean}().optional(),` +
    `deleteStatus:${enumerated}([\`deleted\`,\`not_found\`]).optional(),` +
    `snapshot:${snapshot}.nullable().optional()}).strip()/*${AUTOMATION_READ_PROJECTION_MARKER}*/`;

  const result = projection[1];
  const unpatchedProjection =
    `result:${result}==null?null:{automationId:${result}.automationId,mode:${result}.mode??null,` +
    `deleteStatus:${result}.deleteStatus,snapshot:${result}.snapshot}`;
  const patchedProjection =
    `result:${result}==null?null:{automationId:${result}.automationId,mode:${result}.mode??null,` +
    `exists:${result}.exists,status:${result}.status,hasNextRun:${result}.hasNextRun,` +
    `deleteStatus:${result}.deleteStatus,snapshot:${result}.snapshot}`;

  return [
    ["result schema", unpatchedSchema, patchedSchema],
    ["conversation projection", unpatchedProjection, patchedProjection],
  ];
}

function templateReadViewPoints(source, patched = false) {
  const oldStore = uniqueMatch(source, STORE_READ_PATTERN);
  const newStore = uniqueMatch(source, STORE_READ_PATTERN_V2);
  if (oldStore != null && newStore != null) return null;
  const store = oldStore ?? newStore;
  if (store == null) return null;
  const args = uniqueMatch(source, TOOL_ARGUMENTS_PATTERN);
  if (args == null) return null;
  const response = uniqueMatch(source, RESPONSE_HELPER_PATTERN);
  const fallthrough = uniqueMatch(source, TOOL_FALLTHROUGH_PATTERN);
  if (patched) {
    if (response != null || fallthrough != null) return null;
  } else if (response == null || fallthrough == null) {
    return null;
  }

  const namespace = oldStore != null ? store[5] : store[6];
  const readById = oldStore != null ? store[6] : store[7];
  const argumentsVar = args[1];

  const responseVar = patched ? null : response[1];
  const responseBefore = patched ? null : response[0];
  const responseAfter = patched
    ? null
    : `text:${responseVar}==null?\`Rendered automation card in the app.\`:` +
      `${responseVar}.mode===\`view\`?${responseVar}.exists===!1?` +
      "`Automation does not exist in the app.`:`Read automation state from the app.`:" +
      `${responseVar}.mode===\`create\`?\`Created automation in the app.\`:` +
      `${responseVar}.mode===\`update\`?\`Updated automation in the app.\`:` +
      `${responseVar}.deleteStatus===\`not_found\`?\`Automation already does not exist in the app.\`:` +
      "`Deleted automation in the app.`";

  const fallthroughBefore = patched ? null : fallthrough[0];
  const responseHelper = patched ? null : fallthrough[1];
  const failureHelper = patched ? null : fallthrough[2];
  const failureParam = patched ? null : fallthrough[3];
  const fallthroughAfter = patched
    ? null
    : `if(${argumentsVar}.mode===\`view\`){` +
      `let ${AUTOMATION_READ_ITEM}=${AUTOMATION_READ_HELPER}(${argumentsVar}.id??\`\`);` +
      `return{response:${responseHelper}(${AUTOMATION_READ_ITEM}==null?` +
      `{automationId:${argumentsVar}.id??\`\`,mode:\`view\`,exists:!1,snapshot:null}:` +
      `{automationId:${AUTOMATION_READ_ITEM}.id??${argumentsVar}.id??\`\`,mode:\`view\`,exists:!0,` +
      `kind:${AUTOMATION_READ_ITEM}.kind,name:${AUTOMATION_READ_ITEM}.name,` +
      `status:${AUTOMATION_READ_ITEM}.status,rrule:${AUTOMATION_READ_ITEM}.rrule,` +
      `hasNextRun:${AUTOMATION_READ_ITEM}.nextRunAt!=null,` +
      `snapshot:{kind:${AUTOMATION_READ_ITEM}.kind,name:${AUTOMATION_READ_ITEM}.name,` +
      `rrule:${AUTOMATION_READ_ITEM}.rrule}})}}` +
      `return{response:${responseHelper}()}}` +
      `function ${AUTOMATION_READ_HELPER}(e){try{return ${namespace}.${readById}(e)??null}catch{return null}}` +
      `/*${AUTOMATION_READ_VIEW_MARKER}*/` +
      `function ${failureHelper}(${failureParam}){` +
      `return{response:{contentItems:[{type:\`inputText\`,text:${failureParam}}],success:!1}}}`;

  if (patched) return [];
  return [
    ["response helper", responseBefore, responseAfter],
    ["view handler", fallthroughBefore, fallthroughAfter],
  ];
}

function quotedReadProjectionPoints(source, patched = false) {
  const schema = uniqueMatch(source, resultSchemaPatternQuoted(patched));
  if (schema == null) return null;
  const projection = uniqueMatch(source, conversationProjectionPatternQuoted(patched));
  if (projection == null) return null;
  let booleanCall;
  if (patched) {
    booleanCall = schema[5];
  } else {
    const library = booleanLibraryFactory(
      moduleScopes(source),
      schema.index,
      schema[2].split(".")[0],
    );
    if (library == null) return null;
    booleanCall = library;
  }

  const [, schemaVar, object, string, enumerated] = schema;
  const snapshot = patched ? schema[6] : schema[5];

  const unpatchedSchema =
    `${schemaVar}=${object}({automationId:${string}().trim().min(1),` +
    `mode:${enumerated}(["create","update","delete"]).optional(),` +
    `deleteStatus:${enumerated}(["deleted","not_found"]).optional(),` +
    `snapshot:${snapshot}.nullable().optional()}).strip()`;
  const patchedSchema =
    `${schemaVar}=${object}({automationId:${string}().trim().min(1),` +
    `mode:${enumerated}(["view","create","update","delete"]).optional(),` +
    `exists:${booleanCall}().optional(),` +
    `status:${enumerated}(["ACTIVE","PAUSED"]).optional(),` +
    `hasNextRun:${booleanCall}().optional(),` +
    `deleteStatus:${enumerated}(["deleted","not_found"]).optional(),` +
    `snapshot:${snapshot}.nullable().optional()}).strip()/*${AUTOMATION_READ_PROJECTION_MARKER}*/`;

  const result = projection[1];
  const unpatchedProjection =
    `result:null==${result}?null:{automationId:${result}.automationId,mode:${result}.mode??null,` +
    `deleteStatus:${result}.deleteStatus,snapshot:${result}.snapshot}`;
  const patchedProjection =
    `result:null==${result}?null:{automationId:${result}.automationId,mode:${result}.mode??null,` +
    `exists:${result}.exists,status:${result}.status,hasNextRun:${result}.hasNextRun,` +
    `deleteStatus:${result}.deleteStatus,snapshot:${result}.snapshot}`;

  return [
    ["result schema", unpatchedSchema, patchedSchema],
    ["conversation projection", unpatchedProjection, patchedProjection],
  ];
}

function quotedReadViewPoints(source, patched = false) {
  const store = uniqueMatch(source, STORE_READ_PATTERN_QUOTED);
  if (store == null) return null;
  const args = uniqueMatch(source, TOOL_ARGUMENTS_PATTERN_QUOTED);
  if (args == null) return null;
  const response = uniqueMatch(source, RESPONSE_HELPER_PATTERN_QUOTED);
  const fallthrough = uniqueMatch(source, TOOL_FALLTHROUGH_PATTERN_QUOTED);
  if (patched) {
    if (response != null || fallthrough != null || !source.includes(`/*${AUTOMATION_READ_VIEW_MARKER}*/function `)) return null;
  } else if (response == null || fallthrough == null) {
    return null;
  }

  const namespace = store[6];
  const readById = store[7];
  const argumentsVar = args[1];

  const responseVar = patched ? null : response[1];
  const responseBefore = patched ? null : response[0];
  const responseAfter = patched
    ? null
    : `text:null==${responseVar}?"Rendered automation card in the app.":` +
      `"view"===${responseVar}.mode?(${responseVar}.exists===!1?` +
      '"Automation does not exist in the app.":"Read automation state from the app."):' +
      `"create"===${responseVar}.mode?"Created automation in the app.":` +
      `"update"===${responseVar}.mode?"Updated automation in the app.":` +
      `"not_found"!==${responseVar}.deleteStatus?"Deleted automation in the app.":` +
      '"Automation already does not exist in the app."';

  const fallthroughBefore = patched ? null : fallthrough[0];
  const responseHelper = patched ? null : fallthrough[1];
  const failureHelper = patched ? null : fallthrough[2];
  const failureParam = patched ? null : fallthrough[3];
  const fallthroughAfter = patched
    ? null
    : `if("view"===${argumentsVar}.mode){` +
      `let ${AUTOMATION_READ_ITEM}=${AUTOMATION_READ_HELPER}(${argumentsVar}.id??"");` +
      `return{response:${responseHelper}(${AUTOMATION_READ_ITEM}==null?` +
      `{automationId:${argumentsVar}.id??"",mode:"view",exists:!1,snapshot:null}:` +
      `{automationId:${AUTOMATION_READ_ITEM}.id??${argumentsVar}.id??"",mode:"view",exists:!0,` +
      `kind:${AUTOMATION_READ_ITEM}.kind,name:${AUTOMATION_READ_ITEM}.name,` +
      `status:${AUTOMATION_READ_ITEM}.status,rrule:${AUTOMATION_READ_ITEM}.rrule,` +
      `hasNextRun:${AUTOMATION_READ_ITEM}.nextRunAt!=null,` +
      `snapshot:{kind:${AUTOMATION_READ_ITEM}.kind,name:${AUTOMATION_READ_ITEM}.name,` +
      `rrule:${AUTOMATION_READ_ITEM}.rrule}})}}` +
      `return{response:${responseHelper}()}}` +
      `function ${AUTOMATION_READ_HELPER}(e){try{return(0,${namespace}.${readById})(e)??null}catch{return null}}` +
      `/*${AUTOMATION_READ_VIEW_MARKER}*/` +
      `function ${failureHelper}(${failureParam}){` +
      `return{response:{contentItems:[{type:"inputText",text:${failureParam}}],success:!1}}}`;

  if (patched) return [];
  return [
    ["response helper", responseBefore, responseAfter],
    ["view handler", fallthroughBefore, fallthroughAfter],
  ];
}

function quotedInlineReadViewPoints(source, patched = false) {
  const legacyStores = [...source.matchAll(STORE_READ_PATTERN_QUOTED)];
  const rpcStores = [...source.matchAll(STORE_READ_RPC_PATTERN)];
  const stores = [...legacyStores, ...rpcStores];
  const store = stores.length === 1 ? stores[0] : null;
  const rpc = rpcStores.length === 1;
  const args = uniqueMatch(source, TOOL_ARGUMENTS_PATTERN_QUOTED);
  const header = uniqueMatch(source, TOOL_INLINE_HEADER_PATTERN_QUOTED);
  const failure = uniqueMatch(source, TOOL_FAILURE_HELPER_PATTERN_QUOTED);
  if (store == null || args == null || header == null || failure == null) return null;

  const namespace = store[6];
  const readById = store[7];
  const argumentsVar = args[1];
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let enclosingClass = null;
  for (const match of source.matchAll(new RegExp(`\\bclass (${ID}) extends ${MEMBER}\\{`, "g"))) {
    if (match.index > Math.min(store.index, header.index)) break;
    enclosingClass = match;
  }
  const classOpen = enclosingClass == null ? -1 : enclosingClass.index + enclosingClass[0].length - 1;
  if (
    classOpen === -1 || findMatchingBrace(source, classOpen) < Math.max(store.index, header.index) ||
    [enclosingClass[1], store[2], store[3], store[4], store[5]].includes(namespace)
  ) return null;
  const open = header.index + header[0].length - 1;
  const close = findMatchingBrace(source, open);
  if (close === -1) return null;
  const body = source.slice(open + 1, close);
  const parse = new RegExp(
    `^let (${ID})=(${MEMBER})\\.safeParse\\(${escape(header[6])}\\);if\\(!\\1\\.success\\)return (${ID})\\(`,
  ).exec(body);
  // The namespace must be inherited from the delete method's module scope.
  // Reject any existing use in the IIFE, including a destructuring binding;
  // after patching it occurs exactly once in our generated helper.
  const namespaceUses = [...body.matchAll(new RegExp(`(?:^|[^\\w$])${escape(namespace)}(?![\\w$])`, "g"))].length;
  if (
    parse == null || parse[3] !== failure[1] ||
    countOccurrences(body, `let ${argumentsVar}=${parse[1]}.data;`) !== 1 ||
    countOccurrences(body, args[0]) !== 1 ||
    ["e", header[2], header[3], header[4], header[5], header[6], header[7], parse[1], argumentsVar].includes(namespace) ||
    namespaceUses !== (patched ? 1 : 0)
  ) return null;

  const suffix = new RegExp(
    `^\\(${escape(header[3])},${escape(header[2])},(${ID})=>\\1 instanceof ${ID}\\?\\1\\.message:null\\)`,
  ).exec(source.slice(close + 1));
  const methodOpen = source.indexOf("{", header.index);
  if (suffix == null || findMatchingBrace(source, methodOpen) !== close + 1 + suffix[0].length) return null;

  const endPattern = patched
    ? new RegExp(`return/\\*${AUTOMATION_READ_VIEW_MARKER}\\*/\\{response:(${ID})\\(\\)\\}$`)
    : new RegExp(`return\\{response:(${ID})\\(\\)\\}$`);
  const end = endPattern.exec(body);
  if (end == null) return null;
  const responseHelper = end[1];
  const responseHead = uniqueMatch(
    source,
    new RegExp(`function ${escape(responseHelper)}\\((${ID})\\)\\{return\\{contentItems:\\[\\{type:"inputText",`, "g"),
  );
  if (responseHead == null) return null;
  const responseVar = responseHead[1];
  const responseStart = responseHead.index + responseHead[0].length;
  const responseText = source.slice(responseStart, responseStart + 1600);
  const createBranch = `"create"===${responseVar}.mode?`;
  const viewBranch = `"view"===${responseVar}.mode?(${responseVar}.exists===!1?` +
    '"Automation does not exist in the app.":"Read automation state from the app."):';
  const responsePattern = new RegExp("^" + RESPONSE_HELPER_PATTERN_QUOTED.source.replace(
    "Created automation in the app\\.", 'Created automation in the app\\.(?: [^"\\r\\n]{1,600})?',
  ));
  const unpatchedResponse = patched ? responseText.replace(viewBranch, "") : responseText;
  const response = responsePattern.exec(unpatchedResponse);
  if (response == null || response[1] !== responseVar) return null;
  const responseAfter = response[0].replace(createBranch, () => viewBranch + createBranch);
  const helper = rpc
    ? `async function ${AUTOMATION_READ_HELPER}(e){return(await ${namespace}.${readById}.automations.getAutomation(e))??null}`
    : `function ${AUTOMATION_READ_HELPER}(e){try{return(0,${namespace}.${readById})(e)??null}catch{return null}}`;
  const read = `${rpc ? "await " : ""}${AUTOMATION_READ_HELPER}(${argumentsVar}.id??"")`;
  const viewOpen = rpc ? "try{" : "";
  const viewClose = rpc ? `}catch{return ${failure[1]}("Could not read automation state from the app.")}` : "";
  const branch =
    `if("view"===${argumentsVar}.mode){${viewOpen}` +
    `let ${AUTOMATION_READ_ITEM}=${read};` +
    `return{response:${responseHelper}(${AUTOMATION_READ_ITEM}==null?` +
    `{automationId:${argumentsVar}.id??"",mode:"view",exists:!1,snapshot:null}:` +
    `{automationId:${AUTOMATION_READ_ITEM}.id??${argumentsVar}.id??"",mode:"view",exists:!0,` +
    `kind:${AUTOMATION_READ_ITEM}.kind,name:${AUTOMATION_READ_ITEM}.name,` +
    `status:${AUTOMATION_READ_ITEM}.status,rrule:${AUTOMATION_READ_ITEM}.rrule,` +
    `hasNextRun:${AUTOMATION_READ_ITEM}.nextRunAt!=null,` +
    `snapshot:{kind:${AUTOMATION_READ_ITEM}.kind,name:${AUTOMATION_READ_ITEM}.name,` +
    `rrule:${AUTOMATION_READ_ITEM}.rrule}})}${viewClose}}`;
  const fallthroughBefore = `return{response:${responseHelper}()}}${suffix[0]}`;
  const fallthroughAfter = `${helper}${branch}return/*${AUTOMATION_READ_VIEW_MARKER}*/{response:${responseHelper}()}}${suffix[0]}`;

  if (patched) {
    if (countOccurrences(source, responseAfter) !== 1 ||
        !source.startsWith(responseAfter, responseStart) ||
        countOccurrences(source, fallthroughAfter) !== 1) return null;
    return [];
  }
  return [
    ["response helper", response[0], responseAfter],
    ["inline view handler", fallthroughBefore, fallthroughAfter],
  ];
}

const READ_PROJECTION_STYLES = [templateReadProjectionPoints, quotedReadProjectionPoints];
const READ_VIEW_STYLES = [templateReadViewPoints, quotedReadViewPoints, quotedInlineReadViewPoints];

function automationReadProjectionPoints(source, patched = false) {
  for (const style of READ_PROJECTION_STYLES) {
    const points = style(source, patched);
    if (points != null) return points;
  }
  return null;
}

function automationReadViewPoints(source, patched = false) {
  for (const style of READ_VIEW_STYLES) {
    const points = style(source, patched);
    if (points != null) return points;
  }
  return null;
}

function applyPatchPoints({ source, marker, points, describe, strategy }) {
  const markerCount = countOccurrences(source, marker);
  if (markerCount > 1) {
    console.warn(`WARN: ${describe} marker is ambiguous - skipping patch`);
    recordStrategy(strategy, "none");
    return source;
  }
  if (markerCount === 1) {
    if (points(source, true) != null) {
      recordStrategy(strategy, "already-applied");
      return source;
    }
    console.warn(`WARN: ${describe} marker has incomplete postconditions - skipping patch`);
    recordStrategy(strategy, "none");
    return source;
  }

  const patchPoints = points(source);
  if (patchPoints == null) {
    console.warn(`WARN: ${describe} contract could not be derived - skipping patch`);
    recordStrategy(strategy, "none");
    return source;
  }
  const mismatches = patchPoints
    .map(([label, before]) => [label, countOccurrences(source, before)])
    .filter(([, count]) => count !== 1);
  if (mismatches.length > 0) {
    console.warn(
      `WARN: ${describe} contract changed (${mismatches
        .map(([label, count]) => `${label}=${count}`)
        .join(", ")}) - skipping patch`,
    );
    recordStrategy(strategy, "none");
    return source;
  }

  let patched = source;
  for (const [, before, after] of patchPoints) {
    patched = patched.replace(before, () => after);
  }
  if (
    countOccurrences(patched, marker) !== 1 ||
    patchPoints.some(
      ([, before, after]) =>
        countOccurrences(patched, before) !== 0 || countOccurrences(patched, after) !== 1,
    )
  ) {
    console.warn(`WARN: ${describe} postconditions failed - skipping patch`);
    recordStrategy(strategy, "none");
    return source;
  }
  recordStrategy(strategy, "upstream");
  return patched;
}

function matchesAutomationReadProjectionContract(source) {
  if (typeof source !== "string") return false;
  if (countOccurrences(source, AUTOMATION_READ_PROJECTION_MARKER) === 1) {
    return automationReadProjectionPoints(source, true) != null;
  }
  return automationReadProjectionPoints(source) != null;
}

function applyAutomationReadProjectionPatch(source) {
  if (typeof source !== "string") {
    recordStrategy("automation-read-projection", "none");
    return source;
  }
  return applyPatchPoints({
    source,
    marker: AUTOMATION_READ_PROJECTION_MARKER,
    points: automationReadProjectionPoints,
    describe: "Automation read projection",
    strategy: "automation-read-projection",
  });
}

function matchesAutomationReadViewContract(source) {
  if (typeof source !== "string") return false;
  if (countOccurrences(source, AUTOMATION_READ_VIEW_MARKER) === 1) {
    return automationReadViewPoints(source, true) != null;
  }
  return automationReadViewPoints(source) != null;
}

function applyAutomationReadViewPatch(source) {
  if (typeof source !== "string") {
    recordStrategy("automation-read-view-handler", "none");
    return source;
  }
  return applyPatchPoints({
    source,
    marker: AUTOMATION_READ_VIEW_MARKER,
    points: automationReadViewPoints,
    describe: "Automation read view handler",
    strategy: "automation-read-view-handler",
  });
}

module.exports = {
  AUTOMATION_READ_PROJECTION_ASSET_NEEDLES,
  AUTOMATION_READ_HELPER,
  AUTOMATION_READ_PROJECTION_MARKER,
  AUTOMATION_READ_VIEW_MARKER,
  applyAutomationReadProjectionPatch,
  applyAutomationReadViewPatch,
  automationReadProjectionPoints,
  automationReadViewPoints,
  matchesAutomationReadProjectionContract,
  matchesAutomationReadViewContract,
};
