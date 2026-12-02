"use strict";

function createDraftReminders(defaults) {
  const defaultEntries = defaults.map(entry => typeof entry === "string" ? { text: entry } : entry);
  const defaultTexts = new Set(defaultEntries.map(({ text }) => text));
  let items = [];
  let operationId = null;
  let binding = null;
  let manualOrder = false;
  const listeners = new Set();

  const notify = () => {
    for (const listener of listeners) listener();
  };
  const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2, "0")).join("");
  const snapshot = () => items.map(item => ({
    ...item,
    source: "owner",
    priority: defaultTexts.has(item.text) ? "default" : "owner",
  }));
  function replace(next) {
    items = next.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
      (manualOrder ? 0 : Number(defaultTexts.has(a.text)) - Number(defaultTexts.has(b.text))));
    operationId = newId();
    binding = null;
    notify();
  }
  function add(text) {
    if (items.length < 64 && typeof text === "string" && text.trim() &&
        new TextEncoder().encode(text).length <= 512) {
      replace([...items, { id: newId(), text }]);
    }
  }
  function edit(id, text) {
    if (typeof text !== "string" || !text.trim() || new TextEncoder().encode(text).length > 512) return;
    replace(items.map(item => item.id === id ? { ...item, text } : item));
  }
  function loadDefaults() {
    const existing = new Set(items.map(item => item.text));
    let pins = items.filter(item => item.pinned).length;
    const missing = [];
    for (const { text, pinned } of defaultEntries) {
      if (items.length + missing.length >= 64) break;
      if (existing.has(text)) continue;
      existing.add(text);
      const pin = pinned === true && pins < 5;
      if (pin) pins++;
      missing.push({ id: newId(), text, ...(pin ? { pinned: true } : {}) });
    }
    if (missing.length) replace([...items, ...missing]);
  }
  function pin(id, pinned) {
    const item = items.find(row => row.id === id);
    if (!item || Boolean(item.pinned) === pinned || (pinned && items.filter(row => row.pinned).length >= 5)) return;
    const next = items.filter(row => row !== item);
    const firstUnpinned = next.findIndex(row => !row.pinned);
    next.splice(firstUnpinned < 0 ? next.length : firstUnpinned, 0, { ...item, pinned });
    replace(next);
  }
  function move(id, afterId) {
    const item = items.find(row => row.id === id);
    const after = items.find(row => row.id === afterId);
    if (!item || item === after || (afterId !== null && (!after || Boolean(after.pinned) !== Boolean(item.pinned)))) return;
    const next = items.filter(row => row !== item);
    const firstInGroup = next.findIndex(row => Boolean(row.pinned) === Boolean(item.pinned));
    const start = firstInGroup < 0 ? (item.pinned ? 0 : next.length) : firstInGroup;
    next.splice(after ? next.indexOf(after) + 1 : start, 0, item);
    manualOrder = true;
    replace(next);
  }
  function clear() {
    items = [];
    operationId = null;
    binding = null;
    manualOrder = false;
    notify();
  }
  function capture() {
    if (operationId === null) return null;
    const transfer = binding ??= { threadId: null };
    const input = {
      expectedGeneration: null,
      expectedRevision: 0,
      operationId,
      operations: [{
        type: "initialize-draft",
        items: items.map(({ text, pinned }) => ({ text, ...(pinned ? { pinned: true } : {}) })),
      }],
    };
    return async (threadId, mutate) => {
      if (transfer.threadId !== null && transfer.threadId !== threadId)
        throw new Error("Draft reminders are already attached to another chat.");
      transfer.threadId = threadId;
      const result = await mutate({ threadId, input });
      if (result?.ok !== true) throw new Error("Could not save the draft reminders before the first message.");
      if (operationId === input.operationId) clear();
    };
  }
  return {
    snapshot, add, edit, loadDefaults, pin, move, clear, capture,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    remove: id => replace(items.filter(item => item.id !== id)),
    reset: () => replace([]),
  };
}

module.exports = { createDraftReminders };
