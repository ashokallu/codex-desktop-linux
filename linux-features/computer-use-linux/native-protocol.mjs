export const maxBridgeMessageBytes = 8 * 1024 * 1024;

const parameters = {
  list_apps: [],
  focused_window: [],
  activate_window: [],
  move_window: ['x', 'y'],
  resize_window: ['width', 'height'],
  prepare_text_input_backend: [],
  acquire_ui_lease: ['ttl_ms', 'purpose'],
  ui_lease_status: [],
  recover_human_control_notification: [],
  release_ui_lease: ['lease_id'],
  resume_ui_after_human_control: [],
  get_app_state: ['include_screenshot', 'verbose', 'max_nodes', 'max_depth', 'max_width', 'max_height', 'max_bytes', 'scale', 'format', 'quality'],
  screenshot: ['max_width', 'max_height', 'max_bytes', 'scale', 'format', 'quality'],
  click: ['element_index', 'snapshot_id', 'role', 'name', 'text', 'states', 'x', 'y', 'button', 'click_count', 'relative'],
  drag: ['start_x', 'start_y', 'end_x', 'end_y'],
  perform_action: ['element_index', 'snapshot_id', 'element_identifier', 'role', 'name', 'text', 'states', 'action'],
  set_value: ['element_index', 'snapshot_id', 'element_identifier', 'role', 'name', 'text', 'states', 'value'],
  scroll: ['element_index', 'x', 'y', 'direction', 'pages', 'relative'],
  prepare_pointer_scroll: [],
  press_key: ['key'],
  type_text: ['text', 'element_identifier', 'snapshot_id'],
  editor_write: ['text', 'buffer_id'],
  submit_text_transaction: ['text', 'context', 'editor', 'submit', 'submit_action', 'fresh_task_bootstrap'],
  bulk_text_inspect: ['context', 'editor', 'snapshot_id', 'range_start', 'range_end', 'include_text', 'max_characters', 'provider', 'file_path', 'buffer_id'],
  bulk_text_prepare: ['operation_id', 'mode', 'total_bytes', 'range_start', 'range_end', 'replace_authorized',
    'expected_text_sha256', 'expected_browser_document_sha256', 'expected_character_count', 'expected_caret_offset', 'expected_selections',
    'expected_range_sha256', 'context', 'editor', 'snapshot_id', 'provider', 'file_path', 'buffer_id', 'save_for_readback'],
  bulk_text_append: ['stage_id', 'index', 'text'],
  bulk_text_commit: ['stage_id'],
  bulk_text_discard: ['stage_id'],
};

const bulkTextMethods = new Set([
  'bulk_text_inspect', 'bulk_text_prepare', 'bulk_text_append', 'bulk_text_commit', 'bulk_text_discard',
]);
const bulkTextTargetMethods = new Set(['bulk_text_inspect', 'bulk_text_prepare', 'bulk_text_commit', 'bulk_text_discard']);
const selectorKeys = new Set(['role', 'name', 'text', 'states']);
const digestPattern = /^[a-f0-9]{64}$/;
const operationPattern = /^[A-Za-z0-9_-]{1,128}$/;
const stagePattern = /^[a-f0-9]{32}$/;

function validUnicodeText(value) {
  if (typeof value !== 'string' || value.includes('\0')) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (++index >= value.length || value.charCodeAt(index) < 0xdc00 || value.charCodeAt(index) > 0xdfff) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

function validateSelector(name, value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid native ${name} selector`);
  }
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.some(key => !selectorKeys.has(key))) {
    throw new Error(`Invalid native ${name} selector`);
  }
  for (const key of ['role', 'name', 'text']) {
    if (value[key] !== undefined && (typeof value[key] !== 'string' || value[key].length === 0 ||
        Buffer.byteLength(value[key], 'utf8') > 1024)) {
      throw new Error(`Invalid native ${name} selector`);
    }
  }
  if (value.states !== undefined) {
    if (!Array.isArray(value.states) || value.states.length === 0 || value.states.length > 16 ||
        value.states.some(state => typeof state !== 'string' || state.length === 0 ||
          Buffer.byteLength(state, 'utf8') > 128)) {
      throw new Error(`Invalid native ${name} selector`);
    }
  }
  if (value.role === undefined && value.name === undefined && value.text === undefined) {
    throw new Error(`Invalid native ${name} selector`);
  }
}

function validateBulkParameters(method, params) {
  const sublimeTarget = params.provider === 'sublime';
  const boundBuffer = params.provider === 'editor_buffer';
  if (boundBuffer) {
    if (typeof params.buffer_id !== 'string' || !/^[a-f0-9]{32}$/.test(params.buffer_id) ||
        params.context !== undefined || params.editor !== undefined || params.file_path !== undefined ||
        params.snapshot_id !== undefined || params.save_for_readback === true) {
      throw new Error('Invalid native editor buffer target');
    }
  } else if (params.buffer_id !== undefined) {
    throw new Error('Invalid native buffer_id parameter');
  }
  for (const name of ['context', 'editor']) {
    if (params[name] !== undefined) validateSelector(name, params[name]);
    if (!sublimeTarget && !boundBuffer && (method === 'bulk_text_inspect' || method === 'bulk_text_prepare') &&
        params[name] === undefined) {
      throw new Error(`Invalid native ${name} selector`);
    }
  }
  if (method === 'bulk_text_inspect' && params.provider === 'sublime') {
    if (typeof params.file_path !== 'string' || !params.file_path.startsWith('/') ||
        params.file_path.length > 4096 || params.file_path.includes('\0') ||
        params.context !== undefined || params.editor !== undefined) {
      throw new Error('Invalid native Sublime bulk target');
    }
  }
  if (params.snapshot_id !== undefined && (typeof params.snapshot_id !== 'string' || params.snapshot_id.length > 256)) {
    throw new Error('Invalid native snapshot_id parameter');
  }
  if (params.range_start !== undefined && (!Number.isInteger(params.range_start) ||
      params.range_start < 0 || params.range_start > 1024 * 1024)) {
    throw new Error('Invalid native range_start parameter');
  }
  if (params.range_end !== undefined && (!Number.isInteger(params.range_end) ||
      params.range_end < 0 || params.range_end > 1024 * 1024)) {
    throw new Error('Invalid native range_end parameter');
  }
  if (params.range_start !== undefined && params.range_end !== undefined && params.range_end < params.range_start) {
    throw new Error('Invalid native authorized range');
  }
  if (params.include_text !== undefined && typeof params.include_text !== 'boolean') {
    throw new Error('Invalid native include_text parameter');
  }
  if (params.max_characters !== undefined && (!Number.isInteger(params.max_characters) ||
      params.max_characters < 1 || params.max_characters > 1024 * 1024)) {
    throw new Error('Invalid native max_characters parameter');
  }
  if (method === 'bulk_text_prepare') {
    if (params.save_for_readback !== undefined && typeof params.save_for_readback !== 'boolean') {
      throw new Error('Invalid native save_for_readback parameter');
    }
    if (params.provider !== undefined && !boundBuffer) {
      if (params.provider !== 'sublime' ||
          typeof params.file_path !== 'string' || !params.file_path.startsWith('/') ||
          params.file_path.length > 4096 || params.file_path.includes('\0') ||
          params.context !== undefined || params.editor !== undefined) {
        throw new Error('Invalid native Sublime bulk target');
      }
    } else if (params.file_path !== undefined) {
      throw new Error('Invalid native file_path parameter');
    }
    if (typeof params.operation_id !== 'string' || !operationPattern.test(params.operation_id) ||
        !['insert', 'append', 'replace'].includes(params.mode) ||
        !Number.isInteger(params.total_bytes) || params.total_bytes < 1 || params.total_bytes > 1024 * 1024) {
      throw new Error('Invalid native bulk text operation');
    }
    if (params.replace_authorized !== undefined && typeof params.replace_authorized !== 'boolean') {
      throw new Error('Invalid native replace_authorized parameter');
    }
    for (const name of ['expected_text_sha256', 'expected_range_sha256']) {
      if (typeof params[name] !== 'string' || !digestPattern.test(params[name])) {
        throw new Error(`Invalid native ${name} parameter`);
      }
    }
    if (params.expected_browser_document_sha256 !== undefined &&
        (typeof params.expected_browser_document_sha256 !== 'string' ||
         !digestPattern.test(params.expected_browser_document_sha256))) {
      throw new Error('Invalid native expected_browser_document_sha256 parameter');
    }
    if (!Number.isInteger(params.expected_character_count) || params.expected_character_count < 0 ||
        params.expected_character_count > 1024 * 1024 ||
        (params.range_end !== undefined && params.range_end > params.expected_character_count)) {
      throw new Error('Invalid native expected_character_count parameter');
    }
    if (params.expected_caret_offset !== undefined && params.expected_caret_offset !== null &&
        (!Number.isInteger(params.expected_caret_offset) || params.expected_caret_offset < -1 ||
          params.expected_caret_offset > params.expected_character_count)) {
      throw new Error('Invalid native expected_caret_offset parameter');
    }
    if (!Array.isArray(params.expected_selections) || params.expected_selections.length > 8) {
      throw new Error('Invalid native expected_selections parameter');
    }
    for (const selection of params.expected_selections) {
      if (selection === null || typeof selection !== 'object' || Array.isArray(selection) ||
          Object.keys(selection).some(key => key !== 'start_offset' && key !== 'end_offset') ||
          !Number.isInteger(selection.start_offset) || !Number.isInteger(selection.end_offset) ||
          selection.start_offset < 0 || selection.end_offset < selection.start_offset ||
          selection.end_offset > params.expected_character_count) {
        throw new Error('Invalid native expected_selections parameter');
      }
    }
  }
  if (method === 'bulk_text_append') {
    if (typeof params.stage_id !== 'string' || !stagePattern.test(params.stage_id) ||
        !Number.isInteger(params.index) || params.index < 0 || params.index > 255 ||
        !validUnicodeText(params.text) || Buffer.byteLength(params.text, 'utf8') > 64 * 1024 ||
        Buffer.byteLength(JSON.stringify(params), 'utf8') > 128 * 1024) {
      throw new Error('Invalid native chunk');
    }
  }
  if ((method === 'bulk_text_commit' || method === 'bulk_text_discard') &&
      (typeof params.stage_id !== 'string' || !stagePattern.test(params.stage_id))) {
    throw new Error('Invalid native stage_id parameter');
  }
}


export function isExactLinuxWindowTarget(app) {
  if (typeof app !== 'string' || !/^linux-window:(0|[1-9]\d{0,19})$/.test(app)) return false;
  return BigInt(app.slice('linux-window:'.length)) <= 18446744073709551615n;
}

function validateParameters(params) {
  if (params.snapshot_id !== undefined && (typeof params.snapshot_id !== 'string' ||
      params.snapshot_id.length < 1 || params.snapshot_id.length > 256)) throw new Error('Invalid native snapshot_id parameter');
  const integer = (name, minimum, maximum) => {
    if (params[name] !== undefined && (!Number.isInteger(params[name]) || params[name] < minimum || params[name] > maximum)) {
      throw new Error(`Invalid native ${name} parameter`);
    }
  };
  if (params.include_screenshot !== undefined && typeof params.include_screenshot !== 'boolean') throw new Error('Invalid native include_screenshot parameter');
  if (params.verbose !== undefined && typeof params.verbose !== 'boolean') throw new Error('Invalid native verbose parameter');
  integer('max_nodes', 1, 10000);
  integer('max_depth', 0, 64);
  integer('max_width', 1, 4096);
  integer('max_height', 1, 4096);
  integer('max_bytes', 1024, 4 * 1024 * 1024);
  integer('quality', 1, 95);
  if (params.scale !== undefined && (typeof params.scale !== 'number' || !Number.isFinite(params.scale) || params.scale <= 0 || params.scale > 1)) throw new Error('Invalid native scale parameter');
  if (params.format !== undefined && !['png', 'jpeg'].includes(params.format)) throw new Error('Invalid native format parameter');
}

function validateWindowAndDragParameters(method, params, app) {
  const boundInt = (name, minimum, maximum) => {
    if (!Number.isInteger(params[name]) || params[name] < minimum || params[name] > maximum) {
      throw new Error(`Invalid native ${name} parameter`);
    }
  };
  if (method === 'activate_window') {
    if (app === undefined) throw new Error('A non-empty native app id is required');
    return;
  }
  if (method === 'get_app_state') {
    if (params.include_screenshot === true && app === undefined) {
      throw new Error('A non-empty native app id is required');
    }
    return;
  }
  if (method === 'move_window' || method === 'resize_window') {
    if (!isExactLinuxWindowTarget(app)) {
      throw new Error('Window geometry actions require an exact linux-window window target');
    }
    if (method === 'move_window') {
      boundInt('x', -32768, 32768);
      boundInt('y', -32768, 32768);
    } else {
      boundInt('width', 1, 16384);
      boundInt('height', 1, 16384);
    }
    return;
  }
  if (method === 'drag') {
    if (!isExactLinuxWindowTarget(app)) {
      throw new Error('Native drag requires an exact linux-window window target');
    }
    boundInt('start_x', -32768, 32768);
    boundInt('start_y', -32768, 32768);
    boundInt('end_x', -32768, 32768);
    boundInt('end_y', -32768, 32768);
    if (params.start_x === params.end_x && params.start_y === params.end_y) {
      throw new Error('Invalid native drag endpoints');
    }
  }
}

export function validateNativeRequest(input) {
  const { method, app, params = {} } = input ?? {};
  if (!Object.hasOwn(parameters, method)) throw new Error('This native Linux Computer Use operation is not supported');
  if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).some(key => !parameters[method].includes(key))) throw new Error('Unsupported native operation parameter');
  validateParameters(params);
  if (['perform_action', 'set_value'].includes(method) &&
      (typeof app !== 'string' || !app.trim() || typeof params.snapshot_id !== 'string' || !params.snapshot_id.trim())) {
    throw new Error('Element actions require a target app and snapshot_id from its latest observation');
  }
  if (method === 'type_text' && (params.element_identifier !== undefined || params.snapshot_id !== undefined) &&
      (!isExactLinuxWindowTarget(app) || typeof params.snapshot_id !== 'string' ||
        typeof params.element_identifier !== 'string' || params.element_identifier.length === 0 ||
        params.element_identifier.length > 2048)) {
    throw new Error('Field typing requires an exact window, element_identifier and snapshot_id');
  }
  if (bulkTextMethods.has(method)) {
    validateBulkParameters(method, params);
    if (bulkTextTargetMethods.has(method) && !isExactLinuxWindowTarget(app)) {
      throw new Error('Bulk text requires an exact linux-window window target');
    }
    if (method === 'bulk_text_append' && app !== undefined) {
      throw new Error('Bulk text chunks are bound to the prepared target');
    }
    return { method, app, params };
  }
  if (method === 'screenshot' && app === undefined) throw new Error('A non-empty native app id is required');
  if (method === 'editor_write') {
    if (!isExactLinuxWindowTarget(app) || typeof params.text !== 'string' || !params.text ||
        Buffer.byteLength(params.text, 'utf8') > 1024 * 1024 || params.text.includes('\0') ||
        (params.buffer_id !== undefined && (typeof params.buffer_id !== 'string' || !/^[a-f0-9]{32}$/.test(params.buffer_id)))) {
      throw new Error('Editor write requires an exact bound editor window and non-empty UTF-8 text up to 1 MiB');
    }
  }
  if (app !== undefined) {
    if (typeof app !== 'string' || !app.trim()) throw new Error('A non-empty native app id is required');
    if (app.startsWith('linux-window:')) {
      const id = app.slice('linux-window:'.length);
      if (!/^\d+$/.test(id) || BigInt(id) > 18446744073709551615n) throw new Error('Invalid native window id');
    }
  }
  validateWindowAndDragParameters(method, params, app);
  return { method, app, params };
}

export function nativeTarget(app) {
  if (app === undefined) return {};
  if (app.startsWith('linux-window:')) {
    const id = app.slice('linux-window:'.length);
    return { window_id: JSON.rawJSON(BigInt(id).toString()) };
  }
  return { app_id: app };
}
