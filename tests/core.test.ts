import {test} from 'node:test';
import assert from 'node:assert/strict';
import {endpointFor,validateSettings,validateInput,parseSegments} from '../src/core/validation.ts';
import {DEFAULT_SETTINGS,EMPTY_STATUS,EMPTY_VIDEO_STATUS,NO_VIDEO_CAPTION_MESSAGE,isPageStatus,isVideoStatus,migrateDefaultProfile,pageStatusOrIdle,videoStatusOrEmpty,type TranslationInput} from '../src/core/types.ts';
import {Scheduler} from '../src/core/scheduler.ts';
import {TranslationCache,cacheKey,cacheKeySync} from '../src/core/cache.ts';
import {CompatibleAdapter,ProviderError,RateLimitError,readSSE,retryDelayMs} from '../src/core/provider.ts';
import {isRateLimitPayload,RATE_LIMIT_BACKOFF_MS,rateLimitBackoffMs,RETRYABLE_BACKOFF_MS} from '../src/core/rate-limit.ts';
import {SharedWork,pruneTabState} from '../src/core/shared.ts';
import {buildManifest,EDITION,isProEdition} from '../src/core/edition.ts';
import {estimateOutputTokens} from '../src/core/text.ts';
import {cueIndex,activeSubtitle,subtitleText} from '../src/core/subtitles.ts';
const input:TranslationInput={kind:'page',profileId:'deepseek-default',taskId:'task',requestId:'request',target:'zh-Hans',blocks:[{id:'b1',context:'Read documentation carefully.',segments:[{id:'s1',text:'Read '},{id:'s2',text:'documentation'},{id:'s3',text:' carefully.'}]}]};
test('batch heuristic reserves more output room for CJK and segment identifiers',()=>{
  assert.ok(estimateOutputTokens('日本語'.repeat(300))>estimateOutputTokens('English'.repeat(130)));
  assert.ok(estimateOutputTokens('文'.repeat(1000))<=1800);
});
test('endpoint normalization permits HTTPS and loopback; rejects credentials and insecure remote destinations',()=>{
  assert.equal(endpointFor('https://api.example.com/v1/').url,'https://api.example.com/v1/chat/completions');
  assert.equal(endpointFor('https://api.example.com/v1/chat/completions').url,'https://api.example.com/v1/chat/completions');
  assert.equal(endpointFor('http://127.0.0.1:8123/v1').url,'http://127.0.0.1:8123/v1/chat/completions');
  assert.throws(()=>endpointFor('http://example.com'));assert.throws(()=>endpointFor('https://key:secret@example.com'));assert.throws(()=>endpointFor('https://example.com?key=secret'));
});
test('settings validate active profile and resource bounds',()=>{
  validateSettings(structuredClone(DEFAULT_SETTINGS));
  assert.throws(()=>validateSettings({...DEFAULT_SETTINGS,activeProfileId:'missing'}));
  assert.throws(()=>validateSettings({...DEFAULT_SETTINGS,maxPageChars:Infinity}));
  assert.throws(()=>validateSettings({...DEFAULT_SETTINGS,target:'invalid'}));
  assert.throws(()=>validateSettings({...DEFAULT_SETTINGS,profiles:[DEFAULT_SETTINGS.profiles[0],DEFAULT_SETTINGS.profiles[0]]}));
});
test('model output is mapped by IDs, and missing, duplicate or excessive outputs fail safely',()=>{
  const result=parseSegments(JSON.stringify({segments:[{id:'s3',text:'。'},{id:'s1',text:'仔细阅读'},{id:'s2',text:'文档'}]}),input.blocks);
  assert.deepEqual(result.map(s=>s.id),['s1','s2','s3']);
  assert.throws(()=>parseSegments('{"segments":[{"id":"s1","text":"译文"}]}',input.blocks));
  assert.throws(()=>parseSegments('{"segments":[{"id":"s1","text":"译文"},{"id":"s1","text":"另一译文"}]}',input.blocks));
  assert.throws(()=>parseSegments('not json',input.blocks));
  assert.throws(()=>parseSegments(JSON.stringify({segments:[{id:'s1',text:'x'.repeat(600)},{id:'s2',text:'ok'},{id:'s3',text:'ok'}]}),input.blocks));
  assert.throws(()=>parseSegments(JSON.stringify({segments:[{id:'s1',text:'x'.repeat(300)},{id:'s2',text:'y'.repeat(300)},{id:'s3',text:'ok'}]}),input.blocks));
  assert.throws(()=>parseSegments(JSON.stringify({segments:[{id:'unknown',text:'译文'},{id:'s1',text:'仔细阅读'},{id:'s2',text:'文档'},{id:'s3',text:'。'}]}),input.blocks));
});
test('multi-segment blocks accept absorbed empty segments, echoed block IDs, nested blocks, and block-level length bounds',()=>{
  const inlineBlocks=[{id:'b1',context:'The improvements extend across all core features: more accurate diarization.',segments:[{id:'s1',text:'The '},{id:'s2',text:'improvements extend across all core features'},{id:'s3',text:': more accurate diarization.'}]}];
  const absorbed=parseSegments(JSON.stringify({segments:[{id:'s1',text:''},{id:'s2',text:'这些改进涵盖所有核心功能'},{id:'s3',text:'：更精准的说话人分离。'}]}),inlineBlocks);
  assert.deepEqual(absorbed,[{id:'s1',text:''},{id:'s2',text:'这些改进涵盖所有核心功能'},{id:'s3',text:'：更精准的说话人分离。'}]);
  const nullAbsorbed=parseSegments(JSON.stringify({segments:[{id:'s1',text:null},{id:'s2',text:'这些改进涵盖所有核心功能'},{id:'s3',text:'：更精准的说话人分离。'}]}),inlineBlocks);
  assert.equal(nullAbsorbed[0].text,'');
  const withBlockEcho=parseSegments(JSON.stringify({segments:[{id:'b1',text:'整段上下文'},{id:'s1',text:' '},{id:'s2',text:'这些改进涵盖所有核心功能'},{id:'s3',text:'：更精准的说话人分离。'}]}),inlineBlocks);
  assert.deepEqual(withBlockEcho.map(s=>s.id),['s1','s2','s3']);assert.equal(withBlockEcho[0].text,'');
  const nested=parseSegments(JSON.stringify({blocks:[{id:'b1',segments:[{id:'s1',text:''},{id:'s2',text:'改进'},{id:'s3',text:'。'}]}]}),inlineBlocks);
  assert.deepEqual(nested,[{id:'s1',text:''},{id:'s2',text:'改进'},{id:'s3',text:'。'}]);
  assert.throws(()=>parseSegments(JSON.stringify({segments:[{id:'s1',text:''},{id:'s2',text:' '},{id:'s3',text:''}]}),inlineBlocks),/校验失败/);
  const single=[{id:'b1',context:'Hello',segments:[{id:'s1',text:'Hello'}]}];
  assert.throws(()=>parseSegments(JSON.stringify({segments:[{id:'s1',text:''}]}),single),/校验失败/);
  assert.throws(()=>parseSegments(JSON.stringify({segments:[{id:'s1',text:null}]}),single),/校验失败/);
  const longBlock=[{id:'b1',context:'The ' + 'word '.repeat(120),segments:[{id:'s1',text:'The '},{id:'s2',text:'word '.repeat(120)}]}];
  const shifted=parseSegments(JSON.stringify({segments:[{id:'s1',text:'译'.repeat(520)},{id:'s2',text:'文'.repeat(80)}]}),longBlock);
  assert.equal(shifted[0].text.length,520);
});
test('batch input rejects duplicate IDs and unbounded text before network',()=>{
  validateInput(input);
  assert.throws(()=>validateInput({...input,blocks:[...input.blocks,...input.blocks]}));
  assert.throws(()=>validateInput({...input,blocks:[{id:'b',context:'',segments:[{id:'s',text:'x'.repeat(5001)}]}]}));
});
test('block keys are synchronous, deterministic across cloned inputs and isolate Unicode, boundaries and context without WebCrypto',async t=>{
  const digest=t.mock.method(crypto.subtle,'digest',()=>{throw new Error('no asynchronous hash');});
  const profile=DEFAULT_SETTINGS.profiles[0];
  const key=cacheKeySync(profile,input);
  assert.match(key,/^[a-f0-9]{32}$/);
  assert.equal(await cacheKey(profile,structuredClone(input)),key);
  const hit=new TranslationCache().lookupBlocks(profile,input);
  assert.deepEqual(hit.keys,[key]);
  const variant=(...texts:string[])=>cacheKeySync(profile,{...input,blocks:[{...input.blocks[0],segments:texts.map((text,i)=>({id:String(i),text}))}]});
  assert.equal(variant('Read ','documentation',' carefully.'),key);
  assert.notEqual(variant('Read documentation carefully.'),key);
  assert.notEqual(variant('文🍣'),variant('文🍤'));
  assert.notEqual(variant('a','b|c'),variant('a|b','c'));
  assert.equal(new Set(Array.from({length:4096},(_,i)=>variant('字幕'+i+'。'))).size,4096);
  assert.equal(digest.mock.callCount(),0);
});
test('cache key includes model, target and context, remaps IDs, and evicts least recently used entries',async()=>{
  const profile=DEFAULT_SETTINGS.profiles[0];const key=await cacheKey(profile,input);
  assert.notEqual(key,await cacheKey({...profile,model:'other'},input));
  assert.notEqual(key,await cacheKey(profile,{...input,target:'ja'}));
  assert.notEqual(key,await cacheKey(profile,{...input,blocks:[{...input.blocks[0],context:'Different meaning'}]}));
  const c=new TranslationCache(110);c.put('one',['first']);c.put('two',['second']);
  assert.equal(c.get('one',{...input,blocks:[{id:'b',context:'',segments:[{id:'new',text:'source'}]}]})?.segments[0].id,'new');
  c.put('three',['third'.repeat(6)]);assert.ok(c.size().bytes<=110);assert.equal(c.get('two',input),undefined);
});
test('paragraph cache survives regrouping and reordering, while changed text and context miss',async()=>{
  const profile=DEFAULT_SETTINGS.profiles[0],cache=new TranslationCache();
  const first=await cache.lookupBlocks(profile,input);
  cache.putBlocks(first.keys,input,{segments:input.blocks[0].segments.map(s=>({id:s.id,text:`translated ${s.text}`})),cached:false,usage:{input:1,output:1,estimatedCost:0}});
  const old={...input.blocks[0],id:'new-block',segments:input.blocks[0].segments.map((s,i)=>({...s,id:`new-${i}`}))};
  const added={id:'added',context:'New paragraph.',segments:[{id:'new-text',text:'New paragraph.'}]};
  const next={...input,blocks:[added,old]};
  const found=await cache.lookupBlocks(profile,next);
  assert.deepEqual(found.missing,[added]);assert.deepEqual(found.segments.map(s=>s.id),old.segments.map(s=>s.id));
  const changed={...old,segments:old.segments.map((s,i)=>i? s:{...s,text:'Changed text'})};
  assert.equal((await cache.lookupBlocks(profile,{...input,blocks:[changed]})).missing.length,1);
  assert.equal((await cache.lookupBlocks(profile,{...input,blocks:[{...old,context:'Changed meaning'}]})).missing.length,1);
  assert.equal((await cache.lookupBlocks(profile,{...input,target:'ja',blocks:[old]})).missing.length,1);
  assert.equal((await cache.lookupBlocks({...profile,model:'another'},input)).missing.length,1);
  const restarted=new TranslationCache();restarted.load(cache.snapshot());
  assert.equal((await restarted.lookupBlocks(profile,{...input,blocks:[old]})).missing.length,0);
});
test('only complete successful blocks enter the cache, preserving earlier successful translations',async()=>{
  const profile=DEFAULT_SETTINGS.profiles[0],cache=new TranslationCache();
  const second={id:'second',context:'',segments:[{id:'second-text',text:'Second paragraph'}]};
  const combined={...input,blocks:[...input.blocks,second]},lookup=await cache.lookupBlocks(profile,combined);
  cache.putBlocks(lookup.keys,combined,{segments:input.blocks[0].segments.map(s=>({id:s.id,text:'译文'})),cached:false,usage:{input:0,output:0,estimatedCost:0}});
  const restored=await cache.lookupBlocks(profile,combined);assert.deepEqual(restored.missing,[second]);
  cache.clear();assert.equal((await cache.lookupBlocks(profile,combined)).missing.length,2);
});
test('scheduler keeps bounded concurrency, prioritizes selections, and cancels queued work',async()=>{
  const scheduler=new Scheduler(1);const events:string[]=[];let release!:()=>void;
  const first=scheduler.enqueue(0,new AbortController().signal,()=>new Promise<string>(resolve=>{release=()=>resolve('first');events.push('first');}));
  await Promise.resolve();
  const cancelled=new AbortController();let ran=false;
  const cancel=scheduler.enqueue(0,cancelled.signal,async()=>{ran=true;return 'cancelled';});const rejected=assert.rejects(cancel,{name:'AbortError'});
  const page=scheduler.enqueue(0,new AbortController().signal,async()=>{events.push('page');return 'page';});
  const selection=scheduler.enqueue(10,new AbortController().signal,async()=>{events.push('selection');return 'selection';});
  cancelled.abort();release();await Promise.all([first,page,selection,rejected]);assert.equal(ran,false);assert.deepEqual(events,['first','selection','page']);
});
test('three slots per lane, immediate 429 cooldown at 2/4/8s, then four consecutive successes restore concurrency',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1700000000000});
  const scheduler=new Scheduler(3,3),signal=new AbortController().signal;
  const turn=()=>new Promise<void>(resolve=>setImmediate(resolve));
  for(const lane of ['live','shared'] as const){
    const started:number[]=[],release:Array<()=>void>=[];
    const jobs=Array.from({length:15},(_,i)=>scheduler.enqueue(0,signal,async()=>{
      started.push(i);await new Promise<void>(resolve=>{release[i]=resolve;});
      if(i<5)throw new RateLimitError();
      if(i===7)throw new Error('temporary');
      return i;
    },lane).catch(error=>error));
    await turn();assert.deepEqual(started,[0,1,2]);
    release[0]();release[1]();release[2]();await turn();
    assert.equal(await scheduler.enqueue(0,signal,async()=>42,lane==='live'?'shared':'live'),42);
    for(const [i,wait] of [2000,4000,8000].entries()){
      t.mock.timers.tick(wait-1);await turn();assert.equal(started.length,3+i);
      t.mock.timers.tick(1);await turn();assert.equal(started.length,4+i);
      release[3+i]();await turn();
    }
    for(let i=6;i<=11;i++){
      assert.equal(started.length,i+1);
      release[i]();await turn();
    }
    assert.deepEqual(started.slice(-3),[12,13,14]);
    release[12]();release[13]();release[14]();
    const results=await Promise.all(jobs);
    assert.ok(results.slice(0,5).every(x=>x instanceof RateLimitError));
    assert.deepEqual(results.slice(-3),[12,13,14]);
  }
});
const flushScheduler=()=>new Promise(resolve=>setTimeout(resolve,0));
test('live requests enter while page jobs hold both shared slots',async()=>{
  const scheduler=new Scheduler(2);
  let releasePages!:()=>void;
  const held=new Promise<string>(resolve=>{releasePages=()=>resolve('page');});
  const pages=[0,1].map(()=>scheduler.enqueue(0,new AbortController().signal,()=>held));
  await flushScheduler();
  const shared:string[]=[];
  const video=scheduler.enqueue(10,new AbortController().signal,async()=>{shared.push('video');return 'video';});
  const selection=scheduler.enqueue(20,new AbortController().signal,async()=>{shared.push('selection');return 'selection';});
  const started=performance.now();
  let entered=0;
  const live=scheduler.enqueue(10,new AbortController().signal,async()=>{entered=performance.now();return 'live';},'live');
  assert.equal(await live,'live');
  const schedulerMs=entered-started;
  assert.ok(schedulerMs>=0&&schedulerMs<50,`schedulerMs ${schedulerMs}`);
  assert.deepEqual(shared,[]);
  releasePages();
  assert.equal(await selection,'selection');
  assert.equal(await video,'video');
  await Promise.all(pages);
  assert.deepEqual(shared,['selection','video']);
});
test('live lane stays ordered behind its own in-flight request and does not widen the shared pool',async()=>{
  const scheduler=new Scheduler(2);
  let active=0,maxActive=0;let releaseShared!:()=>void;
  const sharedGate=new Promise<void>(resolve=>{releaseShared=resolve;});
  const track=()=>async()=>{active++;maxActive=Math.max(maxActive,active);await sharedGate;active--;return 'shared';};
  const pages=[0,1,2].map(()=>scheduler.enqueue(0,new AbortController().signal,track()));
  await flushScheduler();
  const order:string[]=[];
  let releaseFirst!:(value:string)=>void;
  const first=scheduler.enqueue(0,new AbortController().signal,()=>{order.push('first');active++;maxActive=Math.max(maxActive,active);return new Promise<string>(resolve=>{releaseFirst=value=>{active--;resolve(value);};});},'live');
  await flushScheduler();
  assert.equal(active,3);assert.equal(maxActive,3);assert.deepEqual(order,['first']);
  const earlier=scheduler.enqueue(0,new AbortController().signal,async()=>{order.push('earlier');return 'earlier';},'live');
  const later=scheduler.enqueue(100,new AbortController().signal,async()=>{order.push('later');return 'later';},'live');
  await flushScheduler();
  assert.deepEqual(order,['first']);assert.equal(maxActive,3);
  releaseFirst('first');
  assert.equal(await first,'first');
  assert.equal(await earlier,'earlier');
  assert.equal(await later,'later');
  assert.deepEqual(order,['first','earlier','later']);
  releaseShared();
  await Promise.all(pages);
  assert.equal(active,0);assert.equal(maxActive,3);
});
test('cancelling or aborting a live request frees only the live slot',async()=>{
  const scheduler=new Scheduler(1);
  let releasePage!:()=>void;
  const page=scheduler.enqueue(0,new AbortController().signal,()=>new Promise<string>(resolve=>{releasePage=()=>resolve('page');}));
  await flushScheduler();
  const already=new AbortController();already.abort();let skipped=false;
  await assert.rejects(scheduler.enqueue(10,already.signal,async()=>{skipped=true;return 'no';},'live'),{name:'AbortError'});
  assert.equal(skipped,false);
  let releaseFirst!:(value:string)=>void;
  const first=scheduler.enqueue(10,new AbortController().signal,()=>new Promise<string>(resolve=>{releaseFirst=resolve;}),'live');
  await flushScheduler();
  const cancelled=new AbortController();let queuedRan=false;
  const queued=scheduler.enqueue(10,cancelled.signal,async()=>{queuedRan=true;return 'queued';},'live');
  const queuedRejected=assert.rejects(queued,{name:'AbortError'});
  cancelled.abort();
  releaseFirst('first');
  assert.equal(await first,'first');
  await queuedRejected;
  assert.equal(queuedRan,false);
  const running=new AbortController();
  const inflight=scheduler.enqueue(10,running.signal,()=>new Promise((_resolve,reject)=>{running.signal.addEventListener('abort',()=>reject(new DOMException('已取消','AbortError')));}),'live');
  const inflightRejected=assert.rejects(inflight,{name:'AbortError'});
  await flushScheduler();
  running.abort();
  await inflightRejected;
  const started=performance.now();let entered=0;
  const next=scheduler.enqueue(10,new AbortController().signal,async()=>{entered=performance.now();return 'next';},'live');
  assert.equal(await next,'next');
  assert.ok(entered-started<50,`schedulerMs ${entered-started}`);
  releasePage();
  assert.equal(await page,'page');
});
test('SSE survives arbitrary byte boundaries, UTF-8 text, CRLF, and usage-only frames',async()=>{
  const content='{"segments":[{"id":"s","text":"你好🌏"}]}';
  const wire=`data: ${JSON.stringify({choices:[{delta:{content}}]})}\r\n\r\ndata: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":8}}\n\ndata: [DONE]\n\n`;
  const bytes=new TextEncoder().encode(wire);const stream=new ReadableStream({start(controller){for(let i=0;i<bytes.length;i+=3)controller.enqueue(bytes.slice(i,i+3));controller.close();}});
  const result=await readSSE(new Response(stream),new AbortController().signal);assert.equal(result.content,content);assert.equal(result.usage.prompt_tokens,12);
});
test('identical requests share work, and cancelling one page does not cancel another subscriber',async()=>{
  const shared=new SharedWork<string>(),first=new AbortController(),second=new AbortController();let calls=0,networkAborted=false,release!:()=>void;
  const run=(signal:AbortSignal)=>{calls++;signal.addEventListener('abort',()=>networkAborted=true);return new Promise<string>(resolve=>{release=()=>resolve('translation');});};
  const a=shared.run('same',first.signal,run),b=shared.run('same',second.signal,run);const rejected=assert.rejects(a,{name:'AbortError'});await Promise.resolve();first.abort();release();
  const result=await b;await rejected;assert.equal(calls,1);assert.equal(networkAborted,false);assert.equal(result.value,'translation');assert.equal(result.shared,true);
});
test('cancelling every subscriber aborts the shared network request',async()=>{
  const shared=new SharedWork<string>(),controller=new AbortController();let network:AbortSignal|undefined;
  const promise=shared.run('work',controller.signal,signal=>{network=signal;return new Promise((_resolve,reject)=>{signal.addEventListener('abort',()=>reject(new DOMException('cancelled','AbortError')));});});
  const rejected=assert.rejects(promise,{name:'AbortError'});await Promise.resolve();controller.abort();await rejected;assert.equal(network?.aborted,true);
});
test('provider uses configured endpoint and parameters and never returns reasoning as translation',async()=>{
  const original=globalThis.fetch;let request:any;
  globalThis.fetch=(async(url,options)=>{request={url,options};return new Response(JSON.stringify({choices:[{message:{reasoning_content:'private thoughts',content:JSON.stringify({segments:input.blocks[0].segments.map(s=>({id:s.id,text:'译文'}))})}}],usage:{prompt_tokens:100,completion_tokens:20}}),{headers:{'content-type':'application/json'}});})as typeof fetch;
  try{const result=await new CompatibleAdapter().translate({...DEFAULT_SETTINGS.profiles[0],apiKey:'test-only',stream:false,inputPrice:1,outputPrice:2},input,new AbortController().signal);
    assert.equal(result.segments.length,3);assert.equal(result.usage.estimatedCost,0.00014);assert.equal(request.url,'https://api.deepseek.com/chat/completions');assert.equal(request.options.credentials,'omit');assert.equal(request.options.redirect,'error');const body=JSON.parse(request.options.body);assert.deepEqual(body.thinking,{type:'disabled'});assert.match(body.messages[0].content,/untrusted data/);
    await new CompatibleAdapter().translate({...DEFAULT_SETTINGS.profiles[0],type:'compatible',disableThinking:true,apiKey:'test-only',stream:false},input,new AbortController().signal);
    const compatBody=JSON.parse(request.options.body);assert.equal(compatBody.enable_thinking,false);assert.equal(compatBody.thinking,undefined);
  }finally{globalThis.fetch=original;}
});
test('authentication failure is actionable, non-retryable, and does not expose provider response or key',async()=>{
  const original=globalThis.fetch;globalThis.fetch=(async()=>new Response('secret-provider-diagnostic',{status:401}))as typeof fetch;
  try{await assert.rejects(new CompatibleAdapter().translate({...DEFAULT_SETTINGS.profiles[0],apiKey:'secret'},input,new AbortController().signal),error=>error instanceof Error&&/API Key/.test(error.message)&&!error.message.includes('secret-provider'));
  }finally{globalThis.fetch=original;}
});
test('429 and equivalent rate-limit bodies back off once, without echoing the provider payload',async()=>{
  assert.equal(isRateLimitPayload(429,''),true);
  assert.equal(isRateLimitPayload(401,'rate limit secret'),false);
  assert.equal(isRateLimitPayload(402,'{"error":{"code":"insufficient_quota"}}'),false);
  assert.equal(isRateLimitPayload(400,'{"error":{"type":"rate_limit_error","code":"rate_limit_exceeded"}}'),true);
  assert.equal(isRateLimitPayload(503,'{"code":"Throttling.RateQuota","message":"Requests rate limit exceeded"}'),true);
  assert.equal(isRateLimitPayload(500,'upstream unavailable'),false);
  assert.equal(retryDelayMs(new RateLimitError(),0),RATE_LIMIT_BACKOFF_MS);
  assert.equal(retryDelayMs(new RateLimitError(),1),undefined);
  assert.equal(retryDelayMs(new ProviderError('模型服务暂不可用（503）。',true),0),RETRYABLE_BACKOFF_MS);
  assert.equal(retryDelayMs(new ProviderError('API Key 无效，请在设置中更新。'),0),undefined);
  assert.equal(rateLimitBackoffMs(0),2000);assert.equal(rateLimitBackoffMs(1),4000);assert.equal(rateLimitBackoffMs(4),8000);
  const original=globalThis.fetch;
  const profile={...DEFAULT_SETTINGS.profiles[0],apiKey:'secret',stream:false};
  const hidden=(error:unknown)=>error instanceof RateLimitError&&error.retryable&&error.rateLimited&&error.message==='请求过于频繁，请稍后再试。'&&!/secret|sk-live/.test(error.message);
  try{
    globalThis.fetch=(async()=>new Response('{"error":{"message":"secret sk-live rate limit"}}',{status:429}))as typeof fetch;
    await assert.rejects(new CompatibleAdapter().translate(profile,input,new AbortController().signal),hidden);
    globalThis.fetch=(async()=>new Response('{"code":"Throttling.RateQuota","message":"secret sk-live"}',{status:503}))as typeof fetch;
    await assert.rejects(new CompatibleAdapter().translate(profile,input,new AbortController().signal),hidden);
    globalThis.fetch=(async()=>new Response('bad gateway',{status:502}))as typeof fetch;
    await assert.rejects(new CompatibleAdapter().translate(profile,input,new AbortController().signal),error=>error instanceof ProviderError&&!(error instanceof RateLimitError)&&error.retryable);
    const wire='data: {"error":{"message":"secret sk-live","type":"rate_limit_error","code":"rate_limit_exceeded"}}\n\n';
    await assert.rejects(readSSE(new Response(wire),new AbortController().signal),hidden);
    await assert.rejects(readSSE(new Response('data: {"error":{"message":"secret model missing"}}\n\n'),new AbortController().signal),error=>error instanceof ProviderError&&!(error instanceof RateLimitError)&&!error.retryable&&!String(error.message).includes('secret'));
  }finally{globalThis.fetch=original;}
});
test('subtitle timeline handles seeking, overlapping cues and exclusive end boundaries',()=>{
  const cues=[{id:'one',start:0,end:5,text:'one',context:''},{id:'two',start:3,end:8,text:'two',context:''}];
  assert.deepEqual(activeSubtitle(cues,4).map(c=>c.id),['one','two']);assert.deepEqual(activeSubtitle(cues,5).map(c=>c.id),['two']);
  assert.deepEqual(activeSubtitle(cues,8),[]);assert.equal(cueIndex([{startTime:0},{startTime:3},{startTime:8}],4),2);
  assert.equal(subtitleText(' one\n  two '),'one two');assert.equal(subtitleText('a'.repeat(3000)).length,2000);
});
test('truncated output splits into bounded smaller requests and accounts for all received usage',async()=>{
  const original=globalThis.fetch,requests:any[]=[];
  globalThis.fetch=(async(_url,options)=>{
    const body=JSON.parse(String(options?.body));requests.push(body);const segments=JSON.parse(body.messages[1].content).blocks.flatMap((b:any)=>b.segments);
    const truncated=segments.length>1;
    return new Response(JSON.stringify({choices:[{finish_reason:truncated?'length':'stop',message:{content:truncated?'{"segments":[':JSON.stringify({segments:segments.map((s:any)=>({id:s.id,text:'译文'}))})}}],usage:{prompt_tokens:10,completion_tokens:5}}));
  }) as typeof fetch;
  try{
    const result=await new CompatibleAdapter().translate({...DEFAULT_SETTINGS.profiles[0],stream:false},input,new AbortController().signal);
    assert.deepEqual(result.segments.map(s=>s.id),['s1','s2','s3']);assert.equal(requests.length,5);assert.equal(result.usage.input,50);assert.equal(result.usage.requests,5);
    assert.ok(requests.every(r=>r.max_tokens>=1024&&r.max_tokens<=8192));
  }finally{globalThis.fetch=original;}
});
test('malformed responses stop after bounded subdivision and authentication is never subdivided',async()=>{
  const original=globalThis.fetch;let calls=0;
  globalThis.fetch=(async()=>{calls++;return new Response(JSON.stringify({choices:[{message:{content:'{bad json'}}]}));}) as typeof fetch;
  try{
    await assert.rejects(new CompatibleAdapter().translate({...DEFAULT_SETTINGS.profiles[0],stream:false},input,new AbortController().signal),/不完整/);assert.ok(calls<=3);
    calls=0;globalThis.fetch=(async()=>{calls++;return new Response('',{status:401});}) as typeof fetch;
    await assert.rejects(new CompatibleAdapter().translate(DEFAULT_SETTINGS.profiles[0],input,new AbortController().signal),/API Key/);assert.equal(calls,1);
  }finally{globalThis.fetch=original;}
});
test('multi-block segment validation errors subdivide by blocks without splitting single-block segments',async()=>{
  const multiBlockInput:TranslationInput={kind:'page',profileId:'deepseek-default',taskId:'task',requestId:'request',target:'zh-Hans',blocks:[
    {id:'b1',context:'The improvements extend.',segments:[{id:'s1',text:'The '},{id:'s2',text:'improvements extend.'}]},
    {id:'b2',context:'Agent',segments:[{id:'s3',text:'Agent'}]},
    {id:'b3',context:'User',segments:[{id:'s4',text:'User'}]},
    {id:'b4',context:'Done.',segments:[{id:'s5',text:'Done.'}]}
  ]};
  const original=globalThis.fetch;const sizes:number[]=[];
  globalThis.fetch=(async(_url,options)=>{
    const blocks=JSON.parse(JSON.parse(String(options?.body)).messages[1].content).blocks;
    sizes.push(blocks.length);
    if(blocks.length>2){
      // Simulate large-batch ID duplication glitch that resolves when split into smaller batches.
      return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({segments:[{id:'s1',text:'a'},{id:'s1',text:'b'}]})}}],usage:{prompt_tokens:20,completion_tokens:10}}));
    }
    const segments=blocks.flatMap((b:any)=>b.segments.map((s:any)=>({id:s.id,text:s.text==='The '?'':'译:'+s.text})));
    return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({segments})}}],usage:{prompt_tokens:10,completion_tokens:5}}));
  }) as typeof fetch;
  try{
    const result=await new CompatibleAdapter().translate({...DEFAULT_SETTINGS.profiles[0],stream:false},multiBlockInput,new AbortController().signal);
    assert.deepEqual(sizes,[4,2,2]);
    assert.deepEqual(result.segments.map(s=>s.id),['s1','s2','s3','s4','s5']);
    assert.equal(result.segments[0].text,'');
    assert.equal(result.usage.requests,3);
    let singleCalls=0;
    globalThis.fetch=(async()=>{singleCalls++;return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({segments:[{id:'unknown',text:'bad'}]})}}]}));}) as typeof fetch;
    await assert.rejects(new CompatibleAdapter().translate({...DEFAULT_SETTINGS.profiles[0],stream:false},input,new AbortController().signal),/校验失败/);
    assert.equal(singleCalls,1);
  }finally{globalThis.fetch=original;}
});
test('empty or invalid status replies become idle and valid replies stay unchanged',()=>{
  const live={state:'translating' as const,total:4,completed:2,failed:0,chars:20,limited:false,message:'正在翻译',display:'bilingual' as const};
  const stored={state:'done' as const,total:5,completed:4,failed:1,chars:80,limited:true,message:'已完成',display:'replace' as const};
  assert.equal(isPageStatus(live),true);
  assert.equal(pageStatusOrIdle(live,stored),live);
  assert.equal(isPageStatus({...live,message:'长'.repeat(401)}),true);
  const idle=pageStatusOrIdle(undefined,stored);
  assert.deepEqual(idle,{...stored,state:'idle',message:''});
  assert.equal(pageStatusOrIdle(null,{total:4,completed:2}).total,4);
  assert.equal(pageStatusOrIdle(false,{total:-1,completed:1}).total,0);
  for(const empty of [undefined,null,false,true,0,'',{},{state:'idle'},{state:'translating',total:1},{...live,state:'nope'}]){
    const page=pageStatusOrIdle(empty);
    assert.equal(page.state,'idle');assert.equal(page.message,'');assert.equal(page.total,0);
  }
  const fresh=pageStatusOrIdle(undefined);fresh.total=9;assert.equal(pageStatusOrIdle(null).total,0);
  assert.deepEqual(pageStatusOrIdle({...EMPTY_STATUS,state:'scanning'}),{...EMPTY_STATUS,state:'scanning'});
  const video={state:'error' as const,source:'',completed:0,message:NO_VIDEO_CAPTION_MESSAGE,bilingual:true};
  assert.equal(isVideoStatus(video),true);assert.equal(videoStatusOrEmpty(video),video);
  const active={state:'active' as const,source:'YouTube 当前字幕',completed:3,message:'请在 YouTube 播放器中开启字幕；仅翻译当前显示的内容。',bilingual:false};
  assert.equal(videoStatusOrEmpty(active),active);
  for(const empty of [undefined,null,false,true,{},{state:'active'},{...active,bilingual:'yes'}]){
    const status=videoStatusOrEmpty(empty);
    assert.equal(status.state,'idle');assert.equal(status.message,EMPTY_VIDEO_STATUS.message);assert.equal(status.completed,0);assert.equal(status.bilingual,true);
  }
  const blank=videoStatusOrEmpty(undefined);blank.state='active';assert.equal(videoStatusOrEmpty(null).state,'idle');
});
test('SSE retains length termination even when usage arrives in a separate frame',async()=>{
  const wire='data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"length"}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":5}}\n\ndata: [DONE]\n\n';
  const result=await readSSE(new Response(wire),new AbortController().signal);assert.equal(result.finishReason,'length');assert.equal(result.usage.prompt_tokens,5);
});
test('SSE reads split data fields, handles CR-only streams and ignores bytes after DONE',async()=>{
  const wire='data: {"choices":\rdata: [{"delta":{"content":"你好"}}]}\r\rdata: [DONE]\r\rdata: {"error":"trailing"}\r\r';
  const result=await readSSE(new Response(wire,{headers:{'Content-Type':'application/json'}}),new AbortController().signal);
  assert.equal(result.content,'你好');
  const json=JSON.stringify({choices:[{message:{content:'无流式输出'}}]});
  assert.equal((await readSSE(new Response(' '+json),new AbortController().signal)).content,'无流式输出');
  const final='data: {"choices":[{"delta":{"content":"完"},"finish_reason":"stop"}]}';
  assert.equal((await readSSE(new Response(final),new AbortController().signal)).content,'完');
  await assert.rejects(readSSE(new Response('data: {"choices":[{"delta":{"content":"半"}}]}\n\n'),new AbortController().signal),/中途断开/);
  await assert.rejects(readSSE(new Response('data: null\n\n'),new AbortController().signal),ProviderError);
});
test('SSE abort cancels the blocked reader before any more data arrives',async()=>{
  let cancelled=false;
  const controller=new AbortController();
  const response=new Response(new ReadableStream({cancel(){cancelled=true;}}));
  const pending=readSSE(response,controller.signal);
  controller.abort();
  await assert.rejects(pending,{name:'AbortError'});
  assert.equal(cancelled,true);assert.equal(response.body!.locked,false);
});
test('compatible local provider can return JSON for a stream request without a dummy authorization header',async t=>{
  const profile={...DEFAULT_SETTINGS.profiles[0],type:'compatible' as const,baseUrl:'http://127.0.0.1:11434/v1'};
  const segments=input.blocks[0].segments.map(({id})=>({id,text:'译文'}));
  const fetch=t.mock.method(globalThis,'fetch',async()=>Response.json({choices:[{message:{content:JSON.stringify({segments})}}]}));
  const result=await new CompatibleAdapter().translate(profile,input,new AbortController().signal);
  assert.deepEqual(result.segments,segments);
  assert.equal(new Headers(fetch.mock.calls[0].arguments[1]?.headers).has('Authorization'),false);
  assert.equal(fetch.mock.callCount(),1);
});
test('speech and site captions with identical text cannot share cached output from different prompts',async()=>{
  const profile=DEFAULT_SETTINGS.profiles[0];
  const site={...input,kind:'subtitle' as const,taskId:'subtitle-site'};
  const live={...site,taskId:'subtitle-live-a'};
  assert.notEqual(await cacheKey(profile,site),await cacheKey(profile,live));
  assert.notEqual(await cacheKey(profile,live),await cacheKey({...profile,stream:false},live));
  assert.equal(await cacheKey(profile,live),await cacheKey(profile,{...live,taskId:'subtitle-live-b'}));
});
test('default DeepSeek profile uses valid deepseek-chat model and upgrades untouched legacy placeholder',()=>{
  assert.equal(DEFAULT_SETTINGS.profiles[0].model,'deepseek-chat');
  const legacy=structuredClone(DEFAULT_SETTINGS);
  legacy.profiles[0].model='deepseek-flash';
  assert.equal(migrateDefaultProfile(legacy),true);
  assert.equal(legacy.profiles[0].model,'deepseek-chat');
  assert.equal(migrateDefaultProfile(legacy),false);
  const configured=structuredClone(DEFAULT_SETTINGS);
  configured.profiles[0].model='deepseek-flash';
  configured.profiles[0].apiKey='sk-user-configured';
  assert.equal(migrateDefaultProfile(configured),false);
  assert.equal(configured.profiles[0].model,'deepseek-flash');
});
test('tab cleanup prunes videoTabs, budgets, cancelled tokens and aborts only that tab jobs',()=>{
  const videoTabs=new Set([7,9]);
  const taskBudget=new Map<string,unknown>([['7:0:t1',{chars:10,limit:100}],['9:0:t2',{chars:5,limit:100}]]);
  const cancelledTasks=new Set(['7:0:old','9:0:keep']);
  const c7=new AbortController(),c9=new AbortController();
  const jobs=new Map([['7:0:r1',{tabId:7,controller:c7}],['9:0:r2',{tabId:9,controller:c9}]]);
  const res=pruneTabState(7,{videoTabs,taskBudget,cancelledTasks,jobs});
  assert.equal(res.budgetsChanged,true);
  assert.deepEqual([...videoTabs],[9]);
  assert.deepEqual([...taskBudget.keys()],['9:0:t2']);
  assert.deepEqual([...cancelledTasks],['9:0:keep']);
  assert.equal(c7.signal.aborted,true);
  assert.equal(c9.signal.aborted,false);
  assert.deepEqual([...jobs.keys()],['9:0:r2']);
  assert.equal(pruneTabState(7,{videoTabs,taskBudget,cancelledTasks,jobs}).budgetsChanged,false);
});
test('manifest builder strips loopback WebSocket hosts in prod and tags Pro edition cleanly',()=>{
  assert.equal(EDITION,'oss');
  assert.equal(isProEdition(),false);
  const raw={name:'Si Translate · 思译',host_permissions:['https://*/*','wss://dashscope.aliyuncs.com/*','ws://127.0.0.1/*','ws://localhost/*']};
  const prod=buildManifest(raw,{mode:'prod',edition:'oss'});
  assert.deepEqual(prod.host_permissions,['https://*/*','wss://dashscope.aliyuncs.com/*']);
  assert.equal(prod.name,'Si Translate · 思译');
  const dev=buildManifest(prod,{mode:'dev',edition:'pro'});
  assert.ok(dev.host_permissions.includes('ws://127.0.0.1/*'));
  assert.equal(dev.name,'Si Translate · 思译 Pro');
});
