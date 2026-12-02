import metadata from "./schema/v1/meta.json" with { type: "json" };
import { validateSchemaDefinition } from "./schema-v1-validator.mjs";

export const ACP_PROTOCOL_VERSION = metadata.version;
export const AGENT_METHODS = Object.freeze({ ...metadata.agentMethods });
export const CLIENT_METHODS = Object.freeze({ ...metadata.clientMethods });

const STOP_REASONS = new Set(["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"]);
const SESSION_UPDATE_TYPES = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
  "available_commands_update",
  "current_mode_update",
  "config_option_update",
  "session_info_update",
  "usage_update",
]);
const AGENT_PARAM_SCHEMAS = new Map([
  [AGENT_METHODS.initialize, "InitializeRequest"],
  [AGENT_METHODS.authenticate, "AuthenticateRequest"],
  [AGENT_METHODS.session_new, "NewSessionRequest"],
  [AGENT_METHODS.session_load, "LoadSessionRequest"],
  [AGENT_METHODS.session_prompt, "PromptRequest"],
  [AGENT_METHODS.session_cancel, "CancelNotification"],
  [AGENT_METHODS.session_resume, "ResumeSessionRequest"],
  [AGENT_METHODS.session_close, "CloseSessionRequest"],
  [AGENT_METHODS.session_set_config_option, "SetSessionConfigOptionRequest"],
  [AGENT_METHODS.session_list, "ListSessionsRequest"],
]);

// `session/fork` is a Codex ACP extension: it is absent from the pinned v1
// schema, so its request bypasses pinned-definition validation (like steering)
// and its response is validated by validateForkSessionResult below.
export const SESSION_FORK_METHOD = "session/fork";

export class AcpProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AcpProtocolError";
    this.code = code;
  }
}

function validatePinnedDefinition(name, value, label) {
  try {
    return validateSchemaDefinition(name, value, label);
  } catch (error) {
    if (error?.code === "MALFORMED_MESSAGE") {
      const fault = new AcpProtocolError(error.code, error.message);
      const suffix = typeof error.validationPath === 'string' && error.validationPath.startsWith(label)
        ? error.validationPath.slice(label.length) : '';
      fault.validation = Object.freeze({ definition: name, path: '$' + suffix });
      throw fault;
    }
    throw error;
  }
}

export function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireRecord(value, label) {
  if (!isRecord(value)) {
    throw new AcpProtocolError("MALFORMED_MESSAGE", `${label} must be an object`);
  }
  return value;
}

function requireString(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw new AcpProtocolError("MALFORMED_MESSAGE", `${label} must be a non-empty string`);
  }
  return value;
}

function boundedString(value, label, maxLength) {
  const text = requireString(value, label);
  if (text.length > maxLength) {
    throw new AcpProtocolError("MALFORMED_MESSAGE", `${label} exceeds ${maxLength} characters`);
  }
  return text;
}

function optionalDisplayFields(source, label) {
  const result = {};
  if (source.description !== undefined && source.description !== null) {
    if (typeof source.description !== "string" || source.description.length > 2048) {
      throw new AcpProtocolError("MALFORMED_MESSAGE", `${label}.description must be a bounded string`);
    }
    result.description = source.description;
  }
  return result;
}

function selectInventory(rawOptions, label) {
  if (!Array.isArray(rawOptions) || rawOptions.length > 4096) {
    throw new AcpProtocolError("MALFORMED_MESSAGE", `${label}.options must be a bounded array`);
  }
  const options = [];
  const values = new Set();
  const groups = new Set();
  const grouped = rawOptions.some((entry) => isRecord(entry) && Object.hasOwn(entry, "group"));
  const append = (entry, indexLabel, groupFields = {}) => {
    const option = requireRecord(entry, indexLabel);
    const value = boundedString(option.value, `${indexLabel}.value`, 512);
    const name = boundedString(option.name, `${indexLabel}.name`, 512);
    if (values.has(value)) {
      throw new AcpProtocolError("MALFORMED_MESSAGE", `${label}.options has duplicate values`);
    }
    values.add(value);
    options.push(Object.freeze({ value, name, ...optionalDisplayFields(option, indexLabel), ...groupFields }));
    if (options.length > 4096) {
      throw new AcpProtocolError("MALFORMED_MESSAGE", `${label}.options exceeds 4096 values`);
    }
  };
  if (grouped) {
    if (rawOptions.length > 128) {
      throw new AcpProtocolError("MALFORMED_MESSAGE", `${label}.options exceeds 128 groups`);
    }
    rawOptions.forEach((entry, index) => {
      const groupLabel = `${label}.options[${index}]`;
      const group = requireRecord(entry, groupLabel);
      const groupId = boundedString(group.group, `${groupLabel}.group`, 256);
      const groupName = boundedString(group.name, `${groupLabel}.name`, 512);
      if (groups.has(groupId) || !Array.isArray(group.options)) {
        throw new AcpProtocolError("MALFORMED_MESSAGE", `${label}.options has an invalid or duplicate group`);
      }
      groups.add(groupId);
      group.options.forEach((item, itemIndex) => append(item, `${groupLabel}.options[${itemIndex}]`, { group: groupId, groupName }));
    });
  } else {
    rawOptions.forEach((entry, index) => append(entry, `${label}.options[${index}]`));
  }
  return Object.freeze(options);
}

export function rpcRequest(id, method, params) {
  return { jsonrpc: "2.0", id, method, params };
}

export function rpcNotification(method, params) {
  return { jsonrpc: "2.0", method, params };
}

export function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

export function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export function validateEnvelope(frame) {
  requireRecord(frame, "JSON-RPC frame");
  if (frame.jsonrpc !== "2.0") {
    throw new AcpProtocolError("MALFORMED_MESSAGE", "JSON-RPC frame must declare version 2.0");
  }
  const isMethod = typeof frame.method === "string";
  const hasResult = Object.hasOwn(frame, "result");
  const hasError = Object.hasOwn(frame, "error");
  if (
    Object.hasOwn(frame, "id")
    && frame.id !== null
    && typeof frame.id !== "string"
    && !Number.isSafeInteger(frame.id)
  ) {
    throw new AcpProtocolError("MALFORMED_MESSAGE", "JSON-RPC id must be a string, safe integer, or null");
  }
  const isResponse = Object.hasOwn(frame, "id") && (hasResult || hasError);
  if ((!isMethod && !isResponse) || (isMethod && (hasResult || hasError)) || (hasResult && hasError)) {
    throw new AcpProtocolError("MALFORMED_MESSAGE", "JSON-RPC frame has an invalid method/response shape");
  }
  if (hasError) {
    const error = requireRecord(frame.error, "JSON-RPC error");
    if (!Number.isSafeInteger(error.code) || typeof error.message !== "string") {
      throw new AcpProtocolError("MALFORMED_MESSAGE", "JSON-RPC error must contain an integer code and string message");
    }
  }
  return frame;
}

export function validateInitializeResult(value) {
  const result = validatePinnedDefinition("InitializeResponse", value, "initialize result");
  if (result.protocolVersion !== ACP_PROTOCOL_VERSION) {
    throw new AcpProtocolError(
      "UNSUPPORTED_PROTOCOL_VERSION",
      `agent selected protocol version ${String(result.protocolVersion)}; expected ${ACP_PROTOCOL_VERSION}`,
    );
  }
  if (result.agentCapabilities !== undefined && !isRecord(result.agentCapabilities)) {
    throw new AcpProtocolError("MALFORMED_MESSAGE", "agentCapabilities must be an object when present");
  }
  authMethodInventory(result.authMethods);
  return result;
}

export function authMethodInventory(value) {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > 128) {
    throw new AcpProtocolError("MALFORMED_MESSAGE", "authMethods must be an array of at most 128 entries");
  }
  const ids = new Set();
  return Object.freeze(value.map((entry, index) => {
    const label = `authMethods[${index}]`;
    validatePinnedDefinition("AuthMethod", entry, label);
    const id = boundedString(entry.id, `${label}.id`, 256);
    const name = boundedString(entry.name, `${label}.name`, 512);
    if (entry.type !== undefined && entry.type !== "agent") {
      throw new AcpProtocolError("MALFORMED_MESSAGE", `${label}.type is unsupported`);
    }
    if (ids.has(id)) {
      throw new AcpProtocolError("MALFORMED_MESSAGE", "authMethods must have unique IDs");
    }
    ids.add(id);
    if (entry.description !== undefined && entry.description !== null
      && (typeof entry.description !== "string" || entry.description.length > 2048)) {
      throw new AcpProtocolError("MALFORMED_MESSAGE", `${label}.description must be a bounded string`);
    }
    return Object.freeze({ id, name, ...(typeof entry.description === "string"
      ? { description: entry.description } : {}) });
  }));
}

export function validateAuthenticateResult(value) {
  return validatePinnedDefinition("AuthenticateResponse", value, "authenticate result");
}

export function validateNewSessionResult(value) {
  const result = validatePinnedDefinition("NewSessionResponse", value, "session/new result");
  requireString(result.sessionId, "sessionId");
  sessionConfigSelections(result.configOptions);
  return result;
}

export function sessionConfigSelections(value, { observedModel = false } = {}) {
  if (value === undefined || value === null) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > 128) {
    throw new AcpProtocolError("MALFORMED_MESSAGE", "session configOptions must be an array of at most 128 entries");
  }
  const ids = new Set();
  const selections = value.map((entry, index) => {
    const label = `session configOptions[${index}]`;
    const option = requireRecord(entry, label);
    const id = boundedString(option.id, `${label}.id`, 256);
    const name = boundedString(option.name, `${label}.name`, 512);
    if (ids.has(id)) {
      throw new AcpProtocolError("MALFORMED_MESSAGE", "session config option IDs must be unique and bounded");
    }
    ids.add(id);
    const display = { name, ...optionalDisplayFields(option, label) };
    if (option.category !== undefined && option.category !== null) {
      display.category = boundedString(option.category, `${label}.category`, 128);
    }
    if (option.type === "select") {
      const currentValue = boundedString(option.currentValue, `${label}.currentValue`, 512);
      const options = selectInventory(option.options, label);
      // Provider-managed fallback can report an effective model outside the
      // picker. It is an observation, never authority to select that value.
      if (!options.some((choice) => choice.value === currentValue) && !(observedModel && id === 'model')) {
        throw new AcpProtocolError("MALFORMED_MESSAGE", `${label}.currentValue is not in the advertised inventory`);
      }
      return Object.freeze({ id, type: "select", currentValue, ...display, options });
    }
    if (option.type === "boolean" && typeof option.currentValue === "boolean") {
      return Object.freeze({ id, type: "boolean", currentValue: option.currentValue, ...display });
    }
    throw new AcpProtocolError("MALFORMED_MESSAGE", `unsupported session config option type: ${String(option.type)}`);
  });
  return Object.freeze(selections.sort((left, right) => left.id.localeCompare(right.id)));
}

export function validatePromptResult(value) {
  const result = validatePinnedDefinition("PromptResponse", value, "session/prompt result");
  if (!STOP_REASONS.has(result.stopReason)) {
    throw new AcpProtocolError("MALFORMED_MESSAGE", `unsupported prompt stopReason: ${String(result.stopReason)}`);
  }
  return result;
}

export function validateResumeSessionResult(value) {
  const result = validatePinnedDefinition("ResumeSessionResponse", value, "session/resume result");
  sessionConfigSelections(result.configOptions);
  return result;
}

export function validateLoadSessionResult(value) {
  const result = validatePinnedDefinition("LoadSessionResponse", value, "session/load result");
  sessionConfigSelections(result.configOptions);
  return result;
}

const MAX_LISTED_SESSIONS = 128;

export function validateListSessionsResult(value) {
  const result = validatePinnedDefinition("ListSessionsResponse", value, "session/list result");
  if (!Array.isArray(result.sessions) || result.sessions.length > MAX_LISTED_SESSIONS) {
    throw new AcpProtocolError("MALFORMED_MESSAGE", "session/list sessions must be a bounded array");
  }
  const seen = new Set();
  const sessions = result.sessions.map((entry, index) => {
    const label = `session/list sessions[${index}]`;
    const info = requireRecord(entry, label);
    const sessionId = boundedString(info.sessionId, `${label}.sessionId`, 512);
    if (seen.has(sessionId)) {
      throw new AcpProtocolError("MALFORMED_MESSAGE", "session/list returned duplicate sessionIds");
    }
    seen.add(sessionId);
    const cwd = boundedString(info.cwd, `${label}.cwd`, 4096);
    if (!cwd.startsWith("/")) {
      throw new AcpProtocolError("MALFORMED_MESSAGE", `${label}.cwd must be an absolute path`);
    }
    const normalized = { sessionId, cwd };
    if (info.title !== undefined && info.title !== null) {
      normalized.title = boundedString(info.title, `${label}.title`, 512);
    } else if (info.title === null) normalized.title = null;
    if (info.updatedAt !== undefined && info.updatedAt !== null) {
      normalized.updatedAt = boundedString(info.updatedAt, `${label}.updatedAt`, 64);
    } else if (info.updatedAt === null) normalized.updatedAt = null;
    if (info.additionalDirectories !== undefined) {
      if (!Array.isArray(info.additionalDirectories) || info.additionalDirectories.length > 32) {
        throw new AcpProtocolError("MALFORMED_MESSAGE", `${label}.additionalDirectories must be a bounded array`);
      }
      normalized.additionalDirectories = Object.freeze(info.additionalDirectories.map((dir, dirIndex) => {
        const absolute = boundedString(dir, `${label}.additionalDirectories[${dirIndex}]`, 4096);
        if (!absolute.startsWith("/")) {
          throw new AcpProtocolError("MALFORMED_MESSAGE", `${label}.additionalDirectories[${dirIndex}] must be an absolute path`);
        }
        return absolute;
      }));
    }
    return Object.freeze(normalized);
  });
  let nextCursor = null;
  if (result.nextCursor !== undefined && result.nextCursor !== null) {
    nextCursor = boundedString(result.nextCursor, "session/list nextCursor", 2048);
  }
  return Object.freeze({ sessions: Object.freeze(sessions), nextCursor });
}

export function validateForkSessionResult(value) {
  const result = requireRecord(value, "session/fork result");
  const sessionId = boundedString(result.sessionId, "session/fork result.sessionId", 512);
  const normalized = { sessionId };
  if (result.configOptions !== undefined && result.configOptions !== null) {
    normalized.configOptions = result.configOptions;
    sessionConfigSelections(result.configOptions);
  }
  return Object.freeze(normalized);
}

export function validateCloseSessionResult(value) {
  return validatePinnedDefinition("CloseSessionResponse", value, "session/close result");
}

export function validateSetSessionConfigOptionResult(value) {
  const result = validatePinnedDefinition("SetSessionConfigOptionResponse", value, "session/set_config_option result");
  sessionConfigSelections(result.configOptions);
  return result;
}

export function validateSessionUpdate(value) {
  const params = validatePinnedDefinition("SessionNotification", value, "session/update params");
  if (!SESSION_UPDATE_TYPES.has(params.update.sessionUpdate)) {
    throw new AcpProtocolError(
      "MALFORMED_MESSAGE",
      `unsupported session/update discriminator: ${String(params.update.sessionUpdate)}`,
    );
  }
  return params;
}

export function validatePermissionRequest(value) {
  return validatePinnedDefinition("RequestPermissionRequest", value, "session/request_permission params");
}

export function validateAgentMethodParams(method, value) {
  const definition = AGENT_PARAM_SCHEMAS.get(method);
  if (!definition) throw new AcpProtocolError("UNSUPPORTED_METHOD", `no pinned request schema for ${String(method)}`);
  return validatePinnedDefinition(definition, value, `${method} params`);
}

export function advertisedSessionCapabilities(initializeResult) {
  const session = initializeResult.agentCapabilities?.sessionCapabilities;
  const advertised = new Set(["session.new", "session.prompt", "session.cancel", "session.update"]);
  if (isRecord(session?.resume)) advertised.add("session.resume");
  if (isRecord(session?.close)) advertised.add("session.close");
  if (isRecord(session?.list)) advertised.add("session.list");
  if (isRecord(session?.fork)) advertised.add("session.fork");
  if (initializeResult.agentCapabilities?.loadSession === true) advertised.add("session.load");
  return advertised;
}
