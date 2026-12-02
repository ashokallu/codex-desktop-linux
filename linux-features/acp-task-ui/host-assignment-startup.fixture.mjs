// Provider-free fault injection for a failure after the assignment listener
// exists but before an ACP core has finished attaching to its transport.
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export async function assignmentStartupFailureProbe(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'as-'));
  const previousState = process.env.XDG_STATE_HOME;
  const previousRuntime = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_STATE_HOME = root;
  process.env.XDG_RUNTIME_DIR = root;
  t.after(async () => {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    if (previousRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previousRuntime;
    await rm(root, { recursive: true, force: true });
  });
  const dirs = [path.join(root, 'codex-desktop', 'acp-assignment'),
    path.join(root, 'codex-acp-assignment')];
  // With a long TMPDIR the state socket path can exceed the Unix limit and
  // the production code falls back to `/run/user/<uid>/codex-acp-assignment`.
  // Track that directory by diffing its listing so this test's own socket is
  // observed in either location without counting other sessions' sockets.
  const fallbackDir = path.join(`/run/user/${process.getuid()}`, 'codex-acp-assignment');
  const fallbackBefore = new Set(existsSync(fallbackDir)
    ? readdirSync(fallbackDir).filter(name => name.endsWith('.sock')) : []);
  const sockets = () => {
    const own = dirs.flatMap(dir => existsSync(dir)
      ? readdirSync(dir).filter(name => name.endsWith('.sock')).map(name => path.join(dir, name)) : []);
    if (existsSync(fallbackDir)) {
      for (const name of readdirSync(fallbackDir)) {
        if (name.endsWith('.sock') && !fallbackBefore.has(name)) own.push(path.join(fallbackDir, name));
      }
    }
    return own;
  };
  let observed = null;
  let reaped = 0;
  return {
    inject(transport) {
      const reap = transport.reap.bind(transport);
      transport.reap = async (...args) => { reaped++; return reap(...args); };
      transport.onMessage = () => {
        observed = sockets();
        throw new Error('CORE_SETUP_INJECTED_FAILURE');
      };
    },
    verify() {
      assert.equal(observed?.length, 1, 'assignment socket existed before core construction failed');
      assert.deepEqual(sockets(), [], 'startup failure retired the assignment socket');
      assert.equal(reaped, 1, 'startup failure reaped the launched transport once');
    },
    verifyReaped() {
      assert.deepEqual(sockets(), [], 'startup failure left no assignment socket');
      assert.equal(reaped, 1, 'startup failure reaped the launched transport once');
    },
  };
}

// Let an adapter's real prompt stay active while the test exercises its MCP
// socket, then deliver the scripted provider response to settle that turn.
export function holdPromptResponse(transport) {
  const send = transport.send.bind(transport);
  const onMessage = transport.onMessage.bind(transport);
  let promptId = null, held = null, notify = null;
  transport.send = frame => {
    if (frame?.method === 'session/prompt') promptId = frame.id;
    return send(frame);
  };
  transport.onMessage = handler => onMessage(frame => {
    if (promptId !== null && frame?.id === promptId && frame.method === undefined &&
        (Object.hasOwn(frame, 'result') || Object.hasOwn(frame, 'error'))) {
      held = () => handler(frame);
      notify?.();
      return;
    }
    handler(frame);
  });
  return {
    async wait() {
      let timer;
      try {
        if (held) return;
        await Promise.race([new Promise(resolve => { notify = resolve; }), new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error('scripted prompt response was not observed')), 10_000);
        })]);
      } finally { clearTimeout(timer); notify = null; }
    },
    release() { if (held) { const deliver = held; held = null; promptId = null; deliver(); } },
  };
}
