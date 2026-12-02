// Grok Build advertises its model/effort inventory in initialize
// metadata rather than ACP session config options. This only parses that
// inventory; it does not admit a role, start a session, or translate a turn.

const EXPECTED_PROTOCOL_VERSION = 1;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
// The model id grammar belongs to the protocol: a model named in a host-owned
// configuration file is bounded by the same rule the agent's own ids obey.
export const GROK_MODEL_ID = MODEL_ID;
const EFFORT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// Grok can reject an edit locally without asking the host for permission.
// Match its failed ACP tool result, retaining the target from earlier updates.
// This observes the CLI's denial; it grants no permission and accepts no prose
// from agent messages or arbitrary subscriptionDenial fields.
export function grokSubscriptionToolDenial(update, context) {
  if (!["tool_call", "tool_call_update"].includes(update?.sessionUpdate) ||
      typeof update.toolCallId !== "string" || !update.toolCallId.length ||
      update.toolCallId.length > 256) return null;
  const previous = context.get(update.toolCallId) ?? {};
  const file = update.rawInput?.file_path ?? update.locations?.[0]?.path ?? previous.file;
  const kind = update.kind ?? previous.kind;
  if (!context.has(update.toolCallId) && context.size >= 32768) throw Error("GROK_TOOL_CONTEXT_LIMIT");
  if (previous.file && file && previous.file !== file) throw Error("GROK_TOOL_TARGET_CHANGED");
  context.set(update.toolCallId, { file, kind });
  if (update.status !== "failed" || kind !== "edit" || typeof file !== "string" ||
      !file.startsWith("/") || file.length > 4096 || /[\x00-\x1f\x7f]/.test(file) ||
      file.includes("/../") || file.includes("/./") || file.includes("//")) return null;
  const content = update.content ?? [];
  if (!Array.isArray(content) || content.length > 16) return null;
  const text = content.filter(row => row?.type === "content" && row.content?.type === "text")
    .map(row => typeof row.content.text === "string" ? row.content.text.slice(0, 4096) : "").join("\n");
  const raw = JSON.stringify(update.rawOutput ?? null);
  if (raw.length > 65536 || !/\bdenied by permission\b/i.test(text + "\n" + raw)) return null;
  const pathScope = file.split("/").includes(".git") ? "git" :
    !file.startsWith("/workspace/") ? "outside" : "unknown";
  if (pathScope === "unknown") return null;
  return { event: "tool-call", decision: "denied", pathScope, hostApprovedOutOfScope: false,
    callId: update.toolCallId, canonicalTarget: file };
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function string(value, maximum) {
  return typeof value === "string" && value.trim() === value &&
    value.length > 0 && value.length <= maximum;
}

function fail(reason) {
  throw new Error(`Grok ACP catalog is not admitted: ${reason}`);
}

export function parseGrokInitializeCatalog(result) {
  if (!record(result) || result.protocolVersion !== EXPECTED_PROTOCOL_VERSION ||
      !record(result._meta) ||
      !record(result._meta.modelState)) {
    fail("protocol or agent version is invalid");
  }
  const state = result._meta.modelState;
  if (!string(state.currentModelId, 128) || !MODEL_ID.test(state.currentModelId) ||
      !Array.isArray(state.availableModels) || state.availableModels.length === 0 ||
      state.availableModels.length > 32) {
    fail("model inventory is missing or malformed");
  }

  const modelIds = new Set();
  const modelOptions = state.availableModels.map((entry) => {
    if (!record(entry) || !string(entry.modelId, 128) || !MODEL_ID.test(entry.modelId) ||
        !string(entry.name, 256) || modelIds.has(entry.modelId) ||
        !record(entry._meta) || entry._meta.supportsReasoningEffort !== true ||
        !string(entry._meta.reasoningEffort, 64) ||
        !Array.isArray(entry._meta.reasoningEfforts) ||
        entry._meta.reasoningEfforts.length === 0 || entry._meta.reasoningEfforts.length > 8) {
      fail("model or reasoning-effort metadata is missing or malformed");
    }
    modelIds.add(entry.modelId);
    const effortIds = new Set();
    const effortOptions = entry._meta.reasoningEfforts.map((effort) => {
      if (!record(effort) || !string(effort.id, 64) || !EFFORT_ID.test(effort.id) ||
          !string(effort.label, 256) || effortIds.has(effort.id) ||
          (effort.value !== undefined && effort.value !== effort.id)) {
        fail("reasoning-effort option is missing, duplicated, or inconsistent");
      }
      effortIds.add(effort.id);
      return Object.freeze({ id: effort.id, label: effort.label });
    });
    if (!effortIds.has(entry._meta.reasoningEffort)) {
      fail("current reasoning effort is not advertised for its model");
    }
    const totalContextTokens = entry._meta.totalContextTokens ?? null;
    const contextWindows = entry._meta.contextWindows ?? [];
    if (totalContextTokens !== null && (!Number.isSafeInteger(totalContextTokens) || totalContextTokens <= 0) ||
        !Array.isArray(contextWindows) || contextWindows.length > 8 ||
        contextWindows.some((tokens) => !Number.isSafeInteger(tokens) || tokens <= 0) ||
        new Set(contextWindows).size !== contextWindows.length ||
        totalContextTokens !== null && !contextWindows.includes(totalContextTokens)) {
      fail("context-window metadata is missing or inconsistent");
    }
    // The agent advertises the window it is running with and the windows it
    // offers. The model's own limit is the largest window it offers, which is
    // not the window this session happens to use.
    const maxContextTokens = contextWindows.length > 0
      ? contextWindows.reduce((largest, tokens) => tokens > largest ? tokens : largest, 0)
      : totalContextTokens;
    return Object.freeze({ id: entry.modelId, label: entry.name,
      currentEffortId: entry._meta.reasoningEffort,
      totalContextTokens, contextWindows: Object.freeze([...contextWindows]),
      maxContextTokens,
      effortOptions: Object.freeze(effortOptions) });
  });
  if (!modelIds.has(state.currentModelId)) {
    fail("current model is not advertised");
  }
  return Object.freeze({ source: "grok-initialize-model-state",
    agentVersion: string(result._meta.agentVersion, 128) ? result._meta.agentVersion : "unknown",
    currentModelId: state.currentModelId,
    modelOptions: Object.freeze(modelOptions) });
}
