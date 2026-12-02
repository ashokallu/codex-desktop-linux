// Explicit host extension. Ambient project extensions remain disabled.
import { realpath } from "node:fs/promises";
import path from "node:path";
globalThis[Symbol.for('codex.subscriptionChildExecutionWitness')]?.('/opt/pi-project-readonly.mjs');

export async function projectReadAllowed(event, root = "/workspace") {
  if (!["read", "ls"].includes(event?.toolName)) return false;
  const supplied = event?.input?.path ?? (event?.toolName === "ls" ? "." : null);
  if (typeof supplied !== "string" || supplied.includes("\0")) return false;
  try {
    const resolved = await realpath(path.resolve(root, supplied));
    return resolved === root || resolved.startsWith(root + path.sep);
  } catch { return false; }
}

export default function projectReadOnly(pi) {
  pi.on("tool_call", async (event) => {
    if (process.env.ACP_PROJECT_TOOLS_ENABLED === '1' && ['shell', 'web_search'].includes(event?.toolName)) return;
    if (process.env.ACP_PROJECT_DIAGNOSTICS_ENABLED === '1' && event?.toolName === 'host_diagnostics') return;
    if (!await projectReadAllowed(event))
      return { block: true, reason: "This ACP session permits read and ls only inside /workspace." };
  });
}
