// Per-harness tool, transport and egress inventory.
//
// The requirement is explicit that a tool must not be invented from prose. So
// every entry here names the source file and the marker that proves the tool
// exists, and `verifyToolInventory` reads those files. A matrix that drifts from
// the source fails its own test rather than quietly claiming parity.
//
// What is *not* claimed matters as much as what is. A harness whose native
// toolset cannot be enumerated from source is recorded as `unverified` with the
// reason, not as "no tools" and not as a guess. The route matrix is therefore
// honest about the difference between "the shared MCP server exposes this" and
// "this harness was observed to use it".

export const TOOL_INVENTORY_SCHEMA = 2;

export const TOOL_TRANSPORTS = Object.freeze(["mcp-project", "native", "none"]);
export const EGRESS_MODES = Object.freeze(["none", "sandbox-network", "proxied-host", "host-network"]);
export const SUPPORT_STATES = Object.freeze(["verified", "declared", "unverified", "unsupported"]);

// Main's Desktop-native ACP controls. These are not an MCP server injected
// into a Codex ACP child session.
export const MAIN_ACP_TOOLS = Object.freeze([
  "acp_get_turn_grant", "acp_get_grant_changes", "acp_check_failed_turns", "acp_get_session_startup_status", "acp_list_child_tasks", "acp_read_child_task", "acp_read_context_occupancy", "acp_observe_child_task", "acp_peek_child_task",
  "acp_send_child_task", "acp_cancel_child_task", "acp_manage_queued_followup", "acp_prepare_child_transfer",
  "acp_dispatch_child_transfer", "acp_read_child_transfer", "acp_settle_child_transfer",
  "acp_autopilot", "acp_refresh_agent_models",
  "acp_grant_host_diagnostics", "acp_read_host_diagnostics", "acp_revoke_host_diagnostics",
]);
// Historical export retained for readers of the old inventory schema; the name
// does not assert an MCP transport or child-session availability.
export const SHARED_MCP_TOOLS = MAIN_ACP_TOOLS;

// The sandbox-side project MCP server. `host_diagnostics` is only advertised
// when the host supplies a broker endpoint, so it is conditional rather than
// always present. The bounded memory tools need a granted memory route, so
// they are conditional as well.
export const PROJECT_MCP_TOOLS = Object.freeze(["shell", "web_search", "host_diagnostics", "memory_search", "memory_read"]);

const PROJECT_SOURCE = "scripts/acp/project-tools.mjs";
// The memory tools are declared where the managed server learns their names
// and arguments, so the inventory names that source for them.
const MEMORY_TOOL_SOURCE = "scripts/acp/pi-project-tools.mjs";

// The condition each project tool is offered under.
const PROJECT_TOOL_CONDITIONALS = new Map([
  ["host_diagnostics", "project-tools-and-diagnostics-endpoint"],
  ["memory_search", "project-tools-and-memory-grant"],
  ["memory_read", "project-tools-and-memory-grant"],
]);
const PROJECT_TOOL_SOURCES = new Map([
  ["memory_search", MEMORY_TOOL_SOURCE],
  ["memory_read", MEMORY_TOOL_SOURCE],
]);

const projectTool = (name, { conditional, support = "declared", reason = null } = {}) => ({
  name, transport: "mcp-project", support, conditional,
  ...(reason === null ? {} : { reason }),
  source: { file: PROJECT_TOOL_SOURCES.get(name) ?? PROJECT_SOURCE, marker: `name: '${name}'` },
});

const PROJECT_ROUTE_SOURCES = Object.freeze({
  "codex-acp": "linux-features/acp-task-ui/host-codex-runtime.mjs",
  "claude-code": "linux-features/acp-task-ui/host-claude-runtime.mjs",
  deepseek: "linux-features/acp-task-ui/host-deepseek-runtime.mjs",
  "grok-build": "linux-features/acp-task-ui/host-grok-runtime.mjs",
  agy: "linux-features/acp-task-ui/host-agy-runtime.mjs",
  muse: "linux-features/acp-task-ui/host-muse-runtime.mjs",
  opencode: "scripts/acp/opencode-adapter.mjs",
  pi: "linux-features/acp-task-ui/host-pi-runtime.mjs",
  "qwen-code": "linux-features/acp-task-ui/host-qwen-runtime.mjs",
  mcode: "linux-features/acp-task-ui/host-mcode-runtime.mjs",
  mimo: "linux-features/acp-task-ui/host-mimo-runtime.mjs",
});

// A route can inject project tools only when its managed wrapper is enabled
// and observes a workspace mount. The endpoint is presently wired for Codex,
// Claude, DeepSeek, Pi, Qwen, MiniMax Code, MiMo, Muse, OpenCode, Vibe,
// Antigravity and Grok read-only project sessions; other routes do not
// gain it by naming one.
function sandboxedRoute(agentKind, { native = null } = {}) {
  const tools = PROJECT_MCP_TOOLS.map((name) => name === "host_diagnostics"
    ? projectTool(name, { conditional: PROJECT_TOOL_CONDITIONALS.get(name),
      ...(["codex-acp", "claude-code", "deepseek", "pi", "qwen-code", "mcode", "mimo", "muse", "opencode", "agy", "grok-build"].includes(agentKind) ? {} : { support: "unsupported",
        reason: "this runtime does not supply a diagnostics endpoint" }) })
    : projectTool(name, { conditional: PROJECT_TOOL_CONDITIONALS.get(name) ?? "project-tools-enabled" }));
  return {
    agentKind,
    transports: ["mcp-project"],
    tools,
    native: native ?? { support: "unverified", reason: "native toolset is not enumerable from source" },
    egress: { mode: "proxied-host", note: "project web_search is host-proxied when enabled; provider egress is route-specific" },
    routeSource: { file: PROJECT_ROUTE_SOURCES[agentKind], marker: "createProjectToolsTransport" },
    cancellation: { support: "declared", source: { file: "scripts/acp/project-tools.mjs", marker: "aborted" } },
    // The sandbox refuses any MCP server the host did not manage. That is the
    // denial boundary, not a per-tool permission prompt.
    denial: { support: "declared", source: { file: "scripts/acp/project-tools.mjs",
      marker: "allow_managed_mcp_servers_only" } },
    cleanup: { support: "declared", source: { file: "scripts/acp/project-tools.mjs", marker: "removeOwnedProjectSocket()" } },
  };
}

export const ROUTE_TOOL_MATRIX = Object.freeze([
  sandboxedRoute("codex-acp"),
  sandboxedRoute("claude-code"),
  sandboxedRoute("deepseek"),
  sandboxedRoute("grok-build"),
  sandboxedRoute("agy"),
  // Muse additionally verifies the managed server configuration in its ACP bridge.
  { ...sandboxedRoute("muse"),
    egress: { mode: "proxied-host", note: "project-bound sessions may use the host-proxied web_search tool" },
    clientSource: { file: "scripts/acp/muse-acp-agent.mjs", marker: "museProjectMcpConfig(servers, process.env, trusted)" } },
  sandboxedRoute("opencode"),
  sandboxedRoute("pi"),
  sandboxedRoute("qwen-code"),
  sandboxedRoute("mcode"),
  sandboxedRoute("mimo"),
  // Vibe accepts session-scoped MCP servers, but this route configures the
  // managed project server for read-only sessions.
  { agentKind: "vibe", transports: ["mcp-project"],
    tools: PROJECT_MCP_TOOLS.map(name => name === "host_diagnostics"
      ? projectTool(name, { conditional: PROJECT_TOOL_CONDITIONALS.get(name) })
      : projectTool(name, { conditional: PROJECT_TOOL_CONDITIONALS.get(name) ?? "project-tools-enabled" })),
    native: { support: "unverified", reason: "native tool behavior has not been verified on the actual route" },
    egress: { mode: "proxied-host", note: "the source configures a confined Mistral proxy; the live route is unverified" },
    cancellation: { support: "declared", source: { file: "linux-features/acp-task-ui/host-vibe-adapter.mjs", marker: "async function cancel(" } },
    denial: { support: "declared", source: { file: "scripts/acp/project-tools.mjs",
      marker: "tool-not-allowed" } },
    cleanup: { support: "declared", source: { file: "linux-features/acp-task-ui/host-vibe-runtime.mjs", marker: "async function shutdown(" } },
    routeSource: { file: "linux-features/acp-task-ui/host-vibe-runtime.mjs", marker: "createProjectToolsTransport" },
    clientSource: { file: "linux-features/acp-task-ui/host-vibe-runtime.mjs", marker: "bridge = await startVibeNetworkBridge(" } },
]);

export function inventoryFor(agentKind) {
  const entry = ROUTE_TOOL_MATRIX.find((route) => route.agentKind === agentKind);
  if (!entry) return null;
  return {
    agentKind: entry.agentKind,
    transports: [...entry.transports],
    tools: entry.tools.map((tool) => ({ ...tool })),
    native: { ...entry.native },
    egress: { ...entry.egress },
    cancellation: { ...entry.cancellation },
    denial: { ...entry.denial },
    cleanup: { ...entry.cleanup },
  };
}

// Read the declared sources and check every marker. `readFile` is injected so
// the check runs against the real tree in tests and against a fixture when a
// caller needs to prove a negative.
export async function verifyToolInventory({ readFile, root = ".", matrix = ROUTE_TOOL_MATRIX } = {}) {
  if (typeof readFile !== "function") throw new TypeError("inventory verification needs a file reader");
  const cache = new Map();
  const problems = [];
  const read = async (file) => {
    if (!cache.has(file)) {
      try {
        cache.set(file, await readFile(`${root === "." ? "" : `${root}/`}${file}`, "utf8"));
      } catch (error) {
        cache.set(file, null);
        problems.push({ file, problem: `unreadable:${error?.code ?? "unknown"}` });
      }
    }
    return cache.get(file);
  };
  let checked = 0;
  for (const route of matrix) {
    for (const [field, reference] of [["routeSource", route.routeSource], ["clientSource", route.clientSource]]) {
      if (!reference) continue;
      const source = await read(reference.file);
      checked += 1;
      if (source === null || !source.includes(reference.marker))
        problems.push({ agentKind: route.agentKind, field, problem: 'marker-missing' });
    }
    for (const tool of route.tools) {
      const source = await read(tool.source.file);
      checked += 1;
      if (source === null) {
        problems.push({ agentKind: route.agentKind, tool: tool.name, problem: "source-unreadable" });
        continue;
      }
      if (!source.includes(tool.source.marker)) {
        problems.push({ agentKind: route.agentKind, tool: tool.name,
          problem: `marker-missing:${tool.source.marker}` });
      }
    }
    for (const [field, value] of [["cancellation", route.cancellation], ["denial", route.denial],
      ["cleanup", route.cleanup]]) {
      if (!value?.source) continue;
      const source = await read(value.source.file);
      checked += 1;
      if (source === null || !source.includes(value.source.marker)) {
        problems.push({ agentKind: route.agentKind, field, problem: "marker-missing" });
      }
    }
  }
  return { ok: problems.length === 0, problems, checked, routes: matrix.length };
}

// The compact matrix a maintainer reads. Unsupported and unverified cases stay
// visible instead of being dropped from the table.
export function supportSummary({ matrix = ROUTE_TOOL_MATRIX } = {}) {
  return matrix.map((route) => ({
    agentKind: route.agentKind,
    transports: [...route.transports],
    toolCount: route.tools.filter((tool) => tool.support !== "unsupported").length,
    conditional: route.tools.filter((tool) => tool.support !== "unsupported" && tool.conditional !== null)
      .map((tool) => tool.name),
    unsupported: route.tools.filter((tool) => tool.support === "unsupported").map((tool) => tool.name),
    native: route.native.support,
    nativeReason: route.native.reason ?? null,
    egress: route.egress.mode,
    cancellation: route.cancellation.support,
    denial: route.denial.support,
    cleanup: route.cleanup.support,
  }));
}

// An advisory list for a session, given the actual wrapper's observed flags.
// Caller-provided booleans are not authority or proof of a qualified route.
export function effectiveTools({ agentKind, projectToolsEnabled = false, diagnosticsEndpoint = false,
  memoryGrant = false } = {}) {
  const inventory = inventoryFor(agentKind);
  if (!inventory) return null;
  return inventory.tools.filter((tool) =>
    tool.support !== "unsupported" && (tool.conditional === null ||
      (tool.conditional === "project-tools-enabled" && projectToolsEnabled === true) ||
      (tool.conditional === "project-tools-and-diagnostics-endpoint" &&
        projectToolsEnabled === true && diagnosticsEndpoint === true) ||
      (tool.conditional === "project-tools-and-memory-grant" &&
        projectToolsEnabled === true && memoryGrant === true)));
}
