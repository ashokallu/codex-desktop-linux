# Configured MCP servers for ACP sessions

ACP sessions can receive host-brokered MCP servers in addition to the managed
`codex-project-tools` server. The source routes cover Codex, DeepSeek, Qwen,
MiniMax Code, Vibe, Claude Code, AGY, Grok, MiMo, OpenCode and Pi. Muse and
Cursor are not wired. OpenCode's OpenAI OAuth route does not currently carry
the project-tools transport and therefore does not receive these servers.

The host reads the project's `.mcp.json` for HTTPS servers without headers.
Project entries with headers are skipped, and local command entries are not
started from that file. Project URLs cannot contain query parameters. An
owner-configured server with the same name takes precedence.

For a server requiring credentials, configure the owner-only file at
`$XDG_CONFIG_HOME/codex-desktop/acp/mcp-servers.v1.json` (or
`$HOME/.config/codex-desktop/acp/mcp-servers.v1.json`). For example:

```json
{
  "schemaVersion": 1,
  "servers": [{
    "id": "example-docs",
    "name": "example_docs",
    "transport": "http",
    "url": "https://mcp.example.com/mcp",
    "headers": { "Authorization": "Bearer ${MCP_API_KEY}" },
    "network": "host-http",
    "routes": ["codex-acp", "deepseek"],
    "targetModes": ["read-only", "isolated-worktree"]
  }]
}
```

The referenced variable must be available to the Desktop host process. The
host resolves the header and connects to the configured endpoint; the agent
receives the server through a local broker without receiving the header value.
Owner-configured HTTP servers may also select `current-branch` when that mode is
available. A caller-supplied ACP `mcpServers` array remains denied.

Owner-configured stdio servers retain their existing read-only, no-network
contract: an absolute executable path and its SHA-256, no arguments or
credentials, an empty environment, `network: "none"`, and a task-target cwd.
Tool calls require an active session turn and are retired with that turn.

Source tests cover the broker and adapter wiring. Live server handshakes,
vendor permission matching, and installed behavior require separate testing.
