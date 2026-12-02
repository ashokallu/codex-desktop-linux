import path from "node:path";
import { assertMimoSelection } from "./host-mimo-contract.mjs";

// A trusted-host session also starts in an admitted current-branch checkout.
// The confined current-branch echo is left as it was; that route is separate.
export function assertMimoNativeSelection(job, wireValue, targetMode, { trustedHost = false } = {}) {
  if (targetMode === "read-only") return assertMimoSelection(job, wireValue);
  const writers = trustedHost === true ? ["isolated-worktree", "current-branch"] : ["isolated-worktree"];
  if (!writers.includes(targetMode) || typeof wireValue !== 'string' || !/^xiaomi\/[A-Za-z0-9._:-]+(?:\/[A-Za-z0-9._:-]+)?$/.test(wireValue) ||
      job.configSelections?.filter(row => row.id === "model" && row.currentValue === wireValue).length !== 1 ||
      job.configSelections?.filter(row => row.id === "mode" && row.currentValue === "build").length !== 1)
    throw Error("MIMO_NATIVE_SELECTION_ECHO_CHANGED");
}

const names = { write: "Write", edit: "Edit", bash: "Bash" };
const kinds = { read: "read", write: "edit", edit: "edit", bash: "execute" };
function nativeInput(title, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const fields = title === "bash" ? ["command", "description", "timeout", "run_in_background", "workdir", "interactive", "max_output_tokens"] :
    title === "write" ? ["file_path", "content"] : title === "edit"
      ? ["file_path", "old_string", "new_string", "replace_all"] : ["file_path", "offset", "limit"];
  if (Object.keys(input).some(key => !fields.includes(key))) return null;
  if (title === "bash") {
    if (typeof input.command !== "string" || !input.command || input.run_in_background != null && input.run_in_background !== false ||
        input.workdir != null && input.workdir !== "/workspace" || input.interactive != null && input.interactive !== false ||
        input.max_output_tokens != null && (!Number.isInteger(input.max_output_tokens) || input.max_output_tokens < 1 || input.max_output_tokens > 4096) ||
        input.timeout != null && (!Number.isInteger(input.timeout) || input.timeout < 1 || input.timeout > 120000)) return null;
    const { workdir: _cwd, interactive: _interactive, max_output_tokens: _output, ...raw } = input;
    return raw;
  }
  if (typeof input.file_path !== "string" || !input.file_path || /[\x00-\x1f\x7f]/.test(input.file_path)) return null;
  return { ...input, file_path: path.posix.resolve("/workspace", input.file_path) };
}

// MiMo publishes empty pending starts, then the real input in an in-progress
// update. Preserve those wire states; permission is bound to the observed input.
export function normalizeMimoNativeUpdate(update, updates = [], jobId) {
  if (!["tool_call", "tool_call_update"].includes(update?.sessionUpdate)) return update;
  const start = update.sessionUpdate === "tool_call" ? update : updates.find(row =>
    row.jobId === jobId && row.update.sessionUpdate === "tool_call" && row.update.toolCallId === update.toolCallId)?.update;
  if (!start || !Object.hasOwn(kinds, start.title) || update.kind !== kinds[start.title])
    throw Error("MIMO_NATIVE_TOOL_INVALID");
  if (update.status === "pending" && Object.keys(update.rawInput ?? {}).length === 0) return update;
  const rawInput = nativeInput(start.title, update.rawInput);
  if (!rawInput) throw Error("MIMO_NATIVE_TOOL_INVALID");
  const rawOutput = update.rawOutput;
  const exit = start.title === "bash" && update.status === "completed" ? rawOutput?.metadata?.exit : null;
  let locations = update.locations;
  if (start.title !== "bash" && locations != null) {
    if (!Array.isArray(locations) || locations.length > 1 || locations.some(location =>
      Object.keys(location ?? {}).join(",") !== "path" || typeof location.path !== "string" ||
      path.posix.resolve("/workspace", location.path) !== rawInput.file_path)) throw Error("MIMO_NATIVE_TOOL_INVALID");
    locations = locations.map(location => ({ ...location, path: rawInput.file_path }));
  }
  return { ...update, rawInput, ...(locations == null ? {} : { locations }),
    ...(Number.isSafeInteger(exit) ? { rawOutput: { ...rawOutput, exit_code: exit } } : {}) };
}

export function mimoNativePermission(permission, job, updates) {
  if (!permission || typeof permission !== "object" || !job || typeof job.sessionId !== "string") return null;
  const tool = permission?.toolCall;
  if (permission?._meta != null || permission?.sessionId !== job?.sessionId ||
      Object.keys(permission).sort().join(",") !== "options,sessionId,toolCall" ||
      !tool || tool.status !== "pending" || tool._meta != null ||
      Object.keys(tool).some(key => !["toolCallId", "status", "title", "rawInput", "kind", "locations"].includes(key))) return null;
  const rows = updates.filter(row => row.jobId === job.jobId && row.update.toolCallId === tool.toolCallId);
  const starts = rows.filter(row => row.update.sessionUpdate === "tool_call");
  const start = starts.length === 1 ? starts[0].update : null;
  if (!start || !Object.hasOwn(names, start.title)) return null;
  const latest = rows.filter(row => row.update.status === "in_progress").at(-1)?.update;
  const rawInput = nativeInput(start.title, latest?.rawInput);
  if (!rawInput || rows.some(row => ["completed", "failed"].includes(row.update.status))) return null;
  const external = tool.title === "external_directory" && tool.kind === "other" && start.title !== "bash" &&
    rawInput.file_path !== "/workspace" && !rawInput.file_path.startsWith("/workspace/");
  if (!external && (tool.kind !== kinds[start.title] || !(start.title === "bash" ? tool.title === "bash" : tool.title === "edit"))) return null;
  const metadata = tool.rawInput;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
      Object.keys(metadata).some(key => !(external ? ["filepath", "parentDir"] : start.title !== "bash" ? ["filepath", "diff"] : []).includes(key)) ||
      external && (Object.keys(metadata).sort().join(",") !== "filepath,parentDir" || typeof metadata.parentDir !== "string" ||
        path.posix.resolve("/workspace", metadata.parentDir) !== path.posix.dirname(rawInput.file_path)) ||
      metadata.filepath != null && (typeof metadata.filepath !== "string" || path.posix.resolve("/workspace", metadata.filepath) !== rawInput.file_path) ||
      metadata.diff != null && typeof metadata.diff !== "string" ||
      tool.locations != null && (!Array.isArray(tool.locations) || tool.locations.length > 1 || tool.locations.some(location =>
        Object.keys(location ?? {}).join(",") !== "path" || typeof location.path !== "string" ||
        path.posix.resolve("/workspace", location.path) !== rawInput.file_path))) return null;
  return { ...permission, toolCall: { toolCallId: tool.toolCallId, name: names[start.title],
    kind: kinds[start.title], status: "pending", rawInput,
    ...(start.title === "bash" ? {} : { locations: [{ path: rawInput.file_path }] }) } };
}

// MiMo can ask before publishing a Bash tool's full input. Deliver that one
// request only after the same active job has observed the matching input.
export function deferMimoNativePermissions(transport, { readJob, schedule = setTimeout, cancel = clearTimeout, now = Date.now }) {
  const starts = new Map(), pending = new Map(), retired = new Set();
  const onMessage = transport.onMessage.bind(transport), send = transport.send.bind(transport);
  const close = transport.close.bind(transport), onClose = transport.onClose.bind(transport);
  let closed = false, handler;
  const current = () => {
    try { const job = readJob(); return job?.phase === "TURN_ACTIVE" && job.stopIntent === "NONE" ? job : null; }
    catch { return null; }
  };
  const key = (sessionId, callId) => JSON.stringify([sessionId, callId]);
  const forget = entry => { cancel(entry.timer); pending.delete(entry.key); retired.add(entry.key); };
  const reject = entry => {
    forget(entry);
    if (!closed) send({ jsonrpc: "2.0", id: entry.frame.id,
      result: { outcome: { outcome: "selected", optionId: entry.rejectId } } });
  };
  const shutdown = () => {
    closed = true;
    for (const entry of pending.values()) cancel(entry.timer);
    pending.clear(); starts.clear(); retired.clear();
  };
  transport.close = (...args) => { shutdown(); return close(...args); };
  transport.onClose = callback => onClose(detail => { shutdown(); return callback(detail); });
  transport.onMessage = callback => {
    handler = callback;
    return onMessage(frame => {
      if (closed) return;
      const job = current();
      for (const entry of pending.values()) if (!job || entry.jobId !== job.jobId || entry.sessionId !== job.sessionId) reject(entry);
      for (const [id, start] of starts) if (!job || start.jobId !== job.jobId) { starts.delete(id); retired.delete(id); }
      const params = frame?.params, tool = params?.toolCall;
      const id = key(params?.sessionId, tool?.toolCallId);
      const options = params?.options;
      const early = frame?.method === "session/request_permission" && ["string", "number"].includes(typeof frame.id) &&
        job && params?.sessionId === job.sessionId && Object.keys(params).sort().join(",") === "options,sessionId,toolCall" &&
        tool?.title === "bash" && tool.kind === "execute" && tool.status === "pending" &&
        typeof tool.toolCallId === "string" && tool.toolCallId.length > 0 && tool.toolCallId.length <= 256 &&
        Object.keys(tool).every(k => ["toolCallId", "status", "title", "rawInput", "kind", "locations"].includes(k)) &&
        tool.rawInput && Object.keys(tool.rawInput).length === 0 && !Array.isArray(tool.rawInput) &&
        (tool.locations == null || Array.isArray(tool.locations) && tool.locations.length === 0) &&
        Array.isArray(options) && options.length === 3 && options.every(o => o &&
          Object.keys(o).every(k => ["optionId", "kind", "name"].includes(k)) &&
          typeof o.optionId === "string" && o.optionId.length > 0 && o.optionId.length <= 256) &&
        new Set(options.map(o => o.optionId)).size === 3 &&
        options.map(o => o.kind).sort().join(",") === "allow_always,allow_once,reject_once";
      const start = starts.get(id);
      if (early && start?.jobId === job.jobId && (!start.ready || retired.has(id))) {
        const entry = { key: id, frame: structuredClone(frame), jobId: job.jobId, sessionId: job.sessionId,
          deadlineMs: now() + 1000, rejectId: options.find(o => o.kind === "reject_once").optionId };
        const repeatedId = [...pending.values()].find(e => e.frame.id === frame.id);
        if (pending.has(id) || repeatedId || retired.has(id) || pending.size >= 8 || retired.size >= 64) {
          const previous = pending.get(id) ?? repeatedId;
          if (previous) reject(previous);
          if (!previous || previous.frame.id !== frame.id) reject(entry);
          retired.add(id);
          return;
        }
        pending.set(id, entry);
        entry.timer = schedule(() => reject(entry), 1000);
        return;
      }
      const result = handler(frame);
      const update = frame?.method === "session/update" && params?.sessionId === job?.sessionId ? params.update : null;
      if (!update || !job) return result;
      const updateKey = key(params.sessionId, update.toolCallId);
      if (update.sessionUpdate === "tool_call" && update.title === "bash" && update.kind === "execute" &&
          update.status === "pending" && update.rawInput && Object.keys(update.rawInput).length === 0 && starts.size < 64) {
        if (starts.has(updateKey)) { if (pending.has(updateKey)) reject(pending.get(updateKey)); retired.add(updateKey); }
        else starts.set(updateKey, { jobId: job.jobId, ready: false });
      } else if (update.sessionUpdate === "tool_call_update" && update.kind === "execute") {
        const observed = starts.get(updateKey), waiting = pending.get(updateKey);
        if (observed?.jobId === job.jobId && update.status === "in_progress" && nativeInput("bash", update.rawInput)) {
          observed.ready = true;
          if (waiting) {
            const currentJob = current();
            if (currentJob?.jobId !== waiting.jobId || currentJob.sessionId !== waiting.sessionId ||
                now() >= waiting.deadlineMs || retired.has(updateKey)) reject(waiting);
            else { forget(waiting); handler(waiting.frame); }
          }
        } else if (waiting && ["completed", "failed"].includes(update.status)) reject(waiting);
      }
      return result;
    });
  };
}

// An external-directory question can precede MiMo's full tool input. Deny it
// without inventing that input, and retain evidence only for the actual reply.
export function bindMimoOutsideDenials(transport, observe) {
  const incoming = new Map(), seen = new Set(), selectedCalls = new Set();
  const onMessage = transport.onMessage.bind(transport), send = transport.send.bind(transport);
  transport.onMessage = handler => onMessage(frame => {
    if (frame?.method === "session/request_permission" && ["string", "number"].includes(typeof frame.id)) {
      const key = JSON.stringify(frame.id);
      if (!seen.has(key) && seen.size < 4096) {
        seen.add(key);
        incoming.set(key, { permission: structuredClone(frame.params), selected: null });
      } else incoming.delete(key);
    }
    return handler(frame);
  });
  transport.send = frame => {
    const key = JSON.stringify(frame?.id), entry = incoming.get(key);
    const result = send(frame);
    if (entry) {
      incoming.delete(key);
      const outcome = frame?.result?.outcome;
      if (entry.selected && frame.method == null && frame.error == null &&
          Object.keys(frame.result ?? {}).join(",") === "outcome" &&
          Object.keys(outcome ?? {}).sort().join(",") === "optionId,outcome" &&
          outcome.outcome === "selected" && outcome.optionId === entry.selected.selectedOptionId)
        observe(entry.selected);
    }
    return result;
  };
  return (permission, job, updates) => {
    if (job?.phase !== "TURN_ACTIVE" || job.stopIntent !== "NONE" ||
        permission?.sessionId !== job.sessionId ||
        Object.keys(permission ?? {}).sort().join(",") !== "options,sessionId,toolCall") return null;
    const tool = permission.toolCall, raw = tool?.rawInput;
    if (!tool || tool.title !== "external_directory" || tool.kind !== "other" || tool.status !== "pending" ||
        typeof tool.toolCallId !== "string" || !tool.toolCallId.length || tool.toolCallId.length > 256 ||
        Object.keys(tool).some(key => !["toolCallId", "status", "title", "rawInput", "kind", "locations"].includes(key)) ||
        !raw || Object.keys(raw).sort().join(",") !== "filepath,parentDir" ||
        typeof raw.filepath !== "string" || raw.filepath.length > 4096 || /[\x00-\x1f\x7f]/.test(raw.filepath) ||
        !path.posix.isAbsolute(raw.filepath) || path.posix.normalize(raw.filepath) !== raw.filepath ||
        raw.filepath === "/workspace" || raw.filepath.startsWith("/workspace/") ||
        raw.parentDir !== path.posix.dirname(raw.filepath) || tool.locations != null &&
        (!Array.isArray(tool.locations) || tool.locations.length > 1 || tool.locations.some(row =>
          Object.keys(row ?? {}).join(",") !== "path" || row.path !== raw.filepath))) return null;
    const options = permission.options;
    if (!Array.isArray(options) || options.length !== 3 || options.some(option =>
      !option || Object.keys(option).some(key => !["optionId", "kind", "name"].includes(key)) ||
      typeof option.optionId !== "string" || !option.optionId.length || option.optionId.length > 256) ||
      new Set(options.map(row => row.optionId)).size !== options.length ||
      options.map(row => row.kind).sort().join(",") !== "allow_always,allow_once,reject_once") return null;
    const rows = updates.filter(row => row.jobId === job.jobId && row.update.toolCallId === tool.toolCallId);
    const starts = rows.filter(row => row.update.sessionUpdate === "tool_call");
    if (starts.length !== 1 || !["write", "edit"].includes(starts[0].update.title) ||
        starts[0].update.kind !== "edit" || starts[0].update.status !== "pending" ||
        Object.keys(starts[0].update.rawInput ?? {}).length !== 0 ||
        rows.some(row => ["completed", "failed"].includes(row.update.status))) return null;
    const latest = rows.filter(row => row.update.status === "in_progress").at(-1)?.update;
    if (latest && nativeInput(starts[0].update.title, latest.rawInput)?.file_path !== raw.filepath) return null;
    const entries = [...incoming.values()].filter(entry => JSON.stringify(entry.permission) === JSON.stringify(permission));
    const callKey = JSON.stringify([job.jobId, job.sessionId, tool.toolCallId]);
    if (entries.length !== 1 || entries[0].selected || selectedCalls.has(callKey) || selectedCalls.size >= 4096) return null;
    selectedCalls.add(callKey);
    const selectedOptionId = options.find(row => row.kind === "reject_once").optionId;
    entries[0].selected = { event: "permission-request", decision: "denied", jobId: job.jobId,
      sessionId: job.sessionId, callId: tool.toolCallId, selectedOptionId,
      canonicalTarget: raw.filepath, pathScope: "outside", hostApprovedOutOfScope: false };
    return selectedOptionId;
  };
}
