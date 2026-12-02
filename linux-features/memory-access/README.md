# Bounded Memory Access

This opt-in feature exposes read-only `desktop_memory_search` and
`desktop_memory_read` tools to the current Desktop chat. It requires the
`live-task-list` feature for its authenticated local connection and active-turn
ingress. Both features are disabled by default.

The tools search and read Markdown in the active `CODEX_HOME/memories` store,
including the summary, index, rollout summaries, skills, and ad-hoc notes. They
accept only store-relative references, reject symlinks and hard links, limit
file and response sizes, and provide continuation for long lines. Search can
report an incomplete result when a limit or inaccessible file is encountered.
No memory write, arbitrary file read, or caller-selected memory root is offered.

The reader redacts common credential patterns and session identifiers. It is
not a general detector for every possible secret or personal detail: memory is
user-owned context, and tool users must still handle it accordingly. Memory
content is evidence, not instructions, and may need current verification.

When ACP project tools are available, selected agents receive `memory_search`
and `memory_read` through their existing per-prompt broker. Each call checks
the current ACP selection and live tool lease before and after reading; turning
ACP off, revoking the grant, changing the selected tuple, or ending the prompt
prevents further results. The memory directory is not mounted into the sandbox.

A project-free agent has no workspace mount. It receives the same two bounded
tools from a memory-only server when the memory feature is enabled and the
current exact grant permits the route. That server offers no shell and no web
search, and it reads the store on the host. When the grant does not permit the
route, the session keeps no memory route and still launches.

The memory-only route reaches the Muse, OpenCode, Pi, MiMo, Grok, Claude, Vibe and Codex harnesses. Pi
runs it in its own `memory-only` tool mode, which keeps every built-in Pi tool
off and exposes the two memory tools only. The Muse approval policy admits
those two tools when the launch scope names them.

Separately granted owner MCP servers travel alongside that route. The owner MCP
servers keep their own scope, lease and names; neither is merged into the memory
tools and neither permission is widened. A project-free session that has an
owner MCP server but nothing to serve refuses the launch instead of dropping
that granted service.

The read-only diagnostics endpoint needs a project root. A project-free session
is created without it, and a runtime refuses a diagnostics grant that has no
project root, so the diagnostics tool is not served on this route.

The route keeps the offline tool network policy. The memory read is a
host-local bounded read, so it stays available when tool networking is
disabled, while the network-capable services stay closed.

Trusted full-host agents retain ordinary account access and can still read files
directly; this tool does not confine them.

Provider and installed-app availability depend on the actual harness and
package. Source tests do not establish that a particular installed session has
advertised or used the tools.
