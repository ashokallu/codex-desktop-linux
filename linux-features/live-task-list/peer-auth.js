"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid < 2) throw Error("invalid process");
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  const end = stat.lastIndexOf(")");
  if (end < 0 || stat[end + 1] !== " ") throw Error("invalid process state");
  const fields = stat.slice(end + 2).split(" ");
  if (fields.length < 20 || ["Z", "X"].includes(fields[0]) ||
      !/^\d+$/.test(fields[1]) || !/^[1-9]\d*$/.test(fields[19])) throw Error("process retired");
  return { pid, parent: Number(fields[1]), ticks: fields[19] };
}

function socketIdentity(socket) {
  if (!socket || socket.destroyed || !Number.isSafeInteger(socket._handle?.fd) || socket._handle.fd < 0)
    throw Error("socket retired");
  const stat = fs.fstatSync(socket._handle.fd, { bigint: true });
  if (!stat.isSocket()) throw Error("invalid socket");
  return { fd: socket._handle.fd, dev: stat.dev, ino: stat.ino };
}

function createNativeMcpPeerAuthority({ verifierPath = path.join(__dirname, "task-list-peer-witness") } = {}) {
  const bindings = new WeakMap();
  let active = true;

  // Only the native pipe server creates the prefix and client-id mapping. The
  // model-provided request id is never used as proof of which socket sent it.
  function bind(signal, pipe, message) {
    try {
      if (!active || !signal || typeof signal !== "object" || signal.aborted || typeof message?.id !== "string") return;
      const id = /^__native_pipe_request_([1-9]\d*):/.exec(message.id)?.[1];
      if (!id || !(pipe?.socketsByClientId instanceof Map) || !(pipe.clientIdsBySocket instanceof Map) ||
          typeof pipe.pipePath !== "string" || !path.isAbsolute(pipe.pipePath)) return;
      const socket = pipe.socketsByClientId.get(id);
      if (!socket || pipe.clientIdsBySocket.get(socket) !== id) return;
      bindings.set(signal, { pipe, socket, id, socketPath: pipe.pipePath });
    } catch { /* No binding means the request is refused. */ }
  }

  async function authenticate(_request, connection, signal) {
    const binding = bindings.get(signal);
    bindings.delete(signal);
    if (!active || !binding || signal.aborted || typeof connection?.getLocalProcessId !== "function") return null;
    let root, rootExecutable, socket;
    try {
      const pid = connection.getLocalProcessId();
      root = processIdentity(pid);
      rootExecutable = fs.statSync(`/proc/${pid}/exe`, { bigint: true });
      socket = socketIdentity(binding.socket);
      const verifier = fs.lstatSync(verifierPath);
      if (!path.isAbsolute(verifierPath) || !verifier.isFile() || verifier.isSymbolicLink() ||
          (verifier.mode & 0o022) !== 0 || (verifier.mode & 0o111) === 0 ||
          (verifier.uid !== 0 && verifier.uid !== process.getuid()) || fs.realpathSync(verifierPath) !== verifierPath)
        return null;
    } catch { return null; }
    const transport = connection.connection;
    const chain = await new Promise(resolve => {
      let child, output = "", finished = false;
      const finish = value => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        resolve(value);
      };
      const abort = () => { try { child?.kill("SIGKILL"); } catch {} finish(null); };
      const timer = setTimeout(abort, 2000);
      timer.unref?.();
      signal.addEventListener("abort", abort, { once: true });
      try {
        child = spawn(verifierPath, [binding.socketPath, String(root.pid), root.ticks,
          rootExecutable.dev.toString(), rootExecutable.ino.toString()],
        { stdio: ["ignore", "pipe", "ignore", socket.fd] });
        child.once("error", () => finish(null));
        child.stdout.on("data", data => {
          output += data.toString("utf8");
          if (output.length > 8192) abort();
        });
        child.once("close", code => {
          if (code !== 0) return finish(null);
          try { finish(JSON.parse(output)); } catch { finish(null); }
        });
      } catch { finish(null); }
    });
    if (!Array.isArray(chain) || chain.length < 1 || chain.length > 16) return null;
    let released = false;
    const assertCurrent = () => {
      if (!active || released || signal.aborted || connection.connection !== transport ||
          connection.getLocalProcessId() !== root.pid || binding.pipe.pipePath !== binding.socketPath ||
          binding.pipe.socketsByClientId.get(binding.id) !== binding.socket ||
          binding.pipe.clientIdsBySocket.get(binding.socket) !== binding.id) throw Error("native peer retired");
      const nowSocket = socketIdentity(binding.socket);
      if (nowSocket.fd !== socket.fd || nowSocket.dev !== socket.dev || nowSocket.ino !== socket.ino)
        throw Error("native peer retired");
      for (let i = 0; i < chain.length; ++i) {
        const prior = chain[i], now = processIdentity(prior?.pid);
        if (now.parent !== prior.parent || now.ticks !== prior.ticks ||
            (i + 1 < chain.length && prior.parent !== chain[i + 1]?.pid)) throw Error("native peer retired");
      }
      const last = chain[chain.length - 1];
      const exe = fs.statSync(`/proc/${root.pid}/exe`, { bigint: true });
      if (last.pid !== root.pid || last.ticks !== root.ticks ||
          exe.dev !== rootExecutable.dev || exe.ino !== rootExecutable.ino) throw Error("native peer retired");
    };
    try { assertCurrent(); } catch { return null; }
    return Object.freeze({ assertCurrent, release() { released = true; } });
  }

  return Object.freeze({ bind, authenticate, dispose() { active = false; } });
}

module.exports = { createNativeMcpPeerAuthority };
