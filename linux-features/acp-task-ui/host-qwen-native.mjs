// Historical module references retained for compatibility. Runtime identity
// is derived from the installed CLI tree, not these older version hashes.
import { validAcpMemoryToolArgs } from './host-memory-access.mjs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
export const QWEN_NATIVE_MODULES = Object.freeze([
  { relative: 'lib/cli.js', original: '6996d14ea13c8b21d8b4de5ee478dbe16b9fb32598e6ca796cbf2ccba3c73e90' },
  { relative: 'lib/chunks/acpAgent-U6TCKYWP.js', original: '5a22dd6985c9666f85817ffd0565366b8af2b2771178ab883423a1b774688166' },
  { relative: 'lib/chunks/chunk-SSE3X6UL.js', original: '83f9919b775c5a1e95ebe758b9ff833641bd4ec8e61426b46ae5f7feff3b1004' }
].map(Object.freeze));
export const QWEN_NATIVE_TOOLS = Object.freeze(['read_file', 'write_file', 'edit', 'run_shell_command', 'glob', 'grep_search']);
export const QWEN_DISABLED_TOOLS = Object.freeze(['advisor', 'agent', 'artifact', 'ask_user_question', 'create_sub_session', 'cron_create', 'cron_delete', 'cron_list', 'display_image', 'enter_plan_mode', 'enter_worktree', 'exec', 'exit_plan_mode', 'exit_worktree', 'get_goal', 'image_gen', 'list_agents', 'list_directory', 'loop_wakeup', 'lsp', 'manage_memory', 'monitor', 'notebook_edit', 'omni_caption_audio', 'omni_caption_image', 'omni_clip_audio', 'omni_clip_image', 'omni_clip_video', 'omni_convert_image', 'omni_downsample_audio', 'omni_downsample_image', 'omni_downscale_video', 'omni_extract_audio', 'omni_extract_keyframes', 'omni_ocr_image', 'omni_recall_media_memory', 'omni_transcribe_audio', 'omni_understand_video_segments', 'propose_goal', 'read_mcp_resource', 'record_artifact', 'record_source', 'report_findings', 'request_shutdown', 'save_memory', 'search_memory', 'send_message', 'skill', 'structured_output', 'task_create', 'task_list', 'task_stop', 'task_update', 'team_create', 'team_delete', 'team_plan_approval', 'todo_write', 'tool_call', 'tool_search', 'update_goal', 'web_fetch', 'web_search', 'workflow', 'zoom_image']);

// Observed with 0.26.3's real CLI and deterministic parent-broker SSE.
// Titles are presentation strings; the native toolName/provenance bind identity.
const names = Object.freeze({ read_file: 'Read', write_file: 'Write', edit: 'Edit',
  run_shell_command: 'Bash', glob: 'Glob', grep_search: 'Grep' });
const kinds = Object.freeze({ Read: 'read', Write: 'edit', Edit: 'edit', Bash: 'execute', Glob: 'search', Grep: 'search' });
function input(raw, nativeName) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('QWEN_NATIVE_INPUT_INVALID');
  // Qwen exposes this optional flag on Write/Edit. Explicit false requests
  // no new session artifact; consume only that disabled, audited option.
  if (Object.hasOwn(raw, 'record_as_artifact') &&
      (!['write_file', 'edit'].includes(nativeName) || raw.record_as_artifact !== false))
    throw Error('QWEN_NATIVE_INPUT_INVALID');
  if (nativeName === 'run_shell_command') {
    if (Object.hasOwn(raw, 'run_in_background') ||
        Object.hasOwn(raw, 'is_background') && raw.is_background !== false ||
        Object.hasOwn(raw, 'directory') && raw.directory !== '/workspace')
      throw Error('QWEN_NATIVE_INPUT_INVALID');
    // The pinned native cwd defaults to /workspace. Preserve its explicit
    // foreground choice in the host's canonical field; never change command.
    const { is_background, directory, ...command } = raw;
    raw = { ...command, ...(is_background === false ? { run_in_background: false } : {}) };
  }
  return Object.fromEntries(Object.keys(raw).filter(key => key !== 'record_as_artifact').sort().map(key => [key,
    key === 'file_path' && typeof raw[key] === 'string' ? path.posix.resolve('/workspace', raw[key]) : raw[key]]));
}
export function normalizeQwenNativeUpdate(update) {
  if (!['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) return update;
  const nativeName = update._meta?.toolName, name = names[nativeName];
  // Lifecycle-only notifications carry no replacement input/result.
  if (!nativeName && update.sessionUpdate === 'tool_call_update' && update._meta?.toolLifecycle) return update;
  if (!name || update._meta?.provenance !== 'builtin') throw Error('NATIVE_QWEN_TOOL_UNSUPPORTED');
  return { ...update, name, title: name, kind: kinds[name],
    ...(update.rawInput ? { rawInput: input(update.rawInput, nativeName) } : {}) };
}
export function qwenNativePermission(permission, job, updates = []) {
  const call = permission?.toolCall, name = names[call?._meta?.toolName];
  if (permission?.sessionId !== job?.sessionId || typeof job?.jobId !== 'string' || !job.jobId ||
      !['Write', 'Edit', 'Bash'].includes(name) || call?.status !== 'pending' ||
      permission._meta != null || Object.keys(call._meta).join(',') !== 'toolName' ||
      typeof call.toolCallId !== 'string' || !call.toolCallId) return null;
  let rawInput;
  try { rawInput = input(call.rawInput, call._meta.toolName); } catch { return null; }
  if (!Object.keys(rawInput).length) return null;
  const rows = updates.filter(row => row.jobId === job.jobId && row.update.toolCallId === call.toolCallId)
    .map(row => row.update);
  if (rows.filter(row => row.sessionUpdate === 'tool_call').length !== 1 ||
      rows.some(row => ['completed', 'failed'].includes(row.status))) return null;
  const observed = Object.assign({}, ...rows);
  if (observed.name !== name || observed.kind !== kinds[name] || observed._meta?.provenance !== 'builtin' ||
      !['pending', 'in_progress'].includes(observed.status)) return null;
  let pendingUpdate = null;
  if (!isDeepStrictEqual(observed.rawInput, rawInput)) {
    // The pinned CLI asks permission before emitting its full in-progress
    // event. Bind the arguments from that native request to its unique,
    // same-job builtin preparing event; never replace already observed input.
    if (observed.status !== 'pending' || observed._meta?.phase !== 'preparing' ||
        !observed.rawInput || Object.keys(observed.rawInput).length) return null;
    pendingUpdate = { sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId,
      name, title: name, kind: kinds[name], status: 'pending', rawInput,
      _meta: { toolName: call._meta.toolName, provenance: 'builtin',
        phase: 'awaiting_permission', source: 'session/request_permission' } };
  }
  // Only the pinned vendor identity hint is consumed here. Never strip unknown
  // metadata or pass vendor metadata into the common policy's strict request.
  const policyCall = { ...call };
  delete policyCall._meta;
  return { ...permission, toolCall: { ...policyCall, name, title: name, kind: kinds[name], rawInput }, pendingUpdate };
}

const MANAGED_PROJECT_TOOL_NAMES = Object.freeze([
  'mcp__codex-project-tools__shell', 'mcp__codex-project-tools__web_search',
  'mcp__codex-project-tools__host_diagnostics', 'mcp__codex-project-tools__memory_search',
  'mcp__codex-project-tools__memory_read',
]);

function ownerMcpToolName(name, ownerMcpServers) {
  if (!Array.isArray(ownerMcpServers) || typeof name !== 'string' || name.length === 0 || name.length > 256) {
    return false;
  }
  return ownerMcpServers.some((server) => {
    if (typeof server !== 'string' || server.length === 0 || server === 'codex-project-tools') return false;
    const normalized = server.replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
      .replaceAll('-', '_').toLowerCase();
    for (const prefix of new Set([server, server.replaceAll('-', '_'), normalized])) {
      if (name.startsWith(`mcp__${prefix}__`) || name.startsWith(`mcp_${prefix}.`) ||
          name.startsWith(`${prefix}_`)) return name.length > prefix.length + 1;
    }
    return false;
  });
}

// Qwen's dynamic tool_call requests identify the actual MCP tool only in the
// permission request. Bind it to the unique preparing event in this job; the
// trusted project-tools or owner MCP server independently enforces the turn.
export function qwenProjectToolPermission(permission, job, updates, approved, ownerMcpServers = null, allowBrowser = false) {
  const call = permission?.toolCall, id = call?.toolCallId, name = call?._meta?.toolName;
  const managed = MANAGED_PROJECT_TOOL_NAMES.includes(name) ||
    (allowBrowser === true && name === 'mcp__codex-project-tools__browser');
  if (permission?._meta != null || permission?.sessionId !== job?.sessionId || typeof job?.jobId !== 'string' ||
      !job.jobId || typeof id !== 'string' || !id || call?.status !== 'pending' || call.kind !== 'other' ||
      !call._meta || Object.keys(call._meta).join(',') !== 'toolName' ||
      !(managed || ownerMcpToolName(name, ownerMcpServers)) ||
      !call.rawInput || typeof call.rawInput !== 'object' || Array.isArray(call.rawInput) || !(approved instanceof Set)) return null;
  const input = call.rawInput, keys = Object.keys(input);
  if (managed && (name.endsWith('__memory_search') || name.endsWith('__memory_read'))) {
    const memoryName = name.endsWith('__memory_search') ? 'memory_search' : 'memory_read';
    if (!validAcpMemoryToolArgs(memoryName, input)) return null;
  } else if (managed && name.endsWith('__host_diagnostics')) {
    if (keys.some(key => !['operation', 'filters'].includes(key)) || typeof input.operation !== 'string' ||
        input.filters !== undefined && (!input.filters || typeof input.filters !== 'object' || Array.isArray(input.filters))) return null;
  } else if (managed && name.endsWith('__web_search')) {
    if (keys.join(',') !== 'query' || typeof input.query !== 'string' || !input.query.trim() ||
        input.query.length > 512 || /[\x00-\x1f]/.test(input.query)) return null;
  } else if (managed && name.endsWith('__browser')) {
    if (keys.some(key => !['op', 'html'].includes(key)) || typeof input.op !== 'string' ||
        !['open', 'text', 'title', 'screenshot', 'close'].includes(input.op) ||
        (input.op === 'open' && (typeof input.html !== 'string' || input.html.includes('\0') ||
          Buffer.byteLength(input.html, 'utf8') > 256 * 1024))) return null;
  } else if (managed) {
    if (keys.some(key => !['command', 'cwd', 'timeout_ms'].includes(key)) || typeof input.command !== 'string' ||
        !input.command.trim() || input.command.includes('\0') || Buffer.byteLength(input.command) > 1024 * 1024 ||
        input.cwd !== undefined && (typeof input.cwd !== 'string' ||
          !(input.cwd === '/workspace' || input.cwd.startsWith('/workspace/')) || path.posix.normalize(input.cwd) !== input.cwd ||
          input.cwd.split('/').includes('.git')) ||
        input.timeout_ms !== undefined && (!Number.isInteger(input.timeout_ms) || input.timeout_ms < 1 || input.timeout_ms > 120000)) return null;
  }
  const rows = updates.filter(row => row.jobId === job.jobId && row.update?.toolCallId === id).map(row => row.update);
  if (rows.length !== 1 || rows[0].sessionUpdate !== 'tool_call' || rows[0].status !== 'pending' ||
      rows[0]._meta?.toolName !== 'tool_call' || rows[0]._meta?.provenance !== 'builtin' ||
      rows[0]._meta?.phase !== 'preparing' || !rows[0].rawInput || Object.keys(rows[0].rawInput).length !== 0) return null;
  const key = job.jobId + '\0' + id;
  const once = (permission.options ?? []).filter(option => option.kind === 'allow_once' && typeof option.optionId === 'string' && option.optionId);
  if (approved.has(key) || once.length !== 1) return null;
  approved.add(key);
  return once[0].optionId;
}
