// Explicit subscription writer extension. No shell, ambient extensions or
// paths outside the clone: the runtime's credential home is never a tool target.
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { createHash } from 'node:crypto';
import { projectReadAllowed } from "./pi-project-readonly.mjs";
globalThis[Symbol.for('codex.subscriptionChildExecutionWitness')]?.('/opt/pi-project-worktree.mjs');

export async function projectWriteAllowed(event, root = "/workspace") {
  if (["read", "ls"].includes(event?.toolName)) return projectReadAllowed(event, root);
  if (!["write", "edit"].includes(event?.toolName)) return false;
  const supplied = event.input?.path;
  if (typeof supplied !== "string" || /[\0\r\n]/.test(supplied)) return false;
  const target = path.resolve(root, supplied);
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || relative.split(path.sep).includes(".git")) return false;
  try {
    if (await realpath(root) !== root) return false;
    let current = root;
    for (const part of relative.split(path.sep)) {
      current = path.join(current, part);
      try {
        const info = await lstat(current);
        if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) return false;
      } catch (error) { if (error.code !== "ENOENT") return false; }
    }
    return true;
  } catch { return false; }
}

export default function projectWorktree(pi) {
  pi.on("tool_call", async event => {
    if (process.env.ACP_PROJECT_TOOLS_ENABLED === '1' && ['shell', 'web_search'].includes(event?.toolName)) return;
    if (!await projectWriteAllowed(event)) {
      const nonce = process.env.CODEX_SUBSCRIPTION_LOAD_NONCE;
      if (/^[a-f0-9]{64}$/.test(nonce ?? '') && typeof event.toolCallId === 'string' && event.toolCallId.length > 0 && event.toolCallId.length <= 256) {
        const supplied = event.input?.path;
        const target = typeof supplied === 'string' ? path.resolve('/workspace', supplied) : null;
        const pathScope = target?.split('/').includes('.git') ? 'git' : target && !target.startsWith('/workspace/') ? 'outside' : 'unknown';
        process.stderr.write('__CODEX_SUBSCRIPTION_DENIAL__' + JSON.stringify({ nonce, pid: process.pid,
          callId: event.toolCallId, canonicalTarget: target, operation: event.toolName,
          requestDigest: createHash('sha256').update(JSON.stringify(event.input)).digest('hex'),
          decision: 'denied', event: 'tool-call', pathScope, hostApprovedOutOfScope: false }) + '\n');
      }
      return { block: true,
        reason: "Only read, ls, write and edit inside the isolated workspace are permitted; Git metadata is immutable." };
    }
  });
}
