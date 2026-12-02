"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const descriptors = require("./patch.js");
const { findMainProcessChunks } = require("../../scripts/patches/lib/assets.js");

function signedChunks() {
  const mainProcess = findMainProcessChunks(process.env.CODEX_SIGNED_EXTRACTED_APP);
  assert(mainProcess, "Expected the verified main-process chunks");
  return mainProcess.chunks.map(name => {
    const file = path.join(mainProcess.buildDir, name);
    return { name, file, source: fs.readFileSync(file, "utf8") };
  });
}

function quietly(fn) {
  const warn = console.warn;
  console.warn = () => {};
  try {
    return fn();
  } finally {
    console.warn = warn;
  }
}

test("native metadata stays feature-owned without retired core IPC helpers", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../scripts/patches/impl/computer-use.js"), "utf8");
  assert.doesNotMatch(source, /linuxNativeDesktopAppsHelper|applyLinuxNativeDesktopAppsHandlerPatch/);
  const descriptor = descriptors.find(({ id }) => id === "native-applications");
  assert(descriptor);
  assert.equal(descriptor.phase, "main-bundle");
});

test("current signed native metadata factory patches without changing the trusted input", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  // Locate the chunk holding the fetch handler semantically, not by chunk id.
  const owners = signedChunks().filter(({ source }) =>
    source.includes("nativeApplications:this.fetchHandler.nativeApplications") ||
    source.includes("nativeApplications:this.desktopServices.nativeApplications"));
  assert.equal(owners.length, 1, "Expected one chunk exposing native Applications metadata");
  const [{ file, source: actual }] = owners;
  const patch = descriptors.find(({ id }) => id === "native-applications").apply;
  const patched = patch(actual);
  assert.notEqual(patched, actual);
  assert.equal(patch(patched), patched);
  assert.doesNotThrow(() => new vm.Script(patched));
  assert.equal(fs.readFileSync(file, "utf8"), actual);
});

test("current signed unified runtime patches its synchronization owner", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  const owners = signedChunks().filter(({ source }) => source.includes("cuaReplSurfaces:"));
  assert.equal(owners.length, 1);
  const [{ file, source }] = owners;
  const patch = descriptors.find(({ id }) => id === "unified-runtime").apply;
  const patched = patch(source);
  assert.notEqual(patched, source);
  assert.equal(patch(patched), patched);
  assert.doesNotThrow(() => new vm.Script(patched));
  assert.equal(fs.readFileSync(file, "utf8"), source);
});

test("current signed app actions and Settings navigation patch their owners", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  const { findWebviewAssetsContaining } = require("../../scripts/patches/lib/assets.js");
  const { patchBreaksJavaScriptSyntax } = require("../../scripts/patches/lib/javascript-syntax.js");
  const root = process.env.CODEX_SIGNED_EXTRACTED_APP;
  const { settingsContextRendererContract } = require("./settings-context-binding.js");
  for (const [id, needles, expected, accepts] of [
    ["desktop-context-marker", ["App actions are unavailable in this host", "runInPrimaryWindow("], 2, () => true],
    ["settings-context-renderer", ["navigation.hostFlushSync", '"navigate-to-route"'], 1,
      source => settingsContextRendererContract(source) === "current"],
    ["native-settings-visibility", ['"built by openai"', '"chatgpt official"'], 10, () => true],
  ]) {
    const patch = descriptors.find(descriptor => descriptor.id === id).apply;
    const owners = findWebviewAssetsContaining(root, needles).map(name => {
      const file = path.join(root, "webview", "assets", name);
      return { file, source: fs.readFileSync(file, "utf8") };
    }).filter(({ source }) => accepts(source));
    assert.equal(owners.length, expected, id);
    for (const { file, source } of owners) {
      const patched = patch(source);
      assert.notEqual(patched, source, id);
      assert.equal(patch(patched), patched, id);
      assert.equal(patchBreaksJavaScriptSyntax(source, patched), false, id);
      assert.equal(fs.readFileSync(file, "utf8"), source, id);
    }
  }
});

test("current signed archived task adapter preserves active history and converges", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, async () => {
  const { nativeChunkSupport } = require("./native-parent-child-relationships.js");
  const { buildSplitArchivePatch } = require("./native-archive-convergence.js");
  const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
  const chunks = nativeChunkSupport.readNativeChunks(process.env.CODEX_SIGNED_EXTRACTED_APP, "signed archive");
  const patches = buildSplitArchivePatch(chunks);
  const initial = patches.get(chunks.initial.name);
  const execution = patches.get(chunks.execution.name);
  for (const [name, source] of patches) nativeChunkSupport.validateModuleSyntax(source, name, "signed archive");
  const patchedChunks = { ...chunks, initial: { ...chunks.initial, source: initial },
    execution: { ...chunks.execution, source: execution } };
  assert.equal(buildSplitArchivePatch(patchedChunks), null);
  const activeMatch = [...chunks.execution.source.matchAll(/async function [\w$]+\(\{scope:e,hostId:t,cursor:r,limit:n,archived:a\}\)\{/gu)];
  assert.equal(activeMatch.length, 1);
  const activeEnd = findMatchingBrace(chunks.execution.source, activeMatch[0].index + activeMatch[0][0].length - 1);
  const activeOwner = chunks.execution.source.slice(activeMatch[0].index, activeEnd + 1);
  assert.equal(execution.split(activeOwner).length, 2);

  const listStart = execution.indexOf('async function({scope:e,hostId:t,cursor:r,limit:n}){if(!');
  assert.ok(listStart >= 0);
  const listOpen = execution.indexOf('){', listStart) + 1;
  const listEnd = findMatchingBrace(execution, listOpen);
  const listed = [{ id: "one", recencyAt: 3 }, { id: "two", recencyAt: 1 }];
  const listSource = execution.slice(listStart, listEnd + 1);
  const aliases = /if\(!(?<hosts>[\w$]+)\(e\)\.includes\(t\)\|\|null==e\.get\((?<host>[\w$]+)\.M4,t\)\.client\).*?let a=\(0,(?<manager>[\w$]+)\.V\)\(e,t\).*?threads:c\.map\(r=>(?<project>[\w$]+)\(e,(?<normalize>[\w$]+)\(t,r\)\)\)/u.exec(listSource)?.groups;
  assert.ok(aliases);
  const listContext = vm.createContext({
    [aliases.hosts]: () => ["local"], [aliases.host]: { M4: "host" },
    [aliases.manager]: { V: () => ({ listArchivedThreads: async () => listed }) },
    codexLinuxNativeArchiveOverlayValidated: async () => [{ id: "three", recencyAt: 2 }],
    [aliases.normalize]: (hostId, thread) => ({ ...thread, hostId }), [aliases.project]: (_scope, thread) => thread,
  });
  vm.runInContext(`globalThis.list=(${listSource})`, listContext);
  const scope = { get: () => ({ client: {} }) };
  const first = await listContext.list({ scope, hostId: "local", limit: 2 });
  assert.deepEqual(Array.from(first.threads, thread => thread.id), ["one", "three"]);
  const next = await listContext.list({ scope, hostId: "local", limit: 2, cursor: first.nextCursor });
  assert.deepEqual(Array.from(next.threads, thread => thread.id), ["two"]);
  await assert.rejects(listContext.list({ scope, hostId: "local", limit: 2, cursor: "invalid" }), /Invalid archived task cursor/);

  const mutationStart = initial.indexOf("let{hostId:codexLinuxArchiveHostId}");
  const loopOpen = initial.indexOf("for(;;){", mutationStart) + "for(;;)".length;
  const mutationEnd = findMatchingBrace(initial, loopOpen);
  assert.ok(mutationStart >= 0 && mutationEnd > mutationStart);
  const actions = [];
  let archived = false;
  const manager = {
    hydrateBackgroundThreads: async ids => actions.push(["hydrate", ...ids]),
    archiveConversation: async id => { archived = true; actions.push(["archive", id]); },
    unarchiveConversation: async id => { archived = false; actions.push(["unarchive", id]); },
    listArchivedThreads: async () => archived ? [{ id: "child" }] : [],
  };
  const mutationContext = vm.createContext({
    m: { l: async () => ({ hostId: "local" }) }, r: { JXB: value => value },
    a: { V: () => manager }, c: { XF: "pins" },
    codexLinuxNativeArchiveOverlayDelete: (host, id) => actions.push(["delete", host, id]),
    codexLinuxNativeArchiveOverlayCapture: async () => null, setTimeout,
  });
  vm.runInContext(`globalThis.mutate=async function(e,t,n,i){${initial.slice(mutationStart, mutationEnd + 1)}}`, mutationContext);
  assert.equal((await mutationContext.mutate(scope, true, "local", "child")).archived, true);
  assert.equal((await mutationContext.mutate(scope, false, "local", "child")).archived, false);
  assert.deepEqual(actions, [["hydrate", "child"], ["archive", "child"], ["unarchive", "child"], ["delete", "local", "child"]]);
  const damaged = { ...patchedChunks, execution: { ...patchedChunks.execution,
    source: execution.replace('r.startsWith("codex-linux-archived-v3:")', 'r.startsWith("other:")') } };
  assert.throws(() => buildSplitArchivePatch(damaged), /drift/);
});

test("current signed parent-child owner records queued and completed creation receipts", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, async () => {
  const parent = require("./native-parent-child-relationships.js");
  const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
  const chunks = parent.readNativeChunks(process.env.CODEX_SIGNED_EXTRACTED_APP, "signed parent-child");
  const patches = parent.buildSplitParentChildPatch(chunks);
  const initial = patches.get(chunks.tools.name);
  const execution = patches.get(chunks.execution.name);
  for (const [name, source] of patches) parent.nativeChunkSupport.validateModuleSyntax(source, name, "signed parent-child");
  const patchedChunks = { ...chunks, tools: { ...chunks.tools, source: initial },
    execution: { ...chunks.execution, source: execution } };
  assert.equal(parent.buildSplitParentChildPatch(patchedChunks), null);

  const helperStart = execution.indexOf("function codexLinuxNativeWaitThreads({scope:e,...t}){");
  const helperOpen = execution.indexOf("){", helperStart) + 1;
  const helperEnd = findMatchingBrace(execution, helperOpen);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const node = {};
  const map = new WeakMap();
  map.set(node, { waitForThreads: async request => ({ polls: [{ request }] }) });
  const waitMap = /let t=([\w$]+)\.get\(e\.node\)/u.exec(execution.slice(helperStart, helperEnd + 1))?.[1];
  assert.ok(waitMap);
  const waitContext = vm.createContext({ [waitMap]: map });
  vm.runInContext(`${execution.slice(helperStart, helperEnd + 1)};globalThis.wait=codexLinuxNativeWaitThreads`, waitContext);
  const request = { scope: { node }, targets: [{ threadId: "child", hostId: "local" }], timeoutMs: 0 };
  assert.equal((await waitContext.wait(request)).polls[0].request.targets[0].threadId, "child");

  const runtimeStart = execution.indexOf("function codexLinuxNativeToolError(");
  const runtimeEnd = execution.indexOf("/*codexLinuxNativeWaitHelperV1*/", runtimeStart);
  assert.ok(runtimeStart >= 0 && runtimeEnd > runtimeStart);
  const state = new Map();
  const listeners = [];
  const poll = { thread: { id: "child", hostId: "local" }, latestTurn: { id: "turn" }, cursor: "cursor" };
  const storeId = /function codexLinuxPcStoreGet\(key,fallback\)\{return r\("([\w$]+)"\)\.TB/u.exec(execution)?.[1];
  assert.ok(storeId);
  const context = vm.createContext({
    r: id => id === storeId ? { TB: (key, fallback) => state.get(key) ?? fallback, jx: (key, value) => state.set(key, value) }
      : { nu: listener => { listeners.push(listener); return () => {}; } },
    o: { JXB: value => value }, codexLinuxNativeWaitThreads: async ({ targets }) => ({
      polls: [{ ...poll, thread: { id: targets[0].threadId, hostId: targets[0].hostId } }],
    }), setTimeout, clearTimeout,
  });
  vm.runInContext(execution.slice(runtimeStart, runtimeEnd), context);
  const scope = {};
  const receipt = await context.codexLinuxRecordNativeCreatedThread({ scope, sourceHostId: "local",
    sourceThreadId: "parent", result: { clientThreadId: "client", hostId: "local" } });
  assert.equal(receipt.createdThreadRelationship.status, "pending");
  listeners[0](scope, { clientThreadId: "client", conversationId: "wrong-host", hostId: "remote" });
  await new Promise(resolve => setImmediate(resolve));
  let result = await context.codexLinuxGetNativeCreatedThreads({ scope, sourceHostId: "local", sourceThreadId: "parent", argumentsValue: {} });
  assert.equal(JSON.parse(result.contentItems[0].text).relationships[0].threadId, null);
  listeners[0](scope, { clientThreadId: "client", conversationId: "child", hostId: "local" });
  await new Promise(resolve => setImmediate(resolve));
  result = await context.codexLinuxGetNativeCreatedThreads({ scope, sourceHostId: "local", sourceThreadId: "parent", argumentsValue: {} });
  const relationship = JSON.parse(result.contentItems[0].text).relationships[0];
  assert.equal(relationship.threadId, "child");
  assert.equal(relationship.cursor, "cursor");
  listeners[0](scope, { clientThreadId: "early-remote", conversationId: "remote-child", hostId: "remote" });
  await context.codexLinuxRecordNativeCreatedThread({ scope, sourceHostId: "local", sourceThreadId: "parent",
    result: { clientThreadId: "early-remote", hostId: "remote" } });
  const remote = await context.codexLinuxGetNativeCreatedThreads({ scope, sourceHostId: "local", sourceThreadId: "parent",
    argumentsValue: { clientThreadId: "early-remote" } });
  const remoteRelationship = JSON.parse(remote.contentItems[0].text).relationships[0];
  assert.equal(remoteRelationship.threadId, "remote-child");
  assert.equal(remoteRelationship.hostId, "remote");

  const createStart = execution.indexOf('let codexLinuxCreatedThread="worktree-queued"===');
  const createEnd = execution.indexOf("}catch(e)", createStart);
  assert.ok(createStart >= 0 && createEnd > createStart);
  const createFormatter = /;return ([\w$]+)\(await codexLinuxRecordNativeCreatedThread/u.exec(execution.slice(createStart, createEnd))?.[1];
  assert.ok(createFormatter);
  const createContext = vm.createContext({ [createFormatter]: value => value, codexLinuxRecordNativeCreatedThread: async value => value });
  const creationSource = /let codexLinuxCreatedThread="worktree-queued"===([\w$]+)\.kind/u.exec(execution.slice(createStart, createEnd))?.[1];
  assert.ok(creationSource);
  vm.runInContext(`globalThis.convert=async function(e,s,l,c,${creationSource}){${execution.slice(createStart, createEnd)}}`, createContext);
  const queued = await createContext.convert(scope, "local", "parent", "local", { kind: "worktree-queued", clientThreadId: "client" });
  assert.equal(queued.result.clientThreadId, "client");
  const created = await createContext.convert(scope, "local", "parent", "local", { kind: "creation",
    result: { status: "created", conversationId: "child", firstTurn: { status: "accepted" } } });
  assert.equal(created.result.threadId, "child");
  const damaged = { ...patchedChunks, execution: { ...patchedChunks.execution,
    source: execution.replace("sourceThreadId:l,result:codexLinuxCreatedThread", "sourceThreadId:other,result:codexLinuxCreatedThread") } };
  assert.throws(() => parent.buildSplitParentChildPatch(damaged), /drift/);
});

test("current signed completion readback retains final output and delays incomplete wakeups", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  const parent = require("./native-parent-child-relationships.js");
  const completion = require("./native-completion-result-readback.js");
  const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
  const chunks = parent.readNativeChunks(process.env.CODEX_SIGNED_EXTRACTED_APP, "signed completion");
  const patches = completion.buildSplitCompletionPatch(chunks);
  const initial = patches.get(chunks.initial.name);
  const execution = patches.get(chunks.execution.name);
  for (const [name, source] of patches) parent.nativeChunkSupport.validateModuleSyntax(source, name, "signed completion");
  const patchedChunks = { ...chunks, initial: { ...chunks.initial, source: initial },
    execution: { ...chunks.execution, source: execution } };
  assert.equal(completion.buildSplitCompletionPatch(patchedChunks), null);

  const terminal = execution.indexOf('e.latestTurn.status==="completed"&&e.latestAssistantMessage==null');
  const wakeStart = execution.lastIndexOf("function ", terminal);
  const wakeEnd = findMatchingBrace(execution, execution.indexOf("){", wakeStart) + 1);
  assert.ok(wakeStart >= 0 && wakeEnd > wakeStart);
  const wakeSource = execution.slice(wakeStart, wakeEnd + 1);
  const wakeBindings = /function (?<wake>[\w$]+)\(e,t\)\{let r=(?<status>[\w$]+)\(e\.thread\.status\).*?\|\|t&&(?<idle>[\w$]+)\(e\)\?null:/u.exec(wakeSource)?.groups;
  assert.ok(wakeBindings);
  const wakeContext = vm.createContext({ [wakeBindings.status]: () => null, [wakeBindings.idle]: () => false });
  vm.runInContext(`${wakeSource};globalThis.wake=${wakeBindings.wake}`, wakeContext);
  const poll = { thread: { status: { type: "idle" } }, latestTurn: { id: "turn", status: "completed" }, latestAssistantMessage: null };
  assert.equal(wakeContext.wake(poll, false), null);
  poll.latestAssistantMessage = { text: "final" };
  assert.equal(wakeContext.wake(poll, false).reason, "turnCompleted");
  poll.latestTurn.status = "failed";
  poll.latestAssistantMessage = null;
  assert.equal(wakeContext.wake(poll, false).reason, "turnCompleted");

  const formatterStart = execution.indexOf('function({thread:e,hostId:t,turns:r,turnLimit:n,nextCursor:a,hasMore:o,includeItems:i=!0,includeOutputs:s,maxInputCharsPerItem:l,maxOutputCharsPerItem:d}){let codexLinuxReadProjection=');
  const formatterEnd = findMatchingBrace(execution, execution.indexOf("){", formatterStart) + 1);
  assert.ok(formatterStart >= 0 && formatterEnd > formatterStart);
  const formatterContext = vm.createContext({ codexLinuxReadThreadPollProjection: () => ({
    latestTurn: { id: "turn", status: "completed" },
    latestAssistantMessage: { id: "message", turnId: "turn", text: "final output", phase: "final_answer" },
  }) });
  vm.runInContext(`globalThis.format=(${execution.slice(formatterStart, formatterEnd + 1)})`, formatterContext);
  const formatted = formatterContext.format({ thread: { id: "child", status: { type: "idle" } }, hostId: "local",
    turns: [{ id: "turn", status: "completed", error: null, items: [] }], turnLimit: 1, hasMore: false });
  assert.equal(formatted.turns[0].items[0].text, "final output");

  const notificationStart = execution.indexOf('if("item/completed"===t.method){if(t.params.item.type==="agentMessage")');
  const notificationEnd = execution.indexOf("let r=this.threadPollStates.get(", notificationStart);
  assert.ok(notificationStart >= 0 && notificationEnd > notificationStart);
  const captures = [], wakes = [];
  let repolls = 0;
  const notificationSource = execution.slice(notificationStart, notificationEnd);
  const formatter = /&&([\w$]+)\(t\.params\.turn,this\.formatAssistantMessage\)==null/u.exec(notificationSource)?.[1];
  assert.ok(formatter);
  const notificationBindings = /if\("turn\/completed"===t\.method\)\{(?<turn>[\w$]+)=t\.params\.turn;.*?\}(?<notify>[\w$]+)\(\{reason:"turnCompleted"/u.exec(notificationSource)?.groups;
  assert.ok(notificationBindings);
  const notificationContext = vm.createContext({ e: "cursor", u: { hostId: "local", manager: {} }, f: { type: "idle" },
    a: "child", [notificationBindings.turn]: null, b: () => { repolls += 1; }, [notificationBindings.notify]: value => wakes.push(value),
    [formatter]: turn => turn.items?.find(item => item.type === "agentMessage") ?? null });
  vm.runInContext(`globalThis.handle=function(t){${notificationSource}}`, notificationContext);
  const handler = { getCachedThreadPollResult: value => captures.push(value), formatAssistantMessage: () => {} };
  notificationContext.handle.call(handler, { method: "item/completed", params: { turnId: "turn", item: { id: "message", type: "agentMessage", text: "final" } } });
  assert.equal(captures[0].completedTurn.items[0].text, "final");
  notificationContext.handle.call(handler, { method: "turn/completed", params: { turn: { id: "turn", status: "completed", items: [] } } });
  assert.equal(repolls, 1);
  assert.equal(wakes.length, 0);
  notificationContext.handle.call(handler, { method: "turn/completed", params: { turn: { id: "turn", status: "completed", items: [{ type: "agentMessage", text: "final" }] } } });
  assert.equal(wakes[0].reason, "turnCompleted");
  const damaged = { ...patchedChunks, execution: { ...patchedChunks.execution,
    source: execution.replace('e.latestTurn.status==="completed"&&e.latestAssistantMessage==null', 'false') } };
  assert.throws(() => completion.buildSplitCompletionPatch(damaged), /drift/);
});

test("current signed native task patches compose in both orders", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  const parent = require("./native-parent-child-relationships.js");
  const completion = require("./native-completion-result-readback.js");
  const archive = require("./native-archive-convergence.js");
  const original = parent.readNativeChunks(process.env.CODEX_SIGNED_EXTRACTED_APP, "signed composition");
  for (const order of [
    [parent.buildSplitParentChildPatch, completion.buildSplitCompletionPatch, archive.buildSplitArchivePatch],
    [archive.buildSplitArchivePatch, completion.buildSplitCompletionPatch, parent.buildSplitParentChildPatch],
  ]) {
    let chunks = original;
    for (const patch of order) {
      const changed = patch(chunks);
      assert.ok(changed);
      chunks = { ...chunks, initial: { ...chunks.initial, source: changed.get(chunks.initial.name) },
        tools: { ...chunks.tools, source: changed.get(chunks.tools.name) },
        execution: { ...chunks.execution, source: changed.get(chunks.execution.name) } };
    }
    for (const patch of order) assert.equal(patch(chunks), null);
    for (const role of ["initial", "execution"]) parent.nativeChunkSupport.validateModuleSyntax(chunks[role].source, chunks[role].name, "signed composition");
  }
});

test("current signed native task patches reject changed and duplicated bindings", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  const parent = require("./native-parent-child-relationships.js");
  const completion = require("./native-completion-result-readback.js");
  const archive = require("./native-archive-convergence.js");
  const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
  const chunks = parent.readNativeChunks(process.env.CODEX_SIGNED_EXTRACTED_APP, "signed conflicts");
  const change = (role, before, after) => {
    const source = chunks[role].source;
    assert.equal(source.split(before).length, 2, `negative case must change exactly one ${role} contract`);
    const changed = source.replace(before, after);
    return { ...chunks, [role]: { ...chunks[role], source: changed },
      ...(role === "initial" ? { tools: { ...chunks.tools, source: changed } } : {}) };
  };
  const bindingAnchor = /function [\w$]+\(e,\{clientThreadId:t,conversationId:n,hostId:r\}\)\{[\w$]+\(e,n,t,r\)\}/u.exec(chunks.initial.source)?.[0];
  assert.ok(bindingAnchor);
  const binding = parent.nativeChunkSupport.rspackModuleAtAnchor(chunks.initial.source, bindingAnchor, "signed conflicts");
  const end = findMatchingBrace(chunks.initial.source, binding.bodyStart - 1);
  const bindingSource = chunks.initial.source.slice(binding.bodyStart, end);
  const listener = /nu:\(\)=>[\w$]+/u.exec(bindingSource)?.[0];
  assert.ok(listener);
  const changedBinding = replacement => ({ ...chunks,
    initial: { ...chunks.initial, source: chunks.initial.source.slice(0, binding.bodyStart) +
      bindingSource.replace(listener, replacement) + chunks.initial.source.slice(end) },
    tools: { ...chunks.tools, source: chunks.initial.source.slice(0, binding.bodyStart) +
      bindingSource.replace(listener, replacement) + chunks.initial.source.slice(end) } });
  assert.throws(() => parent.buildSplitParentChildPatch(changedBinding("nu:()=>missingListener")), /drift/);
  assert.throws(() => parent.buildSplitParentChildPatch(changedBinding(`${listener},${listener}`)), /drift/);

  const exported = /executeDynamicToolCallRequest:\(\)=>[\w$]+/u.exec(chunks.execution.source)?.[0];
  assert.ok(exported);
  const wrongExport = change("execution", exported, "executeDynamicToolCallRequest:()=>missingDispatcher");
  assert.throws(() => parent.buildSplitParentChildPatch(wrongExport), /drift/);
  assert.throws(() => completion.buildSplitCompletionPatch(wrongExport), /drift/);
  assert.throws(() => parent.buildSplitParentChildPatch(change("execution",
    "sourceHostId:s,sourceThreadId:l,target:u", "sourceHostId:s,sourceThreadId:other,target:u")), /drift/);
  const waitMap = /function\(\{scope:e,\.\.\.t\}\)\{return\(function\(e\)\{let t=([\w$]+)\.get\(e\.node\);/u.exec(chunks.execution.source)?.[1];
  assert.ok(waitMap);
  const wrongMap = change("execution", `let ${waitMap}=new WeakMap`, `let ${waitMap}=new Map`);
  assert.throws(() => parent.buildSplitParentChildPatch(wrongMap), /drift/);
  assert.throws(() => completion.buildSplitCompletionPatch(wrongMap), /drift/);

  const archived = /async function\(\{scope:e,hostId:t,cursor:r,limit:n\}\)\{return [\w$]+\(\{scope:e,hostId:t,cursor:r,limit:n,archived:!0\}\)\}/u.exec(chunks.execution.source)?.[0];
  assert.ok(archived);
  assert.throws(() => archive.buildSplitArchivePatch(change("execution", archived,
    archived.replace(/return [\w$]+\(/u, "return other("))), /drift/);
  assert.throws(() => archive.buildSplitArchivePatch(change("execution", archived, `${archived},${archived}`)), /drift/);

  for (const [build, role, needle] of [
    [parent.buildSplitParentChildPatch, "execution", "function codexLinuxPcStoreGet(key,fallback){return r("],
    [archive.buildSplitArchivePatch, "execution", "function codexLinuxArchiveStoreGet(key,fallback){return r("],
  ]) {
    const patches = build(chunks);
    const patched = { ...chunks, initial: { ...chunks.initial, source: patches.get(chunks.initial.name) },
      tools: { ...chunks.tools, source: patches.get(chunks.tools.name) },
      execution: { ...chunks.execution, source: patches.get(chunks.execution.name) } };
    assert.equal(patched[role].source.split(needle).length, 2);
    patched[role] = { ...patched[role], source: patched[role].source.replace(needle, needle.replace("return r(", "return other(")) };
    assert.throws(() => build(patched), /drift/);
  }
});

test("every current signed main-process descriptor patches exactly one chunk idempotently", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  const chunks = signedChunks();
  for (const descriptor of descriptors.filter(({ phase }) => phase === "main-bundle")) {
    const changed = [];
    for (const chunk of chunks) {
      let patched;
      try {
        patched = quietly(() => descriptor.apply(chunk.source));
      } catch {
        continue;
      }
      if (patched === chunk.source) continue;
      changed.push(chunk.name);
      assert.equal(quietly(() => descriptor.apply(patched)), patched, `${descriptor.id} is not idempotent`);
      assert.doesNotThrow(() => new vm.Script(patched), `${descriptor.id} produced invalid JavaScript`);
    }
    assert.equal(changed.length, 1, `${descriptor.id} changed ${changed.join(", ") || "no chunk"}`);
  }
});

test("every current signed webview descriptor patches its rspack owners idempotently", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  const { listWebviewAssets } = require("../../scripts/patches/lib/assets.js");
  const { patchBreaksJavaScriptSyntax } = require("../../scripts/patches/lib/javascript-syntax.js");
  const { settingsEntryRoutingContract } = require("./settings-context-binding.js");
  const root = process.env.CODEX_SIGNED_EXTRACTED_APP;
  const expectedOwners = {
    "ui-availability": 1,
    "settings-entry-routing": 1,
    "desktop-context-marker": 2,
    "settings-context-renderer": 1,
    "host-platform": 1,
    // The Plugins presentation module is duplicated into several lazy chunks.
    "native-settings-visibility": 10,
    "parent-pull-orchestration": 1,
  };
  const webviewDescriptors = descriptors.filter(({ phase }) => phase === "webview-asset");
  assert.deepEqual(webviewDescriptors.map(({ id }) => id).sort(), Object.keys(expectedOwners).sort());
  const ownersById = new Map(webviewDescriptors.map(({ id }) => [id, []]));
  for (const assetName of listWebviewAssets(root)) {
    const candidates = webviewDescriptors.filter(descriptor => {
      const pattern = descriptor.assetPattern ?? descriptor.pattern;
      if (descriptor.assetNeedles != null && !assetName.endsWith(".js")) return false;
      if (pattern == null) return true;
      pattern.lastIndex = 0;
      return pattern.test(path.basename(assetName));
    });
    if (candidates.length === 0) continue;
    const source = fs.readFileSync(path.join(root, "webview", "assets", assetName), "utf8");
    for (const descriptor of candidates) {
      if (descriptor.assetNeedles != null && !descriptor.assetNeedles.every(needle => source.includes(needle))) continue;
      if (descriptor.assetMatch != null && !descriptor.assetMatch(source, assetName)) continue;
      ownersById.get(descriptor.id).push({ assetName, source });
    }
  }
  for (const descriptor of webviewDescriptors) {
    const owners = ownersById.get(descriptor.id);
    assert.equal(owners.length, expectedOwners[descriptor.id], descriptor.id);
    for (const { assetName, source } of owners) {
      const patched = quietly(() => descriptor.apply(source));
      if (descriptor.id === "settings-entry-routing") {
        assert.equal(settingsEntryRoutingContract(source), "native", assetName);
        assert.equal(patched, source, `${descriptor.id} must preserve the native route`);
      } else {
        assert.notEqual(patched, source, `${descriptor.id} did not change ${assetName}`);
      }
      assert.equal(descriptor.apply(patched), patched, `${descriptor.id} is not idempotent`);
      assert.equal(
        patchBreaksJavaScriptSyntax(source, patched),
        false,
        `${descriptor.id} produced invalid JavaScript in ${assetName}`,
      );
      assert.equal(fs.readFileSync(path.join(root, "webview", "assets", assetName), "utf8"), source);
    }
  }
});
