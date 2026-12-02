import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { ensureBundledProjectTools, stageProjectToolsBundle } from './project-tools-bundle.mjs';

const run = promisify(execFile);

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-bundle-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const feature = path.join(root, 'app/.codex-linux/features/acp-task-ui');
  const coreDir = path.join(feature, 'acp'), home = path.join(root, 'home');
  await fs.mkdir(coreDir, { recursive: true });
  await fs.mkdir(home);
  return { root, feature, coreDir, home, bundle: path.join(feature, 'project-tools-bundle.tar') };
}

test('a missing package bundle does not fall back to a legacy user directory', async t => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.home, '.local/share/codex-desktop/acp-agents/project-tools/1'), { recursive: true });
  await assert.rejects(ensureBundledProjectTools(f), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(f.home, '.cache/codex-desktop/acp-project-tools')), { code: 'ENOENT' });
});

test('a corrupt bundle is refused and its partial extraction is removed', async t => {
  const f = await fixture(t);
  await fs.writeFile(f.bundle, 'not a tar archive');
  await assert.rejects(ensureBundledProjectTools(f));
  const cache = path.join(f.home, '.cache/codex-desktop/acp-project-tools');
  assert.deepEqual(await fs.readdir(cache), []);
});

test('a symlinked or writable package bundle is refused', async t => {
  const f = await fixture(t);
  const other = path.join(f.root, 'other.tar');
  await fs.writeFile(other, 'fixture');
  await fs.symlink(other, f.bundle);
  await assert.rejects(ensureBundledProjectTools(f), /ACP_PROJECT_TOOLS_BUNDLE_INVALID/);
  await fs.unlink(f.bundle);
  await fs.writeFile(f.bundle, 'fixture', { mode: 0o666 });
  await fs.chmod(f.bundle, 0o666);
  await assert.rejects(ensureBundledProjectTools(f), /ACP_PROJECT_TOOLS_BUNDLE_INVALID/);
});

test('a bundle cannot extract a parent-relative entry outside its cache', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.root, 'payload'), 'unexpected');
  await run('/usr/bin/tar', ['--transform=s,^payload$,../../escape,', '-cf', f.bundle,
    '-C', f.root, 'payload']);
  await assert.rejects(ensureBundledProjectTools(f));
  await assert.rejects(fs.stat(path.join(f.home, '.cache/codex-desktop/escape')), { code: 'ENOENT' });
});

test('a carried invalid bundle fails staging without publishing an output', async t => {
  const f = await fixture(t);
  await fs.writeFile(f.bundle, 'not a tar archive');
  const output = path.join(f.root, 'next-app');
  await assert.rejects(stageProjectToolsBundle({ scriptDir: f.root, installDir: output,
    architecture: process.arch, env: { ...process.env, CODEX_PROJECT_TOOLS_BUNDLE_SOURCE: f.bundle } }));
  await assert.rejects(fs.stat(path.join(output, '.codex-linux/features/acp-task-ui/project-tools-bundle.tar')),
    { code: 'ENOENT' });
});

test('a real built bundle is extracted and validated from an empty home',
  { skip: !process.env.ACP_PROJECT_TOOLS_TEST_BUNDLE }, async t => {
    const f = await fixture(t);
    await fs.copyFile(process.env.ACP_PROJECT_TOOLS_TEST_BUNDLE, f.bundle);
    await fs.chmod(f.bundle, 0o644);
    const [first, second] = await Promise.all([
      ensureBundledProjectTools(f), ensureBundledProjectTools(f),
    ]);
    assert.equal(first.root, second.root);
    assert.equal(typeof first.require('@modelcontextprotocol/sdk/server/index.js').Server, 'function');
    assert.deepEqual((await fs.readdir(path.dirname(first.root))).filter(name => name.startsWith('.unpack-')), []);
    await assert.rejects(fs.stat(path.join(f.home, '.local/share/codex-desktop/acp-agents/project-tools')), { code: 'ENOENT' });
    // The bundled static client remains valid after the private extraction.
    assert.ok((await fs.stat(path.join(first.root, 'bridge/client'))).mode & 0o100);
  });

test('a rebuild carries the real bundle without npm or a compiler',
  { skip: !process.env.ACP_PROJECT_TOOLS_TEST_BUNDLE }, async t => {
    const f = await fixture(t);
    const output = path.join(f.root, 'next-app');
    await stageProjectToolsBundle({ scriptDir: f.root, installDir: output, architecture: process.arch,
      env: { PATH: '', CODEX_PROJECT_TOOLS_BUNDLE_SOURCE: process.env.ACP_PROJECT_TOOLS_TEST_BUNDLE } });
    const carried = path.join(output, '.codex-linux/features/acp-task-ui/project-tools-bundle.tar');
    assert.deepEqual(await fs.readFile(carried), await fs.readFile(process.env.ACP_PROJECT_TOOLS_TEST_BUNDLE));
  });

test('a staged runtime serves a shell request for a fresh user without legacy files',
  { skip: !process.env.ACP_PROJECT_TOOLS_TEST_BUNDLE, timeout: 30_000 }, async t => {
    const f = await fixture(t);
    await fs.copyFile(process.env.ACP_PROJECT_TOOLS_TEST_BUNDLE, f.bundle);
    await fs.chmod(f.bundle, 0o644);
    const core = (await fs.readFile('linux-features/acp-task-ui/acp-core-files.txt', 'utf8'))
      .split('\n').map(line => line.trim()).filter(Boolean);
    for (const name of core) {
      const destination = path.join(f.coreDir, name);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.copyFile(path.join('scripts/acp', name), destination);
    }
    for (const name of await fs.readdir('linux-features/acp-task-ui'))
      if (name.endsWith('.mjs')) await fs.copyFile(path.join('linux-features/acp-task-ui', name), path.join(f.feature, name));
    const workspace = path.join(f.root, 'workspace');
    await fs.mkdir(workspace);
    const script = `
      import net from 'node:net'; import path from 'node:path'; import { pathToFileURL } from 'node:url';
      const coreDir=process.argv[1], workspace=process.argv[2];
      const {startProjectTools}=await import(pathToFileURL(path.join(coreDir,'project-tools.mjs')));
      const {ensureBundledProjectTools}=await import(pathToFileURL(path.join(coreDir,'project-tools-bundle.mjs')));
      const tools=await startProjectTools({workspace,coreDir,node:process.execPath,bwrap:'/usr/bin/bwrap'});
      const deps=await ensureBundledProjectTools({coreDir});
      const {Client}=deps.require('@modelcontextprotocol/sdk/client/index.js');
      const socket=net.createConnection(tools.socketPath); let buffer='';
      const wire={start:()=>new Promise((resolve,reject)=>{socket.once('error',reject);socket.once('connect',()=>{socket.write(JSON.stringify({token:tools.token})+'\\n');resolve()})}),send:async frame=>socket.write(JSON.stringify(frame)+'\\n'),close:async()=>socket.destroy()};
      socket.setEncoding('utf8'); socket.on('data',chunk=>{buffer+=chunk;for(;;){const i=buffer.indexOf('\\n');if(i<0)break;const line=buffer.slice(0,i);buffer=buffer.slice(i+1);wire.onmessage?.(JSON.parse(line))}});
      socket.on('error',error=>wire.onerror?.(error));socket.once('close',()=>wire.onclose?.());
      const client=new Client({name:'fresh-project-tools-test',version:'1'});
      try {await client.connect(wire);tools.activate('fresh-test');const result=await client.callTool({name:'shell',arguments:{command:'printf bundle-ok'}});const value=JSON.parse(result.content[0].text);if(value.exitCode!==0||value.output!=='bundle-ok')throw Error('PROJECT_TOOLS_SHELL_FAILED');await tools.revoke();console.log('bundle-ok')}
      finally {await client.close();await tools.close()}`;
    const result = await run(process.execPath, ['--input-type=module', '-e', script, f.coreDir, workspace],
      { env: { ...process.env, HOME: f.home, TMPDIR: os.tmpdir() }, timeout: 25_000 });
    assert.match(result.stdout, /^bundle-ok\n$/);
    await assert.rejects(fs.stat(path.join(f.home, '.local/share/codex-desktop/acp-agents/project-tools')), { code: 'ENOENT' });
  });
