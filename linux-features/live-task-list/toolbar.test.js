"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function fixture() {
  const document = { activeElement: null };
  class Element {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.listeners = new Map();
      this.style = {};
      this.open = false;
    }
    get isConnected() { return this === document.body || Boolean(this.parent?.isConnected); }
    setAttribute(name, value) { this[name] = value; }
    append(...children) { for (const child of children) this.appendChild(child); }
    appendChild(child) { child.parent = this; this.children.push(child); return child; }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    dispatch(name) { this.listeners.get(name)?.(); }
    focus() { document.activeElement = this; }
    remove() {
      if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this);
      this.parent = null;
    }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatch("close"); }
  }
  document.createElement = tag => new Element(tag);
  document.body = new Element("body");
  const origin = document.createElement("button");
  document.body.appendChild(origin);
  const subscriptions = [];
  const paints = [];
  const cleanups = [];
  const context = {
    document,
    module: { exports: {} },
    codexLinuxLiveTaskListGetReact: () => ({ useEffect: effect => cleanups.push(effect()) }),
    codexLinuxLiveTaskListGetViewMod: () => ({ taskListViewFactory: () => (_mount, state) => paints.push(state) }),
    codexLinuxLiveTaskListAcquireController: (threadId, onState) => {
      const subscription = { threadId, onState, releases: 0 };
      subscriptions.push(subscription);
      onState({ revision: 1 });
      return { uiState: {}, controller: { getState: () => ({ revision: 1 }), refresh: () => {} },
        release: () => { subscription.releases++; } };
    },
  };
  const source = fs.readFileSync(path.join(__dirname, "toolbar.js"), "utf8");
  vm.runInNewContext(source, context);
  return { toolbar: context.module.exports.taskListToolbarFactory(), document, origin, subscriptions, paints, cleanups };
}

test("toolbar displays live updates and releases its current-chat subscription on close", () => {
  const f = fixture();
  assert.equal(f.toolbar.openPanel("chat-a", f.origin), true);
  assert.equal(f.subscriptions.length, 1);
  assert.equal(f.paints.at(-1).revision, 1, "synchronous initial state is retained");
  f.subscriptions[0].onState({ revision: 2 });
  assert.equal(f.paints.at(-1).revision, 2);
  assert.equal(f.toolbar.openPanel("chat-a", f.origin), true);
  assert.equal(f.subscriptions.length, 1, "reopening the same panel does not duplicate a subscription");
  f.toolbar.closePanel();
  assert.equal(f.subscriptions[0].releases, 1);
  assert.equal(f.document.activeElement, f.origin);
  const count = f.paints.length;
  f.subscriptions[0].onState({ revision: 3 });
  assert.equal(f.paints.length, count, "late notifications do not repaint a closed panel");
});

test("switching chats closes the previous panel and its subscription", () => {
  const f = fixture();
  f.toolbar.openPanel("chat-a", f.origin);
  f.toolbar.openPanel("chat-b", f.origin);
  assert.equal(f.subscriptions[0].releases, 1);
  assert.equal(f.subscriptions[1].threadId, "chat-b");
  assert.equal(f.paints.at(-1).threadId, "chat-b");
  const entry = f.toolbar.Entry({ threadId: "chat-b", HeaderAction: "header", jsx: (type, props) => ({ type, props }) });
  assert.equal(entry.props.children.props.disabled, false);
  f.cleanups[0]();
  assert.equal(f.subscriptions[1].releases, 1, "unmount releases the active chat");
  const draft = f.toolbar.Entry({ threadId: null, HeaderAction: "header", jsx: (type, props) => ({ type, props }) });
  assert.equal(draft.props.children.props.disabled, true);
});
