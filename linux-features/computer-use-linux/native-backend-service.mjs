import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createBulkTextTransactions } from './bulk-text-transaction.mjs';
import { maxBridgeMessageBytes, nativeTarget, validateNativeRequest } from './native-protocol.mjs';

export function sublimeTransactionArgs({ operationId, text, target, attributes, stagedPath }) {
  return {
    operation_id: operationId,
    staged_path: stagedPath,
    staged_sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
    staged_character_count: [...text].length,
    mode: attributes.mode,
    file_path: target.filePath,
    range_start: attributes.rangeStart,
    range_end: attributes.rangeEnd,
    replace_authorized: attributes.replaceAuthorized,
    expected_text_sha256: attributes.expectedTextSha256,
    expected_character_count: attributes.expectedCharacterCount,
    expected_range_sha256: attributes.expectedRangeSha256,
    save_for_readback: attributes.saveForReadback === true,
    ...nativeTarget(target.app),
  };
}

export async function withPrivateSublimeStage(text, callback) {
  const dir = await mkdtemp(path.join(tmpdir(), 'codex-cua-sublime-'));
  const stagedPath = path.join(dir, 'payload');
  try {
    await writeFile(stagedPath, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return await callback({
      path: stagedPath,
      characters: [...text].length,
      digest: createHash('sha256').update(text, 'utf8').digest('hex'),
    });
  } finally {
    try { await unlink(stagedPath); } catch { /* already consumed */ }
    try { await rmdir(dir); } catch { /* already removed */ }
  }
}

const bulkTextMethods = new Set([
  'bulk_text_inspect', 'bulk_text_prepare', 'bulk_text_append', 'bulk_text_commit', 'bulk_text_discard',
]);

const inspectableFailureMethods = new Set([
  'acquire_ui_lease', 'ui_lease_status', 'recover_human_control_notification',
  'release_ui_lease', 'resume_ui_after_human_control',
]);

function sanitizeWindowInfo(windowInfo) {
  if (!windowInfo || typeof windowInfo !== 'object' || Array.isArray(windowInfo)) return windowInfo;
  const {
    pid: _pid,
    workspace: _workspace,
    backend: _backend,
    client_type: _clientType,
    terminal: _terminal,
    ...safe
  } = windowInfo;
  return safe;
}

function sanitizeDesktopContext(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) return context;
  if (context.available === true && context.matches_caller === true) return context;
  return {
    ...context,
    caller_thread_id: null,
    visible_thread_id: null,
    route_token: null,
    context_cursor: null,
  };
}

function extractTargetedScreenshotDataUrl(result, summary, { requireExplicitCrop, windowContext } = {}) {
  const images = result?.content?.filter(item => item?.type === 'image') ?? [];
  const validImage = images.length === 1 &&
    typeof images[0].data === 'string' &&
    images[0].data.length > 0 &&
    typeof images[0].mimeType === 'string' &&
    /^image\//.test(images[0].mimeType);
  const cropOk = requireExplicitCrop
    ? summary?.cropped_to_window === true
    : summary?.cropped_to_window !== false &&
      (summary?.cropped_to_window === true || windowContext != null) &&
      windowContext?.hidden !== true;
  if (!validImage || !cropOk) {
    throw new Error('Linux Computer Use backend returned no valid targeted screenshot');
  }
  return `data:${images[0].mimeType};base64,${images[0].data}`;
}

class ToolCallError extends Error {
  constructor(message, data) {
    super(message);
    this.name = 'ToolCallError';
    this.data = data;
  }
}

function parseBackendJson(text) {
  return JSON.parse(text, (key, value, context) =>
    key === 'window_id' && typeof value === 'number' && !Number.isSafeInteger(value)
      ? context.source : value);
}

function validatedRequestMeta(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('invalid Linux Computer Use request metadata');
  }
  const keys = Object.keys(value);
  if (keys.some(key => key !== 'threadId' && key !== 'turnId') ||
      typeof value.threadId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value.threadId) ||
      (value.turnId !== undefined &&
        (typeof value.turnId !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value.turnId)))) {
    throw new Error('invalid Linux Computer Use request metadata');
  }
  return value.turnId === undefined
    ? { threadId: value.threadId }
    : { threadId: value.threadId, turnId: value.turnId };
}

// A large tree comes back as its leading nodes; the backend keeps the whole tree
// cached (and may also spill it to a private file the agent's sandbox cannot read).
// The host pages the rest from that cache with get_tree_page, within the bridge's
// size limit, so the agent gets the whole tree or an explicit partial one. Calls are
// serialized, so no other snapshot should replace the cache between the two. Each
// page names the result's snapshot_id anyway: a page from a replaced tree is refused,
// and the tree comes back marked partial instead of mixing two trees.
const treeBudgetMargin = 256 * 1024;

// This host-side process owns the Rust backend. Failed or interrupted requests
// are never retried because input may already have reached the desktop.
export function createNativeBackendService({
  command = fileURLToPath(new URL('../bin/codex-computer-use-linux', import.meta.url)),
  args = ['mcp'], timeoutMs = 120_000, treeBudgetBytes = maxBridgeMessageBytes - treeBudgetMargin,
} = {}) {
  let child, ready, failure, sequence = 0, queue = Promise.resolve();
  const pending = new Map();
  function stop(error) {
    failure ??= error;
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(failure);
    }
    pending.clear();
    child?.kill();
  }
  const shutdown = () => stop(new Error('Linux Computer Use backend shut down'));
  function send(message) {
    child.stdin.write(`${JSON.stringify(message)}\n`, error => { if (error) stop(error); });
  }
  function request(method, params) {
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => stop(new Error(`Linux Computer Use ${method} timed out; not replayed`)), timeoutMs);
      pending.set(id, { resolve, reject, timer });
      send({ jsonrpc: '2.0', id, method, params });
    });
  }
  async function start() {
    if (failure) throw failure;
    if (!ready) ready = (async () => {
      child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      child.on('error', error => stop(new Error(`Linux Computer Use backend: ${error.message}`)));
      child.on('exit', (code, signal) => stop(new Error(`Linux Computer Use backend exited (${signal ?? code}); not replayed`)));
      child.stdin.on('error', error => stop(error));
      child.stderr.resume();
      createInterface({ input: child.stdout }).on('line', line => {
        let message;
        try { message = parseBackendJson(line); }
        catch { stop(new Error('Linux Computer Use backend returned invalid JSON')); return; }
        const call = pending.get(message.id);
        if (!call) {
          if (message.method && message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Client requests are unsupported' } });
          return;
        }
        pending.delete(message.id);
        clearTimeout(call.timer);
        if (message.error) call.reject(new Error(message.error.message || 'Linux Computer Use RPC error'));
        else call.resolve(message.result);
      });
      await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'linux-unified-computer-use', version: '1' } });
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    })();
    await ready;
  }
  // One call at a time: a later snapshot replaces the spill file an earlier one names.
  function handleRpc(input, requestMeta) {
    const meta = validatedRequestMeta(requestMeta);
    const run = queue.then(() => handleOne(input, meta));
    queue = run.catch(() => {});
    return run;
  }
  async function callTool(name, args, meta) {
    const result = await request('tools/call', { name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) });
    const message = result?.content?.filter(item => item.type === 'text').map(item => item.text).join('\n');
    if (result?.isError) {
      throw new ToolCallError(message || 'Linux Computer Use tool failed', result?.structuredContent);
    }
    let data = result?.structuredContent;
    if (data === undefined) {
      try { data = parseBackendJson(message); }
      catch { throw new Error('Linux Computer Use backend returned no structured result'); }
    }
    return { result, data };
  }
  // The production bulk text boundary. Host-bound task/turn authority is
  // supplied only through request metadata; text is staged in bounded chunks
  // and a commit is retired even when the target-owned transaction outcome is
  // uncertain.
  const bulkTransactions = createBulkTextTransactions({
    inspectTarget: async ({ meta, target, params, preparing }) => {
      await start();
      try {
        let tool = 'editable_text_state';
        let args = { ...params, ...nativeTarget(target.app) };
        if (target.provider === 'editor_buffer') {
          const { provider: _provider, ...bufferParams } = args;
          return (await callTool('editor_buffer', bufferParams, meta)).data;
        }
        if (target.provider === 'sublime') {
          tool = 'sublime_text_state';
          const { provider: _provider, file_path: _filePath, snapshot_id: _snapshotId, ...rest } = params;
          args = { ...rest, file_path: target.filePath, ...nativeTarget(target.app) };
        }
        const { data } = await callTool(tool, args, meta);
        if (preparing === true && target.provider !== 'sublime' && data?.ok === true &&
            data.practical_write_available === true && data.target_owned_transaction !== true) {
          try {
            const prepared = await callTool('prepare_text_input_backend', {}, meta);
            return { ...data, practical_keyboard_ready: prepared.data?.available === true };
          } catch {
            return { ...data, practical_keyboard_ready: false };
          }
        }
        return data;
      } catch (error) {
        if (error instanceof ToolCallError) {
          return { ok: false, code: 'inspection_failed', message: error.data?.message || error.message };
        }
        throw error;
      }
    },
    applyTarget: async ({ meta, target, operationId, snapshotId, attributes, text }) => {
      await start();
      try {
        if (target.provider === 'editor_buffer') {
          const { data } = await callTool('editor_buffer', {
            ...nativeTarget(target.app),
            buffer_id: target.bufferId,
            range_start: attributes.rangeStart,
            range_end: attributes.rangeEnd,
            edit: {
              text,
              mode: attributes.mode,
              replace_authorized: attributes.replaceAuthorized,
              expected_text_sha256: attributes.expectedTextSha256,
              expected_character_count: attributes.expectedCharacterCount,
              expected_caret_offset: attributes.expectedCaretOffset,
              expected_selections: attributes.expectedSelections,
              expected_range_sha256: attributes.expectedRangeSha256,
            },
          }, meta);
          return data;
        }
        if (target.provider === 'sublime') {
          const { data } = await withPrivateSublimeStage(text, async staged => {
            const args = sublimeTransactionArgs({
              operationId, text, target, attributes, stagedPath: staged.path,
            });
            return callTool('sublime_text_transaction', args, meta);
          });
          return data;
        }
        const { data } = await callTool('insert_text_transaction', {
          operation_id: operationId,
          ...(snapshotId === undefined ? {} : { snapshot_id: snapshotId }),
          text_base64: Buffer.from(text, 'utf8').toString('base64'),
          mode: attributes.mode,
          range_start: attributes.rangeStart,
          range_end: attributes.rangeEnd,
          replace_authorized: attributes.replaceAuthorized,
          expected_text_sha256: attributes.expectedTextSha256,
          ...(attributes.expectedBrowserDocumentSha256 === undefined ? {} : {
            expected_browser_document_sha256: attributes.expectedBrowserDocumentSha256,
          }),
          expected_character_count: attributes.expectedCharacterCount,
          expected_caret_offset: attributes.expectedCaretOffset,
          expected_selections: attributes.expectedSelections,
          expected_range_sha256: attributes.expectedRangeSha256,
          context: target.context,
          editor: target.editor,
          ...nativeTarget(target.app),
        }, meta);
        return data;
      } catch (error) {
        if (error instanceof ToolCallError) {
          return {
            ok: false,
            code: error.data?.commit_unknown === true ? 'commit_unknown' : 'target_commit_rejected',
            message: error.data?.message || error.message,
          };
        }
        throw error;
      }
    },
  });
  // The whole cached tree, or as much as fits the bridge, marked when it is partial.
  async function wholeTree(data, requestMeta) {
    const { accessibility_tree_spill: _spill, ...rest } = data;
    const nodes = Array.isArray(data.accessibility_tree) ? [...data.accessibility_tree] : [];
    if (!nodes.length) return rest;
    let used = Buffer.byteLength(JSON.stringify(rest));
    const snapshotId = typeof data.snapshot_id === 'string' && data.snapshot_id ? data.snapshot_id : undefined;
    const spilled = data.accessibility_tree_spill?.node_count;
    let offset = nodes.length, total = Number.isInteger(spilled) ? spilled : undefined;
    let replaced = false;
    while (offset !== null && offset !== undefined) {
      const { data: page } = await callTool('get_tree_page', snapshotId ? { offset, snapshot_id: snapshotId } : { offset }, requestMeta);
      if (snapshotId && page.snapshot_id !== snapshotId) { replaced = true; break; }
      total = Number.isInteger(page.node_count) ? page.node_count : total;
      if (!Array.isArray(page.nodes) || !page.nodes.length) break;
      const size = Buffer.byteLength(JSON.stringify(page.nodes));
      if (used + size > treeBudgetBytes) break;
      nodes.push(...page.nodes);
      used += size;
      offset = page.next_offset;
    }
    const tree = { ...rest, accessibility_tree: nodes };
    if (replaced) {
      const count = total === undefined ? `${nodes.length} nodes` : `${nodes.length} of ${total} nodes`;
      tree.accessibility_tree_truncated = true;
      tree.accessibility_tree_note = `Partial tree: ${count}; a newer snapshot replaced this one while it was paged. Call get_app_state again for the whole tree.`;
    } else if (total !== undefined && nodes.length < total) {
      tree.accessibility_tree_truncated = true;
      tree.accessibility_tree_note = `Partial tree: ${nodes.length} of ${total} nodes fit the host bridge. Request a narrower target or a smaller maxNodes for the rest.`;
    }
    return tree;
  }
  async function handleOne(input, requestMeta) {
    const { method, app, params } = validateNativeRequest(input);
    if (bulkTextMethods.has(method)) {
      switch (method) {
        case 'bulk_text_inspect': return bulkTransactions.inspect(requestMeta, app, params);
        case 'bulk_text_prepare': return bulkTransactions.prepare(requestMeta, app, params);
        case 'bulk_text_append': return bulkTransactions.append(requestMeta, params);
        case 'bulk_text_commit': return bulkTransactions.commit(requestMeta, app, params);
        case 'bulk_text_discard': return bulkTransactions.discard(requestMeta, app, params);
        default: throw new Error('This native Linux Computer Use operation is not supported');
      }
    }
    const target = nativeTarget(app);
    await start();
    if (method === 'editor_write') {
      // The backend queues these calls. Check for an unused lease first so a
      // one-call write cannot renew and then release a caller-owned lease.
      const { data: status } = await callTool('ui_lease_status', {}, requestMeta);
      if (status?.available !== true) {
        return { ok: false, code: status?.status_code ?? 'lease_unavailable',
          message: 'Editor write requires an available UI lease. No edit was sent.' };
      }
      const { data: lease } = await callTool('acquire_ui_lease', {
        purpose: 'bulk_text_insert', ttl_ms: 12000,
      }, requestMeta);
      if (lease?.ok !== true || typeof lease.lease_id !== 'string') {
        return { ok: false, code: lease?.status_code ?? 'lease_unavailable',
          message: 'Could not acquire the editor write lease. No edit was sent.' };
      }
      const uncertain = { ok: false, commit_unknown: true,
        message: 'The editor write could not be confirmed. Inspect the buffer before trying again.' };
      try {
        const { data } = await callTool('editor_buffer', {
          ...target, buffer_id: params.buffer_id, range_start: 0, range_end: 0,
          insert_text: params.text,
        }, requestMeta);
        if (data?.ok === false) return data;
        return data?.ok === true && data.delivered === true && data.target_owned_transaction === true &&
          data.selection_verified === true && data.readback_verified === true && data.saved === false
          ? data : uncertain;
      } catch {
        return uncertain;
      } finally {
        await callTool('release_ui_lease', { lease_id: lease.lease_id }, requestMeta).catch(() => {});
      }
    }
    const toolArgs = method === 'get_app_state' && app === undefined
      ? { ...params, include_screenshot: false }
      : { ...params, ...target };
    const { result, data: raw } = await callTool(method === 'list_apps' ? 'list_windows' : method, toolArgs, requestMeta);
    let data = raw;
    if (method === 'get_app_state' && data.window_error) throw new Error(data.window_error);
    if (method === 'get_app_state') {
      const images = result?.content?.filter(item => item?.type === 'image') ?? [];
      const screenshotAllowed = app !== undefined && toolArgs.include_screenshot !== false;
      if (!screenshotAllowed) {
        if (images.length > 0 || data.screenshot != null) {
          throw new Error('Linux Computer Use backend returned an unrequested screenshot');
        }
      } else if (data.screenshot != null) {
        const dataUrl = extractTargetedScreenshotDataUrl(result, data.screenshot, {
          requireExplicitCrop: false,
          windowContext: data.window_context,
        });
        data = { ...data, screenshot: { ...data.screenshot, data_url: dataUrl } };
      } else if (images.length > 0) {
        throw new Error('Linux Computer Use backend returned no valid targeted screenshot');
      }
      if (data.window_context != null) {
        data = { ...data, window_context: sanitizeWindowInfo(data.window_context) };
      }
      if (data.desktop_context != null) {
        data = { ...data, desktop_context: sanitizeDesktopContext(data.desktop_context) };
      }
      data = await wholeTree(data, requestMeta);
      if (data.screenshot?.data_url && Buffer.byteLength(JSON.stringify(data)) > maxBridgeMessageBytes) {
        throw new Error('Linux Computer Use observation exceeded bridge frame limit');
      }
    }
    if (data.ok === false && !inspectableFailureMethods.has(method)) throw new Error(data.message || 'Linux Computer Use action failed');
    if (method === 'screenshot') {
      const dataUrl = extractTargetedScreenshotDataUrl(result, data, { requireExplicitCrop: true });
      const payload = { screenshot: { ...data, data_url: dataUrl } };
      if (Buffer.byteLength(JSON.stringify(payload)) > maxBridgeMessageBytes) {
        throw new Error('Linux Computer Use observation exceeded bridge frame limit');
      }
      return payload;
    }
    if (method === 'focused_window' && data.focused_window != null) {
      return { ...data, focused_window: sanitizeWindowInfo(data.focused_window) };
    }
    if ((method === 'move_window' || method === 'resize_window') && data.window != null) {
      return { ...data, window: sanitizeWindowInfo(data.window) };
    }
    if (method === 'activate_window' && data.focus != null) {
      return {
        ...data,
        focus: {
          ...data.focus,
          ...(data.focus.requested_window ? { requested_window: sanitizeWindowInfo(data.focus.requested_window) } : {}),
          ...(data.focus.focused_window ? { focused_window: sanitizeWindowInfo(data.focus.focused_window) } : {}),
        },
      };
    }
    if (method === 'list_apps') {
      if (data.error) throw new Error(data.error);
      return data.windows.map(window => ({ id: `linux-window:${window.window_id}`, displayName: window.app_id || window.wm_class || window.title || 'Linux app', title: window.title, isRunning: true, focused: window.focused }));
    }
    return data;
  }
  return { handleRpc, shutdown };
}
