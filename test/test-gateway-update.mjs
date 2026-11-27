import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createGatewayUpdater, startUpdater } from '../scripts/gateway-updater.mjs';
import { gatewayReleases, serverFingerprint, publishServerRelease, SERVER_REMOTE } from '../scripts/server-release.mjs';
import { updateRequest } from '../control-plane/src/update-client.mjs';
const old = 'a'.repeat(40), latest = 'b'.repeat(40), newer = 'c'.repeat(40);
const tag = (rev, stamp = '20261008090000') => `${rev}\trefs/tags/fleet-gateway-${stamp}-${rev.slice(0,12)}`;
const tree = (sha, plugin = '0') => `100644 blob ${sha}\tgateway/src/server.mjs\n100644 blob ${plugin}\tagent-plugin/package.json`;
let pass = 0;
const test = async (name, work) => { await work(); pass++; console.log(`  ✓ ${name}`); };
await test('Gateway fingerprint ignores Plugin-only and docs changes but includes deployment code', () => {
  assert.equal(serverFingerprint(tree('1','a')), serverFingerprint(tree('1','b')));
  assert.notEqual(serverFingerprint(tree('1')),serverFingerprint(tree('2')));
  assert.notEqual(serverFingerprint(tree('1')),serverFingerprint(tree('1')+'\n100644 blob 2\tscripts/deploy.mjs'));
  assert.throws(() => serverFingerprint('100644 blob a\tagent-plugin/package.json'));
  assert.deepEqual(gatewayReleases(`${tag(old)}\n${tag(latest,'20261008100000')}\n${latest}\trefs/tags/fleet-agent-v9.0.0\n${old}\trefs/tags/fleet-gateway-20261008110000-bbbbbbbbbbbb`),[
    { revision: latest, version: 'fleet-gateway-20261008100000-bbbbbbbbbbbb' },{ revision: old, version: 'fleet-gateway-20261008090000-aaaaaaaaaaaa' }]);
});
await test('CI only publishes server changes and uses a distinct tag instead of Plugin Releases', () => {
  const calls = [];
  const run = (args) => { calls.push(args); return args[0] === 'rev-parse' ? latest : args[0] === 'diff' ? 'agent-plugin/src/dsh-plugin.mjs\nREADME.md' : ''; };
  assert.equal(publishServerRelease(old,{run,log:()=>{}}),null); assert.equal(calls.length,2);
  const publish = (args) => { calls.push(args); return args[0] === 'rev-parse' ? latest : args[0] === 'diff' ? 'control-plane/src/server.mjs' : args[0] === 'show' ? '2026-10-08T10:30:20+00:00' : ''; };
  assert.equal(publishServerRelease(old,{run:publish,log:()=>{}}),'fleet-gateway-20261008103020-bbbbbbbbbbbb');
  assert.deepEqual(calls.at(-1),['push','origin','refs/tags/fleet-gateway-20261008103020-bbbbbbbbbbbb']);
  calls.length=0;
  publishServerRelease(old,{run:(args)=>args[0]==='tag' && args[1]==='--list' ? 'fleet-gateway-20261008103020-bbbbbbbbbbbb' : publish(args),log:()=>{}});
  assert.equal(calls.some(args=>args[0]==='tag' && args[1]!=='--list'),false);
});
async function fixture({same = false, failDeploy = false, downgrade = false, interrupted = false} = {}) {
  const cwd = await mkdtemp(path.join(os.tmpdir(),'fleet-updater-'));
  const stateFile = path.join(cwd,'status.json');
  await writeFile(path.join(cwd,'.dsh-fleet-deploy.json'),JSON.stringify({ currentRevision: old }));
  if (interrupted) await writeFile(stateFile,JSON.stringify({ phase:'updating',available:true }));
  const calls = []; let released = latest, deployments = 0;
  const worker = createGatewayUpdater({cwd,stateFile,run:async(command,args)=>{
    calls.push([command,...args]);
    if(command === process.execPath){ deployments++; if(failDeploy) throw new Error('readiness failed; rolled back'); await writeFile(path.join(cwd,'.dsh-fleet-deploy.json'),JSON.stringify({currentRevision:released})); return {stdout:''}; }
    if(args[0]==='ls-remote') return {stdout:tag(released)};
    if(args[0]==='ls-tree') return {stdout:tree(same || args.at(-1)===old ? '1' : '2',args.at(-1))};
    if(args[0]==='merge-base' && downgrade) throw new Error('not ancestor');
    return {stdout:args[0]==='rev-parse'?old:''};
  }});
  return {cwd,worker,calls,release:(r)=>{released=r;},deployments:()=>deployments,clean:()=>rm(cwd,{recursive:true,force:true})};
}
await test('Plugin-only changes never offer a Gateway update; checks never deploy automatically', async () => {
  const f = await fixture({same:true}); try { await f.worker.check(); await f.worker.wait(); assert.equal((await f.worker.status()).available,false); assert.equal(f.deployments(),0); assert.ok(f.calls.some(c=>c[0]==='git' && c[2]==='--tags' && c[3]===SERVER_REMOTE)); } finally { await f.clean(); }
});
await test('manual update pins the checked SHA and uses the backup/readiness/rollback deploy CLI', async () => {
  const f = await fixture(); try {
    await f.worker.check(); assert.equal((await f.worker.check()).status,409); await f.worker.wait();
    assert.equal((await f.worker.status()).available,true);
    await assert.rejects(f.worker.update('main'),/重新检测/); assert.equal(f.deployments(),0);
    const result=await f.worker.update(latest); assert.equal(result.status,202); await result.completion;
    assert.equal((await f.worker.status()).phase,'complete'); assert.equal((await f.worker.status()).currentRevision,latest);
    assert.deepEqual(f.calls.find(c=>c[0]===process.execPath),[process.execPath,path.join(f.cwd,'scripts/deploy.mjs'),'deploy','--revision',latest,'--yes']);
    assert.equal(JSON.parse(await readFile(path.join(f.cwd,'status.json'),'utf8')).available,false);
  } finally { await f.clean(); }
});
await test('release changes, downgrades and deployment failures cannot report a successful update',async()=>{
  for(const mode of ['changed','downgrade','failed']){
    const f=await fixture({downgrade:mode==='downgrade',failDeploy:mode==='failed'});
    try { await f.worker.check(); await f.worker.wait(); if(mode==='downgrade'){assert.equal((await f.worker.status()).available,false);}else{ if(mode==='changed')f.release(newer); await f.worker.update(latest); await f.worker.wait(); }
      assert.equal((await f.worker.status()).phase,'failed'); assert.equal((await f.worker.status()).currentRevision,old); assert.equal(f.deployments(),mode==='failed'?1:0);
    }finally{await f.clean();}
  }
});
await test('interrupted tasks are recovered without resuming an unconfirmed deployment',async()=>{
  const f=await fixture({interrupted:true}); try { assert.equal((await f.worker.status()).phase,'interrupted'); assert.equal((await f.worker.status()).available,false); assert.equal(f.deployments(),0); }finally{await f.clean();}
});
await test('private IPC requires a token, rejects malformed input and returns disabled status when not configured',async()=>{
  assert.equal((await updateRequest(null,'token')).body.update.enabled,false);
  const f=await fixture(); let service;
  try { await writeFile(path.join(f.cwd,'.dsh-fleet-deploy.json'),JSON.stringify({currentRevision:'invalid'})); service=await startUpdater({cwd:f.cwd,home:path.join(f.cwd,'ipc-home'),token:'private-ipc-test',intervalMs:60000,onUpdated:()=>{}});
    await service.updater.wait(); await writeFile(path.join(f.cwd,'.dsh-fleet-deploy.json'),JSON.stringify({currentRevision:old}));
    const send=(token,method,url,body)=>new Promise((resolve,reject)=>{const req=http.request({socketPath:service.socket,method,path:url,headers:{authorization:`Bearer ${token}`}},res=>{let raw='';res.on('data',c=>raw+=c);res.on('end',()=>resolve({status:res.statusCode,raw}));});req.on('error',reject);req.end(body);});
    assert.equal((await send('wrong','POST','/update','{}')).status,401);
    assert.equal((await send('private-ipc-test','POST','/update','{')).status,400);
    assert.equal((await send('private-ipc-test','POST','/update',JSON.stringify({padding:'x'.repeat(1100)}))).status,413);
    assert.equal((await send('private-ipc-test','GET','/other')).status,404);
    assert.equal((await updateRequest(service.socket,'private-ipc-test')).status,200);
    await assert.rejects(startUpdater({cwd:f.cwd,home:path.join(f.cwd,'ipc-home'),token:'same'}),/已经运行/);
  }finally{if(service){ await service.updater.wait(); await new Promise(r=>service.server.close(r)); } await f.clean();}
});
console.log(`结果：${pass} 通过 / 0 失败`);
