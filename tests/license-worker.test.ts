import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync, createHash, verify} from 'node:crypto';
import worker,{LicenseSeatCoordinator} from '../server/license-worker.mjs';

const {privateKey, publicKey} = generateKeyPairSync('ed25519');
const secret = privateKey.export({format:'der', type:'pkcs8'}).toString('base64');
const now = Math.floor(Date.now()/1000);
function fixture(){
  const rows = new Map<string,any>();
  const env = {
    ED25519_PRIVATE_KEY_PKCS8_B64:secret,
    LEMONSQUEEZY_STORE_ID:'1',
    LICENSES_KV:{
      get:async(key:string)=>structuredClone(rows.get(key)),
      put:async(key:string,json:string)=>{rows.set(key,JSON.parse(json));}
    }
  };
  const request=(provider='kv',deviceId='device-001',bindings:object=env)=>worker.fetch(
    new Request('https://example.test',{method:'POST',body:JSON.stringify({provider,code:' code ',deviceId})}),bindings);
  return {rows,env,request};
}
async function payload(response:Response){
  assert.equal(response.status,200);
  const [prefix,data,sig]=(await response.json()).token.split('.');
  assert.equal(prefix,'SI1');
  assert.ok(verify(null,Buffer.from(prefix+'.'+data),publicKey,Buffer.from(sig,'base64url')));
  return JSON.parse(Buffer.from(data,'base64url').toString());
}

const codeHash=createHash('sha256').update('code').digest('hex');
const delay=()=>new Promise(resolve=>setTimeout(resolve,8));
function coordinated(){
  const {env,rows,request}=fixture();
  const stores=new Map<string,Map<string,unknown>>();
  const objects=new Map<string,LicenseSeatCoordinator>();
  const namespace={
    idFromName:(name:string)=>name,
    get(name:string){
      if(!objects.has(name)){
        const data=stores.get(name)??new Map();
        stores.set(name,data);
        const storage={
          async get(key:string){return structuredClone(data.get(key));},
          async put(key:string,value:unknown){await delay();data.set(key,structuredClone(value));}
        };
        objects.set(name,new LicenseSeatCoordinator({storage},env));
      }
      return objects.get(name)!;
    }
  };
  // Each edge has its own binding wrappers. Only the per-name object is shared.
  const edge=(deviceId:string,provider='kv')=>request(provider,deviceId,{
    ...env,LICENSES_KV:env.LICENSES_KV&&{...env.LICENSES_KV},LICENSES_DO:{...namespace}
  });
  return {env,rows,edge,stores,restart:()=>objects.clear()};
}

test('eight edges with stale KV grant exactly two verified seats and honor revocation and reset',async()=>{
  const {env,edge,stores,restart}=coordinated();
  const order={plan:'lifetime',devices:[],seats:2,resetEpoch:0,revokedDevices:[] as string[]};
  env.LICENSES_KV.get=async()=>{await delay();return structuredClone(order);};
  const mirrors:string[][]=[];
  env.LICENSES_KV.put=async(_key,json)=>{
    const {devices}=JSON.parse(json);
    mirrors.push(devices);
    throw new Error('mirror unavailable');
  };
  const ids=Array.from({length:8},(_,i)=>'device-00'+i);
  const responses=await Promise.all(ids.map(id=>edge(id)));
  assert.equal(responses.filter(r=>r.status===403).length,6);
  const winners=ids.filter((_,i)=>responses[i].status===200);
  assert.equal(winners.length,2);
  for(const res of responses)if(res.ok)assert.equal((await payload(res)).seats,2);
  assert.deepEqual([...stores.keys()],['kv:'+codeHash]);
  assert.deepEqual(mirrors.map(list=>list.length),[1,2]);
  restart();
  for(const id of winners)await payload(await edge(id));
  assert.equal(mirrors.length,2);
  order.revokedDevices=[winners[0]];
  assert.equal((await edge(winners[0])).status,403);
  await payload(await edge('replacement'));
  assert.equal((await edge('new-seat')).status,403);
  order.resetEpoch++;
  await payload(await edge('new-seat'));
  await payload(await edge('new-seat2'));
  assert.equal((await edge(winners[1])).status,403);
  order.resetEpoch--;
  assert.equal((await edge('stale-epoch')).status,403);
});

test('invalid orders leave both stores untouched and migration preserves seats occupied before DO deployment',async t=>{
  const {edge,stores,rows,env}=coordinated();
  const put=t.mock.method(env.LICENSES_KV,'put');
  for(const invalid of [{plan:'invalid'},{plan:'annual',exp:now-1},{plan:'lifetime',exp:now-1}]){
    rows.set('order:code',invalid);
    assert.equal((await edge('device-001')).status,403);
  }
  assert.equal(stores.get('kv:'+codeHash)?.size,0);
  assert.equal(put.mock.callCount(),0);
  rows.set('order:code',{plan:'lifetime',seats:1,devices:['device-001']});
  assert.equal((await edge('device-002')).status,403);
  await payload(await edge('device-001'));
});

test('Lemon activation coalesces across edges, persists across restarts and promotes existing KV bindings',async t=>{
  const {env,rows,edge,stores,restart}=coordinated();
  const upstream=t.mock.method(globalThis,'fetch',async()=>{
    await delay();
    return Response.json({activated:true,meta:{store_id:1},license_key:{id:123}});
  });
  const activate=(id='device-001')=>edge(id,'lemonsqueezy');
  const responses=await Promise.all(Array.from({length:8},()=>activate()));
  for(const response of responses)assert.equal((await payload(response)).id,'ls-123');
  assert.equal(upstream.mock.callCount(),1);
  const key='ls_bind:'+codeHash+':';
  assert.equal(rows.get(key+'device-001').id,'ls-123');
  const store=stores.get('lemonsqueezy:'+codeHash)!;
  assert.ok(store.has('bind:1:device-001'));
  rows.clear();
  rows.set(key+'device-002',{ok:true,id:'legacy',plan:'lifetime',store:'1'});
  assert.equal((await payload(await activate('device-002'))).id,'legacy');
  assert.ok(store.has('bind:1:device-002'));
  restart();
  Reflect.deleteProperty(env,'LICENSES_KV');
  for(const id of ['device-001','device-002'])await payload(await activate(id));
  assert.equal(upstream.mock.callCount(),1);
  await payload(await activate('device-003'));
  assert.equal(upstream.mock.callCount(),2);
});

test('concurrent failed Lemon calls share one attempt and the DO queue recovers',async t=>{
  const {edge}=coordinated();
  const upstream=t.mock.method(globalThis,'fetch',async()=>{await delay();throw new Error('offline');});
  const activate=()=>edge('device-001','lemonsqueezy');
  for(const response of await Promise.all([activate(),activate(),activate()]))assert.equal(response.status,502);
  assert.equal(upstream.mock.callCount(),1);
  assert.equal((await activate()).status,502);
  assert.equal(upstream.mock.callCount(),2);
});

test('KV only serializes racing order writes and unlocks the order after a failed write',async()=>{
  const {env,rows,request}=fixture();
  rows.set('order:code',{plan:'lifetime',seats:1,devices:[]});
  const put=env.LICENSES_KV.put;
  let fail=true;
  env.LICENSES_KV.put=async(key,value)=>{
    await delay();
    if(fail){fail=false;throw new Error('write failed');}
    await put(key,value);
  };
  assert.equal((await request()).status,500);
  const responses=await Promise.all(['device-001','device-002','device-003'].map(id=>request('kv',id)));
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,403,403]);
  await payload(responses.find(r=>r.ok)!);
  assert.equal(rows.get('order:code').devices.length,1);
});

test('order validation fails closed before binding seats and preserves explicit lifetime expiration',async()=>{
  const {rows,request,env}=fixture();
  for(const plan of [undefined,'typo','Annual',{},false,'']) {
    rows.set('order:code',{plan,exp:now+500});
    assert.equal((await request()).status,403);
  }
  for(const plan of ['annual','lifetime']){
    for(const exp of [now-1,0,8_640_000_000_001,now+1.5,String(now+500),false,NaN]){
      rows.set('order:code',{plan,exp});
      assert.equal((await request()).status,403);
      assert.equal(rows.get('order:code').devices,undefined);
    }
    rows.set('order:code',{plan,exp:now+500,seats:1});
    const result=await payload(await request());
    assert.equal(result.plan,plan);assert.equal(result.exp,now+500);
    assert.equal((await request()).status,200);
    assert.equal((await request('kv','device-002')).status,403);
    for(const exp of [null,undefined]){
      rows.set('order:code',{plan,exp});
      if(plan==='annual')assert.equal((await request()).status,403);
      else assert.equal((await payload(await request())).exp,undefined);
    }
  }
  for(const invalid of [{},{LICENSES_KV:env.LICENSES_KV},{ED25519_PRIVATE_KEY_PKCS8_B64:secret},{...env,ED25519_PRIVATE_KEY_PKCS8_B64:'invalid'}]){
    assert.equal((await request('kv','device-001',invalid)).status,500);
  }
});

test('Lemon Squeezy binds each device once, refuses expired cache and handles timeout/non-JSON',async t=>{
  const {env,request,rows}=fixture();
  let calls=0;
  const activation=()=>Response.json({activated:true,meta:{store_id:1},license_key:{id:123,expires_at:new Date((now+600)*1000).toISOString()}});
  const fetchMock=t.mock.method(globalThis,'fetch',async(_url,init)=>{
    calls++;
    await new Promise(r=>setTimeout(r,15));
    assert.ok(init.signal instanceof AbortSignal);
    return activation();
  });
  const activate=()=>request('lemonsqueezy');
  const [first,duplicate]=await Promise.all([activate(),activate()]);
  assert.equal((await payload(first)).exp,now+600);
  assert.equal((await payload(duplicate)).exp,now+600);
  assert.equal(calls,1);
  const key='ls_bind:'+createHash('sha256').update('code').digest('hex')+':device-001';
  assert.ok(rows.has(key));
  assert.equal((await payload(await activate())).plan,'annual');
  assert.equal(calls,1);
  await payload(await request('lemonsqueezy','device-002'));
  assert.equal(calls,2);
  rows.get(key).exp=now-5;
  fetchMock.mock.mockImplementation(async()=>new Response('<html>'));
  assert.equal((await activate()).status,502);
  fetchMock.mock.mockImplementation(async()=>{throw new DOMException('timeout','TimeoutError');});
  assert.equal((await activate()).status,502);
  fetchMock.mock.mockImplementation(async()=>Response.json({activated:true,meta:{store_id:1},license_key:{id:123,expires_at:'2000-01-01'}}));
  assert.equal((await activate()).status,403);
  fetchMock.mock.mockImplementation(async()=>activation());
  await payload(await request('lemonsqueezy','device-001',{...env,LICENSES_KV:undefined}));
});
