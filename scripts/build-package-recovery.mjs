// Invoked only by the saved recovery runner under the storage/runtime guard.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readJson,fileHash,treeDigest,sha256,writeNew,verifySignedInput} from './lib/build-workflow.mjs';
import {assertPackagedBuilder,nextBuildCapacity} from './build-workflow.mjs';
import { verifyDebLayout } from './lib/verify-rosterloom-deb.js';
const root=path.resolve(import.meta.dirname,'..');
const parent=fs.readFileSync(`/proc/${process.ppid}/cmdline`,'utf8').split('\0');
assert(parent.includes(path.join(root,'.codex/skills/codex-desktop-custom-build/scripts/run-guarded-command.js')));
const c=readJson(process.argv[2]),p=readJson(c.planFile);
const workspace=path.join(p.work,'verify'),app=path.join(workspace,'opt/rosterloom');
assert.equal(execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),c.controlCommit);
assert.equal(execFileSync('git',['status','--porcelain=v1'],{cwd:root,encoding:'utf8'}).trim(),'');
assert.equal(fileHash(p.deb),c.packageSha256);
assert.equal(fileHash(p.pin.featureConfig),p.pin.featureSha256);
verifySignedInput({repo:root,signedDir:p.signedDir,upstreamDeb:p.upstreamDeb,architecture:p.upstream.architecture});
for(const [field,expected] of [['Package','rosterloom'],['Version',p.packageVersion],['Architecture',p.upstream.architecture]])
  assert.equal(execFileSync('dpkg-deb',['-f',p.deb,field],{encoding:'utf8'}).trim(),expected);
const info=readJson(path.join(app,'.codex-linux/build-info.json'));
assert.equal(info.source.commit,p.pin.commit); assert.equal(info.source.dirty,false);
assert.equal(info.upstreamLinuxPackage.sha256,p.upstream.sha256);
assert.deepEqual([...info.linuxFeatures.enabled].sort(),[...p.enabled].sort());
assert(Array.isArray(readJson(path.join(app,'.codex-linux/patch-report.json')).patches));
assert(!fs.existsSync(path.join(workspace,'DEBIAN')));
verifyDebLayout(workspace, true, {
  featuresConfigPath: p.pin.featureConfig, strictConfig: true,
});
assertPackagedBuilder(p,app,workspace);
const before=treeDigest(workspace);
writeNew(path.join(c.evidence,'detail.json'),{parity:{passed:true,proof:'complete streamed Debian payload hashes, modes, symlinks and membership'},
  packageSha256:c.packageSha256,packageVersion:p.packageVersion,sourceCommit:p.pin.commit,
  payloadTreeSha256:before,planSha256:sha256(fs.readFileSync(c.planFile)),providerModelPrompts:0});
writeNew(path.join(c.evidence,'next-build-capacity.json'),nextBuildCapacity(p));
console.log(JSON.stringify({state:'PACKAGE_RECOVERY_CHECKS_PASSED',providerModelPrompts:0}));
