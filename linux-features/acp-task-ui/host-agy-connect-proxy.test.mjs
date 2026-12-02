import assert from "node:assert/strict";
import { chmod, mkdtemp, lstat, rm } from "node:fs/promises";
import { createServer as createTcpServer, connect } from "node:net";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AGY_CONNECT_CAPABILITIES, startAgyConnectProxy, validAgyAuthority }
  from "./host-agy-connect-proxy.mjs";

const AUTHORITY = "oauth2.googleapis.com:443";
const HOST = "oauth2.googleapis.com";

// Minimal TLS 1.2 ClientHello with one DNS SNI entry, byte-identical in shape
// to the builder used by the Cursor proxy tests that share the parser.
function clientHello(host) {
  const name = Buffer.from(host, "ascii");
  const nameEntry = Buffer.concat([Buffer.from([0, (name.length >> 8) & 255, name.length & 255]), name]);
  const names = Buffer.concat([Buffer.from([(nameEntry.length >> 8) & 255, nameEntry.length & 255]), nameEntry]);
  const sni = Buffer.concat([Buffer.from([0, 0, (names.length >> 8) & 255, names.length & 255]), names]);
  const body = Buffer.concat([Buffer.from([3, 3]), Buffer.alloc(32), Buffer.from([
    0, 0, 2, 0x13, 1, 1, 0,
    (sni.length >> 8) & 255, sni.length & 255]), sni]);
  const handshake = Buffer.concat([Buffer.from([1, (body.length >> 16) & 255,
    (body.length >> 8) & 255, body.length & 255]), body]);
  return Buffer.concat([Buffer.from([22, 3, 1,
    (handshake.length >> 8) & 255, handshake.length & 255]), handshake]);
}

async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "agy-connect-test-"));
  await chmod(root, 0o700);
  const socketPath = path.join(root, "agy-connect.sock");
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  return { root, socketPath, options: { bridgeRoot: root, socketPath,
    authorities: [AUTHORITY],
    resolveHost: async () => [{ address: "8.8.8.8", family: 4 }], ...options } };
}

function connectRequest(socketPath, authority, method = "CONNECT") {
  return new Promise((resolve, reject) => {
    const outgoing = request({ socketPath, method, path: authority,
      headers: { Host: authority } });
    outgoing.once("connect", (response, socket) => {
      socket.destroy(); resolve(response.statusCode);
    });
    outgoing.once("response", (response) => {
      response.resume(); response.once("end", () => resolve(response.statusCode));
    });
    outgoing.once("error", reject);
    outgoing.end();
  });
}

// Raw CONNECT followed by TLS bytes, resolving with everything the proxy sent
// back once it closes the connection.
function tunnel(socketPath, authority, tlsBytes) {
  return new Promise((resolve, reject) => {
    const client = connect(socketPath);
    let received = Buffer.alloc(0);
    // A deliberate proxy-side destroy surfaces as ECONNRESET on this end; the
    // bytes received before it are the observation, so it is not a failure.
    client.once("error", (error) => {
      if (error?.code === "ECONNRESET" || error?.code === "EPIPE") return;
      reject(error);
    });
    client.on("data", (chunk) => { received = Buffer.concat([received, chunk]); });
    client.once("close", () => resolve(received.toString("latin1")));
    client.once("connect", () => {
      client.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
      setTimeout(() => client.write(tlsBytes), 20);
    });
  });
}

test("AGY CONNECT capabilities state what a blind tunnel can and cannot prove", () => {
  assert.deepEqual(AGY_CONNECT_CAPABILITIES, { bridgeBindingVerified: true,
    tunneledClientAttributed: false, connectSniConsistencyVerified: true });
  assert.equal(validAgyAuthority(AUTHORITY), true);
  for (const bad of ["*.googleapis.com:443", "localhost:443", "oauth2.googleapis.com:80",
    "OAUTH2.GOOGLEAPIS.COM:443", "10.0.0.1:443", "agy.internal:443", "host:443", ""]) {
    assert.equal(validAgyAuthority(bad), false, bad);
  }
});

test("AGY CONNECT rejects missing, wildcard, duplicate, and retired identity inputs", async (t) => {
  const { options } = await fixture(t);
  await assert.rejects(startAgyConnectProxy({ ...options, authorities: [] }), /unavailable/);
  await assert.rejects(startAgyConnectProxy({ ...options,
    authorities: ["*.google.com:443"] }), /unavailable/);
  await assert.rejects(startAgyConnectProxy({ ...options,
    authorities: ["oauth2.googleapis.com:80"] }), /unavailable/);
  await assert.rejects(startAgyConnectProxy({ ...options,
    authorities: [AUTHORITY, AUTHORITY] }), /unavailable/);
  await assert.rejects(startAgyConnectProxy({ ...options, resolveHost: null }), /unavailable/);
  await assert.rejects(startAgyConnectProxy({ ...options,
    socketPath: path.join(options.bridgeRoot, "other.sock") }), /unavailable/);
});

test("AGY CONNECT denies other authorities, mismatched Host, and non-CONNECT before any dial", async (t) => {
  let dialed = false;
  const { options, socketPath } = await fixture(t, {
    connectUpstream: () => { dialed = true; throw new Error("unexpected dial"); } });
  const proxy = await startAgyConnectProxy(options);
  assert.equal((await lstat(socketPath)).mode & 0o777, 0o600);
  assert.equal(await connectRequest(socketPath, "evil.example:443"), 403);
  assert.equal(await connectRequest(socketPath, "/", "GET"), 405);
  const mismatchedHost = await new Promise((resolve, reject) => {
    const client = connect(socketPath);
    let received = "";
    client.once("error", reject);
    client.on("data", (chunk) => { received += chunk; });
    client.once("close", () => resolve(received));
    client.once("connect", () => client.write(
      `CONNECT ${AUTHORITY} HTTP/1.1\r\nHost: www.googleapis.com:443\r\n\r\n`));
  });
  assert.match(mismatchedHost, /^HTTP\/1\.1 403/);
  assert.equal(dialed, false);
  const snapshot = proxy.snapshot();
  assert.equal(snapshot.accepted, 0);
  assert.equal(snapshot.deniedByAuthority["evil.example:443"], 1);
  assert.equal(snapshot.deniedByAuthority["<non-connect>"], 1);
  const end = await proxy.close();
  assert.equal(end.closed, true);
  assert.equal(end.socketRemoved, true);
});

test("AGY CONNECT dials only after the ClientHello SNI equals the exact CONNECT host", async (t) => {
  const { options, socketPath } = await fixture(t);
  const expectedBytes = clientHello(HOST).length;
  const upstream = createTcpServer((socket) => {
    // Accumulate until the whole ClientHello arrived; loopback may still
    // split one write under load, and a partial count is not the assertion.
    let seen = 0;
    socket.on("data", (data) => {
      seen += data.length;
      if (seen >= expectedBytes) socket.end(`PONG:${seen}`);
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise((resolve) => upstream.close(resolve)); });
  const port = upstream.address().port;
  let dials = 0;
  const proxy = await startAgyConnectProxy({ ...options,
    connectUpstream: () => { dials += 1; return connect({ host: "127.0.0.1", port }); } });
  const hello = clientHello(HOST);
  const reply = await tunnel(socketPath, AUTHORITY, hello);
  assert.match(reply, /^HTTP\/1\.1 200 Connection Established\r\n\r\nPONG:/);
  assert.equal(reply.endsWith(`PONG:${hello.length}`), true, "the buffered ClientHello reached upstream intact");
  assert.equal(dials, 1);
  // httplib2, the vendor's CCPA discovery client, sends `Host: <host>` with
  // no port. That names the same identity and is accepted; a bare host that
  // differs from the CONNECT authority is not.
  const bareHost = await new Promise((resolve, reject) => {
    const client = connect(socketPath);
    let received = Buffer.alloc(0);
    client.once("error", (error) => { if (!["ECONNRESET", "EPIPE"].includes(error?.code)) reject(error); });
    client.on("data", (chunk) => { received = Buffer.concat([received, chunk]); });
    client.once("close", () => resolve(received.toString("latin1")));
    client.once("connect", () => {
      client.write(`CONNECT ${AUTHORITY} HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`);
      setTimeout(() => client.write(hello), 20);
    });
  });
  assert.match(bareHost, /^HTTP\/1\.1 200 Connection Established\r\n\r\nPONG:/);
  assert.equal(dials, 2);
  const otherBareHost = await new Promise((resolve, reject) => {
    const client = connect(socketPath);
    let received = "";
    client.once("error", reject);
    client.on("data", (chunk) => { received += chunk; });
    client.once("close", () => resolve(received));
    client.once("connect", () => client.write(
      `CONNECT ${AUTHORITY} HTTP/1.1\r\nHost: www.googleapis.com\r\n\r\n`));
  });
  assert.match(otherBareHost, /^HTTP\/1\.1 403/);
  assert.equal(dials, 2);
  const snapshot = proxy.snapshot();
  assert.equal(snapshot.accepted, 2);
  assert.equal(snapshot.acceptedByAuthority[AUTHORITY], 2);
  assert.equal(snapshot.deniedByAuthority[AUTHORITY], 1);
  const end = await proxy.close();
  assert.equal(end.closed, true);
  assert.equal(end.socketRemoved, true);
});

test("AGY CONNECT closes a tunnel whose SNI names another host without dialling", async (t) => {
  let dialed = false;
  const { options, socketPath } = await fixture(t, {
    connectUpstream: () => { dialed = true; throw new Error("unexpected dial"); } });
  const proxy = await startAgyConnectProxy(options);
  const reply = await tunnel(socketPath, AUTHORITY, clientHello("evil.example"));
  assert.equal(reply, "HTTP/1.1 200 Connection Established\r\n\r\n");
  assert.equal(dialed, false);
  assert.equal(proxy.snapshot().deniedByAuthority[AUTHORITY], 1);
  assert.equal(proxy.snapshot().accepted, 0);
  const malformed = await tunnel(socketPath, AUTHORITY, Buffer.from("GET / HTTP/1.1\r\n\r\n"));
  assert.equal(malformed, "HTTP/1.1 200 Connection Established\r\n\r\n");
  assert.equal(dialed, false);
  assert.equal((await proxy.close()).socketRemoved, true);
});

test("AGY CONNECT refuses private DNS resolution before an upstream connection", async (t) => {
  let dialed = false;
  const { options, socketPath } = await fixture(t, {
    resolveHost: async () => [{ address: "127.0.0.1", family: 4 }],
    connectUpstream: () => { dialed = true; throw new Error("unexpected dial"); },
  });
  const proxy = await startAgyConnectProxy(options);
  const reply = await tunnel(socketPath, AUTHORITY, clientHello(HOST));
  assert.equal(reply, "HTTP/1.1 200 Connection Established\r\n\r\n");
  assert.equal(dialed, false);
  assert.equal(proxy.snapshot().deniedByAuthority[AUTHORITY], 1);
  assert.equal((await proxy.close()).socketRemoved, true);
});

test("AGY CONNECT keeps tunnelling after hundreds of refusals and bounds denied labels", async (t) => {
  const { options, socketPath } = await fixture(t);
  const upstream = createTcpServer((socket) => socket.once("data", () => socket.end("PONG")));
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise((resolve) => upstream.close(resolve)); });
  let dials = 0;
  const proxy = await startAgyConnectProxy({ ...options, connectUpstream: () => {
    dials += 1; return connect({ host: "127.0.0.1", port: upstream.address().port }); } });
  // A long lease reconnects far past the former lifetime total of 128 events.
  for (let i = 0; i < 300; i += 1) {
    assert.equal(await connectRequest(socketPath, `h${i % 40}.example.com:443`), 403);
  }
  assert.equal(await connectRequest(socketPath, `${"x".repeat(200)}.example.com:443`), 403);
  for (let i = 0; i < 3; i += 1) {
    assert.match(await tunnel(socketPath, AUTHORITY, clientHello(HOST)), /^HTTP\/1\.1 200 Connection Established\r\n\r\nPONG/);
  }
  assert.equal(dials, 3);
  const { deniedByAuthority, rejected, accepted } = proxy.snapshot();
  assert.equal(accepted, 3);
  assert.equal(Object.keys(deniedByAuthority).length, 33);
  // h32..h39 (seven requests each) and the over-long authority overflow.
  assert.equal(deniedByAuthority.other, 8 * 7 + 1);
  assert.equal(Object.values(deniedByAuthority).reduce((sum, n) => sum + n, 0), rejected);
  assert.equal(Object.keys(deniedByAuthority).every((key) => key.length <= 128), true);
  assert.equal((await proxy.close()).closed, true);
});

test("AGY CONNECT lets one tunnel carry more than the former 16 MiB bound", async (t) => {
  const { options, socketPath } = await fixture(t);
  const total = 24 * 1024 * 1024;
  const upstream = createTcpServer((socket) => socket.once("data", () => {
    const chunk = Buffer.alloc(1024 * 1024, 7);
    let sent = 0;
    const pump = () => {
      while (sent < total) { sent += chunk.length; if (!socket.write(chunk)) { socket.once("drain", pump); return; } }
      socket.end();
    };
    pump();
  }));
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise((resolve) => upstream.close(resolve)); });
  const proxy = await startAgyConnectProxy({ ...options,
    connectUpstream: () => connect({ host: "127.0.0.1", port: upstream.address().port }) });
  const reply = await tunnel(socketPath, AUTHORITY, clientHello(HOST));
  const header = "HTTP/1.1 200 Connection Established\r\n\r\n";
  assert.equal(reply.startsWith(header), true);
  assert.equal(reply.length - header.length, total);
  assert.equal((await proxy.close()).closed, true);
});

test("AGY CONNECT accepts a day-long lease backstop and refuses a longer one", async (t) => {
  const { options } = await fixture(t);
  const proxy = await startAgyConnectProxy({ ...options, lifetimeMs: 24 * 60 * 60_000 });
  assert.equal((await proxy.close()).closed, true);
  const { options: longer } = await fixture(t);
  await assert.rejects(startAgyConnectProxy({ ...longer, lifetimeMs: 24 * 60 * 60_000 + 1 }));
});

test("AGY CONNECT can remain open until its owning session releases it", async t => {
  const { options } = await fixture(t);
  const proxy = await startAgyConnectProxy({ ...options, lifetimeMs: null });
  assert.equal(proxy.snapshot().lifetimeMs, null);
  assert.equal(proxy.snapshot().closed, false);
  const closed = await proxy.close();
  assert.equal(closed.closed, true);
  assert.equal(closed.socketRemoved, true);
});
