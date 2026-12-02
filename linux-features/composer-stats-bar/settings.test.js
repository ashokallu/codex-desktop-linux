"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { renderComposerStatsSettings } = require("./settings.js");

test("Composer stats switches use native row entries and persist separately", () => {
  const events = [];
  const saved = new Map();
  const render = vm.runInNewContext(`(${renderComposerStatsSettings})`, {
    Event,
    window: {
      localStorage: { getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) },
      dispatchEvent: (event) => events.push(event.type),
    },
  });
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children: children.flat() }),
    useState: (read) => [read(), () => {}],
    useEffect: () => {},
  };
  const section = Object.assign(() => {}, { Header: "header", Content: "content" });
  function inputs() {
    const tree = render(react, section, "stack", "row", "toggle");
    return tree.children[1].children[0].children.map(row => {
      assert.equal(row.type, "row");
      assert.ok(row.props.entry.id);
      assert.equal(row.props.entry.title.localizedText, row.props.control.props.ariaLabel);
      assert.equal(row.props.control.type, "toggle");
      return row.props.control.props;
    });
  }

  assert.deepEqual(Array.from(inputs(), input => input.checked), [false, false]);
  inputs()[0].onChange(true);
  assert.deepEqual(Array.from(inputs(), input => input.checked), [true, false]);
  inputs()[1].onChange(true);
  assert.deepEqual(Array.from(inputs(), input => input.checked), [true, true]);
  inputs()[0].onChange(false);
  assert.deepEqual(Array.from(inputs(), input => input.checked), [false, true]);
  assert.deepEqual(events, Array(3).fill("codex-linux-composer-stats-change"));
});
