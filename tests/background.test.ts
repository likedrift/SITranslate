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
const local:Record<string,any>={settings:structuredClone(DEFAULT_SETTINGS),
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
