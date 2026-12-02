const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');

test('native client preserves browser inventory and binds native actions to selected app', async () => {
  const { installLinuxComputerUse } = await import('./native-client.mjs');
  const { validateNativeRequest } = await import('./native-protocol.mjs');
  const calls = [];
  const writes = [];
  const original = globalThis.nodeRepl;
  globalThis.nodeRepl = { write(value) { writes.push(value); }, rpc: async (service, request) => {
    calls.push([service, request]);
    if (request.method === 'list_apps') return [{ id: 'org.example.Editor', isRunning: true }];
    if (request.method === 'get_app_state') return { snapshot_id: 'fixture-snapshot', accessibility_tree: [{ name: 'Document' }] };
    return { ok: true };
  }};
  try {
    const cua = {
      listBrowsers: async () => [{ id: 'iab' }],
      listTabs: async () => [],
      listWindows: async () => { throw new TypeError('T.list_windows is not a function'); },
      computer: {},
    };
    installLinuxComputerUse(cua);
    assert.ok(writes.some(value => typeof value === 'string' &&
      value.includes('a later clipboard change can still be overwritten')),
    'the agent-facing guidance describes the non-atomic clipboard race');
    const expected = {
      apps: [{ id: 'org.example.Editor', isRunning: true }],
      browsers: [{ id: 'iab', tabs: [] }],
    };
    assert.deepEqual(await cua.getState({ emit: false }), expected);
    assert.deepEqual(await cua.initialize({ emit: false }), expected);
    const beforeSilentInventory = writes.length;
    assert.deepEqual(await cua.listWindows({ emit: false }), expected.apps);
    assert.equal(writes.length, beforeSilentInventory);
    assert.deepEqual(calls.at(-1), ['sky', { method: 'list_apps', params: {} }]);
    await cua.listWindows();
    assert.deepEqual(writes.at(-1), expected.apps);
    assert.throws(() => validateNativeRequest({ method: 'list_windows' }), /not supported/);
    assert.throws(() => cua.computer.launch_app({ app: 'org.example.Editor' }),
      /cua\.computer\.launch_app is not bridged on Linux/);
    const selectedWindow = await cua.getApp({ windowId: 22 });
    await selectedWindow.pressKey('ESC');
    assert.deepEqual(calls.at(-1), ['sky', { method: 'press_key', app: 'linux-window:22', params: { key: 'ESC' } }]);
    assert.deepEqual(await cua.acquire_ui_lease({ purpose: 'pointer_click', ttl_ms: 1000 }), { ok: true });
    assert.deepEqual(calls.at(-1), ['sky', { method: 'acquire_ui_lease', params: { purpose: 'pointer_click', ttl_ms: 1000 } }]);
    await cua.release_ui_lease('lease-1');
    assert.deepEqual(calls.at(-1), ['sky', { method: 'release_ui_lease', params: { lease_id: 'lease-1' } }]);
    const app = await cua.getApp('org.example.Editor');
    assert.throws(() => cua.perform_action({ element_index: 4 }), /app/i);
    assert.throws(() => cua.set_value({ element_index: 4, value: 'x' }), /app/i);
    await cua.perform_action('linux-window:22', { element_index: 4, snapshot_id: 'fixture-snapshot' });
    assert.deepEqual(calls.at(-1), ['sky', { method: 'perform_action', app: 'linux-window:22', params: { element_index: 4, snapshot_id: 'fixture-snapshot' } }]);
    await cua.set_value('linux-window:22', { element_index: 4, snapshot_id: 'fixture-snapshot', value: 'x' });
    assert.deepEqual(calls.at(-1), ['sky', { method: 'set_value', app: 'linux-window:22', params: { element_index: 4, snapshot_id: 'fixture-snapshot', value: 'x' } }]);
    assert.throws(() => validateNativeRequest({ method: 'set_value', app: 'linux-window:22', params: { element_index: 4, value: 'x' } }), /snapshot_id/);
    await app.click(4);
    assert.deepEqual(calls.at(-1), ['sky', { method: 'click', app: 'org.example.Editor', params: { element_index: 4, snapshot_id: 'fixture-snapshot' } }]);
    await app.click([2, 3]);
    assert.deepEqual(calls.at(-1), ['sky', { method: 'click', app: 'org.example.Editor', params: { x: 2, y: 3, button: 'left', click_count: 1, relative: true } }]);
    await app.performSecondaryAction(5, 'click');
    assert.deepEqual(calls.at(-1), ['sky', { method: 'perform_action', app: 'org.example.Editor', params: { element_index: 5, snapshot_id: 'fixture-snapshot', action: 'click' } }]);
    const before = calls.length;
    await assert.rejects(app.drag({ x: 1, y: 2 }, { x: 3, y: 4 }), /not supported/);
    await assert.rejects(app.paste('x', { format: 'html' }), /not supported/);
    assert.equal(calls.length, before);
  } finally { globalThis.nodeRepl = original; }
});

test('native element actions retain the selected app and reject a replaced observation', async () => {
  const { installLinuxComputerUse } = await import('./native-client.mjs');
  const { validateNativeRequest } = await import('./native-protocol.mjs');
  const original = globalThis.nodeRepl;
  let current = null, sequence = 0;
  const mutations = [];
  globalThis.nodeRepl = { write() {}, async rpc(_service, request) {
    validateNativeRequest(request);
    if (request.method === 'get_app_state') {
      current = { app: request.app, id: `snapshot-${++sequence}` };
      return { snapshot_id: current.id, accessibility_tree: [] };
    }
    if (['set_value', 'perform_action', 'click'].includes(request.method)) {
      if (request.app !== current.app || request.params.snapshot_id !== current.id) throw Error('snapshot replaced');
      mutations.push(request);
      return { ok: true };
    }
    return { ok: true };
  } };
  try {
    const cua = {}; installLinuxComputerUse(cua);
    const first = await cua.getApp('linux-window:11');
    const second = await cua.getApp('linux-window:22');
    await assert.rejects(first.setValue(3, 'wrong window'), /snapshot replaced/);
    await assert.rejects(first.performSecondaryAction(3, 'click'), /snapshot replaced/);
    await assert.rejects(first.click(3), /snapshot replaced/);
    assert.equal(mutations.length, 0);
    await second.setValue(3, 'right window');
    assert.equal(mutations[0].app, 'linux-window:22');
    assert.equal(mutations[0].params.snapshot_id, current.id);
  } finally { globalThis.nodeRepl = original; }
});

test('trusted service validates requests before backend launch', async () => {
  const { handleRpc } = await import('./native-service.mjs');
  await assert.rejects(handleRpc({ method: 'launch_app', app: 'editor', params: {} }), /not supported/);
  await assert.rejects(handleRpc({ method: 'click', app: 'editor', params: { window_id: 22 } }), /parameter/);
  for (const params of [
    {max_nodes:0}, {max_nodes:10001}, {max_depth:-1}, {max_depth:65},
    {max_width:0}, {max_height:4097}, {max_bytes:1023}, {max_bytes:4194305},
    {scale:0}, {scale:1.1}, {format:'webp'}, {quality:0}, {quality:96},
  ]) {
    const method = Object.keys(params)[0].startsWith('max_n') || Object.hasOwn(params, 'max_depth') ? 'get_app_state' : 'screenshot';
    await assert.rejects(handleRpc({method, app:'editor', params}), /Invalid native/);
  }
  const context = {role:'dialog', name:'Composer'};
  const editor = {role:'text', name:'Message'};
  await assert.rejects(handleRpc({ method:'bulk_text_inspect', app:'editor', params:{context, editor, range_start:0, range_end:0} }), /exact linux-window/);
  await assert.rejects(handleRpc({ method:'bulk_text_inspect', app:'linux-window:22', params:{context:{states:['focused']}, editor, range_start:0, range_end:0} }), /Invalid native context selector/);
  await assert.rejects(handleRpc({ method:'bulk_text_append', params:{stage_id:'a'.repeat(32), index:0, text:'x'.repeat(65537)} }), /Invalid native chunk/);
  await assert.rejects(handleRpc({ method:'bulk_text_commit', params:{stage_id:'not-a-stage'} }), /Invalid native stage_id/);
  await assert.rejects(handleRpc({ method:'bulk_text_prepare', app:'linux-window:22', params:{context, editor, operation_id:'bad/op'} }), /Invalid native bulk text operation/);
});

test('the host protocol accepts only the payload-free keyboard setup call', async () => {
  const { validateNativeRequest } = await import('./native-protocol.mjs');
  assert.deepEqual(validateNativeRequest({ method: 'prepare_text_input_backend', params: {} }),
    { method: 'prepare_text_input_backend', app: undefined, params: {} });
  assert.throws(() => validateNativeRequest({ method: 'prepare_text_input_backend', params: { text: 'x' } }),
    /Unsupported native operation parameter/);
});

test('Sublime staging protocol binds an exact window without an inline payload', async () => {
  const { validateNativeRequest } = await import('./native-protocol.mjs');
  const inspect = { provider: 'sublime', file_path: '/tmp/fixture.py', range_start: 0, range_end: 0 };
  assert.deepEqual(validateNativeRequest({ method: 'bulk_text_inspect', app: 'linux-window:22', params: inspect }),
    { method: 'bulk_text_inspect', app: 'linux-window:22', params: inspect });
  for (const params of [
    { ...inspect, file_path: 'relative.py' },
    { ...inspect, context: { role: 'dialog' } },
    { ...inspect, provider: 'other' },
  ]) {
    assert.throws(() => validateNativeRequest({ method: 'bulk_text_inspect', app: 'linux-window:22', params }),
      /Invalid native/);
  }
  const prepare = {
    operation_id: 'sublime-1', mode: 'append', total_bytes: 1,
    range_start: 0, range_end: 0, replace_authorized: false,
    expected_text_sha256: 'a'.repeat(64), expected_character_count: 0,
    expected_range_sha256: 'b'.repeat(64), expected_caret_offset: null, expected_selections: [],
    provider: 'sublime', file_path: '/tmp/fixture.py', save_for_readback: false,
  };
  assert.deepEqual(validateNativeRequest({ method: 'bulk_text_prepare', app: 'linux-window:22', params: prepare }),
    { method: 'bulk_text_prepare', app: 'linux-window:22', params: prepare });
  assert.throws(() => validateNativeRequest({
    method: 'bulk_text_prepare', app: 'linux-window:22',
    params: { ...prepare, context: { role: 'dialog' } },
  }), /Invalid native Sublime bulk target/);
  assert.throws(() => validateNativeRequest({ method: 'sublime_text_transaction', app: 'linux-window:22', params: {} }),
    /not supported/);
});

test('private Sublime staging uses a 0600 opaque file and no payload arguments', async () => {
  const { readFile, stat } = require('node:fs/promises');
  const { sublimeTransactionArgs, withPrivateSublimeStage } = await import('./native-backend-service.mjs');
  const payload = 'private-🚀-payload';
  let observed;
  await withPrivateSublimeStage(payload, async staged => {
    observed = staged;
    const info = await stat(staged.path);
    assert.equal(info.mode & 0o077, 0);
    assert.equal(await readFile(staged.path, 'utf8'), payload);
  });
  await assert.rejects(stat(observed.path));
  const args = sublimeTransactionArgs({
    operationId: 'op-1',
    text: payload,
    target: { app: 'linux-window:22', filePath: '/tmp/private-fixture.py' },
    attributes: {
      mode: 'append', rangeStart: 0, rangeEnd: 0, replaceAuthorized: false,
      expectedTextSha256: 'a'.repeat(64), expectedCharacterCount: 0,
      expectedRangeSha256: 'b'.repeat(64), saveForReadback: false,
    },
    stagedPath: observed.path,
  });
  assert.equal(JSON.stringify(args).includes(payload), false);
  assert.equal(args.staged_sha256, require('node:crypto').createHash('sha256').update(payload).digest('hex'));
  assert.equal(args.save_for_readback, false);
});

test('trusted service answers the official Linux Sky setup handshake without launching the backend', async () => {
  const { createNativeService } = await import('./native-service.mjs');
  const service = createNativeService({ connect: () => assert.fail('setup must not connect to the host bridge') });
  assert.deepEqual(await service.handleRpc({ type: 'setup' }), {
    target: 'linux',
    methods: [],
  });
  assert.deepEqual(await service.handleRpc({ type: 'setup', window_protocol_version: 1 }), {
    target: 'linux',
    methods: [],
  });
  await assert.rejects(service.handleRpc({ type: 'setup', window_protocol_version: 2 }), /Unsupported native operation parameter/);
  await assert.rejects(service.handleRpc({ type: 'setup', window_protocol_version: 1, args: [] }), /Unsupported native operation parameter/);
});

test('trusted service uses the native-pipe host bridge and accepts fragmented responses', async () => {
  const { createNativeService } = await import('./native-service.mjs');
  class FakeConnection extends EventEmitter {
    writes = [];
    ended = false;
    write(data) {
      this.writes.push(Buffer.from(data));
      const request = JSON.parse(Buffer.from(data).toString('utf8'));
      const response = Buffer.from(`${JSON.stringify({ id: request.id, result: [{ id: 'linux-window:22', isRunning: true }] })}\n`);
      queueMicrotask(() => {
        this.emit('data', response.subarray(0, 7));
        this.emit('data', response.subarray(7));
      });
    }
    end() { this.ended = true; }
  }
  const connection = new FakeConnection();
  const service = createNativeService({ connect: async () => connection, timeoutMs: 1000 });
  const apps = await service.handleRpc({ method: 'list_apps' });
  assert.deepEqual(apps, [{ id: 'linux-window:22', isRunning: true }]);
  assert.deepEqual(JSON.parse(Buffer.concat(connection.writes).toString('utf8')).input, { method: 'list_apps' });
  service.shutdown();
  assert.equal(connection.ended, true);
});

test('default trusted service reads only the privileged NodeREPL socket context', async () => {
  const { createNativeService } = await import('./native-service.mjs');
  const original = globalThis.nodeRepl;
  const connection = new EventEmitter();
  connection.writes = [];
  connection.end = () => {};
  connection.write = data => {
    connection.writes.push(Buffer.from(data));
    const { id } = JSON.parse(Buffer.from(data).toString('utf8'));
    queueMicrotask(() => connection.emit('data', Buffer.from(`${JSON.stringify({ id, result: [] })}\n`)));
  };
  let requestedPath;
  const threadId = '00000000-0000-7000-8000-000000000001';
  const turnId = '00000000-0000-7000-8000-000000000002';
  globalThis.nodeRepl = {
    env: { CODEX_LINUX_CUA_HOST_SOCKET: '/run/user/1000/codex-desktop/computer-use-native.sock' },
    nativePipe: { createConnection: async value => { requestedPath = value; return connection; } },
    requestMeta: { threadId, turnId, ignored: 'not-forwarded' },
  };
  try {
    assert.deepEqual(await createNativeService().handleRpc({ method: 'list_apps', request_meta: { threadId: 'spoofed' } }), []);
    assert.equal(requestedPath, globalThis.nodeRepl.env.CODEX_LINUX_CUA_HOST_SOCKET);
    const message = JSON.parse(Buffer.concat(connection.writes).toString('utf8'));
    assert.deepEqual(message.requestMeta, { threadId, turnId });
    assert.deepEqual(message.input.request_meta, { threadId: 'spoofed' });
  } finally { globalThis.nodeRepl = original; }
});

test('trusted service resolves the exact active NodeREPL execution when service metadata is absent', async t => {
  const { resolveTrustedRequestMeta } = await import('./native-service.mjs');
  const { chmod, mkdir, mkdtemp, rm, symlink, writeFile } = require('node:fs/promises');
  const { join } = require('node:path');
  const { tmpdir } = require('node:os');
  const root = await mkdtemp(join(tmpdir(), 'native-active-exec-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const parentPid = 4100;
  const kernelPid = 4101;
  const execId = '90d2f820-2563-4c37-ae33-6460d52ca70d';
  const sessionId = '00dc7289-3600-7000-8000-000000000009';
  const record = {
    version: 1, execId, sessionId,
    turnId: '00000000-0000-7000-8000-000000000002',
    sandbox: 'none', nodeReplPid: parentPid, kernelPid, startedAtMs: Date.now(),
  };
  const writeRecord = async (name, value = record) => {
    const target = join(root, name);
    await writeFile(target, JSON.stringify(value), { mode: 0o644 });
    await chmod(target, 0o644);
  };
  const resolve = (overrides = {}) => resolveTrustedRequestMeta({
    runtime: { env: {} }, environment: { NODE_REPL_ACTIVE_EXEC_REGISTRY_DIR: root }, parentPid,
    readParentPid: async pid => pid === kernelPid ? parentPid : undefined,
    ...overrides,
  });

  await writeRecord(`${execId}.json`);
  assert.deepEqual(await resolve(), { threadId: sessionId, turnId: record.turnId });
  assert.deepEqual(await resolve({
    runtime: { requestMeta: { threadId: sessionId } },
  }), { threadId: sessionId, turnId: record.turnId }, 'a direct thread id adopts only its own active turn');
  const fallbackHome = join(root, 'owner');
  const fallbackRegistry = join(fallbackHome, '.codex', 'node_repl', 'active_execs');
  await mkdir(fallbackRegistry, { recursive: true });
  await writeFile(join(fallbackRegistry, `${execId}.json`), JSON.stringify(record), { mode: 0o644 });
  assert.deepEqual(await resolve({
    environment: { HOME: fallbackHome },
  }), { threadId: sessionId, turnId: record.turnId }, 'HOME fallback uses the same active-exec contract');
  assert.equal(await resolve({ readParentPid: async () => parentPid + 1 }), undefined);

  const secondId = 'e620a761-98cb-45de-adb7-aa768d1b778d';
  await writeRecord(`${secondId}.json`, { ...record, execId: secondId });
  assert.equal(await resolve(), undefined, 'two live executions for one NodeREPL must be ambiguous');

  await rm(join(root, `${secondId}.json`));
  await symlink(join(root, `${execId}.json`), join(root, 'ed57952e-9bc1-47ad-b103-05082511ab5d.json'));
  assert.deepEqual(await resolve(), { threadId: sessionId, turnId: record.turnId }, 'symlinked records must not participate');
});

const { mkdtemp, writeFile, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
async function fixture(t, { windowId, structured = false, capture = false, captureError = false, captureMalformed } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'native-mcp-'));
  const script = join(dir, 'backend.cjs');
  const log = join(dir, 'requests.jsonl');
  await writeFile(script, `
const readline = require('node:readline');
let initialized = false, focused = false;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const r = JSON.parse(line);
  const reply = result => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result})+'\\n');
  if(r.method === 'initialize') return reply({protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}});
  if(r.method === 'notifications/initialized') { initialized=true; return; }
  if(!initialized) process.exit(9);
  const {name,arguments:a} = r.params;
  // The host pages a tree from the backend's cache; that read is not a desktop call.
  if(name === 'get_tree_page') return reply({structuredContent:{nodes:[],offset:a.offset,next_offset:null,node_count:1,message:''},content:[]});
  require('node:fs').appendFileSync(${JSON.stringify(log)}, line+'\\n');
  if (${capture}) {
    if(name === 'get_app_state') return reply({content:[{type:'text',text:JSON.stringify({accessibility_tree:[{name:'Document'}],window_context:{focused},...(a.include_screenshot ? {screenshot_error:'requested window is not focused'} : {})})}]});
    if(name === 'screenshot') {
      if(${captureError}) return reply({isError:true,content:[{type:'text',text:'requested window could not be focused exactly'}]});
      focused = true;
      return reply({content:[{type:'image',mimeType:'image/png',data:'AQID'},{type:'text',text:JSON.stringify({width:100,height:50,coordinate_width:200,coordinate_height:100,cropped_to_window:${captureMalformed !== 'uncropped'},scale:0.5})}].filter(item => !(${captureMalformed === 'missing-image'} && item.type === 'image'))});
    }
    return reply({isError:true,content:[{type:'text',text:'unexpected operation'}]});
  }
  if(a.text === 'exit') process.exit(7);
  if(a.text === 'tool-error') return reply({isError:true,content:[{type:'text',text:'denied by backend'}]});
  if(a.window_id === 99) return reply({structuredContent:{window_error:'window no longer exists',accessibility_tree:[]},content:[]});
  if(a.text === 'malformed') return process.stdout.write('garbage\\n');
  if(a.text === 'hang') return;
  if(a.text === 'action-error') return reply({structuredContent:{ok:false,message:'focus changed'},content:[]});
  if(name === 'acquire_ui_lease' && a.ttl_ms === 999) return reply({structuredContent:{ok:false,status_code:'held_by_other_process',available:false,message:'lease unavailable'},content:[]});
  const windowId = ${JSON.stringify(windowId ?? null)};
  if(windowId !== null) {
    // Construct numeric tokens from strings so the fixture cannot round them.
    const raw = name === 'list_windows'
      ? '{"windows":[{"window_id":'+windowId+',"title":"Document","app_id":"editor","focused":true}]}'
      : '{"ok":true,"window_id":'+windowId+',"received":'+JSON.stringify(line)+'}';
    if(${structured}) return process.stdout.write('{"jsonrpc":"2.0","id":'+r.id+',"result":{"structuredContent":'+raw+'}}'+'\\n');
    return reply({content:[{type:'text',text:raw}]});
  }
  let data = name === 'list_windows' ? {windows:[{window_id:22,title:'Document',app_id:'editor',focused:true}]} : {ok:true,name,arguments:a};
  reply({content:[{type:'text',text:JSON.stringify(data)}]});
});
`);
  const { createNativeBackendService } = await import('./native-backend-service.mjs');
  const service = createNativeBackendService({ command: process.execPath, args: [script], timeoutMs: 1000 });
  t.after(async () => { service.shutdown(); await rm(dir, {recursive:true,force:true}); });
  return { ...service, readCalls: async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line, (key, value, context) => key === 'window_id' ? context.source : value).params) };
}

test('MCP initialization, exact window IDs, targeted inputs and desktop inputs', async t => {
  const service = await fixture(t);
  const requestMeta = { threadId: '00000000-0000-7000-8000-000000000001' };
  const call = input => service.handleRpc(input, requestMeta);
  assert.deepEqual(await call({method:'list_apps'}), [{id:'linux-window:22',displayName:'editor',title:'Document',isRunning:true,focused:true}]);
  const result = await call({method:'click',app:'linux-window:22',params:{x:2,y:3,relative:true},request_meta:{threadId:'spoofed'}});
  assert.deepEqual(result.arguments, {x:2,y:3,relative:true,window_id:22});
  const semantic = await call({method:'click',app:'linux-window:22',params:{element_index:4}});
  assert.deepEqual(semantic.arguments, {element_index:4,window_id:22});
  const lease = await call({method:'acquire_ui_lease',params:{purpose:'pointer_click',ttl_ms:1000}});
  assert.deepEqual(lease.arguments, {purpose:'pointer_click',ttl_ms:1000});
  const action = await call({method:'perform_action',app:'linux-window:22',params:{element_index:5,action:'click',snapshot_id:'snapshot-1'}});
  assert.deepEqual(action.arguments, {element_index:5,action:'click',snapshot_id:'snapshot-1',window_id:22});
  const zero = await call({method:'click',app:'linux-window:0',params:{x:2,y:3}});
  assert.equal(zero.arguments.window_id, 0);
  const desktop = await call({method:'press_key',params:{key:'ESC'}});
  assert.deepEqual(desktop.arguments, {key:'ESC'});
  const calls = await service.readCalls();
  assert.ok(calls.every(entry => entry._meta?.threadId === requestMeta.threadId),
    'the isolated backend must forward only the host-validated request-bound thread id');
  assert.ok(calls.every(entry => entry._meta?.threadId !== 'spoofed'),
    'the isolated backend must not accept spoofed request metadata');
});

async function bulkFixture(t, { commitError = false, practical = false, keyboardAvailable = practical } = {}) {
  const { mkdtemp, writeFile, readFile, rm } = require('node:fs/promises');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'native-bulk-'));
  const script = join(dir, 'backend.cjs');
  const log = join(dir, 'requests.jsonl');
  const draft = 'Existing draft';
  await writeFile(script, `
const crypto = require('node:crypto');
const readline = require('node:readline');
const sha = value => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
const draft = ${JSON.stringify(draft)};
let initialized = false;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const r = JSON.parse(line);
  const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: r.id, result }) + '\\n');
  if (r.method === 'initialize') return reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'bulk-fixture', version: '1' } });
  if (r.method === 'notifications/initialized') { initialized = true; return; }
  if (!initialized) process.exit(9);
  const { name, arguments: a } = r.params;
  require('node:fs').appendFileSync(${JSON.stringify(log)}, line + '\\n');
  if (name === 'editable_text_state') {
    const content = [...draft].slice(a.range_start, a.range_end).join('');
    return reply({ structuredContent: {
      ok: true, implemented: true, action: 'editable_text_state', message: 'fixture',
      text_sha256: sha(draft), character_count: [...draft].length, caret_offset: [...draft].length,
      selections: [], range_start: a.range_start, range_end: a.range_end, range_sha256: sha(content),
      target_owned_transaction: ${!practical},
      practical_write_available: ${practical},
      write_route: ${practical ? "'selection_paste'" : "undefined"},
    }, content: [] });
  }
  if (name === 'prepare_text_input_backend') {
    return reply({ structuredContent: { ok: true, available: ${keyboardAvailable} }, content: [] });
  }
  if (name === 'insert_text_transaction') {
    if (${commitError === 'reject'}) {
      return reply({ isError: true, structuredContent: {
        ok: false, implemented: true, action: 'insert_text_transaction', message: 'fixture rejected the commit',
        delivered: false, retired: true, commit_unknown: false, target_owned_transaction: true,
      }, content: [{ type: 'text', text: 'fixture rejected the commit' }] });
    }
    if (${commitError === 'unknown'}) {
      return reply({ isError: true, structuredContent: {
        ok: false, implemented: true, action: 'insert_text_transaction', message: 'fixture commit unknown',
        delivered: false, retired: true, commit_unknown: true, target_owned_transaction: true,
      }, content: [{ type: 'text', text: 'fixture commit unknown' }] });
    }
    return reply({ structuredContent: {
      ok: true, implemented: true, action: 'insert_text_transaction', message: 'fixture commit',
      delivered: true, retired: true, commit_unknown: false, mode: a.mode,
      range_start: a.range_start, range_end: a.range_end, text_characters: 1, text_bytes: 1,
      target_owned_transaction: true,
    }, content: [] });
  }
  return reply({ isError: true, content: [{ type: 'text', text: 'unexpected operation ' + name }] });
});
`);
  const { createNativeBackendService } = await import('./native-backend-service.mjs');
  const service = createNativeBackendService({ command: process.execPath, args: [script], timeoutMs: 2000 });
  t.after(async () => { service.shutdown(); await rm(dir, { recursive: true, force: true }); });
  return { ...service, readCalls: async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line).params) };
}

test('bulk text host boundary stages chunks and forwards one target-owned commit', async t => {
  const service = await bulkFixture(t);
  const draft = 'Existing draft';
  const sha = value => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
  const chars = value => [...value].length;
  const context = { role: 'dialog', name: 'Composer' };
  const editor = { role: 'text', name: 'Message' };
  const meta = {
    threadId: '00000000-0000-7000-8000-000000000001',
    turnId: '00000000-0000-7000-8000-000000000002',
  };
  const prepared = await service.handleRpc({
    method: 'bulk_text_prepare', app: 'linux-window:22', params: {
      operation_id: 'draft-1', mode: 'append', total_bytes: 4,
      range_start: chars(draft), range_end: chars(draft), replace_authorized: false,
      expected_text_sha256: sha(draft), expected_character_count: chars(draft),
      expected_caret_offset: chars(draft), expected_selections: [],
      expected_range_sha256: sha(''), context, editor,
    },
  }, meta);
  assert.equal(prepared.replayed, false);
  assert.equal(prepared.target_owned_transaction, true);
  assert.equal(JSON.stringify(prepared).includes('Composer'), false);
  assert.equal(JSON.stringify(prepared).includes(draft), false);
  const appended = await service.handleRpc({
    method: 'bulk_text_append', params: { stage_id: prepared.stage_id, index: 0, text: '🚀' },
  }, meta);
  assert.equal(appended.replayed, false);
  const committed = await service.handleRpc({
    method: 'bulk_text_commit', app: 'linux-window:22', params: { stage_id: prepared.stage_id },
  }, meta);
  assert.equal(committed.delivered, true);
  const calls = await service.readCalls();
  const inspect = calls.find(call => call.name === 'editable_text_state');
  assert.equal(inspect.arguments.window_id, 22);
  assert.equal(inspect._meta.turnId, meta.turnId);
  const commit = calls.find(call => call.name === 'insert_text_transaction');
  assert.equal(commit.arguments.window_id, 22);
  assert.equal(commit._meta.threadId, meta.threadId);
  assert.equal(commit._meta.turnId, meta.turnId);
  assert.equal(commit.arguments.text_base64, Buffer.from('🚀', 'utf8').toString('base64'));
  assert.equal(JSON.stringify(committed).includes('🚀'), false);
  await assert.rejects(
    service.handleRpc({ method: 'bulk_text_inspect', app: 'linux-window:22', params: {
      context, editor, range_start: 0, range_end: 0,
    } }, { threadId: meta.threadId }),
    /host_turn_unavailable/,
  );
});

test('read-only inspection does not prompt, while practical staging prepares the keyboard backend', async t => {
  const service = await bulkFixture(t, { practical: true });
  const crypto = require('node:crypto');
  const sha = value => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
  const chars = value => [...value].length;
  const context = { role: 'dialog', name: 'Composer' };
  const editor = { role: 'text', name: 'Message' };
  const draft = 'Existing draft';
  const meta = {
    threadId: '00000000-0000-7000-8000-000000000001',
    turnId: '00000000-0000-7000-8000-000000000002',
  };
  const inspected = await service.handleRpc({
    method: 'bulk_text_inspect', app: 'linux-window:22',
    params: { context, editor, range_start: 0, range_end: 0 },
  }, meta);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.target_owned_transaction, false);
  let calls = await service.readCalls();
  assert.equal(calls.some(call => call.name === 'prepare_text_input_backend'), false);

  const prepared = await service.handleRpc({
    method: 'bulk_text_prepare', app: 'linux-window:22', params: {
      operation_id: 'practical-1', mode: 'append', total_bytes: 1,
      range_start: chars(draft), range_end: chars(draft), replace_authorized: false,
      expected_text_sha256: sha(draft), expected_character_count: chars(draft),
      expected_caret_offset: chars(draft), expected_selections: [],
      expected_range_sha256: sha(''), context, editor,
    },
  }, meta);
  assert.equal(prepared.replayed, false);
  assert.equal(prepared.practical_keyboard_ready, true);
  calls = await service.readCalls();
  assert.equal(calls.some(call => call.name === 'prepare_text_input_backend'), true);
});

test('bulk staging reports an unavailable keyboard before accepting text', async t => {
  const service = await bulkFixture(t, { practical: true, keyboardAvailable: false });
  const sha = value => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
  const draft = 'Existing draft';
  const meta = { threadId: '00000000-0000-7000-8000-000000000001', turnId: '00000000-0000-7000-8000-000000000002' };
  await assert.rejects(service.handleRpc({ method: 'bulk_text_prepare', app: 'linux-window:22', params: {
    operation_id: 'unavailable-keyboard', mode: 'append', total_bytes: 1,
    range_start: draft.length, range_end: draft.length, replace_authorized: false,
    expected_text_sha256: sha(draft), expected_character_count: draft.length,
    expected_caret_offset: draft.length, expected_selections: [], expected_range_sha256: sha(''),
    context: { role: 'dialog', name: 'Composer' }, editor: { role: 'text', name: 'Message' },
  } }, meta), /input_backend_unavailable/);
  const calls = await service.readCalls();
  assert.equal(calls.some(call => call.name === 'insert_text_transaction'), false);
});

for (const [mode, code] of [['reject', 'target_commit_rejected'], ['unknown', 'commit_unknown']]) {
  test(`bulk commit ${mode} is terminal and never replayed`, async t => {
    const service = await bulkFixture(t, { commitError: mode });
    const draft = 'Existing draft';
    const sha = value => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
    const chars = value => [...value].length;
    const context = { role: 'dialog', name: 'Composer' };
    const editor = { role: 'text', name: 'Message' };
    const meta = {
      threadId: '00000000-0000-7000-8000-000000000001',
      turnId: '00000000-0000-7000-8000-000000000002',
    };
    const prepared = await service.handleRpc({
      method: 'bulk_text_prepare', app: 'linux-window:22', params: {
        operation_id: `draft-${mode}`, mode: 'append', total_bytes: 1,
        range_start: chars(draft), range_end: chars(draft), replace_authorized: false,
        expected_text_sha256: sha(draft), expected_character_count: chars(draft),
        expected_caret_offset: chars(draft), expected_selections: [],
        expected_range_sha256: sha(''), context, editor,
      },
    }, meta);
    await service.handleRpc({
      method: 'bulk_text_append', params: { stage_id: prepared.stage_id, index: 0, text: 'x' },
    }, meta);
    await assert.rejects(
      service.handleRpc({ method: 'bulk_text_commit', app: 'linux-window:22', params: { stage_id: prepared.stage_id } }, meta),
      new RegExp(code),
    );
    await assert.rejects(
      service.handleRpc({ method: 'bulk_text_commit', app: 'linux-window:22', params: { stage_id: prepared.stage_id } }, meta),
      /stage_unavailable/,
    );
    const calls = await service.readCalls();
    assert.equal(calls.filter(call => call.name === 'insert_text_transaction').length, 1);
  });
}

test('trusted service forwards bounded observation options exactly', async t => {
  const stateService = await fixture(t);
  const state = await stateService.handleRpc({method:'get_app_state',app:'editor',params:{include_screenshot:true,max_nodes:20,max_depth:5,max_width:800,max_height:600,max_bytes:65536,scale:0.5,format:'jpeg',quality:70}});
  assert.deepEqual(state.arguments, {include_screenshot:true,max_nodes:20,max_depth:5,max_width:800,max_height:600,max_bytes:65536,scale:0.5,format:'jpeg',quality:70,app_id:'editor'});

  const captureService = await fixture(t, {capture:true});
  await captureService.handleRpc({method:'screenshot',app:'editor',params:{max_width:800,max_height:600,max_bytes:65536,scale:0.5,format:'jpeg',quality:70}});
  const calls = await captureService.readCalls();
  assert.deepEqual(calls.at(-1).arguments, {max_width:800,max_height:600,max_bytes:65536,scale:0.5,format:'jpeg',quality:70,app_id:'editor'});
});

test('native client compacts and suppresses repeated large accessibility observations', async () => {
  const { installLinuxComputerUse } = await import('./native-client.mjs');
  const original = globalThis.nodeRepl;
  const calls = [], writes = [];
  const tree = Array.from({length:237}, (_, index) => ({
    index,
    parent_index:index ? index - 1 : null,
    depth:index,
    object_ref:`:1.234/org/a11y/atspi/accessible/${'metadata'.repeat(8)}/${index}`,
    role:index === 236 ? 'button' : 'section',
    name:index === 236 ? 'Save' : null,
    description:null,
    child_count:index === 236 ? 0 : 1,
    bounds:index === 236 ? {x:40,y:50,width:80,height:30} : null,
    states:['enabled','sensitive','showing','visible','focusable',...(index === 236 ? ['focused','selected'] : [])],
    actions:[{index:0,name:index === 236 ? 'click' : '',description:'',keybinding:''}],
    value:null,
    text:{character_count:1,caret_offset:0,content:' \uFFFC ',truncated:false,selections:[]},
    supports_editable_text:true,
  }));
  let response = {accessibility_tree:tree,window_context:{focused:true}};
  globalThis.nodeRepl = {
    write:value=>writes.push(value),
    rpc:async (_, request)=>{calls.push(request); return response;},
  };
  try {
    const app = await installLinuxComputerUse({}).getApp('editor');
    const initial = writes.find(value => typeof value === 'string' && value.startsWith('{'));
    const compact = JSON.parse(initial);
    const button = compact.accessibility_tree.at(-1);
    assert.ok(initial.length < JSON.stringify(response).length / 2);
    assert.equal(button.index,236);
    assert.equal(button.parent_index,235);
    assert.deepEqual(button.bounds,{x:40,y:50,width:80,height:30});
    assert.equal(button.states,'enabled sensitive showing visible focusable focused selected');
    assert.deepEqual(button.actions,['click']);
    assert.equal(button.actionable,true);
    assert.equal(button.editable_text,true);
    assert.equal(button.editable,undefined);
    assert.equal(button.object_ref,undefined);
    assert.equal(button.text.content,undefined);

    const repeated = JSON.parse(await app.getAXState({emit:false,maxNodes:20,maxDepth:5}));
    assert.deepEqual(repeated,{accessibility_tree_unchanged:true});
    assert.deepEqual(calls.at(-1).params,{include_screenshot:false,max_nodes:20,max_depth:5});

    const refreshed = JSON.parse(await app.getAXState({emit:false,disableDiffing:true,max_nodes:21,max_depth:6}));
    assert.equal(refreshed.nodes.total,237);
    assert.equal(refreshed.nodes.emitted,refreshed.accessibility_tree.length);
    assert.equal(refreshed.omitted.count,237 - refreshed.nodes.emitted);
    assert.equal(refreshed.projection_complete,false);
    assert.ok(Buffer.byteLength(JSON.stringify(refreshed))<=32768);
    assert.deepEqual(calls.at(-1).params,{include_screenshot:false,max_nodes:21,max_depth:6});

    const full = JSON.parse(await app.getAXState({emit:false,compact:false}));
    assert.match(full.accessibility_tree[0].object_ref,/org\/a11y/);
    assert.deepEqual(calls.at(-1).params,{include_screenshot:false,verbose:true});

    response = {...response,accessibility_tree:tree.map((node,index) => index === 236
      ? {...node,states:[...node.states,'editable'],supports_editable_text:false}
      : node)};
    const editableStateOnly = JSON.parse(await app.getAXState({emit:false,disableDiffing:true}));
    assert.match(editableStateOnly.accessibility_tree.at(-1).states,/editable/);
    assert.equal(editableStateOnly.accessibility_tree.at(-1).editable_text,undefined);

    response = {...response,accessibility_tree:tree.map((node,index) => index === 236
      ? {...node,states:node.states.filter(state => state !== 'enabled' && state !== 'showing')}
      : node)};
    const disabled = JSON.parse(await app.getAXState({emit:false}));
    assert.doesNotMatch(disabled.accessibility_tree.at(-1).states,/enabled|showing/);

    response = {...response,window_context:{focused:false}};
    const changed = JSON.parse(await app.getAXState({emit:false}));
    assert.equal(changed.window_context.focused,false);
    await assert.rejects(app.getAXState({maxNodes:20,max_nodes:21}),/Conflicting maxNodes/);
  } finally { globalThis.nodeRepl=original; }
});

test('native client bounds dense AX observations without losing late focus or raw retrieval', async () => {
  const { installLinuxComputerUse } = await import('./native-client.mjs');
  const original = globalThis.nodeRepl;
  const writes = [];
  const tree = Array.from({length:715}, (_, index) => ({
    index: index * 2, parent_index:index ? (index - 1) * 2 : null,
    role:index === 700 ? 'entry' : index % 12 === 0 || index === 714 ? 'button' : 'section',
    name:`Node ${index} ${'context '.repeat(12)}`, object_ref:`/node/${index}`,
    states:['enabled','showing',...(index === 700 ? ['focused'] : [])],
    actions:index % 12 === 0 || index === 714 ? [{name:'click'}] : [],
    supports_editable_text:index === 700,
    bounds:{x:10,y:20,width:100,height:30},
  }));
  let response = {accessibility_tree:tree,accessibility_tree_raw_count:900,window_context:{focused:true}};
  globalThis.nodeRepl = {write:value=>writes.push(value),rpc:async (_, request) => request.method === 'screenshot'
    ? {screenshot:{data_url:'data:image/png;base64,AQID',width:100,height:50,coordinate_width:200,coordinate_height:100}}
    : response};
  try {
    const before = JSON.stringify(response);
    const app = await installLinuxComputerUse({}).getApp('editor');
    const initial = writes.find(value => typeof value === 'string' && value.startsWith('{'));
    const compact = JSON.parse(initial);
    assert.ok(Buffer.byteLength(initial) <= 32768);
    assert.equal(compact.projection_complete,false);
    assert.equal(compact.nodes.total,715);
    assert.equal(compact.nodes.backend_raw,900);
    assert.equal(compact.omitted.count,715 - compact.accessibility_tree.length);
    assert.equal(compact.omitted.priority_count,0);
    assert.equal(compact.window_context.focused,true);
    const focused = compact.accessibility_tree.find(node => node.index === 1400);
    assert.equal(focused.editable_text,true);
    assert.match(focused.states,/focused/);
    assert.deepEqual(focused.bounds,tree[700].bounds);
    for (const node of tree.filter(node => node.actions.length)) {
      assert.deepEqual(compact.accessibility_tree.find(item => item.index === node.index).actions,['click']);
    }
    assert.deepEqual(compact.accessibility_tree.map(node => node.index),compact.accessibility_tree.map(node => node.index).sort((a,b)=>a-b));
    assert.equal(JSON.stringify(response),before);
    assert.deepEqual(JSON.parse(await app.getAXState({emit:false})),{accessibility_tree_unchanged:true});

    const omitted = tree.find(node => !compact.accessibility_tree.some(item => item.index === node.index));
    omitted.name += ' changed';
    assert.equal(JSON.parse(await app.getAXState({emit:false})).accessibility_tree_unchanged,undefined);
    const writesBefore = writes.length;
    const full = JSON.parse(await app.getAXState({compact:false,emit:false}));
    assert.deepEqual(full.accessibility_tree,tree);
    assert.equal(full.accessibility_tree.find(node => node.index === 1428).object_ref,'/node/714');
    assert.equal(writes.length,writesBefore);
    const combined = await app.getAXStateAndScreenshot({emit:false,disableDiffing:true,maxNodes:1000,maxDepth:32});
    assert.ok(Buffer.byteLength(combined.state) <= 32768);
    const combinedState = JSON.parse(combined.state);
    assert.equal(combinedState.nodes.requested_max_nodes,1000);
    assert.equal(combinedState.nodes.requested_max_depth,32);
    assert.equal(combinedState.screenshot.coordinate_width,200);
  } finally { globalThis.nodeRepl=original; }
});

test('native client bounds Unicode, clipped tails, excess controls and oversized context', async () => {
  const { installLinuxComputerUse } = await import('./native-client.mjs');
  const original = globalThis.nodeRepl;
  const tree = Array.from({length:2000}, (_, index) => ({
    index,role:'button',name:'漢😀"\\'.repeat(200),states:['enabled',...(index === 1999 ? ['focused'] : [])],
    actions:[{name:'click'}],supports_editable_text:false,
  }));
  let response = {accessibility_tree:tree,window_context:{focused:true}};
  globalThis.nodeRepl={write(){},rpc:async()=>response};
  try {
    const app=await installLinuxComputerUse({}).getApp('editor');
    const dense=await app.getAXState({emit:false,disableDiffing:true});
    const bounded=JSON.parse(dense);
    assert.ok(Buffer.byteLength(dense)<=32768);
    assert.ok(bounded.omitted.priority_count>0);
    assert.ok(bounded.accessibility_tree.some(node=>node.index===1999));
    response={accessibility_tree:[{index:4,role:'entry',name:'😀'.repeat(25000)+'tail',states:['focused'],supports_editable_text:true}],window_context:{focused:true}};
    const clipped=JSON.parse(await app.getAXState({emit:false}));
    assert.equal(clipped.accessibility_tree[0].name_clipped,true);
    assert.equal(Array.from(clipped.accessibility_tree[0].name).length,1024);
    assert.equal(clipped.projection_complete,false);
    assert.equal(clipped.clipped_fields,1);
    response.accessibility_tree[0].name+=' hidden suffix';
    assert.equal(JSON.parse(await app.getAXState({emit:false})).accessibility_tree_unchanged,undefined);
    assert.deepEqual(JSON.parse(await app.getAXState({emit:false,compact:false})).accessibility_tree,response.accessibility_tree);
    response={accessibility_tree:[],window_context:{focused:true},accessibility_error:'e'.repeat(100000)};
    const error=JSON.parse(await app.getAXState({emit:false}));
    assert.equal(error.accessibility_error_clipped,true);
    assert.equal(error.overflow,undefined);
    assert.equal(error.projection_complete,false);
    assert.ok(Buffer.byteLength(JSON.stringify(error))<=32768);
    response={accessibility_tree:tree,window_context:{focused:true,title:'x'.repeat(40000)}};
    const overflow=JSON.parse(await app.getAXState({emit:false}));
    assert.equal(overflow.overflow,true);
    assert.equal(overflow.projection_complete,false);
    assert.equal(overflow.nodes.emitted,0);
    assert.equal(overflow.omitted.count,2000);
    assert.equal(overflow.window_context,undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(overflow))<=32768);
    assert.equal(JSON.parse(await app.getAXState({emit:false})).overflow,true);
  } finally { globalThis.nodeRepl=original; }
});

test('native client bounds repeated observations with oversized screenshot errors', async () => {
  const { installLinuxComputerUse } = await import('./native-client.mjs');
  const original = globalThis.nodeRepl;
  const response={accessibility_tree:[{index:0,role:'entry',name:'Editor'}],window_context:{focused:true}};
  globalThis.nodeRepl={write(){},rpc:async (_,request)=>request.method==='screenshot'
    ? {screenshot_error:'capture failure '.repeat(10000)} : response};
  try {
    const app=await installLinuxComputerUse({}).getApp('editor');
    const repeated=await app.getAXStateAndScreenshot({emit:false});
    assert.ok(Buffer.byteLength(repeated.state)<=32768);
    const state=JSON.parse(repeated.state);
    assert.equal(state.accessibility_tree_unchanged,true);
    assert.equal(state.screenshot_error_clipped,true);
    assert.equal(state.projection_complete,false);
    assert.equal(state.clipped_fields,1);
    const full=await app.getAXStateAndScreenshot({emit:false,compact:false});
    assert.equal(full.state.includes('capture failure '.repeat(10000)),true);
  } finally { globalThis.nodeRepl=original; }
});

test('native client keeps action names from compact backend nodes', async () => {
  const { installLinuxComputerUse } = await import('./native-client.mjs');
  const original = globalThis.nodeRepl;
  globalThis.nodeRepl = {
    write(){},
    rpc:async () => ({accessibility_tree:[{
      index:0, depth:0, object_ref:':1.234/org/a11y/atspi/accessible/0', role:'push button',
      name:'Save', states:['enabled','focusable'], actions:['click','press'],
    }]}),
  };
  try {
    const app = await installLinuxComputerUse({}).getApp('editor');
    const [button] = JSON.parse(await app.getAXState({emit:false,disableDiffing:true})).accessibility_tree;
    assert.deepEqual(button.actions,['click','press']);
    assert.equal(button.actionable,true);
  } finally { globalThis.nodeRepl=original; }
});

test('native verbose is a boolean get_app_state parameter', async () => {
  const { validateNativeRequest } = await import('./native-protocol.mjs');
  assert.doesNotThrow(() => validateNativeRequest({method:'get_app_state', params:{verbose:true}}));
  assert.throws(() => validateNativeRequest({method:'get_app_state', params:{verbose:'yes'}}), /Invalid native verbose/);
  assert.throws(() => validateNativeRequest({method:'screenshot', app:'editor', params:{verbose:true}}), /Unsupported native operation parameter/);
});

test('native client routes screenshot limits separately from accessibility limits', async () => {
  const { installLinuxComputerUse } = await import('./native-client.mjs');
  const original = globalThis.nodeRepl;
  const calls = [];
  globalThis.nodeRepl = {
    write(){},
    emitImage:async()=>{},
    rpc:async (_, request) => {
      calls.push(request);
      return request.method === 'screenshot'
        ? {screenshot:{data_url:'data:image/png;base64,AQID',width:100,height:50,coordinate_width:100,coordinate_height:50}}
        : {accessibility_tree:[]};
    },
  };
  try {
    const app = await installLinuxComputerUse({}).getApp('editor');
    await app.getAXStateAndScreenshot({
      emit:false, disableDiffing:true, maxNodes:40, maxDepth:7,
      maxWidth:800, maxHeight:600, maxBytes:65536, scale:0.5, format:'jpeg', quality:70,
    });
    const [capture, state] = calls.slice(-2);
    assert.deepEqual(capture.params,{max_width:800,max_height:600,max_bytes:65536,scale:0.5,format:'jpeg',quality:70});
    assert.deepEqual(state.params,{include_screenshot:false,max_nodes:40,max_depth:7});
  } finally { globalThis.nodeRepl=original; }
});

for (const structured of [false, true]) {
  for (const windowId of ['1017417960236020624', '18446744073709551615']) {
    test(`u64 window IDs round trip exactly through ${structured ? 'structuredContent' : 'text JSON'}: ${windowId}`, async t => {
      const service = await fixture(t, { windowId, structured });
      const apps = await service.handleRpc({ method: 'list_apps' });
      assert.equal(apps[0].id, `linux-window:${windowId}`);
      const result = await service.handleRpc({ method: 'click', app: apps[0].id, params: { x: 2, y: 3 } });
      // Match the wire token, not JSON.parse's rounded interpretation of it.
      assert.match(result.received, new RegExp(`"window_id":${windowId}(?=[,}])`));
      assert.equal(result.window_id, windowId);
      assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
      assert.deepEqual(structuredClone(result), result);
    });
  }
}

test('invalid and out-of-range window IDs are rejected before backend dispatch', async t => {
  const { createNativeBackendService } = await import('./native-backend-service.mjs');
  const service = createNativeBackendService({ command: '/nonexistent/native-backend' });
  t.after(() => service.shutdown());
  for (const id of ['', '-1', '1.5', '1e3', ' 22', '+22', '18446744073709551616']) {
    await assert.rejects(service.handleRpc({ method: 'click', app: `linux-window:${id}`, params: { x: 2, y: 3 } }), /Invalid native window id/);
  }
  const { validateNativeRequest } = await import('./native-protocol.mjs');
  const params = { context: { role: 'dialog' }, editor: { role: 'text' }, range_start: 0, range_end: 0 };
  assert.doesNotThrow(() => validateNativeRequest({ method: 'bulk_text_inspect', app: 'linux-window:18446744073709551615', params }));
  for (const id of ['18446744073709551616', '9'.repeat(1000)]) {
    assert.throws(() => validateNativeRequest({ method: 'bulk_text_inspect', app: `linux-window:${id}`, params }), /exact linux-window/);
  }
});

test('backend errors surface and an exited backend is never silently replayed or restarted', async t => {
  const service = await fixture(t);
  await assert.rejects(service.handleRpc({method:'type_text',params:{text:'tool-error'}}), /denied by backend/);
  await assert.rejects(service.handleRpc({method:'type_text',params:{text:'action-error'}}), /focus changed/);
  assert.deepEqual(
    await service.handleRpc({method:'acquire_ui_lease',params:{purpose:'pointer_click',ttl_ms:999}}),
    {ok:false,status_code:'held_by_other_process',available:false,message:'lease unavailable'},
  );
  await assert.rejects(service.handleRpc({method:'type_text',params:{text:'exit'}}), /exited/);
  await assert.rejects(service.handleRpc({method:'list_apps'}), /exited/);
});

test('missing targets, shutdown and malformed protocol fail without replay', async t => {
  const service = await fixture(t);
  await assert.rejects(service.handleRpc({method:'get_app_state',app:'linux-window:99'}), /window no longer exists/);
  await assert.rejects(service.handleRpc({method:'type_text',params:{text:'malformed'}}), /invalid JSON/);
  await assert.rejects(service.handleRpc({method:'list_apps'}), /invalid JSON/);
  const stopped = await fixture(t);
  stopped.shutdown();
  await assert.rejects(stopped.handleRpc({method:'list_apps'}), /shut down/);
});

test('timed-out input poisons the transport rather than allowing replay', async t => {
  const service = await fixture(t);
  await assert.rejects(service.handleRpc({method:'type_text',params:{text:'hang'}}), /timed out/);
  await assert.rejects(service.handleRpc({method:'list_apps'}), /timed out/);
});

test('native observations return image bytes and expose screenshot errors and coordinate space', async () => {
  const { installLinuxComputerUse } = await import('./native-client.mjs');
  const original = globalThis.nodeRepl;
  const images = [];
  const window = { x: 300, y: 200, width: 200, height: 100 };
  const tree = [{name:'Button',bounds:{x:350,y:250,width:20,height:10}}];
  let response = {snapshot_id:'observed-1',accessibility_tree:tree,window_context:window,screenshot:{data_url:'data:image/png;base64,AQID',width:100,height:50,coordinate_width:200,coordinate_height:100}};
  let request;
  globalThis.nodeRepl = {write(){},emitImage:async value=>images.push(value),rpc:async (_, value)=>{request=value;return response}};
  try {
    const app=await installLinuxComputerUse({}).getApp('linux-window:22');
    const observed=await app.getAXStateAndScreenshot({emit:false,disableDiffing:true});
    assert.deepEqual([...observed.screenshot],[1,2,3]);
    const state = JSON.parse(observed.state);
    assert.deepEqual(state.accessibility_tree, tree);
    assert.deepEqual(state.window_context, window);
    assert.equal(state.coordinates.accessibility_bounds, 'screen');
    assert.match(state.coordinates.input, /window-relative/);
    assert.match(state.coordinates.guidance, /Do not pass accessibility bounds directly/);
    assert.equal(images.length,0);
    await app.getScreenshot();
    assert.equal(images.length,1);
    response={snapshot_id:'observed-2',accessibility_tree:[],screenshot_error:'capture unavailable'};
    await assert.rejects(app.getScreenshot(),/capture unavailable/);
    assert.match((await app.getAXStateAndScreenshot({emit:false})).state,/capture unavailable/);
    await app.click(3);
    assert.deepEqual(request, {method:'click',app:'linux-window:22',params:{element_index:3,snapshot_id:'observed-2'}});
  } finally { globalThis.nodeRepl=original; }
});

for (const api of ['getScreenshot', 'getAXStateAndScreenshot']) {
  test(`${api} captures a background exact u64 target through client and service`, async t => {
    const service = await fixture(t, { capture: true });
    const { installLinuxComputerUse } = await import('./native-client.mjs');
    const original = globalThis.nodeRepl;
    const images = [], writes = [];
    globalThis.nodeRepl = { write: value => writes.push(value), emitImage: async value => images.push(value), rpc: (_, request) => service.handleRpc(request) };
    try {
      const app = await installLinuxComputerUse({}).getApp('linux-window:18446744073709551615');
      assert.equal(JSON.parse(await app.getAXState({emit:false,disableDiffing:true})).window_context.focused, false);
      const result = await app[api](api === 'getAXStateAndScreenshot' ? {disableDiffing:true} : {});
      assert.deepEqual([...(api === 'getScreenshot' ? result : result.screenshot)], [1,2,3]);
      assert.deepEqual(images, ['data:image/png;base64,AQID']);
      assert.deepEqual(writes.find(value => value?.screenshot)?.screenshot, {width:100,height:50,coordinate_width:200,coordinate_height:100});
      if (api === 'getAXStateAndScreenshot') {
        const state = JSON.parse(result.state);
        assert.equal(state.window_context.focused, true);
        assert.deepEqual(state.accessibility_tree, [{name:'Document'}]);
        assert.equal(state.screenshot.coordinate_width, 200);
      }
      const calls = await service.readCalls();
      assert.equal(calls.filter(call => call.name === 'screenshot').length, 1);
      assert.ok(calls.every(call => call.arguments.window_id === '18446744073709551615'));
      assert.ok(calls.filter(call => call.name === 'get_app_state').every(call => call.arguments.include_screenshot === false));
    } finally { globalThis.nodeRepl = original; }
  });

  test(`${api} exposes failed exact activation without capture fallback or replay`, async t => {
    const service = await fixture(t, {capture:true, captureError:true});
    const { installLinuxComputerUse } = await import('./native-client.mjs');
    const original = globalThis.nodeRepl;
    globalThis.nodeRepl = {write(){}, emitImage: async () => assert.fail('failed capture emitted an image'), rpc: (_, request) => service.handleRpc(request)};
    try {
      const app = await installLinuxComputerUse({}).getApp('editor');
      if(api === 'getScreenshot') await assert.rejects(app[api]({emit:false}), /could not be focused exactly/);
      else {
        const result = await app[api]({emit:false});
        assert.match(JSON.parse(result.state).screenshot_error, /could not be focused exactly/);
        assert.equal(result.screenshot, undefined);
      }
      const calls = await service.readCalls();
      assert.equal(calls.filter(call => call.name === 'screenshot').length, 1);
      assert.ok(calls.every(call => call.arguments.app_id === 'editor'));
      assert.ok(calls.every(call => call.name === 'screenshot' || (call.name === 'get_app_state' && call.arguments.include_screenshot === false)));
    } finally { globalThis.nodeRepl = original; }
  });
}

test('screenshot service requires a target and rejects desktop or focus overrides before launch', async t => {
  const { createNativeBackendService } = await import('./native-backend-service.mjs');
  const service = createNativeBackendService({command:'/nonexistent/native-backend'});
  t.after(() => service.shutdown());
  await assert.rejects(service.handleRpc({method:'screenshot'}), /app id is required/);
  for (const params of [{full_screen:true}, {raise_window:false}, {window_id:22}]) {
    await assert.rejects(service.handleRpc({method:'screenshot',app:'editor',params}), /parameter/);
  }
});

for (const captureMalformed of ['missing-image', 'uncropped']) {
  test(`screenshot service rejects ${captureMalformed} backend capture`, async t => {
    const service = await fixture(t, {capture:true, captureMalformed});
    await assert.rejects(service.handleRpc({method:'screenshot',app:'editor'}), /targeted screenshot/);
  });
}

// Like the real backend: a large tree comes back as its leading nodes, the whole tree
// stays cached, and get_tree_page pages it. Each snapshot replaces the cache.
async function spillFixture(t, { nodes = 500, spill = true, nameBytes = 20, treeBudgetBytes, requireMeta = false, replaceOnPage } = {}) {
  const { mkdtemp, writeFile: write, rm: remove } = await import('node:fs/promises');
  const { tmpdir: tmp } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  const dir = await mkdtemp(joinPath(tmp(), 'cul-spill-native-'));
  const script = joinPath(dir, 'backend.cjs');
  await write(script, `
let cache = [], sequence = 0, owner, id = '', pages = 0;
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const r = JSON.parse(line);
  const reply = result => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result})+'\\n');
  if (r.method === 'initialize') return reply({protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}});
  if (r.method === 'notifications/initialized') return;
  const {name, arguments: a, _meta: meta} = r.params;
  if (${requireMeta} && !meta?.threadId) return reply({isError:true,content:[{type:'text',text:'missing trusted owner'}]});
  if (name === 'get_tree_page') {
    if (${requireMeta} && meta.threadId !== owner) return reply({isError:true,content:[{type:'text',text:'page owner changed'}]});
    // Another caller's snapshot replaces the cache before this page.
    if (++pages === ${replaceOnPage ?? 0}) {
      cache = Array.from({length:${nodes}}, (_, index) => ({index, role:'push button', name:'Node '+index+' of call replaced'}));
      id = 'fixture-replaced';
    }
    if (a.snapshot_id !== undefined && a.snapshot_id !== id)
      return reply({structuredContent:{nodes:[], offset:a.offset ?? 0, next_offset:null, node_count:0, message:'snapshot_id is not the cached snapshot'}, content:[]});
    const start = Math.min(a.offset ?? 0, cache.length), end = Math.min(start + 100, cache.length);
    return reply({structuredContent:{snapshot_id:id, nodes:cache.slice(start, end), offset:start, next_offset:end < cache.length ? end : null, node_count:cache.length, message:''}, content:[]});
  }
  const call = sequence++;
  owner = meta?.threadId;
  id = 'fixture-' + call;
  cache = Array.from({length:${nodes}}, (_, index) => ({index, role:'push button', name:'Node '+index+' of call '+call+' '+'x'.repeat(${nameBytes})}));
  // A failed spill write: no accessibility_tree_spill, only the leading nodes.
  reply({structuredContent:{snapshot_id:id, accessibility_tree:cache.slice(0, 3), accessibility_tree_truncated:false,
    ...(${spill} ? {accessibility_tree_spill:{path:'/run/user/1000/codex-computer-use-linux/trees/tree-1-2-'+call+'.json', node_count:cache.length, bytes:1, inline_node_count:3}} : {})}, content:[]});
});
`);
  const { createNativeBackendService } = await import('./native-backend-service.mjs');
  const service = createNativeBackendService({ command: process.execPath, args: [script], timeoutMs: 5000, ...(treeBudgetBytes ? {treeBudgetBytes} : {}) });
  t.after(async () => { service.shutdown(); await remove(dir, {recursive:true, force:true}); });
  return service;
}

test('a large tree reaches the agent whole, and concurrent snapshots each get their own', async t => {
  const service = await spillFixture(t, {requireMeta:true});
  const ownerA = {threadId:'11111111-1111-1111-1111-111111111111'};
  const ownerB = {threadId:'22222222-2222-2222-2222-222222222222'};
  const state = await service.handleRpc({method:'get_app_state', app:'editor', params:{max_nodes:10000}}, ownerA);
  assert.equal(state.accessibility_tree.length, 500);
  assert.equal(state.accessibility_tree.at(-1).index, 499);
  assert.match(state.accessibility_tree.at(-1).name, /^Node 499 of call 0 /);
  assert.equal(state.accessibility_tree_spill, undefined);
  assert.equal(state.accessibility_tree_note, undefined);
  // Each snapshot replaces the cache; calls are serialized, so each pages its own.
  const [a, b] = await Promise.all([
    service.handleRpc({method:'get_app_state', app:'editor', params:{}}, ownerA),
    service.handleRpc({method:'get_app_state', app:'editor', params:{}}, ownerB),
  ]);
  assert.ok(a.accessibility_tree.every(node => node.name.includes('of call 1 ')));
  assert.ok(b.accessibility_tree.every(node => node.name.includes('of call 2 ')));
  assert.equal(a.accessibility_tree.length, 500);
});

test('a tree replaced while it is paged comes back partial instead of mixed', async t => {
  const service = await spillFixture(t, {replaceOnPage:3});
  const state = await service.handleRpc({method:'get_app_state', app:'editor', params:{}});
  assert.equal(state.snapshot_id, 'fixture-0');
  // The leading 3 nodes and two 100-node pages, all from the first snapshot.
  assert.equal(state.accessibility_tree.length, 203);
  assert.ok(state.accessibility_tree.every(node => node.name.includes('of call 0 ')));
  assert.equal(state.accessibility_tree_truncated, true);
  assert.match(state.accessibility_tree_note, /203 of 500 nodes; a newer snapshot replaced this one/);
});

test('a tree the backend could not spill to a file is still returned whole', async t => {
  const service = await spillFixture(t, {spill:false});
  const state = await service.handleRpc({method:'get_app_state', app:'editor', params:{}});
  assert.equal(state.accessibility_tree.length, 500);
});

test('a tree larger than the bridge comes back partial and says so', async t => {
  const service = await spillFixture(t, {nameBytes:1000, treeBudgetBytes:200_000});
  const state = await service.handleRpc({method:'get_app_state', app:'editor', params:{}});
  assert.ok(state.accessibility_tree.length > 3 && state.accessibility_tree.length < 500, String(state.accessibility_tree.length));
  assert.ok(Buffer.byteLength(JSON.stringify(state)) <= 200_000 + 4096);
  assert.equal(state.accessibility_tree_truncated, true);
  assert.match(state.accessibility_tree_note, new RegExp(`${state.accessibility_tree.length} of 500 nodes`));
});

test('the native client passes the partial-tree marker to the agent', async () => {
  const { installLinuxComputerUse } = await import('./native-client.mjs');
  const original = globalThis.nodeRepl;
  const writes = [];
  const response = {accessibility_tree:[{index:0,role:'frame',states:[],actions:[]}], window_context:{focused:true},
    accessibility_tree_truncated:true, accessibility_tree_note:'Partial tree: 1 of 9 nodes fit the host bridge.'};
  globalThis.nodeRepl = { write:value=>writes.push(value), rpc:async () => response };
  try {
    const app = await installLinuxComputerUse({}).getApp('editor');
    const state = JSON.parse(await app.getAXState({emit:false, disableDiffing:true}));
    assert.equal(state.accessibility_tree_truncated, true);
    assert.match(state.accessibility_tree_note, /1 of 9 nodes/);
  } finally {
    globalThis.nodeRepl = original;
  }
});

test('native max_nodes accepts the backend cap of 10000', async () => {
  const { validateNativeRequest } = await import('./native-protocol.mjs');
  assert.doesNotThrow(() => validateNativeRequest({method:'get_app_state', params:{max_nodes:10000}}));
  assert.throws(() => validateNativeRequest({method:'get_app_state', params:{max_nodes:10001}}), /Invalid native max_nodes/);
});

test('get_app_state transports targeted screenshot image bytes cleanly and refuses untargeted or uncropped captures', async t => {
  const { mkdtemp, writeFile, rm } = require('node:fs/promises');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'native-app-state-shot-'));
  const script = join(dir, 'backend.cjs');
  await writeFile(script, `
let seq = 0;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const r = JSON.parse(line);
  const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: r.id, result }) + '\\n');
  if (r.method === 'initialize') return reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } });
  if (r.method === 'notifications/initialized') return;
  const { name, arguments: a } = r.params;
  if (name === 'get_tree_page') {
    const start = a.offset ?? 0;
    const nodes = Array.from({ length: 10 }, (_, idx) => ({ index: start + idx, role: 'button', name: 'N' + (start + idx) + 'x'.repeat(200) }));
    return reply({ structuredContent: { snapshot_id: 'snap-1', nodes, offset: start, next_offset: start < 30 ? start + 10 : null, node_count: 40, message: '' }, content: [] });
  }
  if (a.app_id === 'uncropped') {
    return reply({
      structuredContent: {
        window_context: { window_id: 22, focused: true, hidden: false },
        screenshot: { mime_type: 'image/png', source: 'fixture', width: 100, height: 50, coordinate_width: 200, coordinate_height: 100, scale: 0.5, resized: true, bytes: 3, original_bytes: 3, max_bytes: 1000, format: 'png', cropped_to_window: false },
        accessibility_tree: [],
      },
      content: [{ type: 'image', mimeType: 'image/png', data: 'AQID' }],
    });
  }
  if (a.app_id === 'missing-image') {
    return reply({
      structuredContent: {
        window_context: { window_id: 22, focused: true, hidden: false },
        screenshot: { mime_type: 'image/png', source: 'fixture', width: 100, height: 50, coordinate_width: 200, coordinate_height: 100, scale: 0.5, resized: true, bytes: 3, original_bytes: 3, max_bytes: 1000, format: 'png', cropped_to_window: true },
        accessibility_tree: [],
      },
      content: [],
    });
  }
  if (a.app_id === 'hidden-target') {
    return reply({
      structuredContent: {
        window_context: { window_id: 22, focused: false, hidden: true },
        screenshot: { mime_type: 'image/png', source: 'fixture', width: 100, height: 50, coordinate_width: 200, coordinate_height: 100, scale: 0.5, resized: true, bytes: 3, original_bytes: 3, max_bytes: 1000, format: 'png' },
        accessibility_tree: [],
      },
      content: [{ type: 'image', mimeType: 'image/png', data: 'AQID' }],
    });
  }
  if (a.app_id === 'unrequested-shot') {
    return reply({
      structuredContent: {
        window_context: { window_id: 22, focused: true, hidden: false },
        accessibility_tree: [],
      },
      content: [{ type: 'image', mimeType: 'image/png', data: 'AQID' }],
    });
  }
  if (a.app_id === 'budgeted') {
    return reply({
      structuredContent: {
        snapshot_id: 'snap-1',
        window_context: { window_id: 22, focused: true, hidden: false, pid: 444, workspace: 1, backend: 'gnome', client_type: 'wayland', terminal: { tty: '/dev/pts/1' } },
        desktop_context: { available: true, status_code: 'ready', matches_caller: false, caller_thread_id: 'caller-uuid', visible_thread_id: 'other-uuid', route_kind: 'local-thread', route_token: 'secret-token', context_cursor: 'cursor-1', message: 'other' },
        screenshot: { mime_type: 'image/png', source: 'fixture', width: 100, height: 50, coordinate_width: 200, coordinate_height: 100, scale: 0.5, resized: true, bytes: 3, original_bytes: 3, max_bytes: 1000, format: 'png' },
        accessibility_tree: [{ index: 0, role: 'button', name: 'First' }],
        accessibility_tree_spill: { path: '/tmp/spill.json', node_count: 40, bytes: 9999, inline_node_count: 1 },
      },
      content: [{ type: 'image', mimeType: 'image/png', data: 'A'.repeat(2000) }],
    });
  }
  const hasApp = a.window_id !== undefined || a.app_id !== undefined;
  return reply({
    structuredContent: {
      snapshot_id: 'snap-' + (++seq),
      window_context: hasApp ? { window_id: 22, title: 'Doc', app_id: 'editor', focused: true, hidden: false, pid: 999, workspace: 2, backend: 'gnome-shell-extension', client_type: 'wayland', terminal: { tty: '/dev/pts/9', root_process: { pid: 1000, command_name: 'bash', command_line: 'bash --secret', cwd: '/home/user/private' } } } : null,
      desktop_context: { available: false, status_code: 'missing', caller_thread_id: 'caller-1', visible_thread_id: null, route_token: 'rt', context_cursor: 'cc', message: 'none' },
      ...(hasApp && a.include_screenshot !== false ? { screenshot: { mime_type: 'image/png', source: 'fixture', width: 100, height: 50, coordinate_width: 200, coordinate_height: 100, scale: 0.5, resized: true, bytes: 3, original_bytes: 3, max_bytes: 1000, format: 'png', cropped_to_window: true } } : {}),
      accessibility_tree: [{ index: 0, role: 'frame', name: 'Doc' }],
    },
    content: hasApp && a.include_screenshot !== false ? [{ type: 'image', mimeType: 'image/png', data: 'AQID' }] : [],
  });
});
`);
  const { createNativeBackendService } = await import('./native-backend-service.mjs');
  const { installLinuxComputerUse } = await import('./native-client.mjs');
  const service = createNativeBackendService({ command: process.execPath, args: [script], timeoutMs: 2000 });
  const budgeted = createNativeBackendService({ command: process.execPath, args: [script], timeoutMs: 2000, treeBudgetBytes: 5000 });
  t.after(async () => { service.shutdown(); budgeted.shutdown(); await rm(dir, { recursive: true, force: true }); });

  await assert.rejects(service.handleRpc({ method: 'get_app_state', params: { include_screenshot: true } }), /app id is required/);
  const passiveDesktop = await service.handleRpc({ method: 'get_app_state', params: {} });
  assert.equal(passiveDesktop.screenshot, undefined);

  await assert.rejects(service.handleRpc({ method: 'get_app_state', app: 'uncropped', params: {} }), /targeted screenshot/);
  await assert.rejects(service.handleRpc({ method: 'get_app_state', app: 'missing-image', params: {} }), /targeted screenshot/);
  await assert.rejects(service.handleRpc({ method: 'get_app_state', app: 'hidden-target', params: {} }), /targeted screenshot/);
  await assert.rejects(service.handleRpc({ method: 'get_app_state', app: 'unrequested-shot', params: { include_screenshot: false } }), /unrequested screenshot/);

  const overBudget = await budgeted.handleRpc({ method: 'get_app_state', app: 'budgeted', params: {} });
  assert.equal(overBudget.accessibility_tree_truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(overBudget)) < 6000);
  assert.equal(overBudget.window_context.pid, undefined);
  assert.equal(overBudget.desktop_context.caller_thread_id, null);
  assert.equal(overBudget.desktop_context.visible_thread_id, null);
  assert.equal(overBudget.desktop_context.route_token, null);

  const original = globalThis.nodeRepl;
  const images = [];
  const writes = [];
  globalThis.nodeRepl = {
    write: value => writes.push(value),
    emitImage: async url => images.push(url),
    rpc: (_, request) => service.handleRpc(request),
  };
  try {
    const cua = {};
    installLinuxComputerUse(cua);
    const state = await cua.get_app_state('linux-window:22', {});
    assert.deepEqual([...state.screenshot_bytes], [1, 2, 3]);
    assert.equal(state.screenshot.data_url, undefined);
    assert.deepEqual(images, ['data:image/png;base64,AQID']);
    assert.equal(state.window_context.window_id, 22);
    assert.equal(state.window_context.pid, undefined);
    assert.equal(state.window_context.terminal, undefined);
    assert.equal(state.window_context.backend, undefined);
    assert.equal(state.window_context.client_type, undefined);
    assert.equal(state.desktop_context.caller_thread_id, null);

    const silentState = await cua.get_app_state('linux-window:22', { emit: false });
    assert.deepEqual([...silentState.screenshot_bytes], [1, 2, 3]);
    assert.equal(images.length, 1);

    const writesBeforeQuietSelect = writes.length;
    const quietApp = await cua.getApp('linux-window:22', { emit: false });
    assert.equal(writes.length, writesBeforeQuietSelect);
    const quietAx = JSON.parse(await quietApp.getAXState({ emit: false, disableDiffing: true }));
    assert.equal(quietAx.window_context.terminal, undefined);
    assert.equal(quietAx.window_context.pid, undefined);
  } finally {
    globalThis.nodeRepl = original;
  }
});

test('cua.screenshot, window actions, and qualified cua.drag enforce exact targets and parameters', async t => {
  const service = await fixture(t, { windowId: '18446744073709551615', structured: true });
  const shotService = await fixture(t, { capture: true });
  const { validateNativeRequest } = await import('./native-protocol.mjs');
  const { installLinuxComputerUse } = await import('./native-client.mjs');

  assert.throws(() => validateNativeRequest({ method: 'activate_window', params: {} }), /app id is required/);
  assert.throws(() => validateNativeRequest({ method: 'move_window', app: 'editor', params: { x: 10, y: 20 } }), /exact linux-window/);
  assert.throws(() => validateNativeRequest({ method: 'resize_window', app: 'linux-window:22', params: { width: 0, height: 100 } }), /Invalid native width/);
  assert.throws(() => validateNativeRequest({ method: 'drag', app: 'editor', params: { start_x: 1, start_y: 2, end_x: 3, end_y: 4 } }), /exact linux-window/);
  assert.throws(() => validateNativeRequest({ method: 'drag', app: 'linux-window:22', params: { start_x: 5, start_y: 5, end_x: 5, end_y: 5 } }), /drag endpoints/);
  assert.throws(() => validateNativeRequest({ method: 'drag', app: 'linux-window:22', params: { start_x: 1, start_y: 2, end_x: 3, end_y: 4, relative: true } }), /Unsupported native operation parameter/);

  const moved = await service.handleRpc({ method: 'move_window', app: 'linux-window:18446744073709551615', params: { x: 10, y: 20 } });
  assert.match(moved.received, /"window_id":18446744073709551615/);
  const dragged = await service.handleRpc({ method: 'drag', app: 'linux-window:18446744073709551615', params: { start_x: 10, start_y: 20, end_x: 50, end_y: 60 } });
  assert.match(dragged.received, /"window_id":18446744073709551615/);

  const original = globalThis.nodeRepl;
  const images = [];
  const calls = [];
  globalThis.nodeRepl = {
    write() {},
    emitImage: async url => images.push(url),
    rpc: async (_, request) => {
      calls.push(request);
      if (request.method === 'screenshot') return shotService.handleRpc(request);
      if (request.method === 'get_app_state') return { accessibility_tree: [] };
      return service.handleRpc(request);
    },
  };
  try {
    const cua = {};
    installLinuxComputerUse(cua);
    const bytes = await cua.screenshot('linux-window:22', { scale: 0.5 });
    assert.deepEqual([...bytes], [1, 2, 3]);
    assert.deepEqual(images, ['data:image/png;base64,AQID']);
    await cua.screenshot('linux-window:22', { emit: false });
    assert.equal(images.length, 1);

    const app = await cua.getApp('linux-window:18446744073709551615', { emit: false });
    await app.activate();
    assert.deepEqual(calls.at(-1), { method: 'activate_window', app: 'linux-window:18446744073709551615', params: {} });
    await app.move(30, 40);
    assert.deepEqual(calls.at(-1), { method: 'move_window', app: 'linux-window:18446744073709551615', params: { x: 30, y: 40 } });
    await app.resize(800, 600);
    assert.deepEqual(calls.at(-1), { method: 'resize_window', app: 'linux-window:18446744073709551615', params: { width: 800, height: 600 } });
    await cua.drag('linux-window:18446744073709551615', { start_x: 100, start_y: 120, end_x: 220, end_y: 180 });
    assert.deepEqual(calls.at(-1), { method: 'drag', app: 'linux-window:18446744073709551615', params: { start_x: 100, start_y: 120, end_x: 220, end_y: 180 } });
    await assert.rejects(app.drag([0, 0], [10, 10]), /not supported/);
  } finally {
    globalThis.nodeRepl = original;
  }
});
