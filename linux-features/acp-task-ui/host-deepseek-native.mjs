import path from 'node:path';

// DSH's pinned ACP bridge labels every native call "other". Normalize only
// known tool schemas; unknown fields cannot acquire a file or shell approval.
export function normalizeDeepSeekNativeUpdate(update) {
  if (update?.sessionUpdate !== 'tool_call') return update;
  const kinds = { read: 'read', write: 'edit', edit: 'edit', bash: 'execute' };
  const kind = Object.hasOwn(kinds, update.title) ? kinds[update.title] : null;
  if (update.kind !== 'other' || update.status !== 'in_progress' ||
      !update.rawInput || typeof update.rawInput !== 'object' || Array.isArray(update.rawInput)) {
    throw Error('DEEPSEEK_NATIVE_TOOL_INVALID');
  }
  // These pinned DSH tools only update session todos or read skill content.
  // Keep their observations distinct from file/shell authorization evidence.
  if (update.title === 'todo_write') {
    const raw = update.rawInput;
    if (Object.keys(raw).join(',') !== 'todos' || !Array.isArray(raw.todos) || raw.todos.some(todo =>
      !todo || typeof todo !== 'object' || Array.isArray(todo) ||
      Object.keys(todo).sort().join(',') !== 'content,status' ||
      typeof todo.content !== 'string' || !['pending', 'in_progress', 'completed'].includes(todo.status))) {
      throw Error('DEEPSEEK_NATIVE_TOOL_INVALID');
    }
    return update;
  }
  if (update.title === 'skill') {
    const raw = update.rawInput;
    if (Object.keys(raw).join(',') !== 'name' || typeof raw.name !== 'string' || !raw.name ||
      raw.name.length > 4096 || /[\x00-\x1f\x7f]/.test(raw.name)) throw Error('DEEPSEEK_NATIVE_TOOL_INVALID');
    return update;
  }
  if (['glob', 'grep', 'read_image'].includes(update.title)) {
    const raw = update.rawInput;
    const fields = update.title === 'glob' ? ['pattern', 'path'] : update.title === 'grep'
      ? ['pattern', 'path', 'include'] : ['file_path'];
    const required = update.title === 'read_image' ? 'file_path' : 'pattern';
    if (Object.keys(raw).some(key => !fields.includes(key) || typeof raw[key] !== 'string') ||
      typeof raw[required] !== 'string' || !raw[required]) throw Error('DEEPSEEK_NATIVE_TOOL_INVALID');
    return update;
  }
  if (!kind) throw Error('DEEPSEEK_NATIVE_TOOL_INVALID');
  let rawInput = { ...update.rawInput };
  if (update.title === 'bash') {
    if (Object.keys(rawInput).some(key => !['command', 'description', 'timeoutMs', 'workdir', 'run_in_background'].includes(key)) ||
        rawInput.workdir != null && rawInput.workdir !== '/workspace' ||
        rawInput.run_in_background != null && rawInput.run_in_background !== false) throw Error('DEEPSEEK_NATIVE_TOOL_INVALID');
    const { timeoutMs, workdir: _cwd, ...rest } = rawInput;
    rawInput = { ...rest, ...(timeoutMs == null ? {} : { timeout: timeoutMs }) };
  } else {
    const fields = update.title === 'write' ? ['file_path', 'content'] : update.title === 'edit'
      ? ['file_path', 'old_string', 'new_string', 'replace_all'] : ['file_path', 'offset', 'limit'];
    if (Object.keys(rawInput).some(key => !fields.includes(key)) ||
        typeof rawInput.file_path !== 'string' || !rawInput.file_path || /[\x00-\x1f\x7f]/.test(rawInput.file_path)) {
      throw Error('DEEPSEEK_NATIVE_TOOL_INVALID');
    }
    rawInput.file_path = path.posix.resolve('/workspace', rawInput.file_path);
  }
  return { ...update, kind, status: ['write', 'edit', 'bash'].includes(update.title) ? 'pending' : 'in_progress', rawInput };
}

export function deepSeekNativePermission(permission, job, updates) {
  if (permission?._meta != null || permission.sessionId !== job?.sessionId ||
      !permission.toolCall || Object.keys(permission.toolCall).join(',') !== 'toolCallId') return null;
  const calls = updates.filter(row => row.jobId === job.jobId && row.update.sessionUpdate === 'tool_call' &&
    row.update.toolCallId === permission.toolCall.toolCallId);
  if (calls.length !== 1) return null;
  const call = calls[0].update;
  const names = { write: 'Write', edit: 'Edit', bash: 'Bash' };
  if (!Object.hasOwn(names, call.title) || call.status !== 'pending') return null;
  return { ...permission, toolCall: { toolCallId: call.toolCallId, name: names[call.title],
    kind: call.kind, status: 'pending', rawInput: call.rawInput } };
}
