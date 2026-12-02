import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import runtimeModule from "./runtime.js";
import profiles from "./session-cache-profiles.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(path.join(here, "desktop-model-providers.example.json"), "utf8"));
const runtime = runtimeModule.createDesktopProviderRuntime({ rpc: async () => {}, sessionCacheProviders: profiles.SESSION_CACHE_PROVIDERS });
const definition = (id, config = fixture) => runtime.normalize(config).providers.find(provider => provider.id === id).api;
const customParams = (id, model, config = fixture) => ({ modelProvider: id, model, config: { model_providers: { [id]: definition(id, config) } } });

// A protocol peer with the same provider check as the bundled app-server.
// Separate processes deliberately reuse server request ID 7 for approvals.
const fakeServer = `#!${process.execPath}
const fs=require('node:fs'), readline=require('node:readline');
const args=process.argv.slice(2); let provider='openai';
for(let i=0;i<args.length-1;i++) if(args[i]==='-c'&&args[i+1].startsWith('model_provider=')) provider=JSON.parse(args[i+1].slice(15));
const stateFile=process.env.FAKE_SERVER_STATE, loaded=new Set(), statuses=new Map(), approvals=new Map();
const read=()=>JSON.parse(fs.readFileSync(stateFile,'utf8'));
const write=x=>fs.writeFileSync(stateFile,JSON.stringify(x));
const emit=x=>process.stdout.write(JSON.stringify(x)+'\\n');
const result=(id,x)=>emit({id,result:x});
const fail=(id,message)=>emit({id,error:{code:-32600,message}});
const started=t=>{loaded.add(t.id);statuses.set(t.id,{type:'idle'});emit({method:'thread/started',params:{thread:t}});};
readline.createInterface({input:process.stdin}).on('line',line=>{
 let m;try{m=JSON.parse(line)}catch{emit({method:'test/malformed',params:{provider}});return}
 if(!m.method&&m.id===7){const threadId=approvals.get(7);approvals.delete(7);emit({method:'serverRequest/resolved',params:{threadId,requestId:7}});return}
 const p=m.params||{}, id=m.id;
 if(m.method==='initialize'){result(id,{provider});emit({method:'account/updated',params:{provider}});return}
 if(m.method==='initialized')return;
 if(m.method==='thread/start'||m.method==='thread/fork'){
  const all=read(), n=all.length+1, t={id:'fixture-'+n,modelProvider:p.modelProvider||provider,status:{type:'idle'}};
  all.push(t);write(all);started(t);result(id,{thread:t});
  const keys=['DEEPSEEK_API_KEY','MIMO_API_KEY','MINIMAX_API_KEY','QWENCLOUD_API_KEY','MODEL_API_KEY','KIMI_API_KEY','MISTRAL_API_KEY'].filter(k=>process.env[k]);
  emit({method:'test/provider',params:{threadId:t.id,provider,pid:process.pid,remote:args.includes('--remote-control'),signout:args.includes('--startup-sign-out'),keys,baseUrl:p.config?.model_providers?.[provider]?.base_url||null,text:p.text}});return;
 }
 if(m.method==='thread/resume'){
  const t=read().find(t=>t.id===p.threadId);if(!t||t.modelProvider!==provider){fail(id,'provider mismatch');return}
  started(t);result(id,{thread:t});return;
 }
 if(m.method==='thread/read'){
  const t=read().find(t=>t.id===p.threadId);if(!t){fail(id,'missing thread');return}
  result(id,{thread:{...t,status:statuses.get(t.id)||{type:'notLoaded'}}});return;
 }
 if(m.method==='thread/list'){
  result(id,{data:read().map(t=>({...t,status:statuses.get(t.id)||{type:'notLoaded'}})),nextCursor:null});return;
 }
 if(m.method==='thread/loaded/list'){
  const values=[...loaded], start=p.cursor?Number(p.cursor):0, limit=p.limit||values.length||1;
  result(id,{data:values.slice(start,start+limit),nextCursor:start+limit<values.length?String(start+limit):null});return;
 }
 if(m.method==='turn/start'){
  const t=read().find(t=>t.id===p.threadId);if(!t||!loaded.has(t.id)||t.modelProvider!==provider){fail(id,'provider mismatch');return}
  statuses.set(t.id,{type:'active',activeFlags:[]});emit({method:'thread/status/changed',params:{threadId:t.id,status:statuses.get(t.id)}});
  result(id,{turn:{id:'turn-'+provider}});approvals.set(7,t.id);
  emit({id:7,method:'item/commandExecution/requestApproval',params:{threadId:t.id,provider}});return;
 }
 if(m.method==='test/crash'||m.method==='test/primary-exit'){process.exit(4)}
 result(id,{});
});
`;

async function harness(t, options = {}) {
  const root = options.existingRoot ?? await fs.mkdtemp(path.join(os.tmpdir(), "desktop-provider-broker-"));
  const home = path.join(root, "home"), temp = path.join(root, "tmp");
  const routing = path.join(home, "desktop-model-providers.json"), state = path.join(root, "threads.json"), cli = options.cli ?? path.join(root, "native");
  const app = path.join(root, "app"), feature = path.join(app, ".codex-linux/features/desktop-custom-providers");
  if (!options.existingRoot) {
    for (const dir of [home, temp, path.join(root, "config"), path.join(root, "cache"), path.join(root, "state")]) await fs.mkdir(dir, { mode: 0o700 });
    await fs.writeFile(path.join(home, "config.toml"), 'model = "gpt-6.1-terra"\nmodel_reasoning_effort = "max"\n', { mode: 0o600 });
    await fs.writeFile(routing, JSON.stringify(options.routing ?? fixture), { mode: 0o600 });
    await fs.writeFile(state, "[]", { mode: 0o600 });
    if (!options.cli) await fs.writeFile(cli, fakeServer, { mode: 0o700 });
    if (options.launcher) {
      const manifest = JSON.parse(readFileSync(path.join(here, "feature.json"), "utf8"));
      for (const resource of manifest.resources) {
        const target = path.join(app, resource.target);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.copyFile(path.join(here, resource.source), target);
      }
      await fs.mkdir(path.join(app, "resources"), { recursive: true });
      await fs.symlink(cli, path.join(app, "resources/codex"));
    }
  }
  const broker = pathToFileURL(path.join(here, "provider-broker.mjs")).href;
  const args = options.launchArgs ?? ["app-server", "--listen", "stdio://"];
  const source = `import {runProviderBroker} from ${JSON.stringify(broker)};process.exitCode=await runProviderBroker({cli:${JSON.stringify(cli)},args:${JSON.stringify(args)},env:process.env,routingFile:${JSON.stringify(routing)}${options.cache ? `,cacheProvider:${JSON.stringify(options.cache)},cacheModels:${JSON.stringify(options.cacheModels)}` : ""}});`;
  const testConfig = options.routing ?? fixture;
  const testKeys = Object.fromEntries(runtime.normalize(testConfig).providers.filter(provider => provider.api).map(provider => [provider.api.env_key, "synthetic-only"]));
  const command = options.launcher ? [path.join(feature, "desktop-cli-launch.mjs"), ...args] : ["--input-type=module", "-e", source];
  const child = spawn(process.execPath, command, { stdio: ["pipe", "pipe", "pipe"], env: {
    PATH: process.env.PATH, HOME: home, CODEX_HOME: home, TMPDIR: temp, LANG: "C.UTF-8",
    XDG_CONFIG_HOME: path.join(root, "config"), XDG_CACHE_HOME: path.join(root, "cache"), XDG_STATE_HOME: path.join(root, "state"),
    CODEX_LINUX_APP_DIR: app, FAKE_SERVER_STATE: state, ...testKeys,
  } });
  const events = [], notifier = new EventEmitter(), pending = new Map();
  let sequence = 0, buffer = "", stderr = "";
  child.stderr.setEncoding("utf8"); child.stderr.on("data", chunk => { stderr += chunk; });
  child.stdout.setEncoding("utf8"); child.stdout.on("data", chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      let message; try { message = JSON.parse(line); } catch { continue; }
      if (!message.method && pending.has(message.id)) { const done = pending.get(message.id); pending.delete(message.id); done(message); }
      else { events.push(message); notifier.emit("event"); }
    }
  });
  child.once("close", () => {
    for (const [id, done] of pending) done({ id, error: { message: "Test broker exited." } });
    pending.clear();
  });
  function send(message) { child.stdin.write(JSON.stringify(message) + "\n"); }
  async function request(method, params = {}, split = false) {
    const id = `client-${++sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(Error(`${method} timed out: ${stderr}`)); }, 10000);
      pending.set(id, message => { clearTimeout(timer); resolve(message); });
      if (split) {
        const line = Buffer.from(JSON.stringify({ id, method, params }) + "\n");
        const mark = line.indexOf(Buffer.from("🌲"));
        assert.ok(mark >= 0);
        child.stdin.write(line.subarray(0, mark + 2)); child.stdin.write(line.subarray(mark + 2));
      } else send({ id, method, params });
    });
  }
  async function waitFor(predicate) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { notifier.off("event", check); reject(Error(`event timed out: ${stderr}`)); }, 10000);
      function check() {
        const found = events.find(predicate);
        if (found) { clearTimeout(timer); notifier.off("event", check); resolve(found); }
      }
      notifier.on("event", check); check();
    });
  }
  async function close() {
    if (child.exitCode != null || child.signalCode != null) return;
    const finished = once(child, "close"); child.stdin.end();
    const timeout = setTimeout(() => child.kill("SIGTERM"), 3000);
    await finished; clearTimeout(timeout);
  }
  t.after(async () => { await close(); if (!options.preserveRoot && !options.existingRoot) await fs.rm(root, { recursive: true, force: true }); });
  try {
    const init = await request("initialize", { clientInfo: { name: "broker-test", version: "1" }, capabilities: { experimentalApi: true } });
    const safeStartupError = `${init.error?.message ?? ""} ${stderr}`.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/ig, "[id]")
      .replace(/\/[^\s:'"]+/g, "[path]").slice(0, 400);
    assert.ok(init.result, `Server initialization failed: ${safeStartupError}`);
    if (!options.cli) assert.equal(init.result.provider, "openai"); send({ method: "initialized" });
  } catch (error) {
    await close();
    if (!options.existingRoot) await fs.rm(root, { recursive: true, force: true });
    throw error;
  }
  return { request, send, sendRaw: line => child.stdin.write(line + "\n"), waitFor, events, routing, root, home, close, pid: child.pid,
    kill: signal => child.kill(signal), waitClosed: () => child.exitCode != null || child.signalCode != null ? Promise.resolve() : once(child, "close"), stderr: () => stderr };
}

async function waitForProcessExit(pid) {
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    try {
      const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
      if (stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ")) return;
    } catch (error) { if (["ENOENT", "ESRCH"].includes(error.code)) return; throw error; }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw Error("A broker-owned test server did not exit.");
}

test("concurrent provider threads preserve events, approval ownership, list status and cold resume", async t => {
  const h = await harness(t, { launchArgs: ["app-server", "--listen", "stdio://", "--remote-control", "--startup-sign-out"] });
  const openai = (await h.request("thread/start", { modelProvider: "openai", model: "gpt-fixture" })).result.thread.id;
  const minimax = (await h.request("thread/start", customParams("minimax", "MiniMax-M3.1-Flash"))).result.thread.id;
  const primaryLaunch = (await h.waitFor(x => x.method === "test/provider" && x.params.threadId === openai)).params;
  const customLaunch = (await h.waitFor(x => x.method === "test/provider" && x.params.threadId === minimax)).params;
  assert.equal(customLaunch.provider, "minimax");
  assert.equal(primaryLaunch.remote, true); assert.equal(primaryLaunch.signout, true);
  assert.equal(customLaunch.remote, false); assert.equal(customLaunch.signout, false);
  assert.deepEqual(customLaunch.keys, ["MINIMAX_API_KEY"]);
  const [a, b] = await Promise.all([
    h.request("turn/start", { threadId: openai, model: "gpt-fixture" }),
    h.request("turn/start", { threadId: minimax, model: "MiniMax-M3.1-Flash" }),
  ]);
  assert.equal(a.result.turn.id, "turn-openai"); assert.equal(b.result.turn.id, "turn-minimax");
  const ar = await h.waitFor(x => x.method === "item/commandExecution/requestApproval" && x.params.threadId === openai);
  const br = await h.waitFor(x => x.method === "item/commandExecution/requestApproval" && x.params.threadId === minimax);
  assert.notEqual(ar.id, br.id); assert.notEqual(ar.id, 7); assert.notEqual(br.id, 7);
  h.send({ id: br.id, result: { decision: "decline" } }); h.send({ id: ar.id, result: { decision: "decline" } });
  await h.waitFor(x => x.method === "serverRequest/resolved" && x.params.threadId === minimax && x.params.requestId === br.id);
  await h.waitFor(x => x.method === "serverRequest/resolved" && x.params.threadId === openai && x.params.requestId === ar.id);
  const list = (await h.request("thread/list")).result.data;
  assert.equal(list.find(x => x.id === minimax).status.type, "active");
  const first = (await h.request("thread/loaded/list", { limit: 1 })).result;
  assert.equal(first.data.length, 1); assert.ok(first.nextCursor);
  const second = (await h.request("thread/loaded/list", { limit: 1, cursor: first.nextCursor })).result;
  assert.deepEqual(new Set([...first.data, ...second.data]), new Set([openai, minimax]));
  assert.equal(second.nextCursor, null);
  assert.deepEqual(new Set((await h.request("thread/loaded/list")).result.data), new Set([openai, minimax]));
  assert.ok((await h.request("thread/loaded/list", { cursor: "invalid" })).error);
  assert.equal(h.events.filter(x => x.method === "account/updated").length, 1, "secondary account state must not replace the primary");
  const crashed = await h.request("test/crash", { threadId: minimax });
  assert.match(crashed.error.message, /outcome may be unknown/);
  await h.waitFor(x => x.method === "thread/status/changed" && x.params.threadId === minimax && x.params.status.type === "systemError");
  const resumed = await h.request("thread/resume", { threadId: minimax, ...customParams("minimax", "MiniMax-M3.1-Flash") });
  assert.equal(resumed.result.thread.id, minimax);
  assert.equal((await h.request("turn/start", { threadId: minimax, model: "MiniMax-M3.1-Flash" })).result.turn.id, "turn-minimax");
  assert.doesNotMatch(h.stderr(), /synthetic-only/);
});

test("routing rejects changed provider settings and cross-provider models before sending a turn", async t => {
  const h = await harness(t);
  const id = (await h.request("thread/start", customParams("minimax", "MiniMax-M3.1-Flash"))).result.thread.id;
  assert.match((await h.request("turn/start", { threadId: id, model: "gpt-fixture" })).error.message, /provider changed/);
  const changed = structuredClone(fixture);
  changed.providers.find(provider => provider.id === "minimax").api.base_url = "https://other.example/v1";
  await fs.writeFile(h.routing, JSON.stringify(changed));
  assert.match((await h.request("turn/start", { threadId: id, model: "MiniMax-M3.1-Flash" })).error.message, /provider changed/);
  assert.match((await h.request("thread/start", customParams("minimax", "MiniMax-M3.1-Flash"))).error.message, /provider/);
});

test("primary shutdown and abrupt broker death do not leave its provider servers running", async t => {
  for (const abrupt of [false, true]) {
    const h = await harness(t);
    const openai = (await h.request("thread/start", { modelProvider: "openai", model: "gpt-fixture" })).result.thread.id;
    const custom = (await h.request("thread/start", customParams("minimax", "MiniMax-M3.1-Flash"))).result.thread.id;
    const a = await h.waitFor(x => x.method === "test/provider" && x.params.threadId === openai);
    const b = await h.waitFor(x => x.method === "test/provider" && x.params.threadId === custom);
    const closed = h.waitClosed();
    if (abrupt) h.kill("SIGKILL");
    else h.send({ id: "primary-shutdown", method: "test/primary-exit", params: {} });
    await closed;
    await Promise.all([waitForProcessExit(a.params.pid), waitForProcessExit(b.params.pid)]);
  }
});

test("optional session-cache routing remains scoped to its provider", async t => {
  const cache = fixture.providers.find(provider => provider.id === "qwencloud");
  const h = await harness(t, { cache, cacheModels: ["qwen3.8-max"] });
  const id = (await h.request("thread/start", { ...customParams("qwencloud", "qwen3.8-max"), text: "fixture 🌲" }, true)).result.thread.id;
  const observed = await h.waitFor(x => x.method === "test/provider" && x.params.threadId === id);
  assert.equal(observed.params.provider, "qwencloud");
  assert.equal(observed.params.text, "fixture 🌲");
  assert.match(observed.params.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]+\/v1$/);
  h.sendRaw("malformed-native-input");
  assert.equal((await h.waitFor(x => x.method === "test/malformed")).params.provider, "openai");
  assert.doesNotMatch(h.stderr(), /synthetic-only/);
});

test("bundled app-server accepts first turns and cold resumes for every configured non-Muse provider", {
  skip: !process.env.CODEX_DESKTOP_BROKER_REAL_CLI || process.env.CODEX_DESKTOP_BROKER_NETWORK_DISABLED !== "1",
}, async t => {
  const cli = process.env.CODEX_DESKTOP_BROKER_REAL_CLI;
  assert.ok(path.isAbsolute(cli));
  const configured = process.env.CODEX_DESKTOP_TEST_PROVIDER_CONFIG
    ? JSON.parse(readFileSync(process.env.CODEX_DESKTOP_TEST_PROVIDER_CONFIG, "utf8")) : fixture;
  runtime.normalize(configured);
  const preferred = { deepseek: "deepseek-flash", mimo: "mimo-v2.6-pro", minimax: "MiniMax-M3.1-Flash",
    qwencloud: "qwen3.8-max", kimi: "k3.1-pro", mistral: "mistral-large-4" };
  const mappings = Object.entries(configured.model_providers).filter(([model, provider]) => provider !== "openai" && !/^muse-/i.test(model));
  const providers = [...new Set(mappings.map(([, provider]) => provider))].sort();
  assert.ok(providers.length, "no non-Muse custom providers were configured");
  for (const provider of providers) {
    const available = mappings.filter(([, id]) => id === provider).map(([model]) => model).sort();
    const model = available.includes(preferred[provider]) ? preferred[provider] : available[0];
    await t.test(`${provider} / ${model}`, async childTest => {
      const routing = { version: 1, default_provider: "openai",
        providers: configured.providers.filter(item => item.id === "openai" || item.id === provider),
        model_providers: { [model]: provider } };
      const routeRuntime = runtimeModule.createDesktopProviderRuntime({ sessionCacheProviders: profiles.SESSION_CACHE_PROVIDERS,
        rpc: async method => method === "codex-home" ? { codexHome: "/offline" } : { contents: JSON.stringify(routing) } });
      const launchArgs = ["app-server", "--listen", "stdio://", "--remote-control", "--analytics-default-enabled"];
      const first = await harness(childTest, { cli, routing, launchArgs, launcher: true, preserveRoot: true });
      let second;
      try {
        const openai = await first.request("thread/start", { cwd: first.root, modelProvider: "openai", model: "gpt-6.1-terra" });
        const startParams = await routeRuntime.route("thread/start", { cwd: first.root, modelProvider: "openai", model, config: {} }, "local", {});
        const custom = await first.request("thread/start", startParams);
        const safeError = String(openai.error?.message ?? "").replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/ig, "[id]")
          .replace(/\/[^\s:'"]+/g, "[path]").slice(0, 300);
        assert.equal(openai.result?.thread?.modelProvider, "openai", `OpenAI thread creation failed: ${safeError}`);
        assert.equal(custom.result?.thread?.modelProvider, provider, "custom thread creation failed");
        const openaiId = openai.result.thread.id, customId = custom.result.thread.id;
        const input = [{ type: "text", text: "Hello", text_elements: [] }];
        const [a, b] = await Promise.all([
          first.request("turn/start", { threadId: openaiId, model: "gpt-6.1-terra", input }),
          first.request("turn/start", { threadId: customId, model, input }),
        ]);
        assert.ok(a.result?.turn?.id, "OpenAI first turn was rejected");
        assert.ok(b.result?.turn?.id, `${provider} first turn was rejected`);
        await Promise.all([
          first.request("turn/interrupt", { threadId: openaiId, turnId: a.result.turn.id }),
          first.request("turn/interrupt", { threadId: customId, turnId: b.result.turn.id }),
        ]);
        const loaded = await first.request("thread/loaded/list");
        assert.ok(loaded.result.data.includes(openaiId)); assert.ok(loaded.result.data.includes(customId));
        if (provider === providers[0]) {
          const children = (await fs.readFile(`/proc/${first.pid}/task/${first.pid}/children`, "utf8")).trim().split(/\s+/).filter(Boolean).map(Number);
          assert.ok(children.length >= 2, "both bundled servers must be broker children");
          const closed = first.waitClosed(); first.kill("SIGKILL"); await closed;
          await Promise.all(children.map(waitForProcessExit));
        } else await first.close();
        second = await harness(childTest, { cli, routing, launchArgs, launcher: true, existingRoot: first.root });
        const readClient = { sendRequest: async () => ({ thread: { modelProvider: provider, model } }) };
        const resumeParams = await routeRuntime.route("thread/resume", { threadId: customId, cwd: first.root, model: null, config: {} }, "local", readClient);
        const resumed = await second.request("thread/resume", resumeParams);
        assert.equal(resumed.result?.thread?.modelProvider, provider, `${provider} cold resume was rejected`);
        const next = await second.request("turn/start", { threadId: customId, model, input });
        assert.ok(next.result?.turn?.id, `${provider} resumed turn was rejected`);
        assert.doesNotMatch(first.stderr() + second.stderr(), /synthetic-only/);
      } finally {
        await first.close(); await second?.close();
        await fs.rm(first.root, { recursive: true, force: true });
      }
    });
  }
});
