#!/usr/bin/env node
// The pi-acp adapter accepts a command, not fixed Pi arguments. This launcher
// is the only command projected into its sandbox and removes Pi's ambient
// extensions, skills, templates, and startup network activity. Tools remain
// disabled unless the host selects the exact isolated-worktree tool mode.

const expected = ["--mode", "rpc", "--no-themes"];
const toolMode = process.env.PI_ACP_TOOL_MODE ?? "disabled";
// A project-free session keeps no Pi tool and no project tool. It carries the
// bounded memory tools only, and only when the host granted that route.
const memoryOnly = toolMode === "memory-only";
const projectTools = process.env.ACP_PROJECT_TOOLS_ENABLED === '1' &&
  ['project-readonly', 'project-worktree', 'memory-only'].includes(toolMode);
const projectToolNames = projectTools && !memoryOnly
  ? `,shell,web_search${process.env.ACP_PROJECT_DIAGNOSTICS_ENABLED === '1' ? ',host_diagnostics' : ''}` : '';
if (process.argv.length !== 2 + expected.length ||
    expected.some((arg, index) => process.argv[index + 2] !== arg) ||
    !["disabled", "workspace", "project-readonly", "project-worktree", "memory-only"].includes(toolMode)) {
  process.exitCode = 64;
} else {
  process.argv = [process.execPath, "/opt/pi-code/dist/bundle/cli.js",
    ...expected, ...(toolMode === "disabled" ? ["--no-tools"] : []),
    // The memory-only mode keeps every built-in Pi tool off and keeps the
    // extension tools active. The extension registers the bounded memory tools
    // and nothing else in this mode.
    ...(memoryOnly ? ["--no-builtin-tools"] : []),
    "--no-extensions", "--no-skills",
    ...(toolMode === "project-readonly" ? ["--tools", `read,ls${projectToolNames}`, "--extension", "/opt/pi-project-readonly.mjs"] : []),
    ...(toolMode === "project-worktree" ? ["--tools", `read,ls,write,edit${projectToolNames}`, "--extension", "/opt/pi-project-worktree.mjs"] : []),
    ...(projectTools
      ? ['--extension', '/opt/acp-project-tools/pi-extension.mjs'] : []),
    "--no-prompt-templates", "--offline"];
  await import("file:///opt/pi-code/dist/bundle/cli.js");
}
