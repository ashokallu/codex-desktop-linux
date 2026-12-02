"use strict";

const childProcess = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");

const MAIN_RUNTIME_MARKER = "codexLinuxLegacyThreadParentPullMainPatchV6";
const MAIN_HOST_MARKER = "codexLinuxLegacyThreadParentPullMainHostV6";
const MAIN_START_MARKER = "codexLinuxLegacyThreadParentPullMainStartV6";
const RENDERER_MARKER = "codexLinuxLegacyThreadParentPullRendererV12";
const CONTINUE_TURN_MARKER = "codexLinuxLegacyThreadContinueTurnIdV1";
const PRIVATE_SERVICE_KEY = "legacyThreadCoordination";
// Module-scoped names the renderer patch adds to the host service's own
// declaration list. Declared in one place so the splice and the
// completeness assertion can never disagree.
const RENDERER_DECLARATIONS =
  "codexLinuxResolveBoundProjectV2,codexLinuxBoundThreadArchivedV1,codexLinuxUnarchiveBoundThreadV1,codexLinuxBoundedTextV2,codexLinuxTagLegacyCursorV1,codexLinuxUntagLegacyCursorV1,codexLinuxSettledLegacyTurnV3,codexLinuxOverlayLiveLegacyTurnV4,codexLinuxOverlayLiveLegacyTurnsV5,codexLinuxProjectLegacyReadV2,codexLinuxProjectLegacyWaitV2,codexLinuxLegacyThreadBootstrap";
// The signed upstream splits the renderer: the host-services assembly lives in app-shared,
// create/continue in app-initial and read/wait in the lazily loaded execution
// chunk, which imports create/continue itself. The execution chunk exports one
// patch-owned bridge that the app-shared service loads on demand.
const EXECUTION_BRIDGE_MARKER = "codexLinuxLegacyThreadExecutionBridgeV1";
const EXECUTION_BRIDGE_NAME = "codexLinuxLegacyThreadNativeBridgeV1";
const SPLIT_RENDERER_DECLARATIONS =
  `${RENDERER_DECLARATIONS},codexLinuxLegacyCreateReceiptV1,codexLinuxLoadLegacyNativeV1`;

function countOccurrences(source, needle) {
  return source.split(needle).length - 1;
}

function onlyMatch(source, pattern, description) {
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1) {
    throw new Error(
      `Legacy thread bootstrap drift: expected one ${description}, found ${matches.length}`,
    );
  }
  return matches[0];
}

// End of the top-level declaration containing `from`. Pre-26.915 bundles
// followed a function with a `var` list; 26.915 follows it with the next lazy
// initializer function, so both terminators are accepted.
function topLevelDeclarationEnd(source, from) {
  return [
    source.indexOf("}function ", from),
    source.indexOf("}var ", from),
  ].filter((index) => index !== -1).sort((left, right) => left - right)[0] ?? -1;
}

function insertAfterUseStrict(source, insertion) {
  const doubleQuoted = '"use strict";';
  const singleQuoted = "'use strict';";
  const prefixLength = source.startsWith(doubleQuoted)
    ? doubleQuoted.length
    : source.startsWith(singleQuoted)
      ? singleQuoted.length
      : 0;
  return `${source.slice(0, prefixLength)}${insertion}${source.slice(prefixLength)}`;
}

function moduleInitializerContaining(source, identifier, semanticAnchor) {
  const identifierIndex = source.indexOf(semanticAnchor);
  if (identifierIndex === -1) {
    throw new Error(`Legacy thread bootstrap drift: missing ${semanticAnchor}`);
  }
  const initializerMatch = source.slice(identifierIndex).match(
    /=([A-Za-z_$][\w$]*)\(\(\(\)=>\{/u,
  );
  const initializerIndex = initializerMatch == null
    ? -1
    : identifierIndex + initializerMatch.index;
  if (initializerIndex === -1) {
    throw new Error(`Legacy thread bootstrap drift: could not resolve ${identifier} initializer`);
  }
  const initializer = source.slice(Math.max(0, initializerIndex - 128), initializerIndex)
    .match(/([A-Za-z_$][\w$]*)$/u)?.[1] ?? null;
  if (initializer == null) {
    throw new Error(`Legacy thread bootstrap drift: malformed ${identifier} initializer`);
  }
  return initializer;
}

function moduleInitializerBefore(source, identifier, semanticAnchor) {
  const identifierIndex = source.indexOf(semanticAnchor);
  if (identifierIndex === -1) {
    throw new Error(`Legacy thread bootstrap drift: missing ${semanticAnchor}`);
  }
  const initializerMatches = [...source.slice(0, identifierIndex).matchAll(
    /=([A-Za-z_$][\w$]*)\(\(\(\)=>\{/gu,
  )];
  const initializerIndex = initializerMatches.at(-1)?.index ?? -1;
  if (initializerIndex === -1) {
    throw new Error(`Legacy thread bootstrap drift: could not resolve ${identifier} initializer`);
  }
  const initializer = source.slice(Math.max(0, initializerIndex - 128), initializerIndex)
    .match(/([A-Za-z_$][\w$]*)$/u)?.[1] ?? null;
  if (initializer == null) {
    throw new Error(`Legacy thread bootstrap drift: malformed ${identifier} initializer`);
  }
  return initializer;
}

function nativeCreateWorkflow(source) {
  return onlyMatch(
    source,
    /async function ([A-Za-z_$][\w$]*)\(\{scope:([A-Za-z_$][\w$]*),[^}]{0,500}?config:([A-Za-z_$][\w$]*),[^}]{0,800}?sourceThreadId:([A-Za-z_$][\w$]*),[^}]{0,500}\}\)\{if\(\3!=null&&\4!=null\)throw Error\(`createThread config is not supported for delegated thread creation`\)/gu,
    "native Dii create-thread workflow",
  );
}

// Optional parameters after additionalContext are tolerated by the bounded tail.
function nativeContinueWorkflow(source) {
  const continueThread = onlyMatch(
    source,
    /async function ([A-Za-z_$][\w$]*)\(\{scope:([A-Za-z_$][\w$]*),(?:additionalContext:[A-Za-z_$][\w$]*,)?(?:attachmentContext:[A-Za-z_$][\w$]*,)?hostId:([A-Za-z_$][\w$]*),messageMetadata:([A-Za-z_$][\w$]*),model:([A-Za-z_$][\w$]*),preferredHostId:([A-Za-z_$][\w$]*),prompt:([A-Za-z_$][\w$]*),sourceThreadId:([A-Za-z_$][\w$]*),threadId:([A-Za-z_$][\w$]*),thinking:([A-Za-z_$][\w$]*)[^}]{0,300}\}\)/gu,
    "native send-message workflow",
  );
  const continueThreadSource = source.slice(continueThread.index, continueThread.index + 3_000);
  const hostManagers = onlyMatch(
    continueThreadSource,
    /\.get\(([A-Za-z_$][\w$]*)\)\.find\([A-Za-z_$][\w$]*=>[A-Za-z_$][\w$]*\.getHostId\(\)===/gu,
    "native host-manager collection",
  )[1];
  return { continueThread, hostManagers };
}

function nativeReadWorkflow(source) {
  return onlyMatch(
    source,
    /async function ([A-Za-z_$][\w$]*)\(\{scope:([A-Za-z_$][\w$]*),cursor:([A-Za-z_$][\w$]*),hostId:([A-Za-z_$][\w$]*),includeTurns:[A-Za-z_$][\w$]*=!0,includeItems:[A-Za-z_$][\w$]*=!0,includeOutputs:([A-Za-z_$][\w$]*),materializeChatGptAttachments:([A-Za-z_$][\w$]*)=!1,maxOutputCharsPerItem:([A-Za-z_$][\w$]*),threadId:([A-Za-z_$][\w$]*),turnLimit:([A-Za-z_$][\w$]*)\}\)/gu,
    "native read-thread workflow",
  );
}

function nativeWaitWorkflow(source) {
  // 26.917 turned the async workflow into a synchronous delegate to the
  // per-scope poller; its module initializer is the one that follows it and
  // creates the poller registry, not the poller class initializer before it.
  const asyncWaitThreads = [...source.matchAll(
    /async function ([A-Za-z_$][\w$]*)\(\{scope:([A-Za-z_$][\w$]*),targets:([A-Za-z_$][\w$]*),timeoutMs:([A-Za-z_$][\w$]*)=12e4,signal:([A-Za-z_$][\w$]*)\}\)/gu,
  )];
  const delegatedWaitThreads = [...source.matchAll(
    /function ([A-Za-z_$][\w$]*)\(\{scope:([A-Za-z_$][\w$]*),\.\.\.([A-Za-z_$][\w$]*)\}\)\{return ([A-Za-z_$][\w$]*)\(\2\)\.waitForThreads\(\3\)\}/gu,
  )];
  if (asyncWaitThreads.length + delegatedWaitThreads.length !== 1) {
    throw new Error(
      "Legacy thread bootstrap drift: expected one native wait-threads workflow, found " +
        `${asyncWaitThreads.length + delegatedWaitThreads.length}`,
    );
  }
  return {
    delegated: delegatedWaitThreads.length === 1,
    name: (asyncWaitThreads[0] ?? delegatedWaitThreads[0])[1],
  };
}

// Selectors, atoms, and the host-services assembly live in app-shared, so
// the host-manager collection is supplied in that chunk's own namespace.
function rendererHostContract(source, hostManagers) {
  const services = onlyMatch(
    source,
    /([A-Za-z_$][\w$]*)=new ([A-Za-z_$][\w$]*)\(\{appActions:([A-Za-z_$][\w$]*),(?:legacyThreadCoordination:codexLinuxLegacyThreadBootstrap,)?appUpdates:([A-Za-z_$][\w$]*),clientCoordination:([A-Za-z_$][\w$]*),downloads:([A-Za-z_$][\w$]*),notificationAudio:[A-Za-z_$][\w$]*,windowCloseConfirmation:[A-Za-z_$][\w$]*,\.\.\.([A-Za-z_$][\w$]*)(?:,\.\.\.[A-Za-z_$][\w$]*)*\}\)/gu,
    "renderer host-services assembly",
  );
  const appActions = services[3];
  const appActionsContract = onlyMatch(
    source,
    new RegExp(
      String.raw`([A-Za-z_$][\w$]*)=class extends ([A-Za-z_$][\w$]*)\{scope=null;threadActionEnqueuer=null;bindScope\([A-Za-z_$][\w$]*\)\{[\s\S]{0,1800}?async run\([A-Za-z_$][\w$]*\)\{[\s\S]{0,900}?\}\},${appActions.replace(/[$]/gu, "\\$")}=new \1`,
      "gu",
    ),
    "renderer app-actions scope service",
  );
  const serviceBase = appActionsContract[2];

  const localHost = onlyMatch(
    source,
    /([A-Za-z_$][\w$]*)=`local`,([A-Za-z_$][\w$]*)=\1/gu,
    "local host identifier",
  )[1];
  // Pre-26.917 exposed the thread's own host as a conversation selector.
  // 26.917 removed it; the thread's host is now whatever upstream's own
  // conversation host-manager atom resolves, read back through the manager.
  // An unresolved host reads as null and therefore never as local.
  const hostSelectors = [...source.matchAll(
    /([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(\(\{hostId:([A-Za-z_$][\w$]*)\}\)=>\3\?\?null\)/gu,
  )];
  const hostManagerAtoms = [...source.matchAll(new RegExp(
    String.raw`([A-Za-z_$][\w$]*)=[A-Za-z_$][\w$]*\([A-Za-z_$][\w$]*,\(([A-Za-z_$][\w$]*),\{get:([A-Za-z_$][\w$]*)\}\)=>\{` +
      String.raw`let ([A-Za-z_$][\w$]*)=\3\(${hostManagers.replace(/[$]/gu, "\\$")}\),([A-Za-z_$][\w$]*)=[A-Za-z_$][\w$]*\(\3,\2\),` +
      String.raw`([A-Za-z_$][\w$]*)=\5==null\?null:\4\.find\(([A-Za-z_$][\w$]*)=>\7\.getHostId\(\)===\5\);if\(\6!=null\)return \6;`,
    "gu",
  ))];
  if (hostSelectors.length + hostManagerAtoms.length !== 1) {
    throw new Error(
      "Legacy thread bootstrap drift: expected one thread host selector, found " +
        `${hostSelectors.length + hostManagerAtoms.length}`,
    );
  }
  const hostForThread = (hostSelectors[0] ?? hostManagerAtoms[0])[1];
  const threadHost = hostSelectors.length === 1
    ? (scope, thread) => `${scope}.get(${hostForThread},${thread})`
    : (scope, thread) => `(${scope}.get(${hostForThread},${thread})?.getHostId()??null)`;
  const projects = onlyMatch(
    source,
    /([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),\(\{get:([A-Za-z_$][\w$]*)\}\)=>[A-Za-z_$][\w$]*\(\4,([A-Za-z_$][\w$]*)\.LOCAL_PROJECTS\)\?\?\{\}\)/gu,
    "local projects atom",
  )[1];
  const assignments = onlyMatch(
    source,
    /([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),\(\{get:([A-Za-z_$][\w$]*)\}\)=>[A-Za-z_$][\w$]*\(\4,([A-Za-z_$][\w$]*)\.THREAD_PROJECT_ASSIGNMENTS\)\)/gu,
    "thread project assignments atom",
  )[1];
  const threadWorkspaceCwd = onlyMatch(
    source,
    /([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),\(([A-Za-z_$][\w$]*),\{get:([A-Za-z_$][\w$]*)\}\)=>\{if\(\4==null\)return null;let ([A-Za-z_$][\w$]*)=\5\(([A-Za-z_$][\w$]*),\4\);return \6\?\.pending\?\.cwd\?\?\(\6\?\.project==null\?null:\6\.applied\?\.cwd\)\?\?null\}\)/gu,
    "source thread workspace cwd atom",
  )[1];
  // 26.1002 replaced the destructured cwd selector with a thread-keyed atom
  // family that reads the thread object's own cwd (`X=F(K,(e,{get:t})=>
  // t(T,e)?.cwd??null)`); the read stays `scope.get(atom, threadId)`.
  const conversationCwd = onlyMatch(
    source,
    /([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),\(([A-Za-z_$][\w$]*),\{get:([A-Za-z_$][\w$]*)\}\)=>\5\(([A-Za-z_$][\w$]*),\4\)\?\.cwd\?\?null\)/gu,
    "source conversation cwd selector",
  )[1];
  const latestTurnMatch = onlyMatch(
    source,
    /([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)=>([A-Za-z_$][\w$]*)\(\3\)\?\.turnId\?\?null\)/gu,
    "latest turn selector",
  );
  const latestTurn = latestTurnMatch[1];
  const selectorFactory = latestTurnMatch[2];
  const latestTurnFunction = latestTurnMatch[4];
  const latestTurnObject = onlyMatch(
    source,
    new RegExp(
      String.raw`([A-Za-z_$][\w$]*)=${selectorFactory.replace(/[$]/gu, "\\$")}\(${latestTurnFunction.replace(/[$]/gu, "\\$")}\)`,
      "gu",
    ),
    "live latest turn object selector",
  )[1];
  const mergedTurnsFunction = onlyMatch(
    source,
    /function ([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)\)\{let ([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(\2\);return \2\.turnHistory\?\.kind===`canonical`\?([A-Za-z_$][\w$]*)\(\3,\2\.turns,\{policy:([A-Za-z_$][\w$]*)\}\):\3\}/gu,
    "live merged turns function",
  )[1];
  const mergedTurnsObject = onlyMatch(
    source,
    new RegExp(
      String.raw`([A-Za-z_$][\w$]*)=${selectorFactory.replace(/[$]/gu, "\\$")}\(${mergedTurnsFunction.replace(/[$]/gu, "\\$")}\)`,
      "gu",
    ),
    "live merged turns object selector",
  )[1];
  const serviceInitializer = moduleInitializerBefore(
    source,
    services[1],
    `${services[1]}=new`,
  );
  // Pre-26.915 declared the module initializer inside the host service's own
  // `var` list; 26.915 closes that list and initializes lazily through a
  // function declaration. Both forms tolerate names this patch already
  // inserted, so the contract still derives from an applied bundle.
  const assemblyPattern = services[1].replace(/[$]/gu, "\\$");
  const initializerPattern = serviceInitializer.replace(/[$]/gu, "\\$");
  const insertedPattern = "(?:,[A-Za-z_$][\\w$]*)*";
  const eagerLoaders = [...source.matchAll(new RegExp(
    `${assemblyPattern}${insertedPattern},${initializerPattern}=([A-Za-z_$][\\w$]*)\\(\\(\\(\\)=>\\{`,
    "gu",
  ))];
  const lazyLoaders = [...source.matchAll(new RegExp(
    `${assemblyPattern}${insertedPattern};function ${initializerPattern}\\(\\)\\{return\\(${initializerPattern}=([A-Za-z_$][\\w$]*)\\(\\(\\(\\)=>\\{`,
    "gu",
  ))];
  const loaders = [...eagerLoaders, ...lazyLoaders];
  if (loaders.length !== 1) {
    throw new Error(
      `Legacy thread bootstrap drift: expected one renderer service module loader, found ${loaders.length}`,
    );
  }
  const serviceModuleForm = eagerLoaders.length === 1 ? "eager" : "lazy";
  const serviceLoader = loaders[0][1];

  return {
    appActions,
    assignments,
    conversationCwd,
    conversationInitializer: moduleInitializerBefore(
      source,
      conversationCwd,
      `${conversationCwd}=`,
    ),
    hostForThread,
    hostManagers,
    threadHost,
    latestTurn,
    latestTurnObject,
    mergedTurnsObject,
    localHost,
    projects,
    serviceAssembly: services[0],
    serviceAssemblyName: services[1],
    serviceClassName: services[2],
    serviceBase,
    serviceInitializer,
    serviceLoader,
    serviceModuleForm,
    threadWorkspaceCwd,
    threadWorkspaceInitializer: moduleInitializerBefore(
      source,
      threadWorkspaceCwd,
      `${threadWorkspaceCwd}=`,
    ),
  };
}

function legacyRendererContract(source) {
  const createThreadName = nativeCreateWorkflow(source)[1];
  const { continueThread, hostManagers } = nativeContinueWorkflow(source);
  const continueThreadName = continueThread[1];
  const readThreadName = nativeReadWorkflow(source)[1];
  const wait = nativeWaitWorkflow(source);
  const waitThreadsName = wait.name;
  return {
    ...rendererHostContract(source, hostManagers),
    createInitializer: moduleInitializerContaining(
      source,
      createThreadName,
      `async function ${createThreadName}(`,
    ),
    createThreadName,
    continueInitializer: moduleInitializerContaining(
      source,
      continueThreadName,
      `async function ${continueThreadName}(`,
    ),
    continueThreadIndex: continueThread.index,
    continueThreadName,
    continueThreadThreadArg: continueThread[9],
    readInitializer: moduleInitializerBefore(
      source,
      readThreadName,
      `async function ${readThreadName}(`,
    ),
    readThreadName,
    waitInitializer: wait.delegated
      ? moduleInitializerContaining(source, waitThreadsName, `function ${waitThreadsName}({`)
      : moduleInitializerBefore(source, waitThreadsName, `async function ${waitThreadsName}(`),
    waitThreadsName,
  };
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;

// The single trailing `export{...}` statement of a Rolldown chunk, as
// local-name -> exported-name. Any other shape is drift.
function chunkExports(source, description) {
  const start = source.lastIndexOf("export{");
  const tail = start === -1 ? null : source.slice(start).match(
    /^export\{([^{}]*)\};?\s*(?:\/\/# sourceMappingURL=[^\n]*\s*)?$/u,
  );
  if (countOccurrences(source, "export{") !== 1 || tail == null) {
    throw new Error(`Legacy thread bootstrap drift: ${description} export list is unavailable`);
  }
  const exports = new Map();
  for (const entry of tail[1].split(",")) {
    const [local, exported = local, extra] = entry.split(" as ");
    if (extra !== undefined || !IDENTIFIER.test(local) || !IDENTIFIER.test(exported)) {
      throw new Error(`Legacy thread bootstrap drift: ${description} export list is malformed`);
    }
    exports.set(local, exported);
  }
  return { exports, index: start, list: tail[1] };
}

// The one static import of `fileName`, as exported-name -> local-name.
function chunkImports(source, fileName, description) {
  const specifier = `from"./${fileName}"`;
  if (countOccurrences(source, specifier) !== 1) {
    throw new Error(`Legacy thread bootstrap drift: ${description} import is unavailable`);
  }
  const end = source.indexOf(specifier);
  const start = source.lastIndexOf("import{", end);
  const list = start === -1 ? null : source.slice(start + "import{".length, end);
  if (list == null || !list.endsWith("}") || list.slice(0, -1).includes("}")) {
    throw new Error(`Legacy thread bootstrap drift: ${description} import is malformed`);
  }
  const imports = new Map();
  for (const entry of list.slice(0, -1).split(",")) {
    const [exported, local = exported, extra] = entry.split(" as ");
    if (extra !== undefined || !IDENTIFIER.test(exported) || !IDENTIFIER.test(local)) {
      throw new Error(`Legacy thread bootstrap drift: ${description} import is malformed`);
    }
    imports.set(exported, local);
  }
  return imports;
}

function importedLocal(fromExports, intoImports, local, description) {
  const exported = fromExports.get(local);
  const imported = exported == null ? null : intoImports.get(exported);
  if (imported == null) {
    throw new Error(`Legacy thread bootstrap drift: ${description} is not shared across chunks`);
  }
  return imported;
}

function executionBridgeSource(contract) {
  return `/*${EXECUTION_BRIDGE_MARKER}*/function ${EXECUTION_BRIDGE_NAME}(){return ` +
    `${contract.executionCreateInitializer}(),${contract.executionContinueInitializer}(),` +
    `${contract.readInitializer}(),${contract.waitInitializer}(),` +
    `{create:${contract.executionCreate},continue:${contract.executionContinue},` +
    `read:${contract.readThreadName},wait:${contract.waitThreadsName}}}`;
}

function splitRendererContract({ shared, initial, execution }, files) {
  // app-initial owns create/continue and their module initializers.
  const initialCreate = nativeCreateWorkflow(initial)[1];
  const { continueThread, hostManagers: initialHostManagers } = nativeContinueWorkflow(initial);
  const initialContinue = continueThread[1];
  const initialCreateInitializer = moduleInitializerContaining(
    initial,
    initialCreate,
    `async function ${initialCreate}(`,
  );
  const initialContinueInitializer = moduleInitializerContaining(
    initial,
    initialContinue,
    `async function ${initialContinue}(`,
  );
  // The execution chunk already imports both workflows for its own
  // create_thread/send_message tools; resolve its local aliases through the
  // chunks' export/import lists rather than by name.
  const initialExports = chunkExports(initial, "app-initial").exports;
  const executionFromInitial = chunkImports(execution, files.initial, "execution app-initial");
  const executionCreate = importedLocal(
    initialExports, executionFromInitial, initialCreate, "native create workflow",
  );
  const executionContinue = importedLocal(
    initialExports, executionFromInitial, initialContinue, "native send-message workflow",
  );
  const executionCreateInitializer = importedLocal(
    initialExports, executionFromInitial, initialCreateInitializer, "native create initializer",
  );
  const executionContinueInitializer = importedLocal(
    initialExports, executionFromInitial, initialContinueInitializer, "native send-message initializer",
  );
  for (const [local, description] of [
    [executionCreate, "native create workflow"],
    [executionContinue, "native send-message workflow"],
  ]) {
    if (!execution.includes(`await ${local}({scope:`)) {
      throw new Error(`Legacy thread bootstrap drift: execution no longer dispatches the ${description}`);
    }
  }

  // The host-manager collection the send-message workflow reads, named in
  // app-shared, where the private service and its host selector live.
  const initialFromShared = chunkImports(initial, files.shared, "app-initial app-shared");
  const sharedExported = [...initialFromShared].filter(([, local]) => local === initialHostManagers);
  const sharedLocals = sharedExported.length !== 1
    ? []
    : [...chunkExports(shared, "app-shared").exports]
      .filter(([, exported]) => exported === sharedExported[0][0]);
  if (sharedLocals.length !== 1) {
    throw new Error("Legacy thread bootstrap drift: native host-manager collection is not shared");
  }
  const hostManagers = sharedLocals[0][0];

  // Read/wait are private to the lazily loaded execution chunk, whose module
  // initializers follow the workflows.
  const readThreadName = nativeReadWorkflow(execution)[1];
  const wait = nativeWaitWorkflow(execution);
  if (!wait.delegated) {
    throw new Error("Legacy thread bootstrap drift: execution wait-threads workflow changed form");
  }
  // Upstream's own arrow-form lazy load of the execution chunk proves the
  // specifier; the private service's awaited copy is not an arrow loader.
  const loaderSpecifier = `import(\`./${files.execution}\`)`;
  if (countOccurrences(shared, `()=>${loaderSpecifier}`) !== 1) {
    throw new Error("Legacy thread bootstrap drift: app-shared no longer loads the execution chunk");
  }
  return {
    ...rendererHostContract(shared, hostManagers),
    continueThreadIndex: continueThread.index,
    continueThreadThreadArg: continueThread[9],
    executionContinue,
    executionContinueInitializer,
    executionCreate,
    executionCreateInitializer,
    executionLoader: loaderSpecifier,
    layout: "split",
    readInitializer: moduleInitializerContaining(
      execution,
      readThreadName,
      `async function ${readThreadName}(`,
    ),
    readThreadName,
    waitInitializer: moduleInitializerContaining(execution, wait.name, `function ${wait.name}({`),
    waitThreadsName: wait.name,
  };
}

function nativeContinueTurnContract(source, patched) {
  const { continueThread } = nativeContinueWorkflow(source);
  const contract = { continueThreadThreadArg: continueThread[9] };
  const continueStart = continueThread.index;
  const continueEnd = topLevelDeclarationEnd(source, continueStart);
  if (continueEnd === -1) {
    throw new Error("Legacy thread bootstrap drift: native send-message function end is missing");
  }
  const continueSource = source.slice(continueStart, continueEnd + 1);
  const localThread = onlyMatch(
    continueSource,
    new RegExp(
      String.raw`\{let ([A-Za-z_$][\w$]*)=${contract.continueThreadThreadArg.replace(/[$]/gu, "\\$")}(?=[;,])`,
      "gu",
    ),
    "native send-message thread identity",
  )[1];
  const sendHelper = onlyMatch(
    continueSource,
    patched
      ? /if\(codexLinuxLegacyTurnId=await ([A-Za-z_$][\w$]*)\(/gu
      : /if\(await ([A-Za-z_$][\w$]*)\(/gu,
    "native low-level follow-up call",
  )[1];
  const helperStart = source.lastIndexOf(`async function ${sendHelper}(`, continueStart);
  const helperEnd = topLevelDeclarationEnd(source, helperStart);
  if (helperStart === -1 || helperEnd === -1 || helperEnd >= continueStart) {
    throw new Error("Legacy thread bootstrap drift: low-level follow-up helper is unavailable");
  }
  const helperSource = source.slice(helperStart, helperEnd + 1);
  const turnId = onlyMatch(
    helperSource,
    /let [A-Za-z_$][\w$]*=[A-Za-z_$][\w$]*\([A-Za-z_$][\w$]*\),[A-Za-z_$][\w$]*=!1,([A-Za-z_$][\w$]*)=null;try/gu,
    "native follow-up turn identity",
  )[1];
  return {
    continueEnd: continueEnd + 1,
    continueSource,
    continueStart,
    helperEnd: helperEnd + 1,
    helperSource,
    helperStart,
    localThread,
    sendHelper,
    turnId,
  };
}

function assertLegacyThreadContinueTurnIdPatch(source) {
  if (countOccurrences(source, CONTINUE_TURN_MARKER) !== 1) {
    throw new Error("Legacy thread bootstrap drift: incomplete native turn-id marker");
  }
  const contract = nativeContinueTurnContract(source, true);
  const marker = `/*${CONTINUE_TURN_MARKER}*/`;
  const expectedReturn = `return{threadId:${contract.localThread},turnId:codexLinuxLegacyTurnId}`;
  if (
    source.slice(contract.helperStart - marker.length, contract.helperStart) !== marker ||
    !contract.helperSource.endsWith(`return ${contract.turnId}}`) ||
    !contract.continueSource.includes(
      `let codexLinuxLegacyTurnId;if(codexLinuxLegacyTurnId=await ${contract.sendHelper}(`,
    ) ||
    countOccurrences(contract.continueSource, expectedReturn) !== 3 ||
    countOccurrences(contract.continueSource, `return{threadId:${contract.localThread}}`) !== 0
  ) {
    throw new Error("Legacy thread bootstrap drift: incomplete native turn-id propagation");
  }
}

function applyLegacyThreadContinueTurnIdPatch(source) {
  const markerCount = countOccurrences(source, CONTINUE_TURN_MARKER);
  if (markerCount === 1) {
    assertLegacyThreadContinueTurnIdPatch(source);
    return source;
  }
  if (markerCount !== 0 || source.includes("codexLinuxLegacyTurnId")) {
    throw new Error("Legacy thread bootstrap drift: partial native turn-id propagation");
  }
  const contract = nativeContinueTurnContract(source, false);
  if (countOccurrences(contract.continueSource, `return{threadId:${contract.localThread}}`) !== 3) {
    throw new Error("Legacy thread bootstrap drift: native send-message return contract changed");
  }
  const patchedHelper = `/*${CONTINUE_TURN_MARKER}*/` +
    `${contract.helperSource.slice(0, -1)}return ${contract.turnId}}`;
  let patchedContinue = contract.continueSource.replace(
    `if(await ${contract.sendHelper}(`,
    `let codexLinuxLegacyTurnId;if(codexLinuxLegacyTurnId=await ${contract.sendHelper}(`,
  );
  patchedContinue = patchedContinue.replaceAll(
    `return{threadId:${contract.localThread}}`,
    `return{threadId:${contract.localThread},turnId:codexLinuxLegacyTurnId}`,
  );
  const patched = source.slice(0, contract.helperStart) + patchedHelper +
    source.slice(contract.helperEnd, contract.continueStart) + patchedContinue +
    source.slice(contract.continueEnd);
  assertLegacyThreadContinueTurnIdPatch(patched);
  return patched;
}

function codexLinuxResolveLegacyProjectV1({
  assignment,
  conversationCwd,
  projects,
  route,
  sourceThreadId,
  workspaceCwd,
}) {
  if (
    route?.routeKind !== "local-thread" ||
    route.conversationId !== sourceThreadId ||
    projects == null ||
    typeof projects !== "object" ||
    Array.isArray(projects)
  ) return null;
  const validProject = (projectId) => {
    const project = typeof projectId === "string" ? projects[projectId] : null;
    return projectId?.length > 0 &&
      project != null &&
      Array.isArray(project.rootPaths) &&
      project.rootPaths.length > 0 &&
      project.rootPaths.every((root) =>
        typeof root === "string" && root.startsWith("/") && root.length > 1);
  };
  if (assignment != null) {
    return assignment.projectKind === "local" && validProject(assignment.projectId)
      ? assignment.projectId
      : null;
  }
  if (route.projectContext != null) {
    return route.projectContext.hostId == null && validProject(route.projectContext.projectId)
      ? route.projectContext.projectId
      : null;
  }
  const cwd = workspaceCwd ?? conversationCwd;
  if (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.length <= 1) return null;
  const matches = Object.entries(projects).filter(([, project]) =>
    Array.isArray(project?.rootPaths) && project.rootPaths.includes(cwd));
  return matches.length === 1 && validProject(matches[0][0]) ? matches[0][0] : null;
}

function codexLinuxResolveBoundProjectV2({
  assignment,
  conversationCwd,
  projects,
  workspaceCwd,
}) {
  if (projects == null || typeof projects !== "object" || Array.isArray(projects)) return null;
  const validProject = (projectId) => {
    const project = typeof projectId === "string" ? projects[projectId] : null;
    return projectId?.length > 0 &&
      project != null &&
      Array.isArray(project.rootPaths) &&
      project.rootPaths.length > 0 &&
      project.rootPaths.every((root) =>
        typeof root === "string" && root.startsWith("/") && root.length > 1);
  };
  if (assignment != null) {
    return assignment.projectKind === "local" && validProject(assignment.projectId)
      ? assignment.projectId
      : null;
  }
  const cwd = workspaceCwd ?? conversationCwd;
  if (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.length <= 1) return null;
  const matches = Object.entries(projects).filter(([, project]) =>
    Array.isArray(project?.rootPaths) && project.rootPaths.includes(cwd));
  return matches.length === 1 && validProject(matches[0][0]) ? matches[0][0] : null;
}

async function codexLinuxBoundThreadArchivedV1(scope, hostManagersAtom, hostId, threadId) {
  try {
    const manager = scope.get(hostManagersAtom)?.find((candidate) =>
      candidate?.getHostId?.() === hostId);
    if (manager == null || typeof manager.listArchivedThreads !== "function") return null;
    const archived = await Promise.race([
      manager.listArchivedThreads(),
      new Promise((resolve) => setTimeout(() => resolve(null), 5_000)),
    ]);
    if (!Array.isArray(archived)) return null;
    return archived.some((thread) => thread?.id === threadId || thread?.threadId === threadId);
  } catch {
    return null;
  }
}

async function codexLinuxUnarchiveBoundThreadV1(scope, hostManagersAtom, hostId, threadId) {
  const archivedSnapshot = async (manager) => {
    try {
      const archived = await Promise.race([
        manager.listArchivedThreads(),
        new Promise((resolve) => setTimeout(() => resolve(null), 5_000)),
      ]);
      return Array.isArray(archived) ? archived : null;
    } catch {
      return null;
    }
  };
  const contains = (threads) => threads.some((thread) =>
    thread?.id === threadId || thread?.threadId === threadId);
  const manager = scope.get(hostManagersAtom)?.find((candidate) =>
    candidate?.getHostId?.() === hostId);
  if (
    manager == null ||
    typeof manager.listArchivedThreads !== "function" ||
    typeof manager.unarchiveConversation !== "function" ||
    typeof manager.readThread !== "function"
  ) return { status: "unavailable" };
  const before = await archivedSnapshot(manager);
  if (before == null) return { status: "unavailable" };
  if (!contains(before)) return { status: "not_archived" };
  try {
    await manager.unarchiveConversation(threadId);
  } catch {
    return { status: "commit_unknown" };
  }
  const deadline = Date.now() + 5_000;
  for (;;) {
    const after = await archivedSnapshot(manager);
    if (after == null) return { status: "commit_unknown" };
    if (!contains(after)) {
      try {
        const read = await manager.readThread(threadId, {
          includeTurns: false,
          requestOptions: {
            priority: "background",
            source: "tail_history",
            timeoutMs: 5_000,
          },
        });
        if (read?.thread?.id === threadId) return { status: "unarchived" };
      } catch {}
    }
    if (Date.now() >= deadline) return { status: "commit_unknown" };
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function codexLinuxBoundedTextV2(value, maxBytes = 8192) {
  const text = typeof value === "string" ? value : "";
  const encoder = new TextEncoder();
  if (encoder.encode(text).byteLength <= maxBytes) return { text, truncated: false };
  const characters = Array.from(text);
  let low = 0;
  let high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (encoder.encode(characters.slice(0, middle).join("")).byteLength <= maxBytes) low = middle;
    else high = middle - 1;
  }
  return { text: characters.slice(0, low).join(""), truncated: true };
}

function codexLinuxTagLegacyCursorV1(kind, value) {
  const prefix = kind === "read" ? "read:" : kind === "wait" ? "wait:" : null;
  if (
    prefix == null ||
    typeof value !== "string" ||
    value.length === 0 ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) return null;
  const bounded = codexLinuxBoundedTextV2(value, 1024 - prefix.length);
  if (bounded.truncated || bounded.text.length === 0) return null;
  return `${prefix}${bounded.text}`;
}

function codexLinuxUntagLegacyCursorV1(kind, value) {
  if (value === undefined) return undefined;
  const prefix = kind === "read" ? "read:" : kind === "wait" ? "wait:" : null;
  if (
    prefix == null ||
    typeof value !== "string" ||
    value.length <= prefix.length ||
    new TextEncoder().encode(value).byteLength > 1024 ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    !value.startsWith(prefix)
  ) return null;
  return value.slice(prefix.length);
}

function codexLinuxSettledLegacyTurnV3(turn) {
  if (
    turn == null ||
    typeof turn !== "object" ||
    typeof turn.id !== "string" ||
    turn.id.length === 0 ||
    turn.id.length > 128 ||
    !/^[A-Za-z0-9_.:-]+$/u.test(turn.id) ||
    !Array.isArray(turn.items) ||
    !["completed", "failed", "interrupted"].includes(turn.status)
  ) return null;
  const latestAssistant = [...turn.items].reverse().find((item) =>
    item?.type === "agentMessage" &&
    (item.phase === "final_answer" || item.phase == null) &&
    typeof item.text === "string" &&
    item.text.trim().length > 0);
  if (turn.status === "completed" && latestAssistant == null) return null;
  return {
    id: turn.id,
    status: turn.status,
    ...(latestAssistant == null
      ? {}
      : { latest_assistant_text: codexLinuxBoundedTextV2(latestAssistant.text, 8192) }),
  };
}

function codexLinuxOverlayLiveLegacyTurnV4(value, liveTurn) {
  if (
    value == null ||
    typeof value !== "object" ||
    value.thread == null ||
    typeof value.thread !== "object" ||
    !Array.isArray(value.turns) ||
    liveTurn == null ||
    typeof liveTurn !== "object" ||
    typeof liveTurn.turnId !== "string" ||
    liveTurn.turnId.length === 0 ||
    liveTurn.turnId.length > 128 ||
    !/^[A-Za-z0-9_.:-]+$/u.test(liveTurn.turnId) ||
    !["inProgress", "completed", "failed", "interrupted"].includes(liveTurn.status) ||
    !Array.isArray(liveTurn.items)
  ) return value;
  const persisted = value.turns[0];
  const items = liveTurn.items.length > 0 || persisted?.id !== liveTurn.turnId ||
    !Array.isArray(persisted?.items)
    ? liveTurn.items
    : persisted.items;
  const live = {
    ...(persisted != null && typeof persisted === "object" ? persisted : {}),
    id: liveTurn.turnId,
    status: liveTurn.status,
    items,
  };
  return {
    ...value,
    thread: {
      ...value.thread,
      status: { type: liveTurn.status === "inProgress" ? "active" : "idle" },
    },
    turns: [live, ...value.turns.filter((turn) => turn?.id !== liveTurn.turnId).slice(0, 4)],
  };
}

function codexLinuxOverlayLiveLegacyTurnsV5(value, liveTurns, includeLatest, maxTurns) {
  if (
    value == null ||
    typeof value !== "object" ||
    value.thread == null ||
    typeof value.thread !== "object" ||
    !Array.isArray(value.turns) ||
    !Array.isArray(liveTurns) ||
    typeof includeLatest !== "boolean" ||
    !Number.isSafeInteger(maxTurns) ||
    maxTurns < 1 ||
    maxTurns > 5
  ) return value;
  const valid = (turn) =>
    turn != null &&
    typeof turn === "object" &&
    typeof turn.turnId === "string" &&
    turn.turnId.length > 0 &&
    turn.turnId.length <= 128 &&
    /^[A-Za-z0-9_.:-]+$/u.test(turn.turnId) &&
    ["inProgress", "completed", "failed", "interrupted"].includes(turn.status) &&
    Array.isArray(turn.items);
  const publicTurns = liveTurns.filter(valid);
  if (publicTurns.length === 0) return value;
  const byId = new Map(publicTurns.map((turn) => [turn.turnId, turn]));
  const overlay = (persisted, live) => {
    const items = live.items.length > 0 || !Array.isArray(persisted?.items)
      ? live.items
      : persisted.items;
    return {
      ...(persisted != null && typeof persisted === "object" ? persisted : {}),
      id: live.turnId,
      status: live.status,
      items,
    };
  };
  const turns = value.turns.map((persisted) => {
    const live = byId.get(persisted?.id);
    return live == null ? persisted : overlay(persisted, live);
  });
  const latest = publicTurns.at(-1);
  if (
    includeLatest &&
    latest != null &&
    turns.length < maxTurns &&
    !turns.some((turn) => turn?.id === latest.turnId)
  ) turns.unshift(overlay(null, latest));
  return {
    ...value,
    thread: !includeLatest || latest == null
      ? value.thread
      : {
        ...value.thread,
        status: { type: latest.status === "inProgress" ? "active" : "idle" },
      },
    turns,
  };
}

function codexLinuxProjectLegacyReadV2(value, boundThreadId) {
  if (
    value == null ||
    typeof value !== "object" ||
    value.thread?.id !== boundThreadId ||
    value.thread?.hostId !== "local" ||
    !Array.isArray(value.turns)
  ) return null;
  const itemText = (item) => {
    if (item == null || typeof item !== "object") return { kind: "other", text: "" };
    if (item.type === "userMessage") {
      const text = Array.isArray(item.content)
        ? item.content.map((entry) =>
          typeof entry?.text === "string"
            ? entry.text
            : typeof entry?.content === "string" ? entry.content : "").join("\n")
        : "";
      return { kind: "user_message", text };
    }
    if (item.type === "agentMessage") return { kind: "agent_message", text: item.text };
    if (item.type === "plan") return { kind: "plan", text: item.text };
    if (item.type === "reasoning") {
      const text = typeof item.summary === "string"
        ? item.summary
        : Array.isArray(item.summary)
          ? item.summary.map((entry) => typeof entry === "string" ? entry : entry?.text ?? "").join("\n")
          : "";
      return { kind: "reasoning", text };
    }
    if (["commandExecution", "toolCall", "mcpToolCall", "dynamicToolCall"].includes(item.type)) {
      return { kind: "tool", text: item.command ?? item.name ?? "" };
    }
    return { kind: "other", text: "" };
  };
  let truncated = value.turns.length > 5;
  const turns = value.turns.slice(0, 5).flatMap((turn) => {
    if (
      turn == null ||
      typeof turn !== "object" ||
      typeof turn.id !== "string" ||
      turn.id.length === 0 ||
      turn.id.length > 128 ||
      !/^[A-Za-z0-9_.:-]+$/u.test(turn.id) ||
      !Array.isArray(turn.items)
    ) {
      truncated = true;
      return [];
    }
    const settled = codexLinuxSettledLegacyTurnV3(turn);
    const status = turn.status === "inProgress" ||
      (turn.status === "completed" && settled == null)
      ? "in_progress"
      : turn.status === "completed"
        ? "completed"
        : turn.status === "failed"
          ? "failed"
          : turn.status === "interrupted" ? "interrupted" : "other";
    let projectedSource = turn.items.length <= 4 ? turn.items : turn.items.slice(-4);
    if (settled?.latest_assistant_text != null) {
      const settledAssistant = [...turn.items].reverse().find((item) =>
        item?.type === "agentMessage" &&
        (item.phase === "final_answer" || item.phase == null) &&
        typeof item.text === "string" &&
        item.text.trim().length > 0);
      if (settledAssistant != null && !projectedSource.includes(settledAssistant)) {
        projectedSource = [settledAssistant, ...projectedSource.slice(-3)];
      }
    }
    const projectedItems = projectedSource.map((item) => {
      const projected = itemText(item);
      const content = codexLinuxBoundedTextV2(projected.text, 8192);
      if (content.truncated) truncated = true;
      return { kind: projected.kind, content };
    });
    const turnTruncated = turn.items.length > 4 || projectedItems.some((item) => item.content.truncated);
    if (turnTruncated) truncated = true;
    return [{ id: turn.id, status, items: projectedItems, truncated: turnTruncated }];
  });
  let cursor;
  if (value.page?.nextCursor != null) {
    cursor = codexLinuxTagLegacyCursorV1("read", value.page.nextCursor);
    if (cursor == null) return null;
  }
  return { ...(cursor == null ? {} : { cursor }), turns, truncated };
}

function codexLinuxProjectLegacyWaitV2(value, boundThreadId, snapshot) {
  if (value == null || typeof value !== "object" || !Array.isArray(value.polls)) return null;
  const poll = value.polls.find((entry) => entry?.thread?.id === boundThreadId &&
    entry?.thread?.hostId === "local");
  if (poll == null) return null;
  const cursor = codexLinuxTagLegacyCursorV1("wait", poll.cursor);
  if (cursor == null) return null;
  const settled = snapshot?.thread?.id === boundThreadId && snapshot?.thread?.hostId === "local"
    ? codexLinuxSettledLegacyTurnV3(snapshot?.turns?.[0])
    : null;
  const pollMatchesSettled = settled != null &&
    poll.latestTurn?.id === settled.id && poll.latestTurn?.status === settled.status;
  const rawStatus = poll.thread?.status?.type;
  const threadStatus = !pollMatchesSettled && rawStatus === "idle"
    ? "active"
    : ["active", "idle", "notLoaded", "systemError"].includes(rawStatus)
      ? ({ active: "active", idle: "idle", notLoaded: "not_loaded", systemError: "system_error" })[rawStatus]
      : "other";
  const wakeReason = value.wake?.reason === "turnCompleted"
    ? (pollMatchesSettled ? "turn_completed" : "other")
    : value.wake?.reason === "needsAttention" ? "needs_attention" : value.wake == null ? null : "other";
  const rawAssistant = typeof poll.latestAssistantMessage === "string"
    ? poll.latestAssistantMessage
    : poll.latestAssistantMessage?.text;
  const latestAssistantText = pollMatchesSettled && settled.latest_assistant_text != null
    ? settled.latest_assistant_text
    : typeof rawAssistant === "string" ? codexLinuxBoundedTextV2(rawAssistant, 8192) : null;
  const terminalTurn = pollMatchesSettled
    ? { terminal_turn_id: settled.id, terminal_turn_status: settled.status }
    : {};
  return {
    cursor,
    timed_out: value.timedOut === true,
    ...(wakeReason == null ? {} : { wake_reason: wakeReason }),
    thread_status: threadStatus,
    ...(latestAssistantText == null ? {} : { latest_assistant_text: latestAssistantText }),
    ...terminalTurn,
    truncated: latestAssistantText?.truncated === true,
  };
}

// Serialized into the split renderer. The native create workflow resolves to
// `{kind:"creation",result:{status,conversationId,firstTurn}}`; a queued
// worktree or an unsettled creation carries no confirmed thread identity.
function codexLinuxLegacyCreateReceiptV1(receipt) {
  if (receipt == null || typeof receipt !== "object" || receipt.kind !== "creation") return null;
  const result = receipt.result;
  if (result == null || typeof result !== "object" || result.status !== "created") return null;
  const firstTurn = result.firstTurn;
  return {
    threadId: result.conversationId,
    turnId: firstTurn != null && typeof firstTurn === "object" && firstTurn.status === "accepted"
      ? firstTurn.turnId
      : undefined,
  };
}

function rendererServiceSource(contract) {
  const {
    appActions,
    assignments,
    conversationCwd,
    continueThreadName,
    createThreadName,
    hostForThread,
    hostManagers,
    threadHost,
    latestTurn,
    latestTurnObject,
    mergedTurnsObject,
    localHost,
    projects,
    readThreadName,
    serviceBase,
    threadWorkspaceCwd,
    waitThreadsName,
  } = contract;
  const split = contract.layout === "split";
  // The split layout reaches the native workflows through the execution
  // chunk's bridge, loaded only after local validation and binding checks.
  const native = split
    ? { create: "codexLinuxNative.create", continue: "codexLinuxNative.continue", read: "codexLinuxNative.read", wait: "codexLinuxNative.wait" }
    : { create: createThreadName, continue: continueThreadName, read: readThreadName, wait: waitThreadsName };
  const loadNative = (failure) => split
    ? `let codexLinuxNative;try{codexLinuxNative=await codexLinuxLoadLegacyNativeV1()}catch{return ${failure}}`
    : "";
  const createReceipt = split
    ? `let q=codexLinuxLegacyCreateReceiptV1(d),f=q?.threadId;if(typeof f!==\`string\`||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(f))return i(\`dispatch_unknown\`,\`dispatch_unknown\`,void 0,void 0,\`native_create_receipt_invalid\`);` +
      `let p=q.turnId??a.get(${latestTurn},f);return typeof p===\`string\`&&p.length>0&&p.length<=128?i(\`turn_confirmed\`,void 0,f,p):i(\`thread_confirmed\`,\`turn_unconfirmed\`,f)`
    : `let f=d?.threadId;if(typeof f!==\`string\`||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(f))return i(\`dispatch_unknown\`,\`dispatch_unknown\`,void 0,void 0,\`native_create_receipt_invalid\`);` +
      `let p=a.get(${latestTurn},f);return typeof p===\`string\`&&p.length>0&&p.length<=128?i(\`turn_confirmed\`,void 0,f,p):i(\`thread_confirmed\`,\`turn_unconfirmed\`,f)`;
  const splitHelpers = split
    ? [
      `codexLinuxLegacyCreateReceiptV1=${codexLinuxLegacyCreateReceiptV1.toString()},`,
      `codexLinuxLoadLegacyNativeV1=async()=>{let e=(await ${contract.executionLoader})?.${EXECUTION_BRIDGE_NAME};if(typeof e!==\`function\`)throw Error(\`Legacy thread native bridge is unavailable\`);let t=e();if(t==null||[\`create\`,\`continue\`,\`read\`,\`wait\`].some(e=>typeof t[e]!==\`function\`))throw Error(\`Legacy thread native bridge is incomplete\`);return t},`,
    ]
    : [];
  return [
    `/*${RENDERER_MARKER}*/`,
    `codexLinuxResolveBoundProjectV2=${codexLinuxResolveBoundProjectV2.toString()},`,
    `codexLinuxBoundThreadArchivedV1=${codexLinuxBoundThreadArchivedV1.toString()},`,
    `codexLinuxUnarchiveBoundThreadV1=${codexLinuxUnarchiveBoundThreadV1.toString()},`,
    `codexLinuxBoundedTextV2=${codexLinuxBoundedTextV2.toString()},`,
    `codexLinuxTagLegacyCursorV1=${codexLinuxTagLegacyCursorV1.toString()},`,
    `codexLinuxUntagLegacyCursorV1=${codexLinuxUntagLegacyCursorV1.toString()},`,
    `codexLinuxSettledLegacyTurnV3=${codexLinuxSettledLegacyTurnV3.toString()},`,
    `codexLinuxOverlayLiveLegacyTurnV4=${codexLinuxOverlayLiveLegacyTurnV4.toString()},`,
    `codexLinuxOverlayLiveLegacyTurnsV5=${codexLinuxOverlayLiveLegacyTurnsV5.toString()},`,
    `codexLinuxProjectLegacyReadV2=${codexLinuxProjectLegacyReadV2.toString()},`,
    `codexLinuxProjectLegacyWaitV2=${codexLinuxProjectLegacyWaitV2.toString()},`,
    ...splitHelpers,
    `codexLinuxLegacyThreadBootstrap=new(class extends ${serviceBase}{`,
    `async create(e){`,
    `let t=e?.source_thread_id,n=e?.prompt,r=e?.title,i=(e,n,r,i,a)=>({reached_state:e,ok:e===\`turn_confirmed\`,...n==null?{}:{error_code:n},...r==null?{}:{created_thread_id:r},...i==null?{}:{created_turn_id:i},...a==null?{}:{dispatch_failure_stage:a}});`,
    `if(e==null||typeof e!==\`object\`||Array.isArray(e)||Object.keys(e).some(e=>![\`source_thread_id\`,\`prompt\`,\`title\`].includes(e))||typeof t!==\`string\`||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(t)||typeof n!==\`string\`||n.length===0||new TextEncoder().encode(n).byteLength>131072||r!==void 0&&(typeof r!==\`string\`||r.length===0||new TextEncoder().encode(r).byteLength>512))return i(\`not_dispatched\`,\`invalid_context\`);`,
    `let a=${appActions}.scope;if(a==null)return i(\`not_dispatched\`,\`broker_unavailable\`);`,
    `if(${threadHost("a","t")}!==${localHost})return i(\`not_dispatched\`,\`source_not_local\`);`,
    `let s=codexLinuxResolveBoundProjectV2({assignment:a.get(${assignments})?.[t],conversationCwd:a.get(${conversationCwd},t),projects:a.get(${projects}),workspaceCwd:a.get(${threadWorkspaceCwd},t)});if(s==null)return i(\`not_dispatched\`,\`project_unresolved\`);`,
    `${loadNative("i(\`not_dispatched\`,\`broker_unavailable\`)")}let d;try{d=await ${native.create}({scope:a,prompt:n,aeonSourceHostId:void 0,sourceThreadId:t,target:{type:\`project\`,projectId:s,environment:{type:\`local\`}},threadSource:\`user\`,title:r})}catch{return i(\`dispatch_unknown\`,\`dispatch_unknown\`,void 0,void 0,\`native_create_exception\`)}`,
    createReceipt,
    `}`,
    `async continue(e){`,
    `let t=e?.source_thread_id,n=e?.bound_thread_id,r=e?.prompt,a=(e,t)=>({reached_state:e,ok:!1,error_code:t});`,
    `if(e==null||typeof e!==\`object\`||Array.isArray(e)||Object.keys(e).some(e=>![\`source_thread_id\`,\`bound_thread_id\`,\`prompt\`].includes(e))||typeof t!==\`string\`||typeof n!==\`string\`||t===n||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(t)||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(n)||typeof r!==\`string\`||r.length===0||new TextEncoder().encode(r).byteLength>131072)return a(\`not_dispatched\`,\`invalid_context\`);`,
    `let o=${appActions}.scope;if(o==null)return a(\`not_dispatched\`,\`broker_unavailable\`);if(${threadHost("o","t")}!==${localHost})return a(\`not_dispatched\`,\`binding_invalid\`);`,
    `let s=o.get(${projects}),c=o.get(${assignments}),l=(e,t)=>codexLinuxResolveBoundProjectV2({assignment:c?.[e],conversationCwd:o.get(${conversationCwd},e),projects:s,workspaceCwd:o.get(${threadWorkspaceCwd},e)??t}),u=l(t);if(u==null)return a(\`not_dispatched\`,\`binding_invalid\`);`,
    `let b=await codexLinuxBoundThreadArchivedV1(o,${hostManagers},${localHost},n);if(b===!0)return a(\`not_dispatched\`,\`bound_thread_archived\`);if(b==null)return a(\`not_dispatched\`,\`bound_thread_unavailable\`);`,
    `${loadNative("a(\`not_dispatched\`,\`broker_unavailable\`)")}let d;try{d=await ${native.read}({scope:o,hostId:${localHost},includeOutputs:!1,materializeChatGptAttachments:!1,maxOutputCharsPerItem:256,threadId:n,turnLimit:1})}catch{return a(\`not_dispatched\`,\`bound_thread_unavailable\`)}d=codexLinuxOverlayLiveLegacyTurnV4(d,o.get(${latestTurnObject},n));let f=l(n,d?.thread?.cwd),p=d?.turns?.[0]??null,m=p?.id??null,y=codexLinuxSettledLegacyTurnV3(p);if(d?.thread?.id!==n||d?.thread?.hostId!==${localHost}||f==null||u!==f)return a(\`not_dispatched\`,\`binding_invalid\`);if(![\`idle\`,\`notLoaded\`].includes(d?.thread?.status?.type)||y==null||y.id!==m)return a(\`not_dispatched\`,\`child_not_idle\`);`,
    `let h;try{h=await ${native.continue}({scope:o,hostId:${localHost},preferredHostId:${localHost},sourceThreadId:t,threadId:n,prompt:r})}catch{return a(\`dispatch_unknown\`,\`dispatch_unknown\`)}if(h?.threadId!==n)return a(\`dispatch_unknown\`,\`dispatch_unknown\`);let g=h?.turnId;if(typeof g!==\`string\`||g===m||g.length===0||g.length>128||!/^[A-Za-z0-9_.:-]+$/.test(g))return a(\`dispatch_unknown\`,\`turn_unconfirmed\`);return{reached_state:\`turn_confirmed\`,ok:!0,bound_thread_id:n,created_turn_id:g,disposition:\`dispatched\`,prompt_dispatched:!0}`,
    `}`,
    `async unarchive(e){`,
    `let t=e?.source_thread_id,n=e?.bound_thread_id,r=e=>({ok:!1,error_code:e});`,
    `if(e==null||typeof e!==\`object\`||Array.isArray(e)||Object.keys(e).some(e=>![\`source_thread_id\`,\`bound_thread_id\`].includes(e))||typeof t!==\`string\`||typeof n!==\`string\`||t===n||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(t)||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(n))return r(\`invalid_context\`);`,
    `let o=${appActions}.scope;if(o==null)return r(\`bound_thread_unavailable\`);if(${threadHost("o","t")}!==${localHost})return r(\`binding_invalid\`);`,
    `let a=await codexLinuxUnarchiveBoundThreadV1(o,${hostManagers},${localHost},n);if(a.status===\`not_archived\`)return r(\`bound_thread_not_archived\`);if(a.status===\`unavailable\`)return r(\`bound_thread_unavailable\`);if(a.status!==\`unarchived\`)return r(\`lifecycle_commit_unknown\`);return{ok:!0,bound_thread_id:n,archived_before:!0,archived_after:!1,prompt_dispatched:!1}`,
    `}`,
    `async recover(e){`,
    `let t=e?.source_thread_id,n=e?.bound_thread_id,r=e=>({ok:!1,error_code:e});`,
    `if(e==null||typeof e!==\`object\`||Array.isArray(e)||Object.keys(e).some(e=>![\`source_thread_id\`,\`bound_thread_id\`].includes(e))||typeof t!==\`string\`||typeof n!==\`string\`||t===n||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(t)||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(n))return r(\`invalid_context\`);`,
    `let o=${appActions}.scope;if(o==null)return r(\`bound_thread_unavailable\`);if(${threadHost("o","t")}!==${localHost})return r(\`binding_invalid\`);`,
    `let b=await codexLinuxBoundThreadArchivedV1(o,${hostManagers},${localHost},n);if(b===!0)return r(\`bound_thread_archived\`);if(b==null)return r(\`bound_thread_unavailable\`);`,
    `let s=o.get(${projects}),c=o.get(${assignments}),l=(e,t)=>codexLinuxResolveBoundProjectV2({assignment:c?.[e],conversationCwd:o.get(${conversationCwd},e),projects:s,workspaceCwd:o.get(${threadWorkspaceCwd},e)??t}),u=l(t);if(u==null)return r(\`binding_invalid\`);`,
    `${loadNative("r(\`bound_thread_unavailable\`)")}let d;try{d=await ${native.read}({scope:o,hostId:${localHost},includeOutputs:!1,materializeChatGptAttachments:!1,maxOutputCharsPerItem:256,threadId:n,turnLimit:1})}catch{return r(\`bound_thread_unavailable\`)}d=codexLinuxOverlayLiveLegacyTurnV4(d,o.get(${latestTurnObject},n));let f=l(n,d?.thread?.cwd),p=d?.turns?.[0]??null,m=codexLinuxSettledLegacyTurnV3(p),y=d?.thread?.status?.type;if(d?.thread?.id!==n||d?.thread?.hostId!==${localHost}||f==null||u!==f)return r(\`binding_invalid\`);if(![\`idle\`,\`notLoaded\`].includes(y)||m==null)return r(\`child_not_idle\`);return{ok:!0,bound_thread_id:n,observed_turn_id:m.id,observed_turn_status:m.status,has_non_empty_final:m.latest_assistant_text?.text?.trim?.().length>0}`,
    `}`,
    `async read(e){`,
    `let t=e?.source_thread_id,n=e?.bound_thread_id,r=e?.cursor,i=e?.turn_limit,a=e=>({ok:!1,error_code:e});`,
    `if(e==null||typeof e!==\`object\`||Array.isArray(e)||Object.keys(e).some(e=>![\`source_thread_id\`,\`bound_thread_id\`,\`cursor\`,\`turn_limit\`].includes(e))||typeof t!==\`string\`||typeof n!==\`string\`||t===n||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(t)||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(n)||r!==void 0&&(typeof r!==\`string\`||r.length===0||new TextEncoder().encode(r).byteLength>1024||/[\\u0000-\\u001f\\u007f]/.test(r))||!Number.isSafeInteger(i)||i<1||i>5)return a(\`invalid_context\`);`,
    `let x=codexLinuxUntagLegacyCursorV1(\`read\`,r);if(r!==void 0&&x==null)return a(\`invalid_cursor\`);`,
    `let o=${appActions}.scope;if(o==null)return a(\`broker_unavailable\`);if(${threadHost("o","t")}!==${localHost})return a(\`binding_invalid\`);`,
    `let s=o.get(${projects}),c=o.get(${assignments}),l=(e,t)=>codexLinuxResolveBoundProjectV2({assignment:c?.[e],conversationCwd:o.get(${conversationCwd},e),projects:s,workspaceCwd:o.get(${threadWorkspaceCwd},e)??t}),u=l(t);if(u==null)return a(\`binding_invalid\`);`,
    `${loadNative("a(\`broker_unavailable\`)")}let f;try{f=await ${native.read}({scope:o,cursor:x,hostId:${localHost},includeOutputs:!1,materializeChatGptAttachments:!1,maxOutputCharsPerItem:8192,threadId:n,turnLimit:i})}catch{let e=await codexLinuxBoundThreadArchivedV1(o,${hostManagers},${localHost},n);return a(e===!0?\`bound_thread_archived\`:\`bound_thread_unavailable\`)}f=codexLinuxOverlayLiveLegacyTurnsV5(f,o.get(${mergedTurnsObject},n),x===void 0,i);`,
    `let d=l(n,f?.thread?.cwd);if(f?.thread?.id!==n||f?.thread?.hostId!==${localHost}||d==null||u!==d)return a(\`binding_invalid\`);let p=codexLinuxProjectLegacyReadV2(f,n);return p==null?a(\`bound_thread_unavailable\`):{ok:!0,bound_thread_id:n,...p}`,
    `}`,
    `async wait(e){`,
    `let t=e?.source_thread_id,n=e?.bound_thread_id,r=e?.cursor,i=e?.timeout_ms,a=e=>({ok:!1,error_code:e});`,
    `if(e==null||typeof e!==\`object\`||Array.isArray(e)||Object.keys(e).some(e=>![\`source_thread_id\`,\`bound_thread_id\`,\`cursor\`,\`timeout_ms\`].includes(e))||typeof t!==\`string\`||typeof n!==\`string\`||t===n||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(t)||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(n)||r!==void 0&&(typeof r!==\`string\`||r.length===0||new TextEncoder().encode(r).byteLength>1024||/[\\u0000-\\u001f\\u007f]/.test(r))||!Number.isSafeInteger(i)||i<0||i>12e4)return a(\`invalid_context\`);`,
    `let x=codexLinuxUntagLegacyCursorV1(\`wait\`,r);if(r!==void 0&&x==null)return a(\`invalid_cursor\`);`,
    `let o=${appActions}.scope;if(o==null)return a(\`broker_unavailable\`);if(${threadHost("o","t")}!==${localHost})return a(\`binding_invalid\`);`,
    `let s=o.get(${projects}),c=o.get(${assignments}),l=(e,t)=>codexLinuxResolveBoundProjectV2({assignment:c?.[e],conversationCwd:o.get(${conversationCwd},e),projects:s,workspaceCwd:o.get(${threadWorkspaceCwd},e)??t}),u=l(t);if(u==null)return a(\`binding_invalid\`);`,
    `${loadNative("a(\`broker_unavailable\`)")}let d;try{d=await ${native.read}({scope:o,hostId:${localHost},includeOutputs:!1,materializeChatGptAttachments:!1,maxOutputCharsPerItem:256,threadId:n,turnLimit:1})}catch{let e=await codexLinuxBoundThreadArchivedV1(o,${hostManagers},${localHost},n);return a(e===!0?\`bound_thread_archived\`:\`bound_thread_unavailable\`)}d=codexLinuxOverlayLiveLegacyTurnV4(d,o.get(${latestTurnObject},n));let f=l(n,d?.thread?.cwd);if(d?.thread?.id!==n||d?.thread?.hostId!==${localHost}||f==null||u!==f)return a(\`binding_invalid\`);`,
    `let p;try{p=await ${native.wait}({scope:o,targets:[{threadId:n,hostId:${localHost},afterCursor:x}],timeoutMs:i})}catch{let e=await codexLinuxBoundThreadArchivedV1(o,${hostManagers},${localHost},n);return a(e===!0?\`bound_thread_archived\`:\`bound_thread_unavailable\`)}`,
    `let m;try{m=await ${native.read}({scope:o,hostId:${localHost},includeOutputs:!1,materializeChatGptAttachments:!1,maxOutputCharsPerItem:8192,threadId:n,turnLimit:1})}catch{let e=await codexLinuxBoundThreadArchivedV1(o,${hostManagers},${localHost},n);return a(e===!0?\`bound_thread_archived\`:\`bound_thread_unavailable\`)}m=codexLinuxOverlayLiveLegacyTurnV4(m,o.get(${latestTurnObject},n));let h=l(n,m?.thread?.cwd);if(m?.thread?.id!==n||m?.thread?.hostId!==${localHost}||h==null||u!==h)return a(\`binding_invalid\`);let g=codexLinuxProjectLegacyWaitV2(p,n,m);return g==null?a(\`bound_thread_unavailable\`):{ok:!0,bound_thread_id:n,...g}`,
    `}})`,
  ].join("");
}

function rendererDependencySource(contract) {
  // Split-layout native workflows are initialized by the execution bridge.
  const initializers = contract.layout === "split"
    ? [contract.threadWorkspaceInitializer, contract.conversationInitializer]
    : [
      contract.createInitializer,
      contract.continueInitializer,
      contract.readInitializer,
      contract.waitInitializer,
      contract.threadWorkspaceInitializer,
      contract.conversationInitializer,
    ];
  return [...new Set(initializers)].map((initializer) => `${initializer}(),`).join("");
}

function rendererDeclarations(contract) {
  return contract.layout === "split" ? SPLIT_RENDERER_DECLARATIONS : RENDERER_DECLARATIONS;
}

// Adds the private service to the host-services module: its names join the
// service's own declaration list so they stay module scoped and assignable
// from inside the initializer. Pre-26.915 that list continues into the
// initializer assignment; 26.915 terminates it before a lazy initializer
// function. `original` is the bundle the contract was derived from.
function insertRendererHostService(original, patched, contract) {
  const initializerOpen =
    `${contract.serviceInitializer}=${contract.serviceLoader}((()=>{`;
  const lazyOpen = `function ${contract.serviceInitializer}(){return(${initializerOpen}`;
  const declarations = rendererDeclarations(contract);
  const declarationNeedle = contract.serviceModuleForm === "lazy"
    ? `${contract.serviceAssemblyName};${lazyOpen}`
    : `${contract.serviceAssemblyName},${initializerOpen}`;
  const declarationReplacement = contract.serviceModuleForm === "lazy"
    ? `${contract.serviceAssemblyName},${declarations};${lazyOpen}`
    : `${contract.serviceAssemblyName},${declarations},${initializerOpen}`;
  if (countOccurrences(original, declarationNeedle) !== 1) {
    throw new Error("Legacy thread bootstrap drift: renderer service declaration is unavailable");
  }
  patched = patched.replace(declarationNeedle, declarationReplacement);

  const assemblyIndex = patched.indexOf(
    `${contract.serviceInitializer}=${contract.serviceLoader}((()=>{`,
  );
  const initializerBodyStart = patched.indexOf("(()=>{", assemblyIndex);
  const classStart = patched.indexOf(`${contract.serviceClassName}=class`, initializerBodyStart);
  if (assemblyIndex === -1 || initializerBodyStart === -1 || classStart === -1) {
    throw new Error("Legacy thread bootstrap drift: renderer initializer insertion point is unavailable");
  }
  const serviceSource = rendererServiceSource(contract);
  const dependencySource = rendererDependencySource(contract);
  patched = patched.slice(0, classStart) + dependencySource + serviceSource + "," + patched.slice(classStart);

  const originalAssembly = contract.serviceAssembly;
  const assemblyWithPrivateService = originalAssembly.replace(
    `{appActions:${contract.appActions},`,
    () => `{appActions:${contract.appActions},${PRIVATE_SERVICE_KEY}:codexLinuxLegacyThreadBootstrap,`,
  );
  if (assemblyWithPrivateService === originalAssembly) {
    throw new Error("Legacy thread bootstrap drift: could not add the private renderer service");
  }
  const assemblyMatches = countOccurrences(patched, originalAssembly);
  if (assemblyMatches !== 1) {
    throw new Error(
      `Legacy thread bootstrap drift: expected one unpatched service assembly, found ${assemblyMatches}`,
    );
  }
  patched = patched.replace(originalAssembly, () => assemblyWithPrivateService);

  if (
    countOccurrences(patched, RENDERER_MARKER) !== 1 ||
    countOccurrences(patched, `${PRIVATE_SERVICE_KEY}:codexLinuxLegacyThreadBootstrap`) !== 1 ||
    patched.includes(`${PRIVATE_SERVICE_KEY}:async`) ||
    serviceSource.includes("appActions.run")
  ) {
    throw new Error("Legacy thread bootstrap drift: renderer postconditions failed");
  }
  return patched;
}

function assertRendererHostService(source, contract) {
  const expectedServiceSource = rendererServiceSource(contract);
  const dependencySource = rendererDependencySource(contract);
  const expectedPrivateRegion =
    `${dependencySource}${expectedServiceSource},${contract.serviceClassName}=class`;
  const declarations = rendererDeclarations(contract);
  if (
    countOccurrences(source, RENDERER_MARKER) !== 1 ||
    countOccurrences(source, expectedPrivateRegion) !== 1 ||
    countOccurrences(source, expectedServiceSource) !== 1 ||
    countOccurrences(source, declarations) !== 1 ||
    countOccurrences(source, `${contract.serviceAssemblyName},${declarations}${
      contract.serviceModuleForm === "lazy" ? ";function " : ","
    }${contract.serviceInitializer}`) !== 1
  ) {
    throw new Error("Legacy thread bootstrap drift: incomplete renderer service assembly");
  }
  if (!contract.serviceAssembly.includes(
    `appActions:${contract.appActions},legacyThreadCoordination:codexLinuxLegacyThreadBootstrap,`,
  )) {
    throw new Error("Legacy thread bootstrap drift: incomplete renderer service assembly");
  }
  if (expectedServiceSource.includes(`${PRIVATE_SERVICE_KEY}:async`) ||
      expectedServiceSource.includes("legacyThreadCoordination.runInPrimaryWindow")) {
    throw new Error("Legacy thread bootstrap drift: renderer private service escaped isolation");
  }
}

function applyLegacyThreadBootstrapRendererPatch(source) {
  const markerCount = countOccurrences(source, RENDERER_MARKER);
  const turnMarkerCount = countOccurrences(source, CONTINUE_TURN_MARKER);
  if (markerCount === 1 && turnMarkerCount === 1) {
    assertCompleteLegacyThreadBootstrapRendererPatch(source);
    return source;
  }
  if (markerCount !== 0 || turnMarkerCount !== 0 || source.includes(`${PRIVATE_SERVICE_KEY}:`)) {
    throw new Error("Legacy thread bootstrap drift: renderer contains a partial private service");
  }
  const withTurnId = applyLegacyThreadContinueTurnIdPatch(source);
  const contract = legacyRendererContract(withTurnId);
  const patched = insertRendererHostService(source, withTurnId, contract);
  if (countOccurrences(patched, CONTINUE_TURN_MARKER) !== 1) {
    throw new Error("Legacy thread bootstrap drift: renderer postconditions failed");
  }
  assertCompleteLegacyThreadBootstrapRendererPatch(patched);
  return patched;
}

function assertCompleteLegacyThreadBootstrapRendererPatch(source) {
  assertLegacyThreadContinueTurnIdPatch(source);
  assertRendererHostService(source, legacyRendererContract(source));
}

// `chunks` holds the app-shared, app-initial, and execution sources; `files`
// their asset file names, which the chunks use to import one another.
// Returns all three patched sources, or throws without partial output.
function applyLegacyThreadBootstrapSplitRendererPatch(chunks, files) {
  const { shared, initial, execution } = chunks;
  const markers = [
    countOccurrences(shared, RENDERER_MARKER),
    countOccurrences(initial, CONTINUE_TURN_MARKER),
    countOccurrences(execution, EXECUTION_BRIDGE_MARKER),
  ];
  if (markers.every((count) => count === 1)) {
    assertCompleteLegacyThreadBootstrapSplitRendererPatch(chunks, files);
    return { shared, initial, execution };
  }
  if (
    markers.some((count) => count !== 0) ||
    shared.includes(`${PRIVATE_SERVICE_KEY}:`) ||
    shared.includes("codexLinuxLoadLegacyNativeV1") ||
    initial.includes(RENDERER_MARKER) ||
    initial.includes(`${PRIVATE_SERVICE_KEY}:`) ||
    execution.includes(EXECUTION_BRIDGE_NAME)
  ) {
    throw new Error("Legacy thread bootstrap drift: split renderer contains a partial private service");
  }
  const patchedInitial = applyLegacyThreadContinueTurnIdPatch(initial);
  const contract = splitRendererContract({ shared, initial: patchedInitial, execution }, files);

  const exportList = chunkExports(execution, "execution");
  if ([...exportList.exports.values()].includes(EXECUTION_BRIDGE_NAME)) {
    throw new Error("Legacy thread bootstrap drift: execution already exports the native bridge");
  }
  const exportOpen = exportList.index;
  const exportClose = exportOpen + "export{".length + exportList.list.length;
  const patchedExecution = execution.slice(0, exportOpen) + executionBridgeSource(contract) +
    execution.slice(exportOpen, exportClose) + `,${EXECUTION_BRIDGE_NAME}` +
    execution.slice(exportClose);

  const patchedShared = insertRendererHostService(shared, shared, contract);
  const patched = { shared: patchedShared, initial: patchedInitial, execution: patchedExecution };
  assertCompleteLegacyThreadBootstrapSplitRendererPatch(patched, files);
  return patched;
}

function assertCompleteLegacyThreadBootstrapSplitRendererPatch(chunks, files) {
  const { shared, initial, execution } = chunks;
  assertLegacyThreadContinueTurnIdPatch(initial);
  if (
    initial.includes(RENDERER_MARKER) ||
    initial.includes(EXECUTION_BRIDGE_NAME) ||
    shared.includes(CONTINUE_TURN_MARKER) ||
    execution.includes(RENDERER_MARKER)
  ) {
    throw new Error("Legacy thread bootstrap drift: split renderer patch is misplaced");
  }
  const contract = splitRendererContract(chunks, files);
  const bridge = executionBridgeSource(contract);
  const exportList = chunkExports(execution, "execution");
  const bridgeExports = [...exportList.exports].filter(
    ([local, exported]) => local === EXECUTION_BRIDGE_NAME || exported === EXECUTION_BRIDGE_NAME,
  );
  // Later patches may add top-level declarations and export entries after the
  // bridge, so it only has to stay one top-level statement before the export.
  const bridgeIndex = execution.indexOf(bridge);
  if (
    countOccurrences(execution, EXECUTION_BRIDGE_MARKER) !== 1 ||
    countOccurrences(execution, EXECUTION_BRIDGE_NAME) !== 2 ||
    countOccurrences(execution, bridge) !== 1 ||
    bridgeIndex === -1 ||
    bridgeIndex + bridge.length > exportList.index ||
    ![";", "}"].includes(execution[bridgeIndex - 1]) ||
    bridgeExports.length !== 1 ||
    bridgeExports[0][0] !== EXECUTION_BRIDGE_NAME ||
    bridgeExports[0][1] !== EXECUTION_BRIDGE_NAME
  ) {
    throw new Error("Legacy thread bootstrap drift: incomplete execution native bridge");
  }
  assertRendererHostService(shared, contract);
}

// Serialized into the patched Electron main bundle. Keep this function free of
// closures over patch-time variables and never include prompt/title in errors.
function codexLinuxLegacyThreadBootstrapMainRuntimeV1(hostService, disposables) {
  const owner = codexLinuxLegacyThreadBootstrapMainRuntimeV1;
  if (process.platform !== "linux" || owner.state != null) return false;

  const childProcess = require("node:child_process");
  const crypto = require("node:crypto");
  const fs = require("node:fs");
  const path = require("node:path");
  const runtimeDir = process.env.XDG_RUNTIME_DIR?.trim();
  const stateDir = process.env.CODEX_LINUX_APP_STATE_DIR?.trim();
  let traceSequence = 0;
  const trace = (event, details = {}) => {
    if (typeof event !== "string" || !/^[a-z0-9-]{1,64}$/u.test(event)) return;
    const status = {
      schema_version: 1,
      event,
      at_ms: Date.now(),
      electron_pid: process.pid,
    };
    if (Number.isSafeInteger(details.broker_pid) && details.broker_pid > 0) {
      status.broker_pid = details.broker_pid;
    }
    if (typeof details.bound === "boolean") status.bound = details.bound;
    if (Number.isSafeInteger(details.exit_code) && details.exit_code >= 0) {
      status.exit_code = details.exit_code;
    }
    if (typeof details.signal === "string" && /^[A-Z0-9]{1,16}$/u.test(details.signal)) {
      status.signal = details.signal;
    }
    if (typeof details.reason === "string" && /^[a-z0-9-]{1,64}$/u.test(details.reason)) {
      status.reason = details.reason;
    }
    try {
      process.stdout?.write?.(`[linux-legacy-thread] ${JSON.stringify(status)}\n`);
    } catch {}
    if (!stateDir || !path.isAbsolute(stateDir)) return;
    let temporary = null;
    try {
      const stateMetadata = fs.lstatSync(stateDir);
      const uid = typeof process.getuid === "function" ? process.getuid() : null;
      if (
        !stateMetadata.isDirectory() ||
        stateMetadata.isSymbolicLink() ||
        (uid != null && stateMetadata.uid !== uid) ||
        path.normalize(stateDir) !== stateDir ||
        fs.realpathSync(stateDir) !== stateDir
      ) return;
      const directory = path.join(stateDir, "legacy-thread-parent-pull");
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const directoryMetadata = fs.lstatSync(directory);
      if (
        !directoryMetadata.isDirectory() ||
        directoryMetadata.isSymbolicLink() ||
        (uid != null && directoryMetadata.uid !== uid) ||
        fs.realpathSync(directory) !== directory
      ) return;
      fs.chmodSync(directory, 0o700);
      const target = path.join(directory, "runtime-status.json");
      temporary = path.join(
        directory,
        `.runtime-status.${process.pid}.${Date.now()}.${traceSequence++}.tmp`,
      );
      fs.writeFileSync(temporary, `${JSON.stringify(status)}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, target);
      fs.chmodSync(target, 0o600);
      temporary = null;
    } catch {
      if (temporary != null) {
        try { fs.unlinkSync(temporary); } catch {}
      }
    }
  };
  if (!runtimeDir || !path.isAbsolute(runtimeDir) || !stateDir || !path.isAbsolute(stateDir)) {
    trace("preflight-rejected", { reason: "environment-invalid" });
    return false;
  }

  const sanitizeAppId = (value) => {
    let result = "";
    let previousSeparator = false;
    for (const character of String(value ?? "").trim().slice(0, 64)) {
      const accepted = /[A-Za-z0-9._-]/u.test(character);
      const next = accepted ? character : "-";
      if (next === "-" && previousSeparator) continue;
      previousSeparator = next === "-";
      result += next;
    }
    result = result.replace(/^[.-]+|[.-]+$/gu, "");
    return result && result !== ".." ? result : "codex-desktop";
  };
  const appId = sanitizeAppId(
    process.env.CODEX_LINUX_APP_ID || process.env.CODEX_APP_ID || "codex-desktop",
  );
  const helperPath = path.join(
    process.resourcesPath,
    "plugins",
    "openai-bundled",
    "plugins",
    "unified-computer-use",
    "bin",
    "codex-computer-use-linux",
  );
  try {
    const metadata = fs.lstatSync(helperPath);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      trace("preflight-rejected", { reason: "helper-shape-invalid" });
      return false;
    }
    if (fs.realpathSync(helperPath) !== helperPath) {
      trace("preflight-rejected", { reason: "helper-path-invalid" });
      return false;
    }
  } catch {
    trace("preflight-rejected", { reason: "helper-unavailable" });
    return false;
  }

  let child;
  try {
    child = childProcess.spawn(helperPath, ["--legacy-thread-broker"], {
      env: {
        XDG_RUNTIME_DIR: runtimeDir,
        CODEX_LINUX_APP_ID: appId,
        CODEX_LINUX_APP_STATE_DIR: stateDir,
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch {
    trace("spawn-rejected", { reason: "spawn-failed" });
    return false;
  }

  const state = {
    bound: false,
    buffer: Buffer.alloc(0),
    child,
    disposed: false,
    handling: Promise.resolve(),
    inFlight: false,
    nonces: new Set(),
    seen: new Set(),
    timer: null,
  };
  trace("spawned", { broker_pid: child.pid, bound: false });
  const launchNonce = crypto.randomBytes(32).toString("hex");
  const launchNonceHash = crypto.createHash("sha256").update(launchNonce).digest("hex");
  const canonicalThreadId = (value) =>
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value);
  const safeTurnId = (value) =>
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    /^[A-Za-z0-9_.:-]+$/u.test(value);
  const startTicks = (pid) => {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/u);
      const value = Number(fields[19]);
      return Number.isSafeInteger(value) && value > 0 ? value : null;
    } catch {
      return null;
    }
  };
  const frame = (value) => {
    const payload = Buffer.from(JSON.stringify(value), "utf8");
    if (payload.length === 0 || payload.length > 262_144) {
      throw Error("legacy parent-pull frame is outside protocol bounds");
    }
    const prefix = Buffer.allocUnsafe(4);
    prefix.writeUInt32BE(payload.length, 0);
    return Buffer.concat([prefix, payload]);
  };
  const send = (value) => {
    if (state.disposed || child.stdin.destroyed) return false;
    try {
      return child.stdin.write(frame(value));
    } catch {
      return false;
    }
  };
  const clearTimer = () => {
    if (state.timer == null) return;
    clearTimeout(state.timer);
    state.timer = null;
  };
  const stop = (reason = "stopped", details = {}) => {
    if (state.disposed) return;
    state.disposed = true;
    clearTimer();
    if (owner.state === state) owner.state = null;
    trace("stopped", {
      reason,
      broker_pid: child.pid,
      bound: state.bound,
      ...details,
    });
    try { child.stdin.end(); } catch {}
    if (child.exitCode == null) {
      const timer = setTimeout(() => {
        try { child.kill("SIGTERM"); } catch {}
      }, 250);
      timer.unref?.();
    }
  };
  const createResult = (
    request,
    reachedState,
    errorCode,
    createdThreadId,
    createdTurnId,
    dispatchFailureStage,
  ) => ({
    schema_version: 2,
    type: "create_result",
    request_id: request.request_id,
    reached_state: reachedState,
    ok: reachedState === "turn_confirmed",
    source_thread_id: request.source_thread_id,
    ...(createdThreadId == null ? {} : {
      created_thread_id: createdThreadId,
      disposition: "created",
    }),
    ...(createdTurnId == null ? {} : {
      created_turn_id: createdTurnId,
      prompt_dispatched: true,
    }),
    ...(errorCode == null ? {} : { error_code: errorCode }),
    ...(dispatchFailureStage == null ? {} : {
      dispatch_failure_stage: dispatchFailureStage,
    }),
  });
  const operationFailure = (request, errorCode) => {
    if (request.type === "create") {
      const unknown = ["dispatch_unknown", "already_dispatched", "thread_unconfirmed"]
        .includes(errorCode);
      return createResult(
        request,
        unknown ? "dispatch_unknown" : "not_dispatched",
        errorCode,
      );
    }
    if (request.type === "continue") {
      const unknown = ["dispatch_unknown", "already_dispatched", "turn_unconfirmed", "response_too_large"]
        .includes(errorCode);
      return {
        schema_version: 2,
        type: "continue_result",
        request_id: request.request_id,
        reached_state: unknown ? "dispatch_unknown" : "not_dispatched",
        ok: false,
        source_thread_id: request.source_thread_id,
        ...(canonicalThreadId(request.bound_thread_id)
          ? { bound_thread_id: request.bound_thread_id }
          : {}),
        error_code: errorCode,
      };
    }
    if (request.type === "unarchive") {
      return {
        schema_version: 2,
        type: "unarchive_result",
        request_id: request.request_id,
        ok: false,
        source_thread_id: request.source_thread_id,
        ...(canonicalThreadId(request.bound_thread_id)
          ? { bound_thread_id: request.bound_thread_id }
          : {}),
        error_code: errorCode === "already_dispatched"
          ? "lifecycle_commit_unknown"
          : errorCode,
      };
    }
    if (request.type === "recovery_probe") {
      return {
        schema_version: 2,
        type: "recovery_probe_result",
        request_id: request.request_id,
        ok: false,
        source_thread_id: request.source_thread_id,
        ...(canonicalThreadId(request.bound_thread_id)
          ? { bound_thread_id: request.bound_thread_id }
          : {}),
        error_code: errorCode,
      };
    }
    return {
      schema_version: 2,
      type: request.type === "read" ? "read_result" : "wait_result",
      request_id: request.request_id,
      ok: false,
      source_thread_id: request.source_thread_id,
      ...(canonicalThreadId(request.bound_thread_id)
        ? { bound_thread_id: request.bound_thread_id }
        : {}),
      ...(request.type === "read" ? { turns: [], truncated: false } : {
        timed_out: false,
        truncated: false,
      }),
      error_code: errorCode,
    };
  };
  const normalizePrivateResult = (request, value) => {
    if (value == null || typeof value !== "object" || Array.isArray(value)) {
      if (request.type === "create") {
        return createResult(
          request,
          "dispatch_unknown",
          "dispatch_unknown",
          undefined,
          undefined,
          "electron_bridge_invalid",
        );
      }
      return operationFailure(
        request,
        request.type === "unarchive" ? "lifecycle_commit_unknown" : "bound_thread_unavailable",
      );
    }
    if (request.type === "create") {
      switch (value.reached_state) {
        case "not_dispatched":
          if ([
            "invalid_context",
            "broker_unavailable",
            "busy",
            "source_not_visible",
            "source_not_local",
            "project_unresolved",
            "internal_failure",
          ].includes(value.error_code) && value.dispatch_failure_stage == null) {
            return createResult(request, "not_dispatched", value.error_code);
          }
          break;
        case "dispatch_unknown":
          if (["dispatch_unknown", "already_dispatched", "thread_unconfirmed"]
            .includes(value.error_code)) {
            const allowedDispatchStages = new Set([
              "native_create_exception",
              "native_create_receipt_invalid",
              "electron_host_exception",
              "electron_bridge_timeout",
              "electron_bridge_invalid",
            ]);
            const dispatchFailureStage = value.error_code === "dispatch_unknown" &&
              allowedDispatchStages.has(value.dispatch_failure_stage)
              ? value.dispatch_failure_stage
              : undefined;
            if (value.dispatch_failure_stage != null && dispatchFailureStage == null) break;
            return createResult(
              request,
              "dispatch_unknown",
              value.error_code,
              undefined,
              undefined,
              dispatchFailureStage,
            );
          }
          break;
        case "thread_confirmed":
          if (
            value.error_code === "turn_unconfirmed" &&
            value.dispatch_failure_stage == null &&
            canonicalThreadId(value.created_thread_id) &&
            value.created_thread_id !== request.source_thread_id
          ) {
            return createResult(
              request,
              "thread_confirmed",
              "turn_unconfirmed",
              value.created_thread_id,
            );
          }
          break;
        case "turn_confirmed":
          if (
            value.error_code == null &&
            value.dispatch_failure_stage == null &&
            canonicalThreadId(value.created_thread_id) &&
            value.created_thread_id !== request.source_thread_id &&
            safeTurnId(value.created_turn_id)
          ) {
            return createResult(
              request,
              "turn_confirmed",
              null,
              value.created_thread_id,
              value.created_turn_id,
            );
          }
          break;
      }
      return createResult(
        request,
        "dispatch_unknown",
        "dispatch_unknown",
        undefined,
        undefined,
        "electron_bridge_invalid",
      );
    }
    if (request.type === "continue") {
      if (value.reached_state === "not_dispatched" && [
        "invalid_context",
        "broker_unavailable",
        "binding_invalid",
        "bound_thread_archived",
        "bound_thread_unavailable",
        "child_not_idle",
        "internal_failure",
      ].includes(value.error_code)) {
        return operationFailure(request, value.error_code);
      }
      if (value.reached_state === "dispatch_unknown" && [
        "dispatch_unknown",
        "turn_unconfirmed",
      ].includes(value.error_code)) {
        return operationFailure(request, value.error_code);
      }
      if (
        value.reached_state === "turn_confirmed" &&
        value.ok === true &&
        value.bound_thread_id === request.bound_thread_id &&
        value.disposition === "dispatched" &&
        value.prompt_dispatched === true &&
        safeTurnId(value.created_turn_id)
      ) {
        return {
          schema_version: 2,
          type: "continue_result",
          request_id: request.request_id,
          reached_state: "turn_confirmed",
          ok: true,
          source_thread_id: request.source_thread_id,
          bound_thread_id: request.bound_thread_id,
          created_turn_id: value.created_turn_id,
          disposition: "dispatched",
          prompt_dispatched: true,
        };
      }
      return operationFailure(request, "dispatch_unknown");
    }
    if (request.type === "unarchive") {
      if (value.ok !== true) {
        const allowedLifecycleErrors = new Set([
          "invalid_context",
          "broker_unavailable",
          "binding_invalid",
          "bound_thread_not_archived",
          "bound_thread_unavailable",
          "lifecycle_commit_unknown",
        ]);
        return operationFailure(
          request,
          allowedLifecycleErrors.has(value.error_code)
            ? value.error_code
            : "lifecycle_commit_unknown",
        );
      }
      if (
        value.bound_thread_id !== request.bound_thread_id ||
        value.archived_before !== true ||
        value.archived_after !== false ||
        value.prompt_dispatched !== false
      ) return operationFailure(request, "lifecycle_commit_unknown");
      return {
        schema_version: 2,
        type: "unarchive_result",
        request_id: request.request_id,
        ok: true,
        source_thread_id: request.source_thread_id,
        bound_thread_id: request.bound_thread_id,
        archived_before: true,
        archived_after: false,
        prompt_dispatched: false,
      };
    }
    if (request.type === "recovery_probe") {
      if (value.ok !== true) {
        const allowedRecoveryErrors = new Set([
          "invalid_context",
          "binding_invalid",
          "bound_thread_archived",
          "bound_thread_unavailable",
          "child_not_idle",
        ]);
        return operationFailure(
          request,
          allowedRecoveryErrors.has(value.error_code)
            ? value.error_code
            : "bound_thread_unavailable",
        );
      }
      if (
        value.bound_thread_id !== request.bound_thread_id ||
        !safeTurnId(value.observed_turn_id) ||
        !["completed", "failed", "interrupted"].includes(value.observed_turn_status) ||
        typeof value.has_non_empty_final !== "boolean" ||
        (value.observed_turn_status === "completed" && value.has_non_empty_final !== true)
      ) return operationFailure(request, "bound_thread_unavailable");
      return {
        schema_version: 2,
        type: "recovery_probe_result",
        request_id: request.request_id,
        ok: true,
        source_thread_id: request.source_thread_id,
        bound_thread_id: request.bound_thread_id,
        observed_turn_id: value.observed_turn_id,
        observed_turn_status: value.observed_turn_status,
        has_non_empty_final: value.has_non_empty_final,
      };
    }
    const allowedErrors = new Set([
      "invalid_context",
      "broker_unavailable",
      "binding_invalid",
      "bound_thread_archived",
      "bound_thread_unavailable",
      "invalid_cursor",
      "response_too_large",
      "internal_failure",
    ]);
    if (value.ok !== true) {
      return operationFailure(
        request,
        allowedErrors.has(value.error_code) ? value.error_code : "bound_thread_unavailable",
      );
    }
    if (value.bound_thread_id !== request.bound_thread_id) {
      return operationFailure(request, "binding_invalid");
    }
    if (request.type === "read") {
      if (!Array.isArray(value.turns) || value.turns.length > 5) {
        return operationFailure(request, "response_too_large");
      }
      return {
        schema_version: 2,
        type: "read_result",
        request_id: request.request_id,
        ok: true,
        source_thread_id: request.source_thread_id,
        bound_thread_id: request.bound_thread_id,
        ...(value.cursor == null ? {} : { cursor: value.cursor }),
        turns: value.turns,
        truncated: value.truncated === true,
      };
    }
    const hasTerminalTurn = value.terminal_turn_id != null || value.terminal_turn_status != null;
    if (hasTerminalTurn && !(
      safeTurnId(value.terminal_turn_id) &&
      ["completed", "failed", "interrupted"].includes(value.terminal_turn_status)
    )) {
      return operationFailure(request, "bound_thread_unavailable");
    }
    return {
      schema_version: 2,
      type: "wait_result",
      request_id: request.request_id,
      ok: true,
      source_thread_id: request.source_thread_id,
      bound_thread_id: request.bound_thread_id,
      ...(value.cursor == null ? {} : { cursor: value.cursor }),
      timed_out: value.timed_out === true,
      ...(value.wake_reason == null ? {} : { wake_reason: value.wake_reason }),
      ...(value.thread_status == null ? {} : { thread_status: value.thread_status }),
      ...(value.latest_assistant_text == null
        ? {}
        : { latest_assistant_text: value.latest_assistant_text }),
      ...(hasTerminalTurn ? {
        terminal_turn_id: value.terminal_turn_id,
        terminal_turn_status: value.terminal_turn_status,
      } : {}),
      truncated: value.truncated === true,
    };
  };
  const dispatchWithTimeout = async (request) => {
    const duration = request.type === "wait"
      ? Math.min(121_000, request.timeout_ms + 1_000)
      : 30_000;
    const timeoutValue = request.type === "create"
      ? {
        reached_state: "dispatch_unknown",
        error_code: "dispatch_unknown",
        dispatch_failure_stage: "electron_bridge_timeout",
      }
      : request.type === "continue"
      ? { reached_state: "dispatch_unknown", error_code: "dispatch_unknown" }
      : request.type === "unarchive"
      ? { ok: false, error_code: "lifecycle_commit_unknown" }
      : { ok: false, error_code: "bound_thread_unavailable" };
    let timer;
    const boundedTimeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(timeoutValue), duration);
      timer.unref?.();
    });
    const privateRequest = request.type === "create"
      ? {
        type: "create",
        source_thread_id: request.source_thread_id,
        prompt: request.prompt,
        ...(request.title === undefined ? {} : { title: request.title }),
      }
      : request.type === "continue"
        ? {
          type: "continue",
          source_thread_id: request.source_thread_id,
          bound_thread_id: request.bound_thread_id,
          prompt: request.prompt,
        }
        : request.type === "unarchive"
        ? {
          type: "unarchive",
          source_thread_id: request.source_thread_id,
          bound_thread_id: request.bound_thread_id,
        }
        : request.type === "recovery_probe"
        ? {
          type: "recovery_probe",
          source_thread_id: request.source_thread_id,
          bound_thread_id: request.bound_thread_id,
        }
        : request.type === "read"
        ? {
          type: "read",
          source_thread_id: request.source_thread_id,
          bound_thread_id: request.bound_thread_id,
          ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
          turn_limit: request.turn_limit,
        }
        : {
          type: "wait",
          source_thread_id: request.source_thread_id,
          bound_thread_id: request.bound_thread_id,
          ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
          timeout_ms: request.timeout_ms,
        };
    try {
      return await Promise.race([
        hostService.runLegacyThreadOperationInPrimaryWindow(privateRequest),
        boundedTimeout,
      ]);
    } catch {
      return timeoutValue;
    } finally {
      clearTimeout(timer);
    }
  };
  const handle = async (message) => {
    if (state.disposed || message == null || typeof message !== "object" || Array.isArray(message)) {
      stop("protocol-invalid");
      return;
    }
    if (message.type === "broker_ready" && !state.bound) {
      const brokerTicks = startTicks(child.pid);
      const electronTicks = startTicks(process.pid);
      if (
        message.schema_version !== 2 ||
        message.broker_pid !== child.pid ||
        !Number.isSafeInteger(message.broker_start_ticks) ||
        message.broker_start_ticks !== brokerTicks ||
        electronTicks == null
      ) {
        stop("broker-ready-invalid");
        return;
      }
      trace("broker-ready", { broker_pid: child.pid, bound: false });
      if (!send({
        schema_version: 2,
        type: "electron_bind",
        electron_pid: process.pid,
        electron_start_ticks: electronTicks,
        launch_nonce: launchNonce,
      })) {
        stop("electron-bind-write-failed");
        return;
      }
      trace("electron-bind-sent", { broker_pid: child.pid, bound: false });
      return;
    }
    if (message.type === "bind_confirmed" && !state.bound) {
      if (
        message.schema_version !== 2 ||
        message.launch_nonce_hash !== launchNonceHash
      ) {
        stop("bind-confirmation-invalid");
        return;
      }
      state.bound = true;
      clearTimer();
      trace("bound", { broker_pid: child.pid, bound: true });
      return;
    }
    if (!["create", "continue", "unarchive", "recovery_probe", "read", "wait"].includes(message.type) || !state.bound) {
      stop("protocol-invalid");
      return;
    }
    const common = [
      "schema_version",
      "type",
      "request_id",
      "nonce",
      "source_thread_id",
    ];
    const allowed = new Set(common.concat(
      message.type === "create"
        ? ["prompt", "title"]
        : message.type === "continue"
          ? ["bound_thread_id", "prompt"]
          : message.type === "unarchive"
            ? ["bound_thread_id"]
          : message.type === "recovery_probe"
            ? ["bound_thread_id"]
        : message.type === "read"
          ? ["bound_thread_id", "cursor", "turn_limit"]
          : ["bound_thread_id", "cursor", "timeout_ms"],
    ));
    const validCursor = message.cursor === undefined || (
      typeof message.cursor === "string" &&
      Buffer.byteLength(message.cursor, "utf8") > 0 &&
      Buffer.byteLength(message.cursor, "utf8") <= 1_024 &&
      !/[\u0000-\u001f\u007f]/u.test(message.cursor)
    );
    if (
      Object.keys(message).some((key) => !allowed.has(key)) ||
      message.schema_version !== 2 ||
      !/^[0-9a-f]{32}$/u.test(message.request_id ?? "") ||
      !/^[0-9a-f]{64}$/u.test(message.nonce ?? "") ||
      !canonicalThreadId(message.source_thread_id) ||
      (message.type === "create" && (
        typeof message.prompt !== "string" ||
        Buffer.byteLength(message.prompt, "utf8") === 0 ||
        Buffer.byteLength(message.prompt, "utf8") > 131_072 ||
        (message.title !== undefined && (
          typeof message.title !== "string" ||
          Buffer.byteLength(message.title, "utf8") === 0 ||
          Buffer.byteLength(message.title, "utf8") > 512
        ))
      )) ||
      (message.type === "continue" && (
        typeof message.prompt !== "string" ||
        Buffer.byteLength(message.prompt, "utf8") === 0 ||
        Buffer.byteLength(message.prompt, "utf8") > 131_072
      )) ||
      (message.type !== "create" && (
        !canonicalThreadId(message.bound_thread_id) ||
        message.bound_thread_id === message.source_thread_id ||
        (!["unarchive", "recovery_probe"].includes(message.type) && !validCursor)
      )) ||
      (message.type === "read" && (
        !Number.isSafeInteger(message.turn_limit) ||
        message.turn_limit < 1 ||
        message.turn_limit > 5
      )) ||
      (message.type === "wait" && (
        !Number.isSafeInteger(message.timeout_ms) ||
        message.timeout_ms < 0 ||
        message.timeout_ms > 120_000
      ))
    ) {
      stop("request-invalid");
      return;
    }
    if (state.inFlight) {
      send(operationFailure(message, "busy"));
      return;
    }
    if (state.seen.has(message.request_id) || state.nonces.has(message.nonce)) {
      send(operationFailure(message, "already_dispatched"));
      return;
    }
    state.seen.add(message.request_id);
    state.nonces.add(message.nonce);
    state.inFlight = true;
    try {
      trace("request-dispatching", {
        broker_pid: child.pid,
        bound: state.bound,
        reason: message.type,
      });
      const privateResult = await dispatchWithTimeout(message);
      const normalized = normalizePrivateResult(message, privateResult);
      const serializedBytes = Buffer.byteLength(JSON.stringify(normalized), "utf8");
      const sent = send(
        serializedBytes > 0 && serializedBytes <= 262_144
          ? normalized
          : operationFailure(message, "response_too_large"),
      );
      trace(`request-${message.type}-${sent ? "queued" : "backpressured"}`, {
        broker_pid: child.pid,
        bound: state.bound,
        reason: String(
          normalized.dispatch_failure_stage ??
          normalized.error_code ??
          normalized.reached_state ??
          (normalized.ok === true ? "ok" : "unknown"),
        ).replaceAll("_", "-"),
      });
    } finally {
      state.inFlight = false;
    }
  };
  const parse = () => {
    for (;;) {
      if (state.buffer.length < 4) return;
      const length = state.buffer.readUInt32BE(0);
      if (length === 0 || length > 262_144) {
        stop("frame-size-invalid");
        return;
      }
      if (state.buffer.length < 4 + length) return;
      const payload = state.buffer.subarray(4, 4 + length);
      state.buffer = state.buffer.subarray(4 + length);
      let message;
      try {
        message = JSON.parse(payload.toString("utf8"));
      } catch {
        stop("frame-json-invalid");
        return;
      }
      state.handling = state.handling.then(
        () => handle(message),
        () => stop("handler-error"),
      );
    }
  };

  child.stdout.on("data", (chunk) => {
    if (state.disposed) return;
    if (state.buffer.length + chunk.length > 524_288) {
      stop("stdout-overflow");
      return;
    }
    state.buffer = Buffer.concat([state.buffer, chunk]);
    parse();
  });
  child.stdout.on("error", () => stop("stdout-error"));
  child.stderr.on("data", () => {});
  child.stderr.on("error", () => {});
  child.on("error", () => stop("child-error"));
  child.on("exit", (code, signal) => stop("child-exit", {
    ...(Number.isSafeInteger(code) && code >= 0 ? { exit_code: code } : {}),
    ...(typeof signal === "string" ? { signal } : {}),
  }));
  state.timer = setTimeout(() => stop("handshake-timeout"), 20_000);
  state.timer.unref?.();
  owner.state = state;
  disposables.add(() => stop("disposed"));
  return true;
}

function mainRuntimeSource() {
  return `/*${MAIN_RUNTIME_MARKER}*/${codexLinuxLegacyThreadBootstrapMainRuntimeV1.toString()}`;
}

function applyLegacyThreadBootstrapMainPatch(source) {
  const runtimeCount = countOccurrences(source, MAIN_RUNTIME_MARKER);
  const hostCount = countOccurrences(source, MAIN_HOST_MARKER);
  if (runtimeCount === 1 && hostCount === 1) {
    assertCompleteLegacyThreadBootstrapMainPatch(source);
    return source;
  }
  if (runtimeCount !== 0 || hostCount !== 0 || source.includes("runLegacyThreadOperationInPrimaryWindow")) {
    throw new Error("Legacy thread bootstrap drift: main bundle contains a partial bridge");
  }
  if (countOccurrences(source, "windowManager;appViewsByWebContentsId;") !== 1) {
    throw new Error("Legacy thread bootstrap drift: primary app-view host contract is ambiguous");
  }
  const methodNeedle = "async runInPrimaryWindow(e){return(await this.getPrimaryAppView().services).appActions.run(e)}getPrimaryAppView(){";
  if (countOccurrences(source, methodNeedle) !== 1) {
    throw new Error("Legacy thread bootstrap drift: primary host method anchor changed");
  }
  const privateMethod =
    `async runInPrimaryWindow(e){return(await this.getPrimaryAppView().services).appActions.run(e)}` +
    mainPrivateHostMethodSource();
  let patched = source.replace(methodNeedle, privateMethod);
  patched = insertAfterUseStrict(patched, mainRuntimeSource());

  const legacyStartupPattern =
    /let (?<contextVar>[A-Za-z_$][\w$]*)=(?<windowContextVar>[A-Za-z_$][\w$]*)\.getWindowContext\(\);try\{let (?<pipeVar>[A-Za-z_$][\w$]*)=await (?<startFn>[A-Za-z_$][\w$]*)\(\{callTool:\((?<toolVar>[A-Za-z_$][\w$]*),(?<argumentsVar>[A-Za-z_$][\w$]*)\)=>\k<contextVar>\.callDynamicAppTool\(\k<toolVar>,\k<argumentsVar>\),listTools:\(\)=>\k<contextVar>\.getMessageHandler\(\)\.requestDynamicToolsForThreadStart\(null,!0\)\}\);\k<contextVar>\.setDynamicAppToolsPipePath\(\k<pipeVar>\.pipePath\),(?<disposablesVar>[A-Za-z_$][\w$]*)\.add\(\(\)=>\{\k<contextVar>\.setDynamicAppToolsPipePath\(null\),\k<pipeVar>\.dispose\(\)\}\)/gu;
  const currentStartupPattern =
    /let (?<contextVar>[A-Za-z_$][\w$]*)=(?<windowContextVar>[A-Za-z_$][\w$]*)\.getWindowContext\(\);(?<pipeVar>[A-Za-z_$][\w$]*)!=null&&\(\k<contextVar>\.setDynamicAppToolsPipePath\(\k<pipeVar>\.pipePath\),(?<disposablesVar>[A-Za-z_$][\w$]*)\.add\(\(\)=>\{\k<contextVar>\.setDynamicAppToolsPipePath\(null\),/gu;
  const startupCandidates = [
    ...patched.matchAll(legacyStartupPattern),
    ...patched.matchAll(currentStartupPattern),
  ];
  if (startupCandidates.length !== 1) {
    throw new Error(
      `Legacy thread bootstrap drift: expected one window-context dynamic app-tools startup, found ${startupCandidates.length}`,
    );
  }
  const [startup] = startupCandidates;
  const startupPrefix =
    `let ${startup.groups.contextVar}=${startup.groups.windowContextVar}.getWindowContext();`;
  const startupInvocation =
    `/*${MAIN_START_MARKER}*/codexLinuxLegacyThreadBootstrapMainRuntimeV1(` +
    `${startup.groups.contextVar}.appActionHostService,${startup.groups.disposablesVar});`;
  patched = patched.slice(0, startup.index) + startupPrefix + startupInvocation +
    patched.slice(startup.index + startupPrefix.length);
  if (
    countOccurrences(patched, MAIN_RUNTIME_MARKER) !== 1 ||
    countOccurrences(patched, MAIN_HOST_MARKER) !== 1 ||
    countOccurrences(patched, MAIN_START_MARKER) !== 1 ||
    countOccurrences(patched, startupInvocation) !== 1 ||
    patched.includes("legacyThreadCoordination.runInPrimaryWindow")
  ) {
    throw new Error("Legacy thread bootstrap drift: main bridge postconditions failed");
  }
  assertCompleteLegacyThreadBootstrapMainPatch(patched);
  return patched;
}

function assertCompleteLegacyThreadBootstrapMainPatch(source) {
  const requiredRegions = [
    mainRuntimeSource(),
    mainPrivateHostMethodSource(),
    `/*${MAIN_START_MARKER}*/`,
  ];
  for (const region of requiredRegions) {
    if (countOccurrences(source, region) !== 1) {
      throw new Error("Legacy thread bootstrap drift: incomplete main patch-owned region");
    }
  }
  const startInvocations = source.match(
    /\/\*codexLinuxLegacyThreadParentPullMainStartV6\*\/codexLinuxLegacyThreadBootstrapMainRuntimeV1\([A-Za-z_$][\w$]*\.appActionHostService,[A-Za-z_$][\w$]*\);/gu,
  ) ?? [];
  if (startInvocations.length !== 1) {
    throw new Error("Legacy thread bootstrap drift: incomplete main patch startup binding");
  }
  if (source.includes("legacyThreadCoordination.runInPrimaryWindow")) {
    throw new Error("Legacy thread bootstrap drift: main private service uses generic actions");
  }
}

function mainPrivateHostMethodSource() {
  return `/*${MAIN_HOST_MARKER}*/async runLegacyThreadOperationInPrimaryWindow(e){let t,i=e?.type===\`create\`||e?.type===\`continue\`;try{t=this.getPrimaryAppView()}catch{return i?{reached_state:\`not_dispatched\`,ok:!1,error_code:\`broker_unavailable\`}:{ok:!1,error_code:\`broker_unavailable\`}}try{let n=await t.services,r=n?.${PRIVATE_SERVICE_KEY};if(r==null)return i?{reached_state:\`not_dispatched\`,ok:!1,error_code:\`broker_unavailable\`}:{ok:!1,error_code:\`broker_unavailable\`};switch(e?.type){case\`create\`:if(typeof r.create!==\`function\`)break;return await r.create({source_thread_id:e.source_thread_id,prompt:e.prompt,...e.title===void 0?{}:{title:e.title}});case\`continue\`:if(typeof r.continue!==\`function\`)break;return await r.continue({source_thread_id:e.source_thread_id,bound_thread_id:e.bound_thread_id,prompt:e.prompt});case\`unarchive\`:if(typeof r.unarchive!==\`function\`)break;return await r.unarchive({source_thread_id:e.source_thread_id,bound_thread_id:e.bound_thread_id});case\`recovery_probe\`:if(typeof r.recover!==\`function\`)break;return await r.recover({source_thread_id:e.source_thread_id,bound_thread_id:e.bound_thread_id});case\`read\`:if(typeof r.read!==\`function\`)break;return await r.read({source_thread_id:e.source_thread_id,bound_thread_id:e.bound_thread_id,...e.cursor===void 0?{}:{cursor:e.cursor},turn_limit:e.turn_limit});case\`wait\`:if(typeof r.wait!==\`function\`)break;return await r.wait({source_thread_id:e.source_thread_id,bound_thread_id:e.bound_thread_id,...e.cursor===void 0?{}:{cursor:e.cursor},timeout_ms:e.timeout_ms})}return i?{reached_state:\`not_dispatched\`,ok:!1,error_code:\`broker_unavailable\`}:{ok:!1,error_code:\`broker_unavailable\`}}catch{return e?.type===\`create\`?{reached_state:\`dispatch_unknown\`,ok:!1,error_code:\`dispatch_unknown\`,dispatch_failure_stage:\`electron_host_exception\`}:i?{reached_state:\`dispatch_unknown\`,ok:!1,error_code:\`dispatch_unknown\`}:e?.type===\`unarchive\`?{ok:!1,error_code:\`lifecycle_commit_unknown\`}:{ok:!1,error_code:\`bound_thread_unavailable\`}}}getPrimaryAppView(){`;
}

function validateJavaScript(source, moduleMode, description) {
  const result = childProcess.spawnSync(
    process.execPath,
    moduleMode ? ["--input-type=module", "--check"] : ["--check"],
    { encoding: "utf8", input: source, maxBuffer: 4 * 1024 * 1024 },
  );
  if (result.error != null) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `Legacy thread bootstrap ${description} syntax failed: ${String(result.stderr).trim()}`,
    );
  }
}

function exactAsset(extractedDir, directory, pattern, contract, description) {
  const root = path.join(extractedDir, directory);
  const matches = fs.readdirSync(root)
    .filter((name) => pattern.test(name))
    .map((name) => ({ filePath: path.join(root, name), name }))
    .filter(({ filePath }) => contract(fs.readFileSync(filePath, "utf8")));
  if (matches.length !== 1) {
    throw new Error(
      `Legacy thread bootstrap drift: expected one ${description}, found ${matches.length}`,
    );
  }
  return matches[0];
}

function patchLegacyThreadBootstrapAssets(extractedDir) {
  try {
    return patchLegacyThreadBootstrapAssetsSource(extractedDir);
  } catch (error) {
    // Every drift path in this patch aborts loudly; report it as drift so the
    // report distinguishes a broken contract from a proven no-op.
    recordStrategy("legacy-thread-parent-pull", "none");
    throw error;
  }
}

function patchLegacyThreadBootstrapAssetsSource(extractedDir) {
  const main = exactAsset(
    extractedDir,
    path.join(".vite", "build"),
    /^main-[A-Za-z0-9_-]+\.js$/u,
    (source) => source.includes("appActionHostService") &&
      (source.includes(MAIN_RUNTIME_MARKER) || source.includes("runInPrimaryWindow")),
    "main host bundle",
  );
  const assetsDir = path.join("webview", "assets");
  const host = exactAsset(
    extractedDir,
    assetsDir,
    /^app-shared-[A-Za-z0-9_-]+\.js$/u,
    (source) => source.includes("appActions:") && source.includes("clientCoordination:"),
    "renderer host-services bundle",
  );
  const create = exactAsset(
    extractedDir,
    assetsDir,
    /^app-initial-[A-Za-z0-9_-]+\.js$/u,
    (source) => source.includes("createThread config is not supported"),
    "renderer native create-thread bundle",
  );
  const execution = exactAsset(
    extractedDir,
    assetsDir,
    /^execution-[A-Za-z0-9_-]+\.js$/u,
    (source) => source.includes("executeDynamicToolCallRequest") && source.includes("waitForThreads"),
    "renderer native execution bundle",
  );
  const registry = exactAsset(
    extractedDir,
    assetsDir,
    /^register-app-actions-[A-Za-z0-9_-]+\.js$/u,
    (source) => source.includes("appActionRegistry") && source.includes("app.help"),
    "ordinary app-action registry",
  );

  const mainSource = fs.readFileSync(main.filePath, "utf8");
  const renderers = [host, create, execution].map((asset) => ({
    ...asset,
    source: fs.readFileSync(asset.filePath, "utf8"),
  }));
  const registrySource = fs.readFileSync(registry.filePath, "utf8");
  if (
    registrySource.includes(PRIVATE_SERVICE_KEY) ||
    registrySource.includes(EXECUTION_BRIDGE_NAME) ||
    registrySource.includes("bootstrap_legacy_thread") ||
    registrySource.includes("continue_legacy_thread") ||
    registrySource.includes("unarchive_legacy_thread") ||
    registrySource.includes("recover_legacy_thread") ||
    registrySource.includes("read_legacy_thread") ||
    registrySource.includes("wait_legacy_thread") ||
    registrySource.includes("legacy-thread")
  ) {
    throw new Error("Legacy thread bootstrap isolation failed: ordinary action registry exposes the bridge");
  }
  const registryHash = crypto.createHash("sha256").update(registrySource).digest("hex");
  const patchRenderers = (sources) => {
    const patched = applyLegacyThreadBootstrapSplitRendererPatch(
      { shared: sources[0], initial: sources[1], execution: sources[2] },
      { shared: host.name, initial: create.name, execution: execution.name },
    );
    return [patched.shared, patched.initial, patched.execution];
  };
  const patchedMain = applyLegacyThreadBootstrapMainPatch(mainSource);
  const patchedRenderers = patchRenderers(renderers.map(({ source }) => source));
  if (
    applyLegacyThreadBootstrapMainPatch(patchedMain) !== patchedMain ||
    patchRenderers(patchedRenderers).some((source, index) => source !== patchedRenderers[index])
  ) {
    throw new Error("Legacy thread bootstrap drift: cross-file patch is not idempotent");
  }
  validateJavaScript(patchedMain, false, "main bundle");
  patchedRenderers.forEach((source, index) => {
    validateJavaScript(source, true, `${renderers[index].name} renderer chunk`);
  });
  if (crypto.createHash("sha256").update(fs.readFileSync(registry.filePath)).digest("hex") !== registryHash) {
    throw new Error("Legacy thread bootstrap isolation failed: action registry changed before commit");
  }

  // `changed` counts bridge sides (main and renderer); a split renderer side
  // spans three chunks that are only ever patched together.
  const matched = 2 + renderers.length;
  const rendererChanges = patchedRenderers.filter((source, index) => source !== renderers[index].source).length;
  if (rendererChanges !== 0 && rendererChanges !== renderers.length) {
    throw new Error("Legacy thread bootstrap drift: renderer chunk patch state is inconsistent");
  }
  const changed = Number(patchedMain !== mainSource) + Number(rendererChanges !== 0);
  if (changed === 0) {
    // The cross-file idempotency check above re-derived the patched output, so
    // this is the patcher's own output rather than upstream drift.
    recordStrategy("legacy-thread-parent-pull", "already-applied");
    return { changed: 0, matched };
  }
  if (changed !== 2) {
    throw new Error("Legacy thread bootstrap drift: main and renderer patch state is inconsistent");
  }

  const writes = [
    { filePath: main.filePath, original: mainSource, patched: patchedMain },
    ...renderers.map(({ filePath, source }, index) => ({
      filePath,
      original: source,
      patched: patchedRenderers[index],
    })),
  ];
  try {
    for (const write of writes) {
      fs.writeFileSync(write.filePath, write.patched, "utf8");
    }
  } catch (error) {
    for (const write of writes) {
      fs.writeFileSync(write.filePath, write.original, "utf8");
    }
    throw error;
  }
  if (crypto.createHash("sha256").update(fs.readFileSync(registry.filePath)).digest("hex") !== registryHash) {
    for (const write of writes) fs.writeFileSync(write.filePath, write.original, "utf8");
    throw new Error("Legacy thread bootstrap isolation failed: action registry changed during commit");
  }
  recordStrategy("legacy-thread-parent-pull", "upstream");
  return { changed: 2, matched };
}

module.exports = {
  CONTINUE_TURN_MARKER,
  EXECUTION_BRIDGE_MARKER,
  EXECUTION_BRIDGE_NAME,
  MAIN_HOST_MARKER,
  MAIN_RUNTIME_MARKER,
  MAIN_START_MARKER,
  PRIVATE_SERVICE_KEY,
  RENDERER_MARKER,
  applyLegacyThreadBootstrapMainPatch,
  applyLegacyThreadBootstrapRendererPatch,
  applyLegacyThreadBootstrapSplitRendererPatch,
  codexLinuxLegacyCreateReceiptV1,
  codexLinuxLegacyThreadBootstrapMainRuntimeV1,
  codexLinuxBoundedTextV2,
  codexLinuxTagLegacyCursorV1,
  codexLinuxUntagLegacyCursorV1,
  codexLinuxProjectLegacyReadV2,
  codexLinuxProjectLegacyWaitV2,
  codexLinuxOverlayLiveLegacyTurnV4,
  codexLinuxOverlayLiveLegacyTurnsV5,
  codexLinuxSettledLegacyTurnV3,
  codexLinuxResolveBoundProjectV2,
  codexLinuxResolveLegacyProjectV1,
  legacyRendererContract,
  patchLegacyThreadBootstrapAssets,
  rendererServiceSource,
  splitRendererContract,
};
