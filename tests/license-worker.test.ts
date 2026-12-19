import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync, createHash, verify} from 'node:crypto';
import worker from '../server/license-worker.mjs';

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
