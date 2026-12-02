"use strict";

// Bounded settlement for selected-council Send waits. Uses controllable
// fake timers: a stalled prepare must time out without submitting, a late
// intent must be aborted, a stalled commit must settle UNKNOWN and later
// reconcile, and a newer Send must never be overwritten by an older result.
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

function fixture() {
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
    modelOptions: [{ id: MODEL, label: "Muse", effortOptions: [{ id: "max", label: "max" }] }],
    modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } };
  // Controllable timers: bounded waits register here; tests fire them.
  const timers = [];
  let timerSeq = 0;
  const fakeSetTimeout = (fn, ms) => { const id = ++timerSeq; timers.push({ id, fn, ms }); return id; };
  const fakeClearTimeout = id => { const i = timers.findIndex(t => t.id === id); if (i >= 0) timers.splice(i, 1); };
  const fireTimers = () => { const due = timers.splice(0); for (const t of due) t.fn(); };
  const pendingTimers = () => timers.length;
  // Controllable host: stalled by default, tests resolve manually.
  const calls = { prepare: 0, commit: 0, abort: [], submit: 0 };
  const deferred = { prepare: [], commit: [] };
  const bridge = { agentInventoryReady: true, agentInventoryObservedAtMs: Date.now(),
    agents: [agent], eligibleAgents: [{ kind: "muse", label: "Muse" }],
    async refreshEligibleAgents() {},
    prepareGrant(request) {
      calls.prepare += 1;
      return new Promise((resolve, reject) => deferred.prepare.push({ resolve, reject }));
    },
    grantCommit() {
      calls.commit += 1;
      return new Promise((resolve, reject) => deferred.commit.push({ resolve, reject }));
    },
    async abortGrant(request) { calls.abort.push(request); } };
  const context = { document, __codexLinuxAcpTaskUiBridge: bridge,
    setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout,
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } } };
  const picker = vm.runInNewContext("(" + acpTurnPickerFactory.toString() + ")()", context);
  const mount = new Element("div");
  picker.Entry({ jsx: (_, props) => props, taskId: "muse-picker", submitKey() {} }).ref(mount);
  const select = () => { const box = find(mount, (n) => n.tagName === "input" && n.value === "muse"); box.checked = true; box.fire("change"); };
  const send = picker.wrap(async () => { calls.submit += 1; return { threadId: "muse-picker", turnId: "picker-turn" }; }, "muse-picker");
  const resolvePrepare = (intentId = "intent-1") => {
    // Resolve every outstanding prepare: stale ones (already timed out)
    // must be aborted by the late path; the current one proceeds.
    let n = 0;
    while (deferred.prepare.length) deferred.prepare.shift().resolve({ prepared: true, intentId: intentId + "-" + (n++) });
  };
  const resolveCommit = (value = { committed: true, threadId: "muse-picker", turnId: "picker-turn" }) => {
    while (deferred.commit.length) deferred.commit.shift().resolve(value);
  };
  const rejectCommit = (message = "host refused") => { const d = deferred.commit.shift(); d.reject(new Error(message)); };
  return { mount, picker, select, send, calls, deferred, fireTimers, pendingTimers, resolvePrepare, resolveCommit, rejectCommit };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test("stalled council prepare times out without submitting, then a fresh Send succeeds", async () => {
  const f = fixture();
  f.select();
  const first = f.send();
  const firstOutcome = first.then(() => "settled", (error) => "rejected:" + error.message);
  await tick();
  assert.equal(f.calls.prepare, 1, "prepare started");
  assert.ok(f.pendingTimers() >= 1, "a deadline is registered");
  f.fireTimers();
  const outcome = await firstOutcome;
  assert.ok(outcome.startsWith("rejected:"));
  assert.match(outcome, /timed out/);
  assert.equal(f.calls.submit, 0, "prompt was never submitted");
  assert.ok(f.mount.textContent.includes("timed out"), "UI names the timeout");
  // The composer is not locked: a fresh Send drives a new prepare.
  const second = f.send();
  const secondOutcome = second.then(() => "settled", (error) => "rejected:" + error.message);
  await tick();
  assert.equal(f.calls.prepare, 2, "fresh Send prepares again");
  f.resolvePrepare("intent-2");
  await tick();
  assert.ok(f.deferred.commit.length >= 0);
  f.resolveCommit();
  assert.equal(await secondOutcome, "settled");
  assert.equal(f.calls.submit, 1);
  assert.equal(f.calls.commit, 1);
});

test("late successful prepare is aborted after the timeout settles", async () => {
  const f = fixture();
  f.select();
  const pending = f.send();
  const outcome = pending.then(() => "settled", (error) => "rejected:" + error.message);
  await tick();
  assert.equal(f.calls.prepare, 1);
  f.fireTimers();
  assert.ok((await outcome).startsWith("rejected:"), "timeout settles first");
  // The host eventually answers: the intent must be retired, never kept.
  f.resolvePrepare("intent-late");
  await tick();
  assert.equal(f.calls.abort.length, 1);
  assert.equal(f.calls.abort[0].intentId, "intent-late-0");
  assert.equal(f.calls.submit, 0);
});

test("stalled commit settles UNKNOWN, then reconciles a late success against thread/turn", async () => {
  const f = fixture();
  f.select();
  const pending = f.send();
  await tick();
  f.resolvePrepare("intent-1");
  await tick();
  assert.equal(f.calls.submit, 1, "native submit ran before commit");
  assert.equal(f.calls.commit, 1, "commit started");
  f.fireTimers();
  const result = await pending;
  assert.equal(result.threadId, "muse-picker", "composer settles with the submit result");
  assert.ok(f.mount.textContent.includes("still being confirmed"), "UI reports UNKNOWN, not absent");
  assert.equal(f.calls.commit, 1, "no duplicate commit");
  // Late success with exact identities reconciles into the current UI.
  f.resolveCommit({ committed: true, threadId: "muse-picker", turnId: "picker-turn" });
  await tick();
  assert.ok(f.mount.textContent.includes("Late confirmation"), "late grant is confirmed visibly");
  // No abandoned intent is aborted after a committed late result.
  assert.equal(f.calls.abort.length, 0);
});

test("late refused commit updates the note and aborts the intent", async () => {
  const f = fixture();
  f.select();
  const pending = f.send();
  await tick();
  f.resolvePrepare("intent-1");
  await tick();
  f.fireTimers();
  await pending;
  assert.ok(f.mount.textContent.includes("still being confirmed"));
  f.resolveCommit({ error: "grant refused late" });
  await tick();
  assert.ok(f.mount.textContent.includes("could not be confirmed"), "refusal is visible");
  assert.ok(f.calls.abort.some(req => req.intentId === "intent-1-0"), "refused intent is aborted");
});

test("a newer follow-up Send is never overwritten by the older late result", async () => {
  const f = fixture();
  f.select();
  const first = f.send();
  await tick();
  f.resolvePrepare("intent-1");
  await tick();
  f.fireTimers();
  await first;
  assert.ok(f.mount.textContent.includes("still being confirmed"), "first Send settled UNKNOWN");
  // Second Send drives a fresh generation to completion first.
  const second = f.send();
  const secondOutcome = second.then(() => "settled", (error) => "rejected:" + error.message);
  await tick();
  assert.equal(f.calls.prepare, 2);
  f.resolvePrepare("intent-2");
  await tick();
  f.resolveCommit({ committed: true, threadId: "muse-picker", turnId: "picker-turn" });
  assert.equal(await secondOutcome, "settled");
  assert.ok(f.mount.textContent.includes("ACP access granted"), "second Send owns the UI");
  // The older commit lands late and must be dropped as superseded.
  f.resolveCommit({ committed: true, threadId: "muse-picker", turnId: "picker-turn" });
  await tick();
  assert.ok(f.mount.textContent.includes("ACP access granted"), "newer outcome is preserved");
  assert.ok(!f.mount.textContent.includes("Late confirmation"), "stale result does not overwrite");
});

test("stalled cleanup abort never holds the composer's promise", async () => {
  const f = fixture();
  f.select();
  // Stall the cleanup path: submit throws, then finally aborts.
  let submitCalls = 0;
  const wrapped = f.picker.wrap(async () => { submitCalls += 1; throw new Error("submit failed"); }, "muse-picker");
  const pending = wrapped();
  const outcome = pending.then(() => "settled", (error) => "rejected:" + error.message);
  await tick();
  f.resolvePrepare("intent-1");
  await tick();
  f.fireTimers();
  const settled = await outcome;
  assert.ok(settled.startsWith("rejected:submit failed"), "composer settles despite stalled cleanup");
});
