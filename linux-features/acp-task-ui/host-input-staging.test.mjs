import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import {realpath} from 'node:fs/promises';
import path from 'node:path';
import {freezeInputs,stageFrozenInputs,verifyFrozenSources} from './host-input-staging.mjs';

const scratch=fileURLToPath(new URL('../../tmp/acp/scratch/input-staging/',import.meta.url));

// The staging root must be a canonical real directory: the anchored traversal
// refuses a source root whose realpath differs from the declared path.
async function fixture(t){
  await mkdir(scratch,{recursive:true});
  const root=await realpath(await mkdtemp(path.join(scratch,'case-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return root;
}

async function checkout(t){
  const root=await fixture(t);
  const source=path.join(root,'checkout');
  await mkdir(path.join(source,'reports'),{recursive:true});
  await writeFile(path.join(source,'reports','planner.md'),'# planner report\n');
  return {root,source};
}

test('an absolute source inside the source checkout freezes the same bytes as its relative form',async t=>{
  const {source}=await checkout(t);
  const absolute=path.join(source,'reports','planner.md');
  const entries=[{source:absolute,destination:'reports/planner.md',purpose:'working-baseline'}];
  const frozen=await freezeInputs({sourceRoot:source,entries});
  assert.equal(frozen.ok,true,frozen.reason);
  const relative=await freezeInputs({sourceRoot:source,entries:[{source:'reports/planner.md',destination:'reports/planner.md',purpose:'working-baseline'}]});
  assert.equal(relative.ok,true,relative.reason);
  // The absolute declaration reads the same bytes and the same anchored path.
  assert.equal(frozen.manifest.entries[0].sha256,relative.manifest.entries[0].sha256);
  assert.equal(frozen.manifest.entries[0].bytes,relative.manifest.entries[0].bytes);
  assert.equal(frozen.inputsDigest,relative.inputsDigest);
  assert.equal(frozen.manifest.entries[0].source,'reports/planner.md');
  assert.equal(frozen.contents.get('reports/planner.md').toString(),'# planner report\n');
});

test('an absolute source stages into the target and still verifies against its source',async t=>{
  const {root,source}=await checkout(t);
  const target=path.join(root,'target');
  await mkdir(target);
  const frozen=await freezeInputs({sourceRoot:source,entries:[
    {source:path.join(source,'reports','planner.md'),destination:'reports/planner.md',purpose:'working-baseline'}]});
  assert.equal(frozen.ok,true,frozen.reason);
  const staged=await stageFrozenInputs({targetRoot:target,manifest:frozen.manifest,contents:frozen.contents});
  assert.equal(staged.ok,true,staged.reason);
  assert.equal(await readFile(path.join(target,'reports','planner.md'),'utf8'),'# planner report\n');
  const verified=await verifyFrozenSources({manifest:frozen.manifest,contents:frozen.contents});
  assert.equal(verified.ok,true,verified.reason);
});

test('an absolute source outside the source checkout is refused without claiming access',async t=>{
  const {root,source}=await checkout(t);
  const outside=path.join(root,'outside.md');
  await writeFile(outside,'outside\n');
  const refused=await freezeInputs({sourceRoot:source,entries:[
    {source:outside,destination:'reports/outside.md',purpose:'working-baseline'}]});
  assert.equal(refused.ok,false);
  assert.equal(refused.reason,'source-absolute');
  assert.equal(refused.beforeContact,true);
  assert.equal(refused.path,outside);
  assert.equal(refused.contents,undefined);
  // A path that only leaves the checkout through a parent segment is the same
  // refusal, not a widened read.
  const traversed=await freezeInputs({sourceRoot:source,entries:[
    {source:path.join(source,'..','outside.md'),destination:'reports/outside.md',purpose:'working-baseline'}]});
  assert.equal(traversed.ok,false);
  assert.equal(traversed.reason,'source-absolute');
});

test('a relative source that leaves the source checkout is refused with a distinct reason',async t=>{
  const {source}=await checkout(t);
  for (const name of ['../outside.md','reports/../../outside.md','.git/config','reports\\planner.md']) {
    const refused=await freezeInputs({sourceRoot:source,entries:[{source:name,destination:'reports/out.md',purpose:'working-baseline'}]});
    assert.equal(refused.ok,false,name);
    assert.equal(refused.reason,'source-escape',name);
  }
});

test('an absolute source keeps the anchored traversal boundary',async t=>{
  const {source}=await checkout(t);
  await symlink('reports',path.join(source,'alias'),'dir');
  const refused=await freezeInputs({sourceRoot:source,entries:[
    {source:path.join(source,'alias','planner.md'),destination:'reports/planner.md',purpose:'working-baseline'}]});
  assert.equal(refused.ok,false);
  assert.equal(refused.reason,'symlink');
});

test('sealed evidence stays held and names the supported carry',async t=>{
  const {source}=await checkout(t);
  const refused=await freezeInputs({sourceRoot:source,entries:[
    {source:'reports/planner.md',destination:'reports/planner.md',purpose:'evidence'}]});
  assert.equal(refused.ok,false);
  assert.equal(refused.reason,'sealed-evidence-unsupported');
  assert.equal(refused.held,true);
  assert.equal(refused.beforeContact,true);
  assert.match(refused.limitation,/no qualified read-only evidence mount/);
  assert.match(refused.limitation,/prompt or a supported artifact handoff/);
});

test('a declaration that mixes an artifact digest with a source path keeps its refusal',async t=>{
  const {source}=await checkout(t);
  const refused=await freezeInputs({sourceRoot:source,entries:[
    {source:'reports/planner.md',artifactSha256:'0'.repeat(64),artifactChildId:'ct_one',artifactBytes:1,
      destination:'reports/planner.md',purpose:'working-baseline'}]});
  assert.equal(refused.ok,false);
  assert.equal(refused.reason,'source');
});
