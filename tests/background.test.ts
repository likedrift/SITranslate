import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DEFAULT_SPEECH,STREAMING_MODEL} from '../src/core/speech.ts';
import {DEFAULT_SETTINGS,EMPTY_STATUS,EMPTY_VIDEO_STATUS} from '../src/core/types.ts';
import {SharedWork} from '../src/core/shared.ts';
import {Scheduler} from '../src/core/scheduler.ts';
import {DEFAULT_GLOSSARIES} from '../src/core/glossary.ts';

const url='https://www.youtube.com/watch?v=one',root='chrome-extension://ext/';
const ui={id:'ext',url:root+'popup.html'};
const page={id:'ext',frameId:0,url,tab:{id:7,url}};
const turn=()=>new Promise<void>(resolve=>setImmediate(resolve));
function event(){
  const listeners:Function[]=[];
  return {addListener:(fn:Function)=>listeners.push(fn),fire:(...args:any[])=>listeners.forEach(fn=>fn(...args))};
}
function storage(data:Record<string,any>){
  return {setAccessLevel:async()=>{},get:async()=>structuredClone(data),
    set:async(values:object)=>{Object.assign(data,structuredClone(values));},remove:async(key:string)=>{delete data[key];}};
}

const session:Record<string,any>={videoTabs:[7,8],taskBudgets:{'7:0:job':{chars:10,limit:10000}},
  'page:7':{...EMPTY_STATUS,state:'watching'},pageContexts:{'youtube:v:promote':{name:'Page',terms:'页'.repeat(700),style:'natural',background:'',enabled:true,pageKey:"youtube:v:promote"}}};
const local:Record<string,any>={settings:structuredClone(DEFAULT_SETTINGS),selectionOrigins:[],
  speechSettings:{...DEFAULT_SPEECH,model:STREAMING_MODEL,endpoint:'wss://test.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference'},
  glossaryStore:structuredClone(DEFAULT_GLOSSARIES)};
local.settings.profiles[0].apiKey='fixture';
local.settings.profiles[0].stream=false;
local.glossaryStore.profiles.push({...local.glossaryStore.profiles[0],id:'two',terms:'乙'.repeat(650)});
const onMessage=event(),onUpdated=event(),onRemoved=event(),onSuspend=event(),sent:any[]=[];
let alive=true;
const chromeMock={
  storage:{local:storage(local),session:storage(session)},
  runtime:{id:'ext',getURL:(p:string)=>root+p,onMessage,onStartup:event(),onInstalled:event(),onSuspend,
    getContexts:async()=>[],ContextType:{},sendMessage:async()=>{}},
  contextMenus:{onClicked:event()},commands:{onCommand:event(),getAll:async()=>[]},
  permissions:{onAdded:event(),onRemoved:event(),contains:async()=>true},
  scripting:{executeScript:async()=>[{documentId:'doc'}]},
  tabs:{onUpdated,onRemoved,query:async()=>[page.tab],get:async()=>page.tab,
    sendMessage:async(id:number,m:any,options:any)=>{
      sent.push({id,...m,options});
      if(!alive)throw new Error('document unloaded');
      if(m.type==='page:get-status')return {...EMPTY_STATUS,state:'watching'};
      if(m.type.startsWith('video:'))return {...EMPTY_VIDEO_STATUS,state:'active'};
    }}
};
(globalThis as any).chrome=chromeMock;
await import('../src/background.ts');
function rpc(type:string,extra:object={},sender:object=ui):Promise<any>{
  return new Promise((resolve,reject)=>onMessage.fire({type,...extra},sender,(reply:any)=>{
    if(reply.ok)resolve(reply.data);else reject(new Error(reply.error));
  }));
}

test('an existing opt-out is preserved when initializing selection defaults',async()=>{
  assert.deepEqual(await rpc('selection:origins'),[]);
  assert.equal(local.selectionDefaultsVersion,1);
  assert.deepEqual(await rpc('selection:state',{url}),{enabled:false,supported:true});
});

test('restored video tabs accept all layout and transcript messages, SPA retains budget, unload and close prune it',async()=>{
  await rpc('transcript:record',{source:'字',translation:'text',startMs:55},page);
  assert.equal((await rpc('transcript:list')).sessions[0].entries[0].startMs,55);
  const position={x:.3,y:.6};
  await rpc('caption:position',{position,context:'normal'},page);
  await rpc('caption:geometry',{position,context:'normal',size:{width:.7,height:.3}},page);
  await rpc('caption:quick',{patch:{fontSize:31}},page);
  assert.equal(local.captionLayout.fontSize,31);
  assert.deepEqual(sent.filter(m=>m.type==='video:layout').slice(-2).map(m=>m.id),[7,8]);
  await rpc('video:action',{action:'start'});
  const calls=sent.length;
  onUpdated.fire(7,{status:'loading',url:url+'#anchor'});await turn();
  assert.equal(sent.length,calls);
  onUpdated.fire(7,{status:'loading',url:url+'&item=2'});await turn();
  assert.equal(sent.find(m=>m.type==='page:get-status').options.frameId,0);
  assert.ok(session.taskBudgets['7:0:job']);assert.ok(session['page:7']);
  alive=false;
  onUpdated.fire(7,{status:'loading',url:'https://example.test/new'});await turn();
  assert.deepEqual(session.videoTabs,[8]);assert.deepEqual(session.taskBudgets,{});
  assert.equal(session['page:7'],undefined);
  await assert.rejects(rpc('caption:quick',{patch:{fontSize:31}},page),/仅视频/);
  onRemoved.fire(8);await turn();assert.deepEqual(session.videoTabs,[]);
  alive=true;
  await rpc('player:action',{mode:'captions',action:'start'},page);assert.deepEqual(session.videoTabs,[7]);
  await rpc('player:action',{mode:'captions',action:'stop'},page);assert.deepEqual(session.videoTabs,[]);
});

test('voice and glossary edits share a recoverable queue and retain complete terms across 3.1 backups',async()=>{
  await rpc('glossary:promote-page',{url:'https://www.youtube.com/watch?v=promote'});
  assert.equal(local.speechSettings.context,'页'.repeat(400));
  const terms='甲'.repeat(900);
  await rpc('glossary:save',{id:'default',name:'长术语',terms});
  assert.equal(local.speechSettings.context,terms.slice(0,400));
  await rpc('glossary:select',{id:'two'});
  assert.equal(local.speechSettings.context,'乙'.repeat(400));
  await rpc('player:context-cycle',{},page);
  await rpc('glossary:clear',{id:'default'});
  assert.equal(local.speechSettings.context,'乙'.repeat(400));
  await rpc('glossary:save',{id:'default',name:'场景',terms});
  await rpc('glossary:delete',{id:'two'});
  assert.equal(local.speechSettings.context,terms.slice(0,400));
  await assert.rejects(rpc('glossary:select',{id:'missing'}),/未找到/);
  const original=structuredClone(local.settings);
  await rpc('settings:save',{settings:{...original,profiles:[...original.profiles,{...original.profiles[0],id:'deleted'}]}});
  await Promise.all([
    rpc('glossary:toggle',{enabled:false}),
    rpc('speech:settings-save',{settings:{...local.speechSettings,language:'ko',profileId:'deleted'}}),
    rpc('glossary:toggle',{wikiLookup:true})
  ]);
  assert.equal(local.speechSettings.language,'ko');
  assert.equal(local.glossaryStore.enabled,false);assert.equal(local.glossaryStore.wikiLookup,true);
  assert.equal(local.glossaryStore.profiles[0].terms,terms);
  assert.equal(local.speechSettings.profileId,'deleted');
  await rpc('settings:save',{settings:original});
  assert.equal(local.speechSettings.profileId,undefined);
  const {json}=await rpc('backup:export',{mode:'encrypted',passphrase:'temporary'});
  await rpc('glossary:clear',{});assert.equal(local.speechSettings.context,'');
  await rpc('backup:import',{rawJson:json,passphrase:'temporary'});
  assert.equal(local.speechSettings.context,terms.slice(0,400));
  assert.equal(local.glossaryStore.profiles[0].terms,terms);
});

test('request launch is independent of job history writes and suspend flushes latest status',async t=>{
  const shared=t.mock.method(SharedWork.prototype,'run');
  const writes:any[]=[];
  const set=chromeMock.storage.session.set;
  t.mock.method(chromeMock.storage.session,'set',async (value:any)=>{
    if(value.jobHistory)writes.push(value.jobHistory);
    await set(value);
  });
  t.mock.method(globalThis,'fetch',async()=>{
    assert.equal(writes.length,0);
    return Response.json({choices:[{message:{content:JSON.stringify({segments:[{id:'s',text:'译'}]})}}]});
  });
  await rpc('translate',{input:{kind:'test',requestId:'request',taskId:'test',profileId:local.settings.activeProfileId,
    target:'zh-Hans',blocks:[{id:'b',context:'',segments:[{id:'s',text:'text'}]}]}});
  assert.match(shared.mock.calls[0].arguments[0],/^std:/);
  onSuspend.fire();await turn();
  assert.equal(writes.length,1);assert.equal(writes[0]['-1:0:request'].state,'completed');
});

test('context generation uses the shared scheduler between captions and whole pages',async t=>{
  const enqueue=t.mock.method(Scheduler.prototype,'enqueue');
  const draft={name:'Scene',background:'Context',style:'natural',terms:'A=B'};
  t.mock.method(globalThis,'fetch',async()=>Response.json({choices:[{message:{content:JSON.stringify(draft)}}]}));
  const out=await rpc('glossary:generate',{hint:'scene',useWiki:false});
  assert.equal(out.draft.name,'Scene');
  assert.equal(enqueue.mock.calls.length,1);
  assert.equal(enqueue.mock.calls[0].arguments[0],5);
});

test('page, retry and video stay bound to the starting document and profile across preference changes',async t=>{
  const original=structuredClone(local.settings),first=original.profiles[0];
  const second={...first,id:'other',model:'another-model',baseUrl:'https://other.example.test'};
  await rpc('settings:save',{settings:{...original,profiles:[first,second]}});
  const sender={...page,documentId:'doc'};
  const calls:string[]=[];
  t.mock.method(globalThis,'fetch',async (url:string)=>{
    calls.push(url);
    return Response.json({choices:[{message:{content:JSON.stringify({segments:[{id:'s',text:'结果'}]})}}]});
  });
  try{
    await rpc('tab:action',{action:'start'});
    const taskId=sent.findLast(m=>m.type==='page:start').taskId;
    await rpc('video:action',{action:'start'});
    await rpc('preferences:save',{profileId:second.id,target:'ja',display:'replace'});
    const input={kind:'page',taskId,requestId:'a',profileId:first.id,target:original.target,
      blocks:[{id:'b',context:'',segments:[{id:'s',text:'source'}]}]};
    await rpc('translate',{input},sender);
    await rpc('tab:action',{action:'retry'});
    assert.equal(sent.at(-1).taskId,taskId);
    await rpc('task:cancel',{taskId},sender);
    await rpc('tab:action',{action:'retry'});
    const retry=sent.at(-1).taskId;
    assert.notEqual(retry,taskId);
    const budget=session.taskBudgets['7:0:'+retry];
    assert.equal(budget.chars,6);assert.equal(budget.profileId,first.id);
    assert.equal('apiKey' in budget,false);assert.equal('apiKey' in session.videoBindings[7],false);
    await rpc('translate',{input:{...input,taskId:retry,requestId:'b'}},sender);
    const subtitle={...input,kind:'subtitle',taskId:'subtitle-1',requestId:'c'};
    await rpc('translate',{input:subtitle},sender);
    for(const invalid of [{...subtitle,profileId:second.id},{...subtitle,target:'ja'},input]){
      await assert.rejects(rpc('translate',{input:invalid},sender),/失效/);
    }
    await assert.rejects(rpc('translate',{input:subtitle},{...sender,documentId:'other-doc'}),/失效/);
    await rpc('settings:save',{settings:{...original,profiles:[{...first,baseUrl:'https://changed.example.test'}]}});
    await assert.rejects(rpc('translate',{input:subtitle},sender),/已更改/);
    await assert.rejects(rpc('translate',{input:{...input,taskId:retry}},sender),/已更改/);
    await assert.rejects(rpc('tab:action',{action:'retry'}),/已更改/);
    await rpc('video:action',{action:'stop'});
    await assert.rejects(rpc('translate',{input:subtitle},sender),/失效/);
    assert.deepEqual(calls,['https://api.deepseek.com/chat/completions','https://api.deepseek.com/chat/completions']);
  }finally{
    await rpc('settings:save',{settings:original});
    onRemoved.fire(7);await turn();
  }
});

test('failed preference writes leave the active settings intact and subsequent changes recover',async t=>{
  const original=await rpc('settings:get');
  const prefs={target:'ja',display:original.display,profileId:original.activeProfileId};
  const set=chromeMock.storage.local.set;
  const save=t.mock.method(chromeMock.storage.local,'set',async()=>{throw new Error('storage full');});
  await assert.rejects(rpc('preferences:save',prefs),/storage full/);
  assert.deepEqual(await rpc('settings:get'),original);
  save.mock.mockImplementation(set);
  await rpc('preferences:save',prefs);
  await rpc('preferences:save',prefs);
  assert.equal(save.mock.callCount(),2);assert.equal(local.settings.target,'ja');
  await rpc('preferences:save',{...prefs,target:original.target});
});

test('connection tests bypass cached responses and allow keyless loopback only',async t=>{
  const original=structuredClone(local.settings);
  const profile={...original.profiles[0],apiKey:'',baseUrl:'http://[::1]:11434/v1'};
  const request={input:{kind:'test',requestId:'request',taskId:'test',profileId:profile.id,target:original.target,
    blocks:[{id:'b',context:'',segments:[{id:'s',text:'check'}]}]}};
  const fetch=t.mock.method(globalThis,'fetch',async()=>Response.json({choices:[{message:{content:'{"segments":[{"id":"s","text":"通过"}]}'}}]}));
  try{
    await rpc('settings:save',{settings:{...original,profiles:[profile]}});
    assert.equal((await rpc('page:config',{},page)).ready,true);
    await rpc('translate',request);await rpc('translate',request);
    profile.baseUrl='https://localhost.example.test';
    await rpc('settings:save',{settings:{...original,profiles:[profile]}});
    assert.equal((await rpc('page:config',{},page)).ready,false);
    await assert.rejects(rpc('translate',request),/API Key/);
    assert.equal(fetch.mock.callCount(),2);
  }finally{await rpc('settings:save',{settings:original});}
});

test('timeline seek never redirects to an unrelated active tab or accepts an unhandled message',async t=>{
  const other={id:10,url:'https://example.test',active:true};
  t.mock.method(chromeMock.tabs,'query',async()=>[other]);
  const send=t.mock.method(chromeMock.tabs,'sendMessage',async()=>false);
  const execute=t.mock.method(chromeMock.scripting,'executeScript',async()=>[{result:false}]);
  await assert.rejects(rpc('transcript:seek',{url,timeMs:3000}),/原视频/);
  await assert.rejects(rpc('transcript:seek',{url,timeMs:-1}),/无效/);
  assert.equal(send.mock.callCount(),0);assert.equal(execute.mock.callCount(),0);
  await assert.rejects(rpc('transcript:seek',{url:other.url+'#test',timeMs:3000}),/播放器/);
  assert.equal(execute.mock.callCount(),1);
  assert.deepEqual(execute.mock.calls[0].arguments[0].args,[3,other.url]);
  other.url=url+'&t=42';
  send.mock.mockImplementation(async()=>true);
  await rpc('transcript:seek',{url,timeMs:1400});
  assert.equal(send.mock.calls.at(-1)!.arguments[1].expectedUrl,other.url);
  other.url='https://www.bilibili.com/video/BV1test?p=2';
  await assert.rejects(rpc('transcript:seek',{url:'https://www.bilibili.com/video/BV1test?p=1',timeMs:900}),/原视频/);
  assert.equal(execute.mock.callCount(),1);
});

const fixtureTranslation=(id:number)=>rpc('translate',{input:{kind:'selection',requestId:'perf-'+id,taskId:'selection-'+id,
  profileId:local.settings.activeProfileId,target:'zh-Hans',blocks:[{id:'b',context:'',segments:[{id:'s',text:'Text '+id}]}]}},page);
const translated=()=>Response.json({choices:[{message:{content:JSON.stringify({segments:[{id:'s',text:'译'}]})}}]});
test('API origin grants are reused, revoked even for cache hits and rechecked after a racing change',async t=>{
  let allowed=true,checks=0;
  const {permissions}=chromeMock;
  const fetch=t.mock.method(globalThis,'fetch',async()=>translated());
  let pending:Promise<boolean>|undefined;
  t.mock.method(permissions,'contains',async()=>{checks++;return pending??allowed;});
  permissions.onAdded.fire();
  await Promise.all([fixtureTranslation(1),fixtureTranslation(2)]);
  await fixtureTranslation(3);
  assert.equal(checks,1);assert.equal(fetch.mock.callCount(),3);
  allowed=false;permissions.onRemoved.fire();
  await assert.rejects(fixtureTranslation(1),/授权/);
  assert.equal(checks,2);assert.equal(fetch.mock.callCount(),3);
  allowed=true;
  await fixtureTranslation(1);
  assert.equal(checks,3,'denials must not be cached');
  permissions.onAdded.fire();
  let grant!:()=>void;
  pending=new Promise<boolean>(resolve=>{grant=()=>resolve(true);});
  const racing=fixtureTranslation(4);await turn();
  allowed=false;pending=undefined;permissions.onRemoved.fire();grant();
  await assert.rejects(racing,/授权/);
  assert.equal(checks,5);assert.equal(fetch.mock.callCount(),3);
  permissions.onAdded.fire();onSuspend.fire();await turn();
});
test('a tab admits eight jobs, runs three, and validates queued requests again after revocation',async t=>{
  let release!:()=>void,allowed=true;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const fetch=t.mock.method(globalThis,'fetch',async()=>{await gate;return translated();});
  t.mock.method(chromeMock.permissions,'contains',async()=>allowed);
  chromeMock.permissions.onAdded.fire();
  const jobs=Promise.allSettled(Array.from({length:8},(_,i)=>fixtureTranslation(10+i)));
  try{
    await turn();
    assert.equal(fetch.mock.callCount(),3);
    await assert.rejects(fixtureTranslation(20),/队列已满/);
    allowed=false;chromeMock.permissions.onRemoved.fire();
  }finally{release();}
  const results=await jobs;
  assert.equal(fetch.mock.callCount(),3);
  assert.deepEqual(results.map(r=>r.status),Array(3).fill('fulfilled').concat(Array(5).fill('rejected')));
  assert.ok(results.slice(3).every(r=>r.status==='rejected'&&/授权/.test(r.reason.message)));
  chromeMock.permissions.onAdded.fire();onSuspend.fire();await turn();
});

test('cache writes coalesce for 3000ms, completion and clearing flush immediately',async t=>{
  await rpc('cache:clear');
  t.mock.timers.enable({apis:['setTimeout']});
  const set=chromeMock.storage.session.set,counts:number[]=[];
  t.mock.method(chromeMock.storage.session,'set',async(value:any)=>{
    if(value.translationCache)counts.push(value.translationCache.length);
    await set(value);
  });
  t.mock.method(globalThis,'fetch',async()=>translated());
  await fixtureTranslation(30);
  t.mock.timers.tick(1000);
  await fixtureTranslation(31);
  t.mock.timers.tick(1999);await turn();assert.deepEqual(counts,[]);
  t.mock.timers.tick(1);await turn();assert.deepEqual(counts,[2]);
  for(const [i,state] of ['done','watching','stopped'].entries()){
    await fixtureTranslation(32+i);
    await rpc('page:status',{status:{...EMPTY_STATUS,state}},page);
    assert.equal(counts.at(-1),3+i);
  }
  await fixtureTranslation(40);await rpc('cache:clear');
  t.mock.timers.tick(4000);await turn();
  assert.deepEqual(counts,[2,3,4,5,0]);
  onSuspend.fire();await turn();
});
