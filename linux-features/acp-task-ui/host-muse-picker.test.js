"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { acpTurnPickerFactory } = require("./patch.js");

const MODEL = "muse-spark-1.3-contributor";
const revision = "a".repeat(64);

function find(root, predicate) {
  for (const child of root.children || []) {
    if (predicate(child)) return child;
    const nested = find(child, predicate);
    if (nested) return nested;
  }
  return null;
}

function fixture(modelId = MODEL, efforts = ["max"], extraModels = []) {
  const events = new Map();
  const document = { visibilityState: "visible", activeElement: null,
    addEventListener: (name, callback) => events.set(name, callback),
    dispatchEvent: (event) => events.get(event.type)?.(event),
    createElement: (tag) => new Element(tag), createTextNode: (textContent) => ({ textContent }) };
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.attributes = {}; this.listeners = {}; this.isConnected = true; this.value = ""; this._text = ""; }
    set textContent(text) { this._text = String(text); this.children = []; }
    get textContent() { return this._text + this.children.map((n) => n.textContent).join(""); }
    setAttribute(name, value) { this.attributes[name] = value; }
    getAttribute(name) { return this.attributes[name] ?? null; }
    appendChild(child) { this.children.push(child); return child; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this._text = ""; this.children = children; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    querySelector(tag) { return find(this, (n) => n.tagName === tag); }
    querySelectorAll() { const nodes = []; const visit = (root) => { for (const child of root.children || []) { if (child.attributes?.["data-acp-focus"]) nodes.push(child); visit(child); } }; visit(this); return nodes; }
    contains(target) { return this === target || this.children.some((n) => n.contains?.(target)); }
    focus() { document.activeElement = this; }
    fire(name) { this.listeners[name]?.({ currentTarget: this }); }
  }
  const agent = { kind: "muse", label: "Muse", eligible: true, status: "ready",
    runtimeRevision: revision, catalogRevision: revision,
    modelOptions: [{ id: modelId, label: "Muse", effortOptions: efforts.map((id) => ({ id, label: id })) }, ...extraModels],
    modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } };
  const prepared = [];
  let committed = 0, submitted = 0;
  const bridge = { agentInventoryReady: true, agentInventoryObservedAtMs: Date.now(),
    agents: [agent], eligibleAgents: [{ kind: "muse", label: "Muse" }],
    async refreshEligibleAgents() {},
    async prepareGrant(request) { prepared.push(request); return { prepared: true, intentId: "muse-intent" }; },
    async grantCommit() { committed++; return { committed: true, threadId: "muse-picker", turnId: "picker-turn" }; },
    async abortGrant() {} };
  const context = { document, __codexLinuxAcpTaskUiBridge: bridge, setTimeout: () => 1, clearTimeout() {},
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } } };
  const picker = vm.runInNewContext("(" + acpTurnPickerFactory.toString() + ")()", context);
  const mount = new Element("div");
  picker.Entry({ jsx: (_, props) => props, taskId: "muse-picker", submitKey() {} }).ref(mount);
  const select = () => { const box = find(mount, (n) => n.tagName === "input" && n.value === "muse"); box.checked = true; box.fire("change"); };
  const send = picker.wrap(async () => { submitted++; return { threadId: "muse-picker", turnId: "picker-turn" }; }, "muse-picker");
  return { agent, document, mount, picker, select, send, prepared,
    counts: () => ({ committed, submitted }) };
}

test("checking Muse initializes its displayed contributor/Max pair and prepares that exact grant", async () => {
  const f = fixture();
  f.select();
  const selection = f.picker.getSelection("muse-picker", "muse");
  assert.equal(selection?.modelId, MODEL);
  assert.equal(selection?.effortId, "max");
  await f.send();
  assert.equal(f.prepared[0].agentConfigs[0].modelId, MODEL);
  assert.equal(f.prepared[0].agentConfigs[0].effortId, "max");
  assert.equal(f.prepared[0].agentConfigs[0].catalogRevision, revision);
  assert.deepEqual(f.counts(), { committed: 1, submitted: 1 });
});



test("Muse retains the owner's different offered effort while rebinding fresh host revisions", async () => {
  const f = fixture(MODEL, ["high", "max"]);
  f.select();
  const model = find(f.mount, (n) => n.attributes?.["aria-label"] === "Muse model");
  assert.ok(model); model.value = MODEL; model.fire("change");
  const effort = find(f.mount, (n) => n.attributes?.["aria-label"] === "Muse reasoning effort");
  assert.ok(effort);
  effort.value = "high"; effort.fire("change");
  f.agent.catalogRevision = "b".repeat(64);
  f.agent.runtimeRevision = "c".repeat(64);
  f.document.dispatchEvent({ type: "codex-acp-inventory-change" });
  await f.send();
  assert.equal(f.prepared[0].agentConfigs[0].effortId, "high");
  assert.equal(f.prepared[0].agentConfigs[0].catalogRevision, f.agent.catalogRevision);
  assert.equal(f.prepared[0].agentConfigs[0].runtimeRevision, f.agent.runtimeRevision);
});

test("Muse requires an explicit effort when several qualified efforts are offered", async () => {
  const f = fixture(MODEL, ["high", "max"]);
  f.select();
  await assert.rejects(f.send(), /Complete Muse choice 1/);
  assert.equal(f.prepared.length, 0);
  assert.deepEqual(f.counts(), { committed: 0, submitted: 0 });
  assert.deepEqual(Array.from(f.picker.getSelectedAgentKinds("muse-picker")), ["muse"]);
});

test("Muse requires an explicit model with both models and seeds no hidden default", async () => {
  const f = fixture(MODEL, ["max"], [{ id: "muse-spark-1.3", label: "Muse Standard", effortOptions: [{ id: "high", label: "High" }] }]);
  f.select();
  await assert.rejects(f.send(), /Complete Muse choice 1/);
  assert.equal(f.prepared.length, 0);
  const model = find(f.mount, n => n.attributes?.["aria-label"] === "Muse model");
  model.value = "muse-spark-1.3"; model.fire("change");
  const effort = find(f.mount, n => n.attributes?.["aria-label"] === "Muse reasoning effort");
  effort.value = "high"; effort.fire("change");
  await f.send();
  assert.equal(f.prepared[0].agentConfigs[0].modelId, "muse-spark-1.3");
  assert.equal(f.prepared[0].agentConfigs[0].effortId, "high");
});
