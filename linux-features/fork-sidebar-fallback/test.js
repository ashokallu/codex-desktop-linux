"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { loadLinuxFeaturePatchDescriptors } = require("../../scripts/lib/linux-features.js");
const { createPatchReport, enabledFeatureFailuresFromReport } = require("../../scripts/lib/patch-report.js");
const { applyExtractedAppPatchDescriptors, normalizePatchDescriptors } = require("../../scripts/patches/engine.js");
const { matchesForkPlacementContract } = require("./patch.js");

// Reduced fork placement owner from the current official Linux package.
const SECTIONS = 'function L9(e){let t=L6.safeParse(e.storage.readValue(LX)??{}).data,' +
  'r=L0.safeParse(t?.[e.accountId()??""]).data;return{accounts:t,state:r}}';
const READER = 'readPlacement:e=>{let t,r,n,i;return t=L8.safeParse(l.storage.readValue("codex-sidebar-sort-mode-v1")).data,' +
  'r=nV.Ikc({projectSortMode:L8.optional()}).safeParse(l.storage.readValue("flat-project-sidebar-preferences-v1")).data,' +
  'n=l.accountId(),i=l.hasDesktopRuntime&&null!=n?L9(l).state?.sections.find(({itemKeys:t})=>t.includes(`codex:thread:local:${e}`)):void 0,' +
  '{prependToManualProject:(t??r?.projectSortMode)==="manual",' +
  'customSection:null==i||null==n?null:{accountId:n,sectionId:i.id,sourceThreadId:e}}}';
const FIXTURE = `${SECTIONS}function host(l){return{${READER},prependProjectThread:(e,t)=>null}}`;
const UNRELATED = "function unrelated(){return 1}";

// Execute the shipped reader with stand-in schemas and no rollout client.
function runPlacement(source, { accountId = "account", values = {}, sections = [] } = {}) {
  const start = source.indexOf("readPlacement:");
  const reader = source.slice(start, source.indexOf(",prependProjectThread:", start));
  const [, schema, owner] = reader.match(/=([\w$]+)\.safeParse\(([\w$]+)\.storage/);
  const [, library, object] = reader.match(/=([\w$]+)\.([\w$]+)\(\{projectSortMode/);
  const [, helper] = reader.match(/\?([\w$]+)\([\w$]+\)\.state/);
  const anyValue = { safeParse: (data) => ({ data }), optional: () => anyValue };
  const scope = {
    [schema]: anyValue,
    [library]: { [object]: () => anyValue },
    [helper]: () => ({ state: { sections } }),
    [owner]: { hasDesktopRuntime: true, accountId: () => accountId,
      storage: { readValue: (key) => values[key] } },
  };
  return new Function(...Object.keys(scope), `return ({${reader}}).readPlacement("thread")`)(...Object.values(scope));
}

function assertPlacementReady(source) {
  assert.deepEqual(runPlacement(source), { prependToManualProject: false, customSection: null });
  assert.deepEqual(runPlacement(source, { accountId: null }),
    { prependToManualProject: false, customSection: null });
  assert.deepEqual(runPlacement(source, {
    values: { "codex-sidebar-sort-mode-v1": "manual" },
    sections: [{ id: "section", itemKeys: ["codex:thread:local:thread"] }],
  }), { prependToManualProject: true,
    customSection: { accountId: "account", sectionId: "section", sourceThreadId: "thread" } });
}

const DRIFTED = {
  "missing owner": [UNRELATED],
  "duplicate owner": [FIXTURE, FIXTURE],
  "second unrecognized owner": [FIXTURE, "x={readPlacement:()=>null}"],
  "rollout client in the reader": [FIXTURE.replace("n=l.accountId()", "n=i.getReadyClient()?.accountId()")],
  "early not-ready result": [FIXTURE.replace("let t,r,n,i;return", "let t,r,n,i;if(!l.ready)return;return")],
  "mismatched section binding": [FIXTURE.replace("sectionId:i.id", "sectionId:r.id")],
  "changed saved-section helper": [FIXTURE.replace("return{accounts:t,state:r}", "return gate()&&{accounts:t,state:r}")],
  "returned rollout gate": [FIXTURE, 'x.checkGate("codex-app-server-custom-sections")'],
  "returned rollout setting": [FIXTURE, 'read:e=>"sidebarCustomSectionsEnabled"===e'],
};

test("fork placement is ready without a rollout client", () => {
  assert.equal(matchesForkPlacementContract([UNRELATED, FIXTURE]), true);
  assertPlacementReady(FIXTURE);
});

test("contract survives renamed bindings", () => {
  const renamed = FIXTURE.replaceAll("L8", "$a").replaceAll("L9", "$b").replaceAll("nV.Ikc", "z.q");
  assert.notEqual(renamed, FIXTURE);
  assert.equal(matchesForkPlacementContract([renamed]), true);
});

for (const [name, sources] of Object.entries(DRIFTED)) {
  test(`contract rejects ${name}`, () => {
    if (sources.length === 1 && sources[0] !== UNRELATED) assert.notEqual(sources[0], FIXTURE);
    assert.equal(matchesForkPlacementContract(sources), false);
  });
}

test("feature is disabled by default, never edits the app, and rejects drift when enabled", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "fork-sidebar-fallback-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const config = path.join(temp, "features.json");
  const options = { featuresRoot: path.resolve(__dirname, ".."), featuresConfigPath: config };
  fs.writeFileSync(config, JSON.stringify({ enabled: [] }));
  assert.equal(loadLinuxFeaturePatchDescriptors(options).some((item) =>
    item.id === "feature:fork-sidebar-fallback:sidebar-settings"), false);
  fs.writeFileSync(config, JSON.stringify({ enabled: ["fork-sidebar-fallback"] }));
  const enabled = normalizePatchDescriptors(loadLinuxFeaturePatchDescriptors(options));
  assert.equal(enabled.length, 1);

  const build = path.join(temp, ".vite", "build");
  const run = (host) => {
    fs.rmSync(build, { recursive: true, force: true });
    fs.mkdirSync(build, { recursive: true });
    fs.writeFileSync(path.join(temp, "package.json"), JSON.stringify({ main: ".vite/build/early-bootstrap.js" }));
    fs.writeFileSync(path.join(build, "early-bootstrap.js"), UNRELATED);
    fs.writeFileSync(path.join(build, "early-bootstrap-1-abcdef.js"), UNRELATED);
    host.forEach((source, index) => fs.writeFileSync(path.join(build, `app-server-host${index || ""}.js`), source));
    const report = createPatchReport();
    report.enabledFeatures = ["fork-sidebar-fallback"];
    const warn = console.warn;
    console.warn = () => {};
    try {
      applyExtractedAppPatchDescriptors(temp, enabled, {}, report, "extracted-app:pre-webview");
    } finally {
      console.warn = warn;
    }
    host.forEach((source, index) => assert.equal(
      fs.readFileSync(path.join(build, `app-server-host${index || ""}.js`), "utf8"), source));
    return report;
  };
  const verified = run([FIXTURE]);
  assert.equal(verified.patches[0].status, "already-applied");
  assert.deepEqual(enabledFeatureFailuresFromReport(verified), []);
  for (const sources of Object.values(DRIFTED)) {
    const report = run(sources);
    assert.equal(report.patches[0].status, "skipped-optional");
    assert.equal(enabledFeatureFailuresFromReport(report).length, 1);
  }
});

test("current signed official fork placement is ready without a rollout client", {
  skip: !process.env.CODEX_SIGNED_EXTRACTED_APP,
}, () => {
  const dir = path.join(process.env.CODEX_SIGNED_EXTRACTED_APP, ".vite", "build");
  const sources = fs.readdirSync(dir).filter((name) => name.endsWith(".js"))
    .map((name) => fs.readFileSync(path.join(dir, name), "utf8"));
  assert.equal(matchesForkPlacementContract(sources), true);
  assertPlacementReady(sources.find((source) => source.includes("readPlacement:")));
});
