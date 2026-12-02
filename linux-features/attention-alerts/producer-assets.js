"use strict";

const fs = require("node:fs"), path = require("node:path");
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { nativeChunkSupport: support } = require("../computer-use-linux/native-parent-child-relationships.js");
const { applyModernTaskOutcomeProducerSources, resolveNames } = require("./modern-producer.js");

function imports(source) {
  return [...source.matchAll(/import\{([^{}]*)\}from"\.\/([^"/]+)"/g)].flatMap(match =>
    match[1].split(",").map(entry => {
      const [exported, local = exported] = entry.split(" as ");
      return { exported, local, name: match[2], statement: match[0] };
    }));
}

function patchProducerAssets(extractedDir, { contract, patchFields }) {
  const root = path.join(extractedDir, "webview", "assets");
  const rspack = require("./rspack-producer.js").patchRspackProducerAssets(extractedDir);
  if (rspack !== null) {
    recordStrategy("task-outcome-status", rspack.reason ? "none" : rspack.changed ? "upstream" : "already-applied");
    return rspack;
  }
  const read = name => ({ name, filePath: path.join(root, name), source: fs.readFileSync(path.join(root, name), "utf8") });
  const names = fs.readdirSync(root);
  const main = names.filter(name => /^app-runtime-[^.]+\.js$/.test(name)).map(read)
    .filter(chunk => chunk.source.includes("[desktop-notifications] service starting"));
  const questions = names.filter(name => /^request-user-input-async-notifications-[^.]+\.js$/.test(name)).map(read)
    .filter(chunk => chunk.source.includes("shouldSuppress:") && chunk.source.includes("notifications.asyncQuestion"));
  const fail = reason => {
    recordStrategy("task-outcome-status", "none");
    return { matched: 0, changed: 0, reason };
  };
  if (main.length !== 1 || questions.length !== 1) return fail("notification producer owners not unique");
  const runtime = main[0], question = questions[0];
  const state = contract(runtime.source + question.source, true);
  if (state === "patched") {
    recordStrategy("task-outcome-status", "already-applied");
    return { matched: 1, changed: 0 };
  }
  if (state !== "current") return fail("partial or changed notification producer state");
  const resolved = resolveNames(runtime.source, question.source);
  if (!resolved) return fail("notification producer contracts changed");
  const questionExports = support.moduleExports(question.source)?.exported;
  const entry = imports(runtime.source).filter(binding => binding.name === question.name &&
    questionExports?.get(binding.exported) === resolved.questionService);
  if (entry.length !== 1 || !runtime.source.includes(`${entry[0].local}({scope:n,hostId:e,shouldSuppress:e=>h(e,\`question\`)`))
    return fail("async question service is not bound to notification suppression");
  let questionSource = question.source;
  const bind = (local, alias) => {
    const owners = imports(runtime.source).filter(binding => binding.local === local);
    if (owners.length !== 1) throw Error("notification primitive owner not unique");
    const owner = owners[0], chunk = read(owner.name);
    if (!support.moduleExports(chunk.source)?.exported.has(owner.exported)) throw Error("notification primitive export missing");
    const present = imports(questionSource).filter(binding => binding.name === owner.name && binding.exported === owner.exported);
    if (present.length === 1) return present[0].local;
    if (present.length !== 0 || questionSource.includes(alias)) throw Error("notification primitive import ambiguous");
    const fromOwner = imports(questionSource).filter(binding => binding.name === owner.name);
    questionSource = fromOwner.length === 0
      ? `import{${owner.exported} as ${alias}}from"./${owner.name}";` + questionSource
      : support.addImportAliases(questionSource, chunk, [[owner.exported, alias]], "Notification producer");
    return alias;
  };
  let bindings;
  try { bindings = { badge: bind(resolved.badge, "codexLinuxQuestionAttentionBridge"), hidden: bind(resolved.hidden, "codexLinuxQuestionHidden") }; }
  catch (error) { return fail(error.message); }
  const patched = applyModernTaskOutcomeProducerSources(patchFields(runtime.source), questionSource, bindings);
  if (!patched || contract(patched.main + patched.question, true) !== "patched") return fail("notification producer readback failed");
  support.validateModuleSyntax(patched.main, runtime.name, "Notification producer");
  support.validateModuleSyntax(patched.question, question.name, "Notification producer");
  support.commitNativeChunks([runtime, question], new Map([[runtime.name, patched.main], [question.name, patched.question]]), "Notification producer");
  recordStrategy("task-outcome-status", "upstream");
  return { matched: 1, changed: 2, assets: [runtime.name, question.name] };
}

module.exports = { patchProducerAssets };
