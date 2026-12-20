import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtemp, mkdir, writeFile, readFile, readdir, copyFile, realpath, rm, symlink} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {pathToFileURL} from "node:url";

const digest = data => createHash('sha256').update(data).digest('hex');
const roles = {
  runtime:"QQRuntime.app/Contents/Frameworks/QQNT.framework/Versions/A/QQNT",
  major:"QQRuntime.app/Contents/Resources/app/major.node",
  wrapper:"QQRuntime.app/Contents/Resources/app/wrapper.node",
  bootstrap:"QQRuntime.app/Contents/MacOS/MomoQQRuntime",
  worker:"control/worker.cjs", profile:"control/isolation.sb", metadata:"control/metadata.json",
};
const pins = { resourceId:"qq-fixture",version:"dev-1",platform:"darwin",architecture:"arm64",
  nativeABI:{electron:"37.1.0",node:"22.16.0",modules:"136",napi:"10"},
  qq:{version:"6.9.95",buildVersion:"48517"} };

async function write(path,data) {
  await mkdir(dirname(path),{recursive:true,mode:0o700});
  await writeFile(path,data,{mode:0o600});
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'qq-private-test-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const profile = join(root,'profile'), app = join(root,'vendor.app');
  await write(join(profile,'data','keep'),'private session');
  const src=join(root,'src');
  await mkdir(src);
  for(const name of ['local-qq.mjs','qq-resources.mjs','qq-runtime.mjs','qq-operations.mjs']){
    await copyFile(new URL('../src/'+name, import.meta.url),join(src,name));
  }
  const {localQQConfig}=await import(pathToFileURL(join(src,'local-qq.mjs')));
  const orig={bootstrap:'native/build/MomoQQRuntime',worker:'src/qq-native-worker.cjs',
              profile:'native/macos/isolation.sb',metadata:'native/macos/metadata.json'};
  async function prepare(version,broken=false) {
    const entries=[];
    for (const [key,path] of Object.entries(roles)){
      const bytes=key==='metadata'?JSON.stringify(pins):key==='worker'?version:key;
      const file=orig[key]?join(root,orig[key]):join(app,path.slice('QQRuntime.app/'.length));
      if(version==='first'||orig[key])await write(file,bytes);
      entries.push({path,sha256:digest(broken&&key==='worker'?'mismatch':bytes)});
    }
    const inventory=JSON.stringify({...pins,schemaVersion:1,entries,roles,dependencyClosure:entries.map(i=>i.path)});
    await write(join(root,'resources.lock.json'),inventory);
    return localQQConfig(profile,app);
  }
  return {profile,app,prepare};
}

test('updates reuse only verified native resources and keep the private account untouched',async t=>{
  const {profile,app,prepare}=await fixture(t);
  const first=await prepare('first');
  await rm(app,{recursive:true});
  await assert.rejects(prepare('broken',true));
  assert.equal(await readFile(join(first.resourceRoot,roles.worker),'utf8'),'first');
  const next=await prepare('second');
  assert.notEqual(next.resourceRoot,first.resourceRoot);
  assert.equal(await readFile(join(next.resourceRoot,roles.worker),'utf8'),'second');
  assert.equal(await readFile(join(next.resourceRoot,roles.runtime),'utf8'),'runtime');
  assert.equal((await readdir(join(profile,'resources'))).length,1);
  assert.equal(await readFile(join(profile,'data','keep'),'utf8'),'private session');
});

test('unrecognized files, links and incomplete inventories are never recursively removed',async t=>{
  const {profile,prepare}=await fixture(t);
  const first=await prepare('first');
  await write(join(first.resourceRoot,'notes'),'not managed');
  const linked=join(profile,'resources','c'.repeat(64));
  await symlink(join(profile,'data'),linked);
  await prepare('next');
  assert.equal(await readFile(join(first.resourceRoot,'notes'),'utf8'),'not managed');
  assert.equal(await readFile(join(linked,'keep'),'utf8'),'private session');
  assert.equal((await readdir(join(profile,'resources'))).length,3);
});
