import { validateEnvelope } from "./protocol-v1.mjs";

const READONLY_SYSTEM_PROMPT = "You are a read-only ACP contributor. Answer the user's text request without tools, file access, or changes to the workspace.";
// A trusted full-host session runs as the desktop user's ordinary account. It
// keeps Claude Code's own tools and the user's own settings, and is told the
// authority it actually has instead of a confined role.
export const TRUSTED_HOST_SYSTEM_PROMPT_APPEND = "This ACP session has trusted full-host access: it runs as the desktop user's ordinary OS account, without a sandbox. You can read and change files that account can access, including the current checkout and files outside the project, run host commands, and use local services and network. You do not have root privileges. Use that authority only for the assigned task.";
export const CLAUDE_TRANSPORT_ACCESS_MODES = Object.freeze(["confined", "trusted-full-host"]);

// Claude's ACP adapter emits this private auth notification after initialize.
// It has no ACP session owner, so it must not enter the provider-neutral core.
// All other frames retain the core's fail-closed protocol handling.
export class ClaudeNotificationTransport {
  #transport;
  #authStatusUpdates = 0;
  #targetMode;
  #projectRead;
  #accessMode;

  constructor(transport, { targetMode = "read-only", projectRead = false, accessMode = "confined" } = {}) {
    if (!transport || ["send", "onMessage", "onClose", "close"].some((key) => typeof transport[key] !== "function")) {
      throw new TypeError("Claude notification transport requires an ACP transport");
    }
    if (!["read-only", "isolated-worktree", "current-branch"].includes(targetMode)) {
      throw new TypeError("Claude notification transport requires an exact target mode");
    }
    if (!CLAUDE_TRANSPORT_ACCESS_MODES.includes(accessMode)) {
      throw new TypeError("Claude notification transport requires an exact access mode");
    }
    this.#transport = transport;
    this.#targetMode = targetMode;
    this.#projectRead = projectRead === true;
    this.#accessMode = accessMode;
  }

  get accessMode() {
    return this.#accessMode;
  }

  get authStatusUpdates() {
    return this.#authStatusUpdates;
  }

  send(frame) {
    if (frame?.method !== "session/new") {
      this.#transport.send(frame);
      return;
    }
    if (!frame.params || typeof frame.params !== "object" || Array.isArray(frame.params) || Object.hasOwn(frame.params, "_meta")) {
      throw new TypeError(this.#accessMode === "trusted-full-host"
        ? "Claude trusted-host session requires core-owned parameters without metadata"
        : this.#targetMode === "read-only"
          ? "Claude read-only session requires core-owned parameters without metadata"
          : "Claude writable session requires core-owned parameters without metadata");
    }
    // Host authority is independent of the workspace target. The read-only
    // target's empty tool list and the writable target's settings isolation
    // describe a sandbox, so neither is applied to a host session: it keeps
    // Claude Code's default tools and the desktop user's own setting sources.
    if (this.#accessMode === "trusted-full-host") {
      this.#transport.send({
        ...frame,
        params: {
          ...frame.params,
          _meta: { systemPrompt: { append: TRUSTED_HOST_SYSTEM_PROMPT_APPEND } },
        },
      });
      return;
    }
    if (this.#targetMode !== "read-only") {
      this.#transport.send({
        ...frame,
        params: {
          ...frame.params,
          _meta: { claudeCode: { options: { settingSources: [], mcpServers: {} } } },
        },
      });
      return;
    }
    this.#transport.send({
      ...frame,
      params: {
        ...frame.params,
        _meta: {
          systemPrompt: this.#projectRead
            ? "You are a read-only project specialist. Read project instructions and relevant skills under /workspace before the task. Use the host-owned codex-project-tools shell and web_search for investigation when available. Repository writes, delegation and credential access are not allowed."
            : READONLY_SYSTEM_PROMPT,
          claudeCode: { options: { tools: this.#projectRead ? ["Read", "Glob", "Grep"] : [], settingSources: [], mcpServers: {} } },
        },
      },
    });
  }

  onMessage(handler) {
    this.#transport.onMessage((frame) => {
      validateEnvelope(frame);
      if (frame.method === "_auth/status_update" && !Object.hasOwn(frame, "id")) {
        this.#authStatusUpdates += 1;
        return;
      }
      handler(frame);
    });
  }

  onClose(handler) {
    this.#transport.onClose(handler);
  }

  close(reason) {
    this.#transport.close(reason);
  }
}
