"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { taskListToolbarFactory } = require("./toolbar.js");

test("workbench view uses the live controller and releases its subscription", () => {
  const names = ["codexLinuxLiveTaskListGetReact", "codexLinuxLiveTaskListGetJsxRuntime",
    "codexLinuxLiveTaskListGetViewMod", "codexLinuxLiveTaskListAcquireController",
    "__codexLinuxLiveTaskListWorkbenchComponentV1"];
  const saved = Object.fromEntries(names.map(name => [name, globalThis[name]]));
  const root = { ownerDocument: {} };
  let cleanup, listener, released = 0, refreshes = 0;
  const rendered = [];
  try {
    globalThis.codexLinuxLiveTaskListGetReact = () => ({
      useRef: () => ({ current: root }),
      useEffect: fn => { cleanup = fn(); },
    });
    globalThis.codexLinuxLiveTaskListGetJsxRuntime = () => ({ jsx: (tag, props) => ({ tag, props }) });
    globalThis.codexLinuxLiveTaskListGetViewMod = () => ({
      taskListViewFactory: () => (element, state) => { assert.equal(element, root); rendered.push(state); },
    });
    globalThis.codexLinuxLiveTaskListAcquireController = (threadId, onState) => {
      assert.equal(threadId, "current"); listener = onState;
      onState({ items: [{ text: "First task" }] });
      return { controller: { getState: () => ({}), refresh: () => { refreshes++; } }, release: () => { released++; } };
    };
    taskListToolbarFactory();
    const element = globalThis.__codexLinuxLiveTaskListWorkbenchComponentV1({ threadId: "current" });
    assert.equal(element.tag, "div");
    assert.equal(element.props["data-codex-task-list-workbench"], "");
    assert.equal(rendered[0].items[0].text, "First task");
    listener({ items: [{ text: "Updated task" }] });
    assert.equal(rendered.at(-1).items[0].text, "Updated task");
    assert.equal(rendered[0].uiState, rendered.at(-1).uiState);
    rendered.at(-1).onRefresh();
    assert.equal(refreshes, 1);
    cleanup();
    assert.equal(released, 1);

    // Wrapped tab props ({ props: { threadId } } / { tab: { props: { threadId } } }) are also accepted.
    const wrapped = globalThis.__codexLinuxLiveTaskListWorkbenchComponentV1({ props: { threadId: "current" } });
    assert.equal(wrapped.props["data-codex-task-list-workbench"], "");
    assert.equal(rendered.at(-1).threadId, "current");
    cleanup();
    assert.equal(released, 2);

    const tabWrapped = globalThis.__codexLinuxLiveTaskListWorkbenchComponentV1({ tab: { props: { threadId: "current" } } });
    assert.equal(tabWrapped.props["data-codex-task-list-workbench"], "");
    assert.equal(rendered.at(-1).threadId, "current");
    cleanup();
    assert.equal(released, 3);
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete globalThis[name];
      else globalThis[name] = saved[name];
    }
  }
});
