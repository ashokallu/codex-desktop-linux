"use strict";

// Connection shape adapter tests. The Desktop registry hands out either the
// raw app-server connection or a public client facade; both must project onto
// the contract the task-list host requires, and anything unproven must refuse.

const assert = require("node:assert/strict");
const test = require("node:test");
const { adaptConnection, isLocalConnection } = require("./connection-shape.js");

function rawConnection(overrides = {}) {
  return {
    hostId: "local",
    connection: {},
    disposed: false,
    isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
    async readThread(id) { return { id, sessionId: id, parentThreadId: null, source: "vscode", threadSource: null }; },
    ...overrides,
  };
}

function facade({ hostId = "local", kind = "local", state = "connected" } = {}) {
  let generation = 0;
  return {
    hostId,
    hostConfig: { id: hostId, display_name: "Local", kind },
    isLocal: kind === "local",
    getConnectionState: () => state,
    captureRequestLifetime: () => {
      const captured = generation;
      return () => { if (captured !== generation) throw Error("App server request source retired"); };
    },
    registerInternalNotificationHandler: () => () => {},
    async readThread(id) { return { id, sessionId: id, parentThreadId: null, source: "vscode", threadSource: null }; },
    retire() { generation += 1; },
  };
}

test("a raw app-server connection is adapted to itself", () => {
  const connection = rawConnection();
  assert.equal(adaptConnection(connection), connection);
  assert.equal(isLocalConnection(connection), true);
});

test("the public client facade is adapted onto the task-list connection contract", async () => {
  const client = facade();
  const adapted = adaptConnection(client);
  assert.notEqual(adapted, client);
  assert.equal(adapted.hostId, "local");
  assert.equal(adapted.isLocalAppServerConnection(), true);
  assert.equal(adapted.disposed, false);
  assert.ok(adapted.connection);
  assert.equal(typeof adapted.captureRequestLifetime, "function");
  assert.equal(typeof adapted.registerInternalNotificationHandler, "function");
  assert.equal((await adapted.readThread("root")).id, "root");
  assert.equal(isLocalConnection(client), true);
});

test("the adapter is idempotent", () => {
  const adapted = adaptConnection(facade());
  assert.equal(adaptConnection(adapted), adapted);
  assert.equal(isLocalConnection(adapted), true);
});

test("an unknown connection shape is refused", () => {
  assert.equal(adaptConnection(null), null);
  assert.equal(adaptConnection(undefined), null);
  assert.equal(adaptConnection({}), null);
  assert.equal(adaptConnection({ hostId: "local" }), null);
  assert.equal(isLocalConnection({}), false);
  assert.equal(isLocalConnection(null), false);
});

test("a foreign host is refused", () => {
  const foreign = facade({ hostId: "ssh-1", kind: "ssh" });
  foreign.isLocal = false;
  const adapted = adaptConnection(foreign);
  assert.equal(adapted.isLocalAppServerConnection(), false);
  assert.equal(isLocalConnection(foreign), false);
});

test("a facade that cannot prove locality is refused", () => {
  const unproven = facade({ kind: "ssh" });
  unproven.isLocal = false;
  assert.equal(isLocalConnection(unproven), false);
  const contradictory = facade();
  contradictory.isLocal = false;
  assert.equal(isLocalConnection(contradictory), false);
});

test("a disconnected facade is refused", () => {
  const disconnected = facade({ state: "disconnected" });
  const adapted = adaptConnection(disconnected);
  assert.equal(adapted.disposed, true);
  assert.equal(isLocalConnection(disconnected), false);
});

test("the transport identity changes once the transport is retired", () => {
  const client = facade();
  const adapted = adaptConnection(client);
  const transport = adapted.connection;
  assert.equal(adapted.connection, transport);
  client.retire();
  assert.notEqual(adapted.connection, transport);
});

test("a facade must provide a current synchronous request lifetime", () => {
  for (const capture of [
    () => undefined,
    () => () => false,
    () => async () => { throw Error("retired"); },
    () => () => { throw Error("retired"); },
    () => { throw Error("unavailable"); },
  ]) {
    const client = facade();
    const adapted = adaptConnection(client);
    assert.ok(adapted.connection);
    client.retire();
    client.captureRequestLifetime = capture;
    assert.equal(adapted.connection, null);
    assert.equal(isLocalConnection(client), false);
  }
});
