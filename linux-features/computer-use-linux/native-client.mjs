// Installed after upstream setupCUA; browser ownership remains upstream.
export function installLinuxComputerUse(cua) {
  const runtime = globalThis.nodeRepl;
  if (typeof runtime?.rpc !== 'function') throw new Error('Linux Computer Use requires trusted nodeRepl RPC');
  const call = (method, app, params = {}) => runtime.rpc('sky', { method, ...(app === undefined ? {} : { app }), params });
  const emit = (value, options) => { if (options?.emit !== false) runtime.write(value); return value; };
  const option = (options, camel, snake) => {
    const camelSet = Object.hasOwn(options, camel);
    const snakeSet = Object.hasOwn(options, snake);
    if (camelSet && snakeSet && options[camel] !== options[snake]) throw new Error(`Conflicting ${camel} and ${snake} options`);
    return camelSet ? options[camel] : options[snake];
  };
  const backendOptions = (options, entries) => Object.fromEntries(entries.flatMap(([camel, snake]) => {
    const value = option(options, camel, snake);
    return value === undefined ? [] : [[snake, value]];
  }));
  const axBackendOptions = options => backendOptions(options, [['maxNodes', 'max_nodes'], ['maxDepth', 'max_depth']]);
  const screenshotBackendOptions = options => backendOptions(options, [
    ['maxWidth', 'max_width'], ['maxHeight', 'max_height'], ['maxBytes', 'max_bytes'],
    ['scale', 'scale'], ['format', 'format'], ['quality', 'quality'],
  ]);
  const meaningful = value => typeof value === 'string' ? value.replaceAll('\uFFFC', '').trim() || undefined : undefined;
  const compactBudgetBytes = 32768;
  const encoder = new TextEncoder();
  const serializedBytes = value => encoder.encode(JSON.stringify(value)).length;
  const clipField = (object, key) => {
    if (typeof object?.[key] !== 'string' || object[key].length <= 1024) return 0;
    const characters = Array.from(object[key]);
    if (characters.length <= 1024) return 0;
    object[key] = characters.slice(0, 1024).join('');
    object[`${key}_clipped`] = true;
    return 1;
  };
  const compactNode = node => {
    const states = Array.isArray(node.states) ? node.states.map(meaningful).filter(Boolean) : [];
    const actionNames = Array.isArray(node.actions) ? node.actions.map(action => meaningful(typeof action === 'string' ? action : action?.name)).filter(Boolean) : [];
    const textContent = meaningful(node.text?.content);
    const text = node.text && {
      ...(Number.isInteger(node.text.character_count) && node.text.character_count > 0 ? { character_count: node.text.character_count } : {}),
      ...(Number.isInteger(node.text.caret_offset) && node.text.caret_offset >= 0 ? { caret_offset: node.text.caret_offset } : {}),
      ...(textContent ? { content: textContent } : {}),
      ...(node.text.truncated ? { truncated: true } : {}),
      ...(Array.isArray(node.text.selections) && node.text.selections.length ? { selections: node.text.selections } : {}),
    };
    return {
      index: node.index,
      ...(node.parent_index === null || node.parent_index === undefined ? {} : { parent_index: node.parent_index }),
      ...(node.depth ? { depth: node.depth } : {}),
      role: node.role,
      ...(meaningful(node.name) ? { name: meaningful(node.name) } : {}),
      ...(meaningful(node.description) ? { description: meaningful(node.description) } : {}),
      ...(node.child_count > 0 ? { child_count: node.child_count } : {}),
      ...(node.bounds && node.bounds.width > 0 && node.bounds.height > 0 ? { bounds: node.bounds } : {}),
      ...(states.length ? { states: states.join(' ') } : {}),
      ...(Array.isArray(node.actions) && node.actions.length ? { actionable: true } : {}),
      ...(actionNames.length ? { actions: actionNames } : {}),
      ...(node.value ? { value: Object.fromEntries(Object.entries(node.value).filter(([, value]) => value !== null && value !== undefined)) } : {}),
      ...(text && Object.keys(text).length ? { text } : {}),
      ...(node.supports_editable_text ? { editable_text: true } : {}),
    };
  };
  const sanitizeWindowContext = (windowContext) => {
    if (!windowContext || typeof windowContext !== 'object' || Array.isArray(windowContext)) return windowContext;
    const {
      pid: _pid,
      workspace: _workspace,
      backend: _backend,
      client_type: _clientType,
      terminal: _terminal,
      ...safe
    } = windowContext;
    return safe;
  };
  const sanitizeDesktopContext = (context) => {
    if (!context || typeof context !== 'object' || Array.isArray(context)) return context;
    if (context.available === true && context.matches_caller === true) return context;
    return {
      ...context,
      caller_thread_id: null,
      visible_thread_id: null,
      route_token: null,
      context_cursor: null,
    };
  };
  const decodeDataUrlBytes = url => Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), c => c.charCodeAt(0));
  const screenshotMetadataFor = (result) => result?.screenshot ? {
    width: result.screenshot.width, height: result.screenshot.height,
    coordinate_width: result.screenshot.coordinate_width,
    coordinate_height: result.screenshot.coordinate_height,
  } : undefined;
  const emitScreenshot = async (result, options) => {
    const url = result?.screenshot?.data_url;
    if (!url) throw new Error(result?.screenshot_error || 'Native app screenshot is unavailable');
    if (options?.emit !== false) {
      runtime.write({ screenshot: screenshotMetadataFor(result), coordinates: 'window-relative; use coordinate_width and coordinate_height, not resized image dimensions' });
      await runtime.emitImage(url);
    }
    return decodeDataUrlBytes(url);
  };
  const requireObject = (name, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${name} requires an object`);
    }
    return value;
  };
  const requireApp = (name, app) => {
    if (typeof app !== 'string' || !app.trim()) throw new Error(`${name} requires a non-empty app id`);
    return app;
  };
  const listBrowsers = cua.listBrowsers?.bind(cua);
  const listTabs = cua.listTabs?.bind(cua);
  cua.focused_window = (options = {}) => call('focused_window').then(result => emit(result, options));
  cua.acquire_ui_lease = (params) => call('acquire_ui_lease', undefined, requireObject('acquire_ui_lease', params));
  cua.ui_lease_status = (options = {}) => call('ui_lease_status').then(result => emit(result, options));
  cua.recover_human_control_notification = () => call('recover_human_control_notification');
  cua.release_ui_lease = (leaseId) => {
    if (typeof leaseId !== 'string' || !leaseId.trim()) throw new Error('release_ui_lease requires a non-empty lease id');
    return call('release_ui_lease', undefined, { lease_id: leaseId });
  };
  cua.resume_ui_after_human_control = () => call('resume_ui_after_human_control');
  cua.get_app_state = async (app, params = {}) => {
    const options = requireObject('get_app_state options', params);
    const { emit: shouldEmit, ...backendParams } = options;
    const result = await call('get_app_state', requireApp('get_app_state', app), backendParams);
    if (!result || typeof result !== 'object') return result;
    const sanitized = {
      ...result,
      ...(result.window_context ? { window_context: sanitizeWindowContext(result.window_context) } : {}),
      ...(result.desktop_context ? { desktop_context: sanitizeDesktopContext(result.desktop_context) } : {}),
    };
    if (sanitized.screenshot?.data_url) {
      const url = sanitized.screenshot.data_url;
      const { data_url: _dataUrl, ...meta } = sanitized.screenshot;
      const bytes = decodeDataUrlBytes(url);
      if (shouldEmit !== false && typeof runtime.emitImage === 'function') {
        await runtime.emitImage(url);
      }
      return { ...sanitized, screenshot: meta, screenshot_bytes: bytes };
    }
    return sanitized;
  };
  cua.screenshot = async (app, options = {}) => emitScreenshot(
    await call('screenshot', requireApp('screenshot', app), screenshotBackendOptions(requireObject('screenshot options', options))),
    options,
  );
  cua.prepare_text_input_backend = () => call(
    'prepare_text_input_backend',
    undefined,
    {},
  );
  cua.activate_window = (app, params = {}) => call(
    'activate_window',
    requireApp('activate_window', app),
    requireObject('activate_window parameters', params),
  );
  cua.move_window = (app, params) => call(
    'move_window',
    requireApp('move_window', app),
    requireObject('move_window parameters', params),
  );
  cua.resize_window = (app, params) => call(
    'resize_window',
    requireApp('resize_window', app),
    requireObject('resize_window parameters', params),
  );
  cua.click = (app, params) => call(
    'click',
    requireApp('click', app),
    requireObject('click parameters', params),
  );
  cua.drag = (app, params) => call(
    'drag',
    requireApp('drag', app),
    requireObject('drag parameters', params),
  );
  cua.perform_action = (app, params) => call('perform_action', requireApp('perform_action', app), requireObject('perform_action', params));
  cua.set_value = (app, params) => call('set_value', requireApp('set_value', app), requireObject('set_value', params));
  cua.type_text = (app, params) => call('type_text', requireApp('type_text', app), requireObject('type_text', params));
  cua.editor_write = (app, params) => call('editor_write', requireApp('editor_write', app), requireObject('editor_write parameters', params));
  cua.bulk_text_inspect = (app, params) => call(
    'bulk_text_inspect',
    requireApp('bulk_text_inspect', app),
    requireObject('bulk_text_inspect parameters', params),
  );
  cua.bulk_text_prepare = (app, params) => call(
    'bulk_text_prepare',
    requireApp('bulk_text_prepare', app),
    requireObject('bulk_text_prepare parameters', params),
  );
  cua.bulk_text_append = (params) => call('bulk_text_append', undefined, requireObject('bulk_text_append parameters', params));
  cua.bulk_text_commit = (app, params) => call(
    'bulk_text_commit',
    requireApp('bulk_text_commit', app),
    requireObject('bulk_text_commit parameters', params),
  );
  cua.bulk_text_discard = (app, params) => call(
    'bulk_text_discard',
    requireApp('bulk_text_discard', app),
    requireObject('bulk_text_discard parameters', params),
  );
  cua.prepare_pointer_scroll = (app) => call('prepare_pointer_scroll', requireApp('prepare_pointer_scroll', app));
  cua.submit_text_transaction = (app, params) => call(
    'submit_text_transaction',
    requireApp('submit_text_transaction', app),
    requireObject('submit_text_transaction parameters', params),
  );
  cua.listApps = async (options = {}) => emit(await call('list_apps'), options);
  cua.listWindows = async (options = {}) => {
    const apps = await cua.listApps({ emit: false });
    return emit(apps.map(app => {
      const match = /^linux-window:(\d+)$/.exec(app.id);
      if (!match) return app;
      const id = match[1];
      return { id: Number.isSafeInteger(Number(id)) ? Number(id) : id,
        title: app.title, appId: app.displayName, focused: app.focused };
    }), options);
  };
  const unbridgedComputerMethod = name => () => {
    throw new Error(`cua.computer.${name} is not bridged on Linux; use the cua.* Linux APIs`);
  };
  cua.computer = Object.freeze({
    target: 'linux',
    ...Object.fromEntries([
      'list_apps', 'launch_app', 'list_windows', 'activate_window', 'get_window_state',
      'perform_secondary_action', 'get_screenshot', 'click', 'drag', 'drag_handle',
      'move', 'move_relative', 'press_key', 'scroll', 'type_text',
    ].map(name => [name, unbridgedComputerMethod(name)])),
  });
  // The upstream getState closes over the unsupported Sky proxy. Build the
  // browser portion from its public methods and keep native failures separate.
  const browserState = async () => !listBrowsers ? [] : Promise.all(
    (await listBrowsers({ emit: false })).map(async browser => ({
      ...browser, tabs: listTabs ? await listTabs({ browser: browser.id, emit: false }) : [],
    })),
  );
  const linuxState = async (options = {}) => {
    const [apps, browsers] = await Promise.allSettled([cua.listApps({ emit: false }), browserState()]);
    const errors = Object.entries({ 'Native apps': apps, Browsers: browsers })
      .filter(([, result]) => result.status === 'rejected')
      .map(([name, result]) => `${name}: ${String(result.reason)}`);
    return emit({ apps: apps.status === 'fulfilled' ? apps.value : [],
      browsers: browsers.status === 'fulfilled' ? browsers.value : [],
      ...(errors.length ? { errors } : {}),
    }, options);
  };
  cua.getState = linuxState;
  cua.initialize = linuxState;
  cua.getApp = async (app, options = {}) => {
    requireObject('getApp options', options);
    if (app && typeof app === 'object') {
      const id = app.windowId;
      if (!(typeof id === 'number' && Number.isSafeInteger(id) && id >= 0)
        && !(typeof id === 'string' && /^\d+$/.test(id) && BigInt(id) <= 18446744073709551615n)) {
        throw new Error('getApp requires an exact windowId from listWindows()');
      }
      app = `linux-window:${id}`;
    }
    requireApp('getApp', app);
    const unsupported = async () => { throw new Error('This native Linux Computer Use operation is not supported'); };
    let observedSnapshotId = null;
    const state = async stateOptions => {
      observedSnapshotId = null;
      const result = await call('get_app_state', app, { include_screenshot: false, ...axBackendOptions(stateOptions), ...(stateOptions?.compact === false ? { verbose: true } : {}) });
      observedSnapshotId = typeof result?.snapshot_id === 'string' && result.snapshot_id.length > 0 ? result.snapshot_id : null;
      return result;
    };
    const observedIndex = index => {
      if (!observedSnapshotId) throw new Error('Observe this app with getAXState before acting on an element index');
      return { element_index: index, snapshot_id: observedSnapshotId };
    };
    let previousAccessibilityState;
    let previousOverviewOverflow = false;
    const axText = (result, axOptions) => {
      const tree = Array.isArray(result.accessibility_tree) ? result.accessibility_tree : [];
      const safeWindowContext = sanitizeWindowContext(result.window_context);
      const accessibilityState = {
        // Projection loss must not hide changes in omitted nodes or clipped tails.
        accessibility_tree: result.accessibility_tree,
        accessibility_tree_raw_count: result.accessibility_tree_raw_count,
        window_context: safeWindowContext,
        accessibility_tree_truncated: result.accessibility_tree_truncated,
        accessibility_tree_note: result.accessibility_tree_note,
        accessibility_error: result.accessibility_error,
        window_error: result.window_error,
      };
      const signature = JSON.stringify(accessibilityState);
      const unchanged = !previousOverviewOverflow && axOptions?.disableDiffing !== true && axOptions?.compact !== false && signature === previousAccessibilityState;
      previousAccessibilityState = signature;
      previousOverviewOverflow = false;
      if (unchanged) {
        const repeated = {
          accessibility_tree_unchanged: true,
          screenshot_error: result.screenshot_error,
          screenshot: screenshotMetadataFor(result),
        };
        const clipped = clipField(repeated, 'screenshot_error');
        if (clipped) Object.assign(repeated, { projection_complete: false, clipped_fields: clipped });
        if (serializedBytes(repeated) > compactBudgetBytes) {
          previousOverviewOverflow = true;
          return JSON.stringify({
            accessibility_tree_unchanged: true, projection_complete: false, overflow: true,
            retrieval: 'app.getAXStateAndScreenshot({compact:false,emit:false})',
          });
        }
        return JSON.stringify(repeated);
      }
      const frame = {
        window_context: safeWindowContext,
        accessibility_tree_truncated: result.accessibility_tree_truncated,
        accessibility_tree_note: result.accessibility_tree_note,
        coordinates: { accessibility_bounds: 'screen', input: 'window-relative screenshot capture coordinates', guidance: 'Do not pass accessibility bounds directly to click or scroll; display scaling can differ. Use screenshot coordinate_width and coordinate_height.' },
        accessibility_error: result.accessibility_error,
        window_error: result.window_error,
        screenshot_error: result.screenshot_error,
        screenshot: screenshotMetadataFor(result),
      };
      if (axOptions?.compact === false) return JSON.stringify({ accessibility_tree: result.accessibility_tree, ...frame });

      const frameClipped = clipField(frame, 'accessibility_error') + clipField(frame, 'window_error') + clipField(frame, 'screenshot_error');
      // Collapsed menus can expose recent filenames even when their submenu
      // is invisible. Keep them out of the automatically displayed overview.
      const visibleTree = tree.filter(node =>
        typeof node.role !== 'string' || !node.role.endsWith('menu item') ||
        !Array.isArray(node.states) || node.states.includes('showing') || node.states.includes('focused'));
      const entries = visibleTree.map((node, position) => {
        const value = compactNode(node);
        const clipped = clipField(value, 'name') + clipField(value, 'description') +
          clipField(value.value, 'text') + clipField(value.text, 'content');
        const states = Array.isArray(node.states) ? node.states : [];
        const priority = states.includes('focused') ? 0 : node.supports_editable_text ? 1 :
          (Array.isArray(node.actions) && node.actions.length) || node.value ||
          states.some(state => ['selected', 'checked', 'expanded'].includes(state)) ? 2 : 3;
        return { value, clipped, priority, position };
      });
      const priorityCount = entries.filter(entry => entry.priority < 3).length;
      const retrieval = 'JSON.parse(await app.getAXState({compact:false,emit:false})).accessibility_tree.find(n => n.index === index)';
      const observation = (selected, overflow = false) => {
        const clipped = frameClipped + selected.reduce((sum, entry) => sum + entry.clipped, 0);
        return {
          ...(overflow ? {} : { accessibility_tree: selected.map(entry => entry.value), ...frame }),
          projection_complete: !overflow && selected.length === tree.length && clipped === 0,
          ...(overflow ? { overflow: true } : {}),
          clipped_fields: clipped,
          nodes: { emitted: selected.length, total: tree.length,
            ...(Number.isInteger(result.accessibility_tree_raw_count) ? { backend_raw: result.accessibility_tree_raw_count } : {}),
            ...(option(axOptions, 'maxNodes', 'max_nodes') === undefined ? {} : { requested_max_nodes: option(axOptions, 'maxNodes', 'max_nodes') }),
            ...(option(axOptions, 'maxDepth', 'max_depth') === undefined ? {} : { requested_max_depth: option(axOptions, 'maxDepth', 'max_depth') }),
          },
          ...(selected.length < tree.length || overflow ? { omitted: {
            count: tree.length - selected.length,
            priority_count: priorityCount - selected.filter(entry => entry.priority < 3).length,
            retrieval,
          } } : {}),
        };
      };
      // Keep mandatory context intact, or explicitly refuse an oversized overview.
      if (serializedBytes(observation([])) > compactBudgetBytes) {
        previousOverviewOverflow = true;
        return JSON.stringify(observation([], true));
      }
      const selected = [];
      for (const entry of entries.sort((a, b) => a.priority - b.priority || a.position - b.position)) {
        const candidate = [...selected, entry];
        if (serializedBytes(observation(candidate)) <= compactBudgetBytes) selected.push(entry);
      }
      selected.sort((a, b) => a.position - b.position);
      return JSON.stringify(observation(selected));
    };
    const point = (targetPoint) => {
      if (typeof targetPoint === 'number') throw new Error('Linux element-index actions are not supported; use window-relative [x,y] coordinates');
      if (!Array.isArray(targetPoint) || targetPoint.length !== 2 || !targetPoint.every(Number.isInteger)) throw new Error('Linux native input requires integer window-relative coordinates');
      return { x: targetPoint[0], y: targetPoint[1] };
    };
    const target = {
      getAXState: async (axOptions = {}) => emit(axText(await state(axOptions), axOptions), axOptions),
      getScreenshot: async (shotOptions = {}) => emitScreenshot(await call('screenshot', app, screenshotBackendOptions(shotOptions)), shotOptions),
      getAXStateAndScreenshot: async (combinedOptions = {}) => {
        // Capture raises the target first, so the passive AX observation sees
        // its resulting window state. Failed capture is reported, never retried.
        let capture;
        try { capture = await call('screenshot', app, screenshotBackendOptions(combinedOptions)); }
        catch (error) { capture = { screenshot_error: error.message }; }
        const result = { ...await state(combinedOptions), ...capture };
        return { state: emit(axText(result, combinedOptions), combinedOptions), ...(result.screenshot ? { screenshot: await emitScreenshot(result, combinedOptions) } : {}) };
      },
      activate: () => call('activate_window', app, {}),
      move: (x, y) => call('move_window', app, { x, y }),
      resize: (width, height) => call('resize_window', app, { width, height }),
      click: (location, clickOptions = {}) => typeof location === 'number'
        ? call('click', app, observedIndex(location))
        : call('click', app, { ...point(location), button: clickOptions.mouseButton ?? 'left', click_count: clickOptions.clickCount ?? 1, relative: true }),
      pressKey: key => call('press_key', app, { key }),
      typeText: (text, options = {}) => call('type_text', app, {
        text,
        ...(options.elementIdentifier === undefined ? {} : {
          element_identifier: options.elementIdentifier,
          snapshot_id: observedSnapshotId ?? undefined,
        }),
      }),
      scroll: (location, direction, pages = 1) => call('scroll', app, { ...point(location), direction, pages, relative: true }),
      paste: async (text, pasteOptions = {}) => {
        if (pasteOptions.format && pasteOptions.format !== 'text') return unsupported();
        return call('type_text', app, { text });
      },
      setValue: (elementIndex, value) => call('set_value', app, { ...observedIndex(elementIndex), value }),
      performSecondaryAction: (elementIndex, action) => call('perform_action', app, { ...observedIndex(elementIndex), action }),
      drag: unsupported, selectText: unsupported,
    };
    emit('Linux native app APIs: getAXState({disableDiffing?,compact?,maxNodes?,maxDepth?}), getScreenshot({maxWidth?,maxHeight?,maxBytes?,scale?,format?,quality?}), getAXStateAndScreenshot() with both option sets, activate(), move(x,y), resize(width,height), click(elementIndex), click([x,y], {mouseButton?,clickCount?}), setValue(elementIndex,value), performSecondaryAction(elementIndex,action), pressKey(key), typeText(text), scroll([x,y], direction, pages?), paste(text). AX state is compact and unchanged compact projections are suppressed by default; pass disableDiffing:true for a fresh compact tree or compact:false for full backend node metadata. Compact editable_text:true means AT-SPI EditableText is available; an editable token in states alone does not. Screenshot APIs bring the selected window forward and emit images themselves; getAXState() remains passive. Click/scroll coordinates are window-relative in the reported screenshot coordinate_width/coordinate_height space; screenshots may be downscaled. Accessibility bounds are screen coordinates and must not be passed directly to click or scroll; display scaling can differ. Native window_context retains only safe geometry/targeting metadata (pass {emit:false} to suppress auto-emission on selection). Window-relative app.drag, rich paste, and selectText are unsupported; desktop-coordinate cua.drag(app,{start_x,start_y,end_x,end_y}) requires a pointer_drag lease and exact focused window. Every headed mutation requires the matching explicit cua.acquire_ui_lease(...) transaction and immediate cua.release_ui_lease(leaseId).', options);
    emit('Compact AX JSON is limited to 32768 UTF-8 bytes. projection_complete describes only this projection; omitted and clipped_fields report lost detail. Focused, editable and actionable nodes have priority. Retrieve omitted detail without emitting the full tree: const full = JSON.parse(await app.getAXState({compact:false,emit:false})); full.accessibility_tree.find(n => n.index === index). Backend traversal and text limits still apply. overflow:true requires full retrieval before relying on window context.', options);
    await target.getAXState(options);
    return target;
  };
  emit('Linux protected Computer Use APIs are available through cua.listApps() or its exact cua.listWindows() alias, cua.getApp(stringId,{emit?}), cua.screenshot(app,options?), cua.focused_window(), cua.activate_window(app), cua.move_window(app,{x,y}), cua.resize_window(app,{width,height}), cua.drag(app,{start_x,start_y,end_x,end_y}), cua.prepare_text_input_backend(), cua.acquire_ui_lease({purpose,ttl_ms?}), cua.ui_lease_status(), cua.release_ui_lease(leaseId), cua.resume_ui_after_human_control(), cua.recover_human_control_notification(), cua.get_app_state(app,options?), cua.click(app,selectorOrCoordinates), cua.perform_action(app,selector), cua.set_value(app,selector), cua.prepare_pointer_scroll(app), and cua.submit_text_transaction(app,parameters). Bulk insertion is exposed through cua.bulk_text_inspect(app,{context,editor,range_start,range_end,include_text?,max_characters?}) using the exact linux-window:<id> window id from listWindows, cua.bulk_text_prepare(app,{operation_id,mode,total_bytes,range_start,range_end,replace_authorized?,expected_text_sha256,expected_character_count,expected_caret_offset?,expected_selections,expected_range_sha256,context,editor,save_for_readback?}) or the Sublime form with provider:"sublime", file_path, and no context/editor, bounded cua.bulk_text_append({stage_id,index,text}) chunks, exactly one cua.bulk_text_commit(app,{stage_id}), and cua.bulk_text_discard(app,{stage_id}). A commit accepts either a target-owned TextTransaction1 adapter or a Text+Component ordinary editor such as a browser field; use a semantic_app_action lease for the practical route. The practical route requires the exact field already focused (focus it with a verified pointer action), sets and verifies the exact authorized caret/selection, rechecks focus/draft immediately before delivery, uses one exact private clipboard payload with bounded opaque text snapshot/restore for the replacement; no layout-sensitive keysym typing is used, never returns or logs the previous/payload contents, leaves a detected concurrent clipboard change intact, but its check and restore are not atomic and a later clipboard change can still be overwritten; reports non-text format/restore limitations, verifies full readback, never presses Enter or Send, retires uncertain delivery, and is not atomic. Editable targets without either route are refused before mutation and must not be treated as inserted; set_value and press_key are not substitutes. Sublime build 4215 uses the same host-staged path with cua.bulk_text_inspect/prepare/append/commit and `provider: "sublime"` plus an absolute `file_path` instead of context/editor selectors; it requires an exact focused target frame showing that file plus a clean on-disk baseline, uses window-scoped Select All/Paste/optional Save accessibility menu actions (no global subl CLI), allows another Sublime window to remain open when that target frame is exact, supports append, insert, or explicit whole-document replace, never sends Enter/Send, does not autosave unless `save_for_readback=true` is explicitly set in prepare, waits for the modified-document indicator before Save or clipboard restoration, and reports uncertainty while leaving the clipboard offer in place if it is not observed. Without an authorized save, selection and readback remain unverified. Use the exact string id returned by listApps/listWindows; numeric windowId objects are unsupported, and cua.computer is not bridged on Linux. Complete discovery before lease acquisition; keep the bound recheck, one bounded mutation, result inspection, and release in the same JavaScript invocation. While paused, call cua.resume_ui_after_human_control() through the owning backend every five seconds while the task is active; the backend also checks automatically. It cannot mint consent and remains paused without the native one-time Resume decision. Keep waiting after Keep control or no decision, and perform no headed action while paused. Do not ask the user to type resumed or reply in the task, because that physical input can immediately create another pause. cua.ui_lease_status() observes state but does not consume the decision. After a successful clear or no_pause if the backend consumed Resume, acquire exactly one fresh lease to reconcile the native latch, release it, rediscover task, window, focus, layout, and accessibility state, and continue from a safe checkpoint. Never replay an input whose delivery is uncertain.');
  emit('For VS Code and Sublime Text, including unsaved tabs, use the optional editor adapters shipped in editor-adapters/. In the focused editor, choose Codex: Bind Current Editor Buffer from the context menu or Command Palette and return focus to that tab. Use its displayed buffer ID privately. Call cua.bulk_text_inspect(app,{provider:"editor_buffer",buffer_id,range_start,range_end,include_text?,max_characters?}) with the exact window. Pass the same provider and buffer ID plus the inspection proofs to cua.bulk_text_prepare, without context, editor, snapshot_id or file_path. Append and commit under a bulk_text_insert lease. The editor owns mutation and full readback, without saving or using the clipboard. Rebind after a revision change. If the command is missing, the adapter must be enabled in the target editor profile before this route is available.');
  emit('For a single-caret insertion into an explicitly bound VS Code or Sublime Text tab, prefer cua.editor_write(app,{text}). Focus the exact linux-window target and bind its intended tab first. The host finds one adapter owned by the focused editor process, takes the write lease, and checks the initial draft, selection and complete result. No buffer ID, clipboard or save is needed. It refuses nonempty selections and returns an uncertain result if delivery cannot be verified; never replay an uncertain write. The staged route remains available for an explicitly authorized range replacement.');
  return cua;
}
