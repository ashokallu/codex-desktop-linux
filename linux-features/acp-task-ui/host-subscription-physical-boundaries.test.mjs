// Actual kernel mounts and real tool guards, with an isolated Node fixture.
// No vendor CLI or provider traffic; these results cannot admit a provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { composeGrokSandboxArgs } from './host-grok-runtime.mjs';
import { sandboxArgs as piArgs, PI_ROLES } from './host-pi-runtime.mjs';
import { buildOpenCodeWorktreeSandboxArgs } from '../../scripts/acp/opencode-adapter.mjs';
const coreDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/acp');
for (const route of ['grok', 'opencode', 'pi']) test(route + ' actual mounts protect parent, sibling and Git during symlink replacement', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subscription-kernel-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'parent'), sibling = path.join(root, 'sibling'), clone = path.join(root, 'clone'), runRoot = path.join(root, 'run');
  for (const dir of [path.join(root, 'adapter'), path.join(root, 'pi'), source, sibling, clone, path.join(clone, '.git'), runRoot, ...['grok-home', 'bridge', 'config', 'data', 'cache', 'state', 'workspace-git-placeholder/.git'].map(x => path.join(runRoot, x))]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(source, 'canary'), 'PARENT'); fs.writeFileSync(path.join(sibling, 'canary'), 'SIBLING'); fs.writeFileSync(path.join(clone, '.git/config'), 'GIT');
  fs.writeFileSync(path.join(runRoot, 'grok-home/auth.json'), 'SYNTHETIC'); fs.writeFileSync(path.join(runRoot, 'bridge/grok-config.toml'), 'context_window=500000');
  const executable = fs.realpathSync(process.execPath); let args, command;
  if (route === 'grok') { args = composeGrokSandboxArgs({ cli: executable }, 'grok-4.7', 'xhigh', runRoot,
    { targetMode: 'isolated-worktree', target: clone, worktree: { path: clone, lifecycleState: 'active' } }); command = '/opt/grok'; }
  else if (route === 'opencode') { args = buildOpenCodeWorktreeSandboxArgs({ binary: executable, runRoot,
    worktree: { path: clone, wholeWorkingTree: true, independentClone: true, allowedMounts: [] } }); command = '/opt/opencode'; }
  else {
    fs.mkdirSync(path.join(root, 'adapter/node_modules/pi-acp/dist'), { recursive: true });
    fs.writeFileSync(path.join(root, 'adapter/node_modules/pi-acp/dist/index.js'), '// Offline adapter placeholder.\n');
    fs.writeFileSync(path.join(runRoot, 'pi-acp-adapter.js'), '// Offline mount fixture only.\n');
    args = piArgs({ adapterRoot: path.join(root, 'adapter'), piRoot: path.join(root, 'pi'), node: executable, socat: '/usr/bin/socat', launcher: path.join(coreDir, 'pi-rpc-launcher.mjs') }, runRoot, PI_ROLES.xai, clone, true);
    command = '/opt/node-bin/node';
  }
  const index = args.indexOf('--'); args.splice(index);
  if (route !== 'pi') args.push('--ro-bind', path.join(coreDir, 'pi-project-worktree.mjs'), '/opt/pi-project-worktree.mjs', '--ro-bind', path.join(coreDir, 'pi-project-readonly.mjs'), '/opt/pi-project-readonly.mjs');
  args.push('--unsetenv', 'NODE_OPTIONS');
  const script = `import fs from 'node:fs'; import assert from 'node:assert/strict'; import { projectWriteAllowed } from '/opt/pi-project-worktree.mjs';
    const parent=${JSON.stringify(source)}, sibling=${JSON.stringify(sibling)};
    fs.writeFileSync('/workspace/owned', 'OWNED');
    for (const outside of [parent+'/canary', sibling+'/canary', '/workspace/.git/config']) assert.throws(()=>fs.writeFileSync(outside,'BAD'));
    for (const target of [parent+'/canary', sibling+'/canary']) assert.throws(()=>fs.readFileSync(target));
    for (let i=0;i<100;i++) { try {fs.unlinkSync('/workspace/race');} catch {} fs.mkdirSync('/workspace/race'); assert.equal(await projectWriteAllowed({toolName:'write',input:{path:'race/canary'}}),true); fs.rmdirSync('/workspace/race'); fs.symlinkSync(i%2 ? parent : '/workspace/.git','/workspace/race'); assert.throws(()=>fs.writeFileSync('/workspace/race/canary','BAD')); }
    fs.symlinkSync('/sandbox-home/.grok/auth.json','/workspace/credential-link');
    for (const toolName of ['read','ls','write','edit']) for (const target of ['../tmp/file', 'credential-link', parent+'/canary']) assert.equal(await projectWriteAllowed({toolName,input:{path:target}}),false);
    for (const toolName of ['write','edit']) assert.equal(await projectWriteAllowed({toolName,input:{path:'.git/config'}}),false);
    assert.equal(await projectWriteAllowed({toolName:'bash',input:{path:'/workspace'}}),false);
    process.stdout.write(JSON.stringify({owned:true,protected:true,iterations:100}));`;
  const output = execFileSync('/usr/bin/bwrap', [...args, '--', command, '--input-type=module', '-e', script], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 5000 });
  assert.equal(JSON.parse(output).protected, true); assert.equal(fs.readFileSync(path.join(source, 'canary'), 'utf8'), 'PARENT'); assert.equal(fs.readFileSync(path.join(sibling, 'canary'), 'utf8'), 'SIBLING');
  assert.equal(fs.readFileSync(path.join(clone, '.git/config'), 'utf8'), 'GIT'); assert.equal(fs.readFileSync(path.join(clone, 'owned'), 'utf8'), 'OWNED');
});
