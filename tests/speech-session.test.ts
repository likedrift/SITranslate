import {describe,test} from 'node:test';import assert from 'node:assert/strict';
import {createSpeechController} from '../src/speech-background.ts';
import {RateLimitError} from '../src/core/provider.ts';
import {rateLimitBackoffMs} from '../src/core/rate-limit.ts';
import {LIVE_CONTEXT_CHARS, LIVE_DIALOGUE_MAX_CHARS, liveGlossary} from '../src/core/live-translate.ts';
import {systemPrompt} from '../src/core/provider.ts';
import {DEFAULT_SPEECH,IDLE_SPEECH} from '../src/core/speech.ts';
import {LiveReader} from '../src/core/live-reader.ts';
import {UTTERANCE_TAIL_HOLD_MS} from '../src/core/utterances.ts';
import type {TranslationInput,TranslationObserver,TranslationResult} from '../src/core/types.ts';

const extension='chrome-extension://ext/';
function installChrome(session:Record<string,unknown>,local:Record<string,unknown>,captions:unknown[]){
  (globalThis as {chrome?:unknown}).chrome={
    runtime:{id:'ext',getURL:(path:string)=>extension+path,getManifest:()=>({version:'0.7.0'}),getContexts:async()=>[{contextType:'OFFSCREEN_DOCUMENT'}],ContextType:{OFFSCREEN_DOCUMENT:'OFFSCREEN_DOCUMENT'}},
    storage:{session:{get:async()=>session,set:async(value:object)=>Object.assign(session,value)},local:{get:async(keys:string|string[])=>{const out:Record<string,unknown>={};for(const key of Array.isArray(keys)?keys:[keys])if(key in local)out[key]=local[key];return out;},set:async(value:object)=>Object.assign(local,value)}},
    tabs:{sendMessage:async(_id:number,message:unknown)=>{captions.push(message);},onRemoved:{addListener(){}},onUpdated:{addListener(){}}},
  };
}
const offscreen={id:'ext',url:extension+'offscreen.html'},ui={id:'ext',url:extension+'popup.html',tab:{id:7}};
function activeSession(){
  return {speechState:{...IDLE_SPEECH,state:'active',sessionId:'sess',tabId:7,message:'正在识别并翻译标签页声音。',seconds:3,sentBytes:3200,hasAudio:true},speechConfig:{profileId:'p',profileName:'DeepSeek',target:'zh-Hans',display:'replace',includeContext:false,maxPageChars:100000,dynamic:true,ready:true}};
}

describe('live translation session',{concurrency:1},()=>{
  test('a confirmed Japanese reply dispatches once after 180 ms, regardless of drafts or a late final',async()=>{
    const seen:string[]=[],jobs:Promise<unknown>[]=[];
    installChrome(activeSession(),{},[]);
    const clock=installClock(1_700_000_000_000);
    try{
      const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,
        cancel(){},translate:translating(seen,jobs,async()=>{})});
      await speech.route(transcript('a','次回の配信は'),offscreen);
      clock.advance(100);
      await speech.route({...transcript('b',''),final:false,preview:'金曜日です。'},offscreen);
      clock.advance(300);
      assert.deepEqual(seen,[]);
      await speech.route({...transcript('b','土曜日です。'),final:false,preview:'未確認の続き'},offscreen);
      clock.advance(179);
      assert.deepEqual(seen,[]);
      clock.advance(1);await drain(jobs);
      assert.deepEqual(seen,['次回の配信は土曜日です。']);
      clock.advance(1400);
      await speech.route(transcript('b','土曜日です。'),offscreen);
      await drain(jobs);
      assert.deepEqual(seen,['次回の配信は土曜日です。']);
    }finally{clock.restore();}
  });
  test('a correction of the first clause still in the semantic buffer retains its siblings and capture times',async()=>{
    const seen:string[]=[],jobs:Promise<unknown>[]=[],entries:any[]=[];
    installChrome(activeSession(),{},[]);
    const clock=installClock(1_700_000_000_000);
    try{
      const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,
        onTranscript:entry=>entries.push(entry),cancel(){},translate:translating(seen,jobs,async()=>{})});
      const send=(text:string,final=false)=>speech.route({...transcript('date',text),final,beginMs:100,endMs:final?2400:1500},offscreen);
      await send('来週の金曜日は。東京の会場に。');
      clock.advance(200);
      await send('来週の土曜日は。東京の会場に。');
      assert.deepEqual(seen,[],'a correction alone must not send the still-incomplete sentence');
      clock.advance(200);
      const final='来週の土曜日は。東京の会場に。集合です。';
      await send(final,true);await drain(jobs);
      assert.deepEqual(seen,[final]);
      assert.deepEqual(entries.map(e=>[e.startMs,e.endMs]),[[100,2400]]);
    }finally{clock.restore();}
  });
  test('a Japanese self-correction keeps its place ahead of an already translated reply',async()=>{
    const captions:Record<string,unknown>[]=[],seen:string[]=[],jobs:Promise<unknown>[]=[],entries:any[]=[];
    installChrome(activeSession(),speechLocal(),captions);
    const clock=installClock(1_700_000_000_000),slow=deferred();
    const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,
      onTranscript:entry=>entries.push(entry),cancel(){},translate:translating(seen,jobs,async i=>{if(i===1)await slow.promise;})});
    try{
      const first='明日は九時からです。',corrected='明日は十時からです。',second='来られますか？';
      await speech.route({...transcript('a',first),final:false,preview:'未確定の続き'},offscreen);
      await speech.route(transcript('b',second),offscreen);
      assert.deepEqual(seen,[first,second],'an older preview cannot block the next complete question');
      await speech.route(transcript('a',corrected),offscreen);
      clock.advance(250);await drain([]);
      slow.resolve();await drain(jobs);
      assert.deepEqual(entries.map(e=>e.source),[corrected,second]);
      assert.deepEqual(captions.filter(m=>m.translation&&!m.partial).map(m=>m.source),[corrected,second]);
      assert.equal(captions.filter(m=>m.preview).at(-1)?.source,second);
      assert.deepEqual(seen,[first,second,corrected]);
      const report=await speech.route({type:'speech:diagnostics'},ui) as any;
      assert.equal(report.outcomes.stale,1);assert.equal(report.outcomes.completed,2);
    }finally{slow.resolve();clock.restore();}
  });
  test('a short reply can see the preceding confirmed question even when its translation is still in flight',async()=>{
    const inputs:TranslationInput[]=[],slow=deferred();
    installChrome(activeSession(),{},[]);
    const question='追加公演のチケットはもう買った？';
    const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,cancel(){},
      translate:async input=>{
        inputs.push(input);
        if(input.blocks[0].segments[0].text===question)await slow.promise;
        return {segments:[{id:'live',text:'译文'}],cached:false,usage:{input:0,output:0,estimatedCost:0}};
      }});
    try{
      await speech.route(transcript('other','次のお知らせです。'),offscreen);await drain([]);
      await speech.route({...transcript('question',question),final:false,preview:'まだ未確定'},offscreen);
      await speech.route(transcript('answer','まだ。'),offscreen);
      assert.equal(inputs.length,3);
      assert.equal(inputs[2].blocks[0].context,question);
      assert.ok(!JSON.stringify(inputs).includes('まだ未確定'));
    }finally{slow.resolve();await drain([]);}
  });
  test('revising one part of an in-flight merged Japanese request never drops its siblings',async()=>{
    const seen:string[]=[],jobs:Promise<unknown>[]=[],entries:any[]=[];
    installChrome(activeSession(),speechLocal(),[]);
    const clock=installClock(1_700_000_000_000),slow=deferred();
    try{
      const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,
        onTranscript:entry=>entries.push(entry),cancel(){},translate:translating(seen,jobs,async i=>{if(i===1)await slow.promise;})});
      await speech.route({...transcript('a','九時です。始めます。三人です。'),beginMs:100,endMs:3200},offscreen);
      await speech.route({...transcript('a','十時です。始めます。四人です。'),beginMs:100,endMs:3200},offscreen);
      clock.advance(250);await drain([]);
      slow.resolve();await drain(jobs);
      assert.deepEqual(entries.map(e=>e.source),['十時です。始めます。四人です。']);
      assert.deepEqual(entries.map(e=>[e.startMs,e.endMs]),[[100,3200]]);
      const report=await speech.route({type:'speech:diagnostics'},ui) as any;
      assert.equal(report.outcomes.completed,3);assert.equal(report.outcomes.pending,0);
    }finally{slow.resolve();clock.restore();}
  });
  test('one long Japanese final can use all three free slots plus eight pending slots, with distinct media times',async()=>{
    const entries:any[]=[],seen:string[]=[],jobs:Promise<unknown>[]=[];
    const lines=Array.from({length:11},(_,i)=>String(i+1).padStart(2,'0')+'番の話題です'+'ね'.repeat(32)+'。');
    installChrome(activeSession(),{},[]);
    const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,
      onTranscript:entry=>entries.push(entry),cancel(){},translate:translating(seen,jobs,async()=>{})});
    const ends=[1100,1400,1900,2300,3100,3910,4880,6100,7400,8100,9100];
    await speech.route({...transcript('story',lines.join('')),beginMs:800,endMs:9100,
      wordEnds:ends.map((end,i)=>[lines[0].length*(i+1),end])},offscreen);
    await drain(jobs);
    // Ordered commits each await caption delivery and persistence, even after network work has settled.
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.deepEqual(seen,lines);
    assert.deepEqual(entries.map(e=>e.source),lines);
    assert.deepEqual(entries.map(e=>e.startMs),[800,...ends.slice(0,-1)]);
    assert.deepEqual(entries.map(e=>e.endMs),ends);
  });
  test('a later suffix uses the end of its confirmed prefix and an untimed split shares the available duration',async()=>{
    const entries:any[]=[],seen:string[]=[],jobs:Promise<unknown>[]=[];
    installChrome(activeSession(),speechLocal(),[]);
    const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,
      onTranscript:entry=>entries.push(entry),cancel(){},translate:translating(seen,jobs,async()=>{})});
    await speech.route({...transcript('p','残り一分です。'),final:false,beginMs:150,endMs:1220},offscreen);
    await drain(jobs);
    await speech.route({...transcript('p','残り一分です。間に合いました。'),beginMs:150,endMs:2710},offscreen);
    await drain(jobs);
    assert.deepEqual(entries.map(e=>[e.startMs,e.endMs]),[[150,1220],[1220,2710]]);
    const line='あ'.repeat(35)+'。';
    await speech.route({...transcript('q',line.repeat(4)),beginMs:3000,endMs:11000},offscreen);
    await drain(jobs);
    assert.deepEqual(entries.slice(2).map(e=>[e.startMs,e.endMs]),[[3000,7000],[7000,11000]]);
  });
  test('default sentence mode joins preview activity, respects silence and drains or clears buffers on mode and session changes',async()=>{
    const session=activeSession(),captions:Record<string,unknown>[]=[],entries:any[]=[],seen:TranslationInput[]=[];
    installChrome(session,{},captions);
    let change!:(changes:object,area:string)=>void;
    Object.assign(chrome.storage,{onChanged:{addListener(fn:typeof change){change=fn;}}});
    const switchMode=(readingMode:string)=>change({captionLayout:{newValue:{readingMode}}},'local');
    const clock=installClock(1_700_000_000_000);
    try{
      const speech=createSpeechController({ready:Promise.resolve(),config:async()=>session.speechConfig as never,cancel(){},
        onTranscript:entry=>entries.push(entry),translate:async input=>{
          seen.push(input);
          return {segments:[{id:'live',text:'译文'+seen.length}],cached:false,usage:{input:1,output:1,estimatedCost:0}};
        }});
      const send=async(item:string,text:string,extra={})=>{
        await speech.route({...transcript(item,text),...extra},offscreen);
        await drain([]);
      };
      await send('a','新しいモデルについては',{beginMs:150,endMs:1300});
      clock.advance(400);await send('b','',{final:false,preview:'仮の草稿'});
      clock.advance(1050);assert.equal(seen.length,0);
      await send('b','実は社内でも議論が続いています。',{beginMs:1900,endMs:2900,sourceEndAt:clock.now()-30});
      const joined='新しいモデルについては実は社内でも議論が続いています。';
      assert.deepEqual(seen.map(input=>input.blocks[0].segments[0].text),[joined]);
      assert.deepEqual(entries.map(e=>[e.source,e.startMs,e.endMs]),[[joined,150,2900]]);
      assert.equal(captions.at(-1)?.sourceEndAt,clock.now()-30);
      await send('c','本当？');assert.equal(seen[1].blocks[0].context,joined+' => 译文1');
      await send('d','はい。');assert.equal(seen[2].blocks[0].context,'');
      await send('e','静かな間');clock.advance(599);assert.equal(seen.length,3);
      clock.advance(1);await drain([]);assert.equal(seen[3].blocks[0].segments[0].text,'静かな間');
      await send('f','途中で');switchMode('balanced');await drain([]);
      assert.equal(seen[4].blocks[0].segments[0].text,'途中で');
      switchMode('sentence');await send('g','次の話は');
      await speech.route({type:'speech:warning',sessionId:'sess',reconnecting:true},offscreen);
      await speech.route({type:'speech:ready',sessionId:'sess'},offscreen);
      clock.advance(5000);await send('h','接続を再開しました。');
      assert.equal(seen.length,6);assert.equal(seen[5].blocks[0].context,'');
    }finally{clock.restore();}
  });
  test('two concurrent sentences retain their own capture times across reverse completion and reconnect',async()=>{
    const session=activeSession(),entries:any[]=[],gates=[deferred(),deferred(),deferred(),deferred()];
    const local=speechLocal();
    local.settings.profiles.push({id:'other',model:'speech-only',stream:false});
    Object.assign(local.speechSettings,{profileId:'other',language:'ru'});
    installChrome(session,local,[]);
    let index=0;
    const speech=createSpeechController({ready:Promise.resolve(),config:async()=>session.speechConfig as never,cancel(){},
      onTranscript:entry=>entries.push(entry),translate:async input=>{
        await gates[index++].promise;
        return {segments:[{id:'live',text:'译'+input.blocks[0].segments[0].text}],cached:false,usage:{input:1,output:1,estimatedCost:0}};
      }});
    const flush=async()=>{for(let i=0;i<40;i++)await Promise.resolve();};
    const report=await speech.route({type:'speech:diagnostics'},ui) as any;
    assert.equal(report.settings.textModel,'speech-only');assert.equal(report.settings.textStream,false);
    assert.equal(report.settings.language,'ru');
    await speech.route({...transcript('one','第一句。'),beginMs:80,endMs:510},offscreen);
    await speech.route({...transcript('two','第二句。'),beginMs:700,endMs:3700},offscreen);
    gates[1].resolve();await flush();assert.equal(entries.length,0);
    gates[0].resolve();await flush();
    assert.deepEqual(entries.map(e=>[e.startMs,e.endMs]),[[80,510],[700,3700]]);
    await speech.route({type:'speech:warning',sessionId:'sess',reconnecting:true},offscreen);
    await speech.route({type:'speech:ready',sessionId:'sess'},offscreen);
    await speech.route({...transcript('one','重连后。'),beginMs:0,endMs:400},offscreen);
    gates[2].resolve();await flush();
    assert.equal(entries[2].startMs,3700);assert.equal(entries[2].endMs,4100);
    assert.notEqual(entries[2].id,entries[0].id);
    const health=(seconds:number)=>speech.route({type:'speech:health',sessionId:'sess',seconds},offscreen);
    await health(9);await speech.route(transcript('untimed','无时间。'),offscreen);await health(17);
    gates[3].resolve();await flush();
    assert.equal(entries[3].startMs,7000);assert.equal(entries[3].endMs,9000);
  });
  test('player status exposes only its own state and never another tab transcript or session identifiers',async()=>{
    const captions:unknown[]=[];installChrome(activeSession(),speechLocal(),captions);
    const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,translate:async()=>{throw new Error('must not translate');},cancel(){}});
    assert.deepEqual(await speech.statusForTab(7),{state:'active',message:'正在识别并翻译标签页声音。',needsActivation:false});
    assert.deepEqual(await speech.statusForTab(8),{state:'idle',message:IDLE_SPEECH.message,needsActivation:false});
    for(const action of ['start','stop','toggle'] as const)await assert.rejects(speech.controlTab(8,action),/其他标签页/);
    await speech.controlTab(7,'start');assert.equal((await speech.route({type:'speech:status'},ui) as typeof IDLE_SPEECH).sessionId,'sess');
  });
  test('new uploads account for discarded reconnect audio and legacy end-only speech timing',async()=>{
    const entries:any[]=[],session=activeSession();
    installChrome(session,speechLocal(),[]);
    const speech=createSpeechController({
      ready:Promise.resolve(),config:async()=>session.speechConfig as never,cancel(){},
      onTranscript:entry=>entries.push(entry),translate:translating([],[],async()=>{})
    });
    const event=(type:string,extra={})=>speech.route({type,sessionId:'sess',...extra},offscreen);
    await event('speech:warning',{reconnecting:true,message:'正在重连'});
    await event('speech:health',{seconds:16,silentSeconds:16,hasAudio:false});
    assert.equal((await speech.route({type:'speech:status'},ui) as any).message,'正在重连');
    await event('speech:ready',{captureOffsetMs:14200});
    await event('speech:ready',{captureOffsetMs:15600});
    await event('speech:health',{seconds:19,silentSeconds:19,hasAudio:false});
    assert.match((await speech.route({type:'speech:status'},ui) as any).message,/未检测到声音/);
    await event('speech:health',{seconds:20,hasAudio:true});
    assert.doesNotMatch((await speech.route({type:'speech:status'},ui) as any).message,/未检测到声音/);
    await speech.route({...transcript('first','最初です。'),beginMs:100,endMs:1100},offscreen);
    await speech.route({...transcript('second','次の文です。'),endMs:3600},offscreen);
    await drain([]);
    assert.deepEqual(entries.map(e=>[e.startMs,e.endMs]),[[14300,15300],[15800,17800]]);
  });
  test('worker recovery and term refresh respect page overrides and explicit opt-out',async()=>{
    const local=speechLocal(),session=activeSession(),inputs:TranslationInput[]=[];
    Object.assign(session.speechState,{pageUrl:'https://example.test/watch'});
    Object.assign(local.speechSettings,{context:'全局术语'});
    installChrome(session,local,[]);
    const commands:any[]=[];
    Object.assign(chrome.runtime,{sendMessage:async(message:any)=>{commands.push(message);return {ok:true};}});
    let terms:string|undefined='页面术语';
    const speech=createSpeechController({
      ready:Promise.resolve(),config:async()=>session.speechConfig as never,cancel(){},
      speechTermsForTab:url=>{assert.equal(url,'https://example.test/watch');return terms;},
      translate:async input=>{inputs.push(input);return {segments:[{id:'live',text:'译文'}],cached:false,usage:{input:1,output:1,estimatedCost:0}};}
    });
    await speech.route(transcript('a','第一句。'),offscreen);await drain([]);
    terms='';await speech.refreshGlossary();
    await speech.route(transcript('b','第二句。'),offscreen);await drain([]);
    assert.equal((await speech.route({type:'speech:diagnostics'},ui) as any).settings.terms,false);
    terms=undefined;await speech.refreshGlossary();
    await speech.route(transcript('c','第三句。'),offscreen);await drain([]);
    assert.deepEqual(inputs.map(input=>input.glossary),['页面术语',undefined,'全局术语']);
    await speech.refreshGlossary();
    assert.deepEqual(commands.map(m=>[m.action,m.sessionId,m.context]),[['context','sess',''],['context','sess','全局术语']]);
  });
  test('a connection-only test does not send disabled glossary terms or the speech credential to the offscreen page',async()=>{
    const local=speechLocal(),commands:any[]=[];
    Object.assign(local.speechSettings,{context:'全局术语'});
    installChrome({},local,[]);
    Object.assign(chrome.runtime,{getContexts:async()=>[],sendMessage:async(m:any)=>{commands.push(m);return {ok:true};}});
    Object.assign(chrome.tabs,{query:async()=>[{id:7,url:'https://example.test/'}]});
    Object.assign(chrome,{
      action:{setBadgeText:async()=>{}},offscreen:{Reason:{USER_MEDIA:'USER_MEDIA'},createDocument:async()=>{}},
      declarativeNetRequest:{updateSessionRules:async()=>{}}
    });
    const speech=createSpeechController({
      ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,cancel(){},
      speechTermsForTab:url=>{assert.equal(url,undefined);return '';},
      translate:async()=>{throw new Error('no translation during test');}
    });
    await speech.route({type:'speech:test'},ui);
    assert.equal(commands.length,1);assert.equal(commands[0].action,'start');assert.equal(commands[0].testing,true);
    assert.equal(commands[0].settings.context,'');assert.equal(commands[0].settings.apiKey,'');
    assert.equal(local.speechSettings.context,'全局术语');
  });
  test('a completed timed prefix is not replayed and its suffix is translated separately from the next sentence',async()=>{
    const captions:Record<string,unknown>[]=[],jobs:Promise<unknown>[]=[],seen:string[]=[];
    installChrome(activeSession(),speechLocal(),captions);const clock=installClock(1_700_000_000_000),hold=deferred();
    const prefix='検証の前半の紹介を詳しく始めます',suffix='検証の後半も説明します。';
    const translate=translating(seen,jobs,async index=>{if(index===2)await hold.promise;});
    const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,translate,cancel(){},pipelineConcurrency:1});
    try{
      await speech.route({...transcript('growing',prefix),final:false},offscreen);clock.advance(UTTERANCE_TAIL_HOLD_MS);await drain(jobs);
      assert.deepEqual(seen,[prefix]);
      await speech.route(transcript('hold','別の発言。'),offscreen);
      await speech.route(transcript('growing',prefix+suffix),offscreen);
      await speech.route(transcript('new','追加説明。'),offscreen);
      hold.resolve();await drain(jobs);
      assert.deepEqual(seen,[prefix,'別の発言。',suffix,'追加説明。']);
      const completed=captions.filter(m=>m.translation&&!m.partial&&!m.preview);
      assert.equal(completed.filter(m=>String(m.source).includes(prefix)).length,1);
      assert.deepEqual(completed.map(m=>m.source),seen);
      const final=await speech.route({type:'speech:status'},ui) as {lastTranslation:string};assert.equal(final.lastTranslation,'译：追加説明。');
    }finally{hold.resolve();clock.restore();}
  });
  test('A streamed translation that finishes after the segment is older than 15s withdraws 生成中 so the reader can advance',async()=>{
    const captions:Record<string,unknown>[]=[],session=activeSession();
    const local={speechSettings:{...DEFAULT_SPEECH,apiKey:'secret-speech-key',context:'山田太郎'},settings:{version:1,activeProfileId:'p',target:'zh-Hans',profiles:[{id:'p',model:'deepseek-flash',stream:true,baseUrl:'https://api.deepseek.com',apiKey:'secret-text-key'}]},captionLayout:{readingMode:'balanced'}};
    installChrome(session,local,captions);
    const realNow=Date.now;let now=1_700_000_000_000;Date.now=()=>now;
    const jobs:Promise<TranslationResult>[]=[];
    try{
      const translate=(input:TranslationInput,_tab:number,observer?:TranslationObserver)=>{
        const text=input.blocks[0].segments[0].text;
        const job=(async()=>{
          observer?.start?.(true);observer?.text?.(text.startsWith('迟到')?'暂定译文':'后续译文');
          await Promise.resolve();
          if(text.startsWith('迟到'))now+=16_000;
          return {segments:[{id:'live',text:text.startsWith('迟到')?'过期完整译文':'后续译文'}],cached:false,usage:{input:1,output:1,estimatedCost:0}};
        })();
        jobs.push(job);return job;
      };
      const speech=createSpeechController({ready:Promise.resolve(),config:async()=>session.speechConfig as never,translate,cancel(){}});
      const transcript=(itemId:string,text:string)=>({type:'speech:transcript',sessionId:'sess',itemId,text,preview:'',final:true,receivedAt:now});
      await speech.route(transcript('late-item','迟到一句。'),offscreen);await Promise.all(jobs.splice(0));
      await speech.route(transcript('next-item','后续一句。'),offscreen);await Promise.all(jobs.splice(0));
      const reader=new LiveReader();let t=now;
      for(const message of captions){
        t+=100;
        if(message.failed){reader.withdraw(String(message.pieceId??''),String(message.version??''),t);continue;}
        if(message.preview||typeof message.translation!=='string')continue;
        reader.receive({id:String(message.pieceId??''),version:String(message.version??''),source:String(message.source??''),text:message.translation,final:!message.partial,traceId:typeof message.traceId==='string'?message.traceId:undefined,arrivedAt:t},t);
      }
      reader.tick(t+30_000);
      assert.equal(reader.current?.text,'后续译文');assert.equal(reader.current?.final,true);
      assert.ok(!reader.items.some(item=>!item.final),'过期暂定译文必须撤回或收尾，不能把阅读器留在生成中');
      assert.ok(!captions.some(message=>message.translation==='过期完整译文'&&!message.partial));
      const report=await speech.route({type:'speech:diagnostics'},ui) as {rows:{outcome?:string;sourceChars:number}[];outcomes:Record<string,number>};
      assert.equal(report.rows.find(row=>row.sourceChars==='迟到一句。'.length)?.outcome,'stale');
      assert.ok(report.outcomes.stale>=1);assert.ok(report.outcomes.completed>=1);
    }finally{Date.now=realNow;}
  });
  test('Audio end timestamps survive later transcripts and the diagnostic export keeps outcome counts and settings',async()=>{
    const captions:Record<string,unknown>[]=[],session=activeSession();
    const local={speechSettings:{...DEFAULT_SPEECH,apiKey:'secret-speech-key',context:'山田太郎',endpoint:'wss://dashscope.aliyuncs.com/api-ws/v1/realtime'},settings:{version:1,activeProfileId:'p',target:'zh-Hans',profiles:[{id:'p',model:'deepseek-flash',stream:true,baseUrl:'https://api.deepseek.com',apiKey:'secret-text-key'}]},captionLayout:{readingMode:'live'}};
    installChrome(session,local,captions);
    const jobs:Promise<TranslationResult>[]=[];
    const translate=(input:TranslationInput,_tab:number,observer?:TranslationObserver)=>{
      const job=(async()=>{observer?.start?.(true);observer?.text?.('译文');return {segments:[{id:'live',text:'译文：'+input.blocks[0].segments[0].text}],cached:false,usage:{input:1,output:1,estimatedCost:0}};})();
      jobs.push(job);return job;
    };
    const speech=createSpeechController({ready:Promise.resolve(),config:async()=>session.speechConfig as never,translate,cancel(){}});
    const page={id:'ext',url:extension+'video.html',tab:{id:7}};
    const receivedAt=Date.now(),sourceEndAt=receivedAt-420;
    await speech.route({type:'speech:transcript',sessionId:'sess',itemId:'timed',text:'短句。',preview:'',final:true,receivedAt,sourceEndAt,beginMs:0,endMs:420},offscreen);await Promise.all(jobs.splice(0));
    await speech.route({type:'speech:transcript',sessionId:'sess',itemId:'timed',text:'短句。再来一句。',preview:'',final:true,receivedAt:Date.now()},offscreen);await Promise.all(jobs.splice(0));
    const report=await speech.route({type:'speech:diagnostics'},ui) as {rows:{id:string;sourceChars:number;asrMs?:number;outcome?:string}[];outcomes:Record<string,number>;settings:Record<string,unknown>;policy:Record<string,number>;metrics:Record<string,{samples:number}>};
    assert.equal(report.rows.find(row=>row.sourceChars==='短句。'.length)?.asrMs,420);
    assert.equal(typeof report.rows.find(row=>row.sourceChars==='再来一句。'.length)?.asrMs,'number');
    assert.equal(report.outcomes.completed,2);
    assert.equal(report.settings.asrModel,'qwen3-asr-flash-realtime');assert.equal(report.settings.language,'ja');assert.equal(report.settings.textModel,'deepseek-flash');assert.equal(report.settings.textStream,true);assert.equal(report.settings.readingMode,'live');assert.equal(report.settings.target,'zh-Hans');assert.equal(report.settings.terms,true);
    assert.deepEqual(report.policy,{maxQueue:8,skipAfterMs:12000,expireAfterMs:15000,translationTimeoutMs:12000,silenceDurationMs:600});
    const row=report.rows.find(item=>item.sourceChars==='短句。'.length)!;
    await speech.route({type:'speech:paint',sessionId:'sess',traceId:row.id,at:receivedAt+500,arrivedAt:receivedAt+20,sourceEndAt},page);
    const painted=await speech.route({type:'speech:diagnostics'},ui) as {metrics:{audioToPaintMs?:{samples:number;p50:number};asrMs?:{samples:number}}};
    assert.equal(painted.metrics.asrMs?.samples,2);assert.equal(painted.metrics.audioToPaintMs?.samples,1);assert.equal(painted.metrics.audioToPaintMs?.p50,920);
    const raw=JSON.stringify(report);
    for(const secret of ['secret-speech-key','secret-text-key','山田太郎','dashscope','https://','短句','再来一句','sourceEndAt'])assert.ok(!raw.includes(secret),secret);
  });
  test('diagnostic policy reports each saved VAD tier and treats a legacy config as 600 ms',async()=>{
    for(const silenceDurationMs of [400,800] as const){
      installChrome(activeSession(),{...speechLocal(),speechSettings:{...DEFAULT_SPEECH,apiKey:'secret-speech-key',silenceDurationMs,context:'不要出现在导出'}},[]);
      const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,translate:async()=>{throw new Error('unused');},cancel(){}});
      const report=await speech.route({type:'speech:diagnostics'},ui) as {policy:{silenceDurationMs:number};settings:{terms?:boolean}};
      assert.equal(report.policy.silenceDurationMs,silenceDurationMs);assert.equal(report.settings.terms,true);
      const raw=JSON.stringify(report);
      assert.ok(!raw.includes('secret-speech-key'));assert.ok(!raw.includes('不要出现在导出'));
    }
    const legacy={...DEFAULT_SPEECH,apiKey:'secret-speech-key'} as {silenceDurationMs?:number};
    delete legacy.silenceDurationMs;
    installChrome(activeSession(),{...speechLocal(),speechSettings:legacy},[]);
    const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,translate:async()=>{throw new Error('unused');},cancel(){}});
    const report=await speech.route({type:'speech:diagnostics'},ui) as {policy:{silenceDurationMs:number}};
    assert.equal(report.policy.silenceDurationMs,600);
  });
  test('A long enough unfinished tail flushes after the hold window without waiting for the next speech:health',async()=>{
    const captions:Record<string,unknown>[]=[],session=activeSession();
    const local={speechSettings:{...DEFAULT_SPEECH,apiKey:'secret-speech-key'},settings:{version:1,activeProfileId:'p',target:'zh-Hans',profiles:[{id:'p',model:'deepseek-flash',stream:true}]},captionLayout:{readingMode:'balanced'}};
    installChrome(session,local,captions);
    const clock=installClock(1_700_000_000_000);
    const jobs:Promise<TranslationResult>[]=[];
    const translate=(input:TranslationInput)=>{
      const job=(async()=>({segments:[{id:'live',text:'译：'+input.blocks[0].segments[0].text}],cached:false,usage:{input:1,output:1,estimatedCost:0}}))();
      jobs.push(job);return job;
    };
    const settled=async()=>{await Promise.all(jobs.splice(0));for(let i=0;i<20;i++)await Promise.resolve();};
    try{
      const speech=createSpeechController({ready:Promise.resolve(),config:async()=>session.speechConfig as never,translate,cancel(){}});
      const tail='あいうえおかきくけこさしすせそた';
      const send=(text:string,itemId:string,at=clock.now())=>speech.route({type:'speech:transcript',sessionId:'sess',itemId,text,preview:'',final:false,receivedAt:at},offscreen);
      await send('今日は晴れです。','punct');
      assert.equal(jobs.length,1);
      await settled();
      const started=clock.now();
      await send(tail,'tail',started);
      assert.equal(jobs.length,0);
      clock.advance(UTTERANCE_TAIL_HOLD_MS-1);
      assert.equal(jobs.length,0);
      clock.advance(1);
      assert.equal(jobs.length,1);
      await settled();
      const report=await speech.route({type:'speech:diagnostics'},ui) as {rows:{sourceChars:number;commitMs?:number}[]};
      assert.equal(report.rows.find(row=>row.sourceChars===tail.length)?.commitMs,UTTERANCE_TAIL_HOLD_MS);
      const again=clock.now();
      await send(tail+'ち','slide',again);
      clock.advance(400);
      await send(tail+'ちつ','slide',clock.now());
      clock.advance(UTTERANCE_TAIL_HOLD_MS-401);
      assert.equal(jobs.length,0);
      clock.advance(1);
      assert.equal(jobs.length,1);
      await settled();
      const slid=await speech.route({type:'speech:diagnostics'},ui) as {rows:{sourceChars:number;commitMs?:number}[]};
      assert.equal(slid.rows.find(row=>row.sourceChars===(tail+'ちつ').length)?.commitMs,UTTERANCE_TAIL_HOLD_MS-400);
      await send('あいうえお','short');
      clock.advance(5000);
      await speech.route({type:'speech:health',sessionId:'sess',seconds:9,sentBytes:9000,hasAudio:true},offscreen);
      assert.equal(jobs.length,0);
    }finally{clock.restore();}
  });
  test('speech:health still flushes a due tail when the scheduled check has not run',async()=>{
    const captions:Record<string,unknown>[]=[],session=activeSession();
    const local={speechSettings:{...DEFAULT_SPEECH,apiKey:'secret-speech-key'},settings:{version:1,activeProfileId:'p',target:'zh-Hans',profiles:[{id:'p',model:'deepseek-flash',stream:true}]},captionLayout:{readingMode:'balanced'}};
    installChrome(session,local,captions);
    const clock=installClock(1_700_000_000_000);
    const jobs:Promise<TranslationResult>[]=[];
    const translate=(input:TranslationInput)=>{
      const job=(async()=>({segments:[{id:'live',text:'译：'+input.blocks[0].segments[0].text}],cached:false,usage:{input:1,output:1,estimatedCost:0}}))();
      jobs.push(job);return job;
    };
    try{
      const speech=createSpeechController({ready:Promise.resolve(),config:async()=>session.speechConfig as never,translate,cancel(){}});
      const tail='あいうえおかきくけこさしすせそた',started=clock.now();
      await speech.route({type:'speech:transcript',sessionId:'sess',itemId:'held',text:tail,preview:'',final:false,receivedAt:started},offscreen);
      clock.advance(UTTERANCE_TAIL_HOLD_MS,false);
      assert.equal(jobs.length,0);
      await speech.route({type:'speech:health',sessionId:'sess',seconds:4,sentBytes:4000,hasAudio:true},offscreen);
      assert.equal(jobs.length,1);
      await Promise.all(jobs.splice(0));
      const report=await speech.route({type:'speech:diagnostics'},ui) as {rows:{sourceChars:number;commitMs?:number}[]};
      assert.equal(report.rows.find(row=>row.sourceChars===tail.length)?.commitMs,UTTERANCE_TAIL_HOLD_MS);
    }finally{clock.restore();}
  });
  test('live requests keep three confirmed bilingual turns plus a bounded same-utterance prefix',async()=>{
    const captions:Record<string,unknown>[]=[],session=activeSession();
    const local={speechSettings:{...DEFAULT_SPEECH,apiKey:'secret-speech-key'},settings:{version:1,activeProfileId:'p',target:'zh-Hans',profiles:[{id:'p',model:'deepseek-flash',stream:true}]},captionLayout:{readingMode:'balanced'}};
    installChrome(session,local,captions);
    const jobs:Promise<TranslationResult>[]=[];
    const seen:{text:string;context:string;taskId:string}[]=[];
    const translate=(input:TranslationInput)=>{
      const block=input.blocks[0];
      seen.push({text:block.segments[0].text,context:block.context,taskId:input.taskId});
      const job=(async()=>({segments:[{id:'live',text:'译'}],cached:false,usage:{input:1,output:1,estimatedCost:0}}))();
      jobs.push(job);return job;
    };
    const settled=async()=>{await Promise.all(jobs.splice(0));for(let i=0;i<20;i++)await Promise.resolve();};
    const speech=createSpeechController({ready:Promise.resolve(),config:async()=>session.speechConfig as never,translate,cancel(){}});
    const line=(i:number)=>`第${String(i).padStart(2,'0')}番確認発話です。`;
    for(let i=0;i<40;i++){
      await speech.route({type:'speech:transcript',sessionId:'sess',itemId:`ctx-${i}`,text:line(i),preview:'',final:true,receivedAt:Date.now()},offscreen);
      await settled();
    }
    assert.equal(seen.length,40);
    assert.equal(seen[0].context,'');
    assert.equal(line(0).length,11);
    for(const row of seen){assert.ok(row.context.length<=LIVE_DIALOGUE_MAX_CHARS,String(row.context.length));assert.equal(row.taskId,'subtitle-live-sess');}
    const last=seen.at(-1)!;
    assert.equal(last.text,line(39));
    assert.equal(last.context,[36,37,38].map(i=>line(i)+' => 译').join('\n'));
    assert.equal(last.context.includes(line(0)),false);
    const chunk='続'.repeat(35)+'。';
    await speech.route({type:'speech:transcript',sessionId:'sess',itemId:'split',text:chunk.repeat(3),preview:'',final:true,receivedAt:Date.now()},offscreen);
    await settled();
    const split=seen.slice(40);
    assert.ok(split.length>=2);
    for(const row of split)assert.ok(row.context.length<=LIVE_DIALOGUE_MAX_CHARS+1+LIVE_CONTEXT_CHARS);
    assert.equal(split[1].context.includes('続'),true);
    assert.equal(split[1].context.endsWith(chunk),true);
  });
  test('subtitle-live requests include configured ASR terms and omit them when unset',async()=>{
    const run=async(context:string)=>{
      const captions:Record<string,unknown>[]=[],session=activeSession();
      installChrome(session,{...speechLocal(),speechSettings:{...DEFAULT_SPEECH,apiKey:'secret-speech-key',context}},captions);
      const seen:TranslationInput[]=[];
      const translate=(input:TranslationInput)=>{seen.push(input);return Promise.resolve({segments:[{id:'live',text:'译'}],cached:false,usage:{input:1,output:1,estimatedCost:0}});};
      const speech=createSpeechController({ready:Promise.resolve(),config:async()=>session.speechConfig as never,translate,cancel(){}});
      await speech.route({type:'speech:transcript',sessionId:'sess',itemId:'term-'+context.length,text:'山田太郎です。',preview:'',final:true,receivedAt:Date.now()},offscreen);
      for(let i=0;i<20;i++)await Promise.resolve();
      const report=await speech.route({type:'speech:diagnostics'},ui) as {settings:{terms?:boolean}};
      return {input:seen[0],report};
    };
    const configured=await run('山田太郎、番組名は深夜の対話\n山田太郎');
    assert.equal(configured.input.taskId,'subtitle-live-sess');
    assert.equal(configured.input.glossary,liveGlossary('山田太郎、番組名は深夜の対話\n山田太郎'));
    assert.equal(configured.input.glossary,'山田太郎、番組名は深夜の対話');
    assert.equal(configured.input.blocks[0].context.includes('山田太郎'),false);
    assert.match(systemPrompt(configured.input,'简体中文'),/山田太郎、番組名は深夜の対話/);
    assert.equal(configured.report.settings.terms,true);
    const raw=JSON.stringify(configured.report);
    assert.equal(raw.includes('山田太郎'),false);assert.equal(raw.includes('深夜の対話'),false);assert.equal(raw.includes('secret-speech-key'),false);
    for(const context of ['','   \n、，']){
      const blank=await run(context);
      assert.equal(blank.input.glossary,undefined);
      assert.equal(blank.input.blocks[0].context,'');
      assert.equal(systemPrompt(blank.input,'简体中文').includes('Speech terms'),false);
      assert.equal(blank.report.settings.terms,false);
    }
  });
  test('queued short fragments share one request, keep every line, and captions stay in order',async()=>{
    const captions:Record<string,unknown>[]=[],jobs:Promise<unknown>[]=[],seen:string[]=[];
    installChrome(activeSession(),speechLocal(),captions);
    const first=deferred();
    const translate=translating(seen,jobs,async index=>{if(index===1)await first.promise;});
    const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,translate,cancel(){},pipelineConcurrency:1});
    const line=(i:number)=>`句${i}。`;
    try{
      for(let i=0;i<8;i++)await speech.route(transcript(`s${i}`,line(i)),offscreen);
      assert.deepEqual(seen,[line(0)]);
      first.resolve();await drain(jobs);
      const joined=Array.from({length:7},(_,i)=>line(i+1)).join('');
      assert.deepEqual(seen,[line(0),joined]);
      assert.ok(joined.indexOf(line(1))<joined.indexOf(line(7)));
      const spoken=captions.filter(message=>typeof message.source==='string'&&!message.preview);
      assert.deepEqual(spoken.filter(message=>!message.partial).map(m=>m.mixedItems),[false,true]);
      const primerFinal=spoken.findIndex(message=>message.source===line(0)&&!message.partial);
      const later=spoken.findIndex(message=>String(message.source).includes(line(1)));
      assert.ok(primerFinal>=0&&later>primerFinal,'后一句不能先于前一句的成稿上屏');
      assert.deepEqual(spoken.filter(message=>!message.partial).map(message=>message.source),[line(0),joined]);
      const reader=new LiveReader();let t=0;
      for(const message of captions){
        t+=100;
        if(message.preview||typeof message.translation!=='string')continue;
        reader.receive({id:String(message.pieceId??''),version:String(message.version??''),source:String(message.source??''),text:String(message.translation),final:!message.partial,arrivedAt:t},t);
      }
      assert.deepEqual(reader.items.map(item=>item.source),[line(0),joined]);
      assert.equal(reader.current?.text,'译：'+line(0));assert.equal(reader.current?.final,true);
      reader.tick(t+30_000);
      assert.equal(reader.current?.source,joined);assert.equal(reader.current?.text,'译：'+joined);assert.equal(reader.current?.final,true);
      const report=await speech.route({type:'speech:diagnostics'},ui) as {outcomes:Record<string,number>};
      assert.equal(report.outcomes.skipped,0);assert.equal(report.outcomes.completed,8);
    }finally{first.resolve();}
  });
  test('overflow still drops the oldest merged group and translates the rest in order',async()=>{
    const captions:Record<string,unknown>[]=[],jobs:Promise<unknown>[]=[],seen:string[]=[];
    installChrome(activeSession(),speechLocal(),captions);
    const first=deferred();
    const translate=translating(seen,jobs,async index=>{if(index===1)await first.promise;});
    const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,translate,cancel(){},pipelineConcurrency:1});
    const line=(i:number)=>`${String(i).padStart(2,'0')}${'あ'.repeat(33)}。`;
    try{
      assert.equal(Array.from(line(0)).length,36);
      for(let i=0;i<19;i++)await speech.route(transcript(`b${i}`,line(i)),offscreen);
      first.resolve();await drain(jobs);
      const pair=(left:number,right:number)=>line(left)+line(right);
      assert.deepEqual(seen,[line(0),pair(3,4),pair(5,6),pair(7,8),pair(9,10),pair(11,12),pair(13,14),pair(15,16),pair(17,18)]);
      assert.equal(seen.some(text=>text.includes(line(1))||text.includes(line(2))),false);
      const report=await speech.route({type:'speech:diagnostics'},ui) as {rows:{outcome?:string}[];outcomes:Record<string,number>};
      assert.equal(report.outcomes.skipped,2);assert.equal(report.outcomes.completed,17);
      assert.deepEqual(report.rows.slice(1,3).map(row=>row.outcome),['skipped','skipped']);
      assert.deepEqual(captions.filter(message=>typeof message.translation==='string'&&!message.partial&&!message.preview).map(message=>message.source),seen);
    }finally{first.resolve();}
  });
  test('a queued revision updates the merged request instead of translating the stale fragment',async()=>{
    const captions:Record<string,unknown>[]=[],jobs:Promise<unknown>[]=[],seen:string[]=[];
    installChrome(activeSession(),speechLocal(),captions);
    const first=deferred();
    const translate=translating(seen,jobs,async index=>{if(index===1)await first.promise;});
    const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,translate,cancel(){},pipelineConcurrency:1});
    try{
      await speech.route(transcript('hold','占位长句保持在途。'),offscreen);
      await speech.route(transcript('a','甲。'),offscreen);
      await speech.route(transcript('b','丙丁戊。'),offscreen);
      await speech.route(transcript('a','甲乙。'),offscreen);
      first.resolve();await drain(jobs);
      assert.deepEqual(seen,['占位长句保持在途。','甲乙。丙丁戊。']);
      const report=await speech.route({type:'speech:diagnostics'},ui) as {rows:{sourceChars:number;outcome?:string}[];outcomes:Record<string,number>};
      assert.equal(report.rows.find(row=>row.sourceChars==='甲。'.length)?.outcome,'stale');
      assert.equal(report.outcomes.skipped,0);assert.equal(report.outcomes.completed,3);
    }finally{first.resolve();}
  });
  test('a fresh fragment more than 3s later is not skipped with an older neighbor',async()=>{
    const captions:Record<string,unknown>[]=[],jobs:Promise<unknown>[]=[],seen:string[]=[];
    installChrome(activeSession(),speechLocal(),captions);
    const clock=installClock(1_700_000_000_000),first=deferred();
    const translate=translating(seen,jobs,async index=>{if(index===1)await first.promise;});
    try{
      const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,translate,cancel(){},pipelineConcurrency:1});
      await speech.route(transcript('hold','占位句。'),offscreen);
      await speech.route(transcript('old','旧。'),offscreen);
      clock.advance(4000,false);
      await speech.route(transcript('fresh','新的句子。'),offscreen);
      clock.advance(9000,false);
      first.resolve();await drain(jobs);
      assert.deepEqual(seen,['占位句。','新的句子。']);
      const report=await speech.route({type:'speech:diagnostics'},ui) as {rows:{sourceChars:number;outcome?:string}[];outcomes:Record<string,number>};
      assert.equal(report.rows.find(row=>row.sourceChars==='旧。'.length)?.outcome,'skipped');
      assert.equal(report.rows.find(row=>row.sourceChars==='新的句子。'.length)?.outcome,'completed');
      assert.equal(report.outcomes.skipped,1);assert.equal(report.outcomes.completed,2);
    }finally{first.resolve();clock.restore();}
  });
  test('a merged group waits from its earliest fragment and is skipped together after 12s',async()=>{
    const captions:Record<string,unknown>[]=[],jobs:Promise<unknown>[]=[],seen:string[]=[];
    installChrome(activeSession(),speechLocal(),captions);
    const clock=installClock(1_700_000_000_000),first=deferred();
    const translate=translating(seen,jobs,async index=>{if(index===1)await first.promise;});
    try{
      const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,translate,cancel(){},pipelineConcurrency:1});
      await speech.route(transcript('hold','占位句。'),offscreen);
      await speech.route(transcript('a','甲。'),offscreen);
      await speech.route(transcript('b','乙。'),offscreen);
      clock.advance(13000,false);
      first.resolve();await drain(jobs);
      assert.deepEqual(seen,['占位句。']);
      const report=await speech.route({type:'speech:diagnostics'},ui) as {outcomes:Record<string,number>};
      assert.equal(report.outcomes.completed,1);assert.equal(report.outcomes.skipped,2);
    }finally{first.resolve();clock.restore();}
  });
  test('a merged translation that returns after 15s withdraws 生成中 for every fragment',async()=>{
    const captions:Record<string,unknown>[]=[],jobs:Promise<unknown>[]=[],seen:string[]=[];
    installChrome(activeSession(),speechLocal(),captions);
    const clock=installClock(1_700_000_000_000),first=deferred(),second=deferred();
    const translate=translating(seen,jobs,async index=>{if(index===1)await first.promise;else await second.promise;});
    try{
      const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,translate,cancel(){},pipelineConcurrency:1});
      await speech.route(transcript('hold','占位句。'),offscreen);
      await speech.route(transcript('a','甲。'),offscreen);
      await speech.route(transcript('b','乙。'),offscreen);
      first.resolve();
      for(let i=0;i<20&&seen.length<2;i++)await Promise.resolve();
      assert.equal(seen[1],'甲。乙。');
      clock.advance(16000,false);second.resolve();await drain(jobs);
      assert.equal(captions.some(message=>message.translation==='译：甲。乙。'&&!message.partial),false);
      const reader=new LiveReader();let t=clock.now();
      for(const message of captions){
        t+=100;
        if(message.failed){reader.withdraw(String(message.pieceId??''),String(message.version??''),t);continue;}
        if(message.preview||typeof message.translation!=='string')continue;
        reader.receive({id:String(message.pieceId??''),version:String(message.version??''),source:String(message.source??''),text:String(message.translation),final:!message.partial,arrivedAt:t},t);
      }
      reader.tick(t+30_000);
      assert.equal(reader.current?.text,'译：占位句。');assert.equal(reader.current?.final,true);
      assert.ok(!reader.items.some(item=>!item.final));
      const report=await speech.route({type:'speech:diagnostics'},ui) as {outcomes:Record<string,number>};
      assert.equal(report.outcomes.stale,2);assert.equal(report.outcomes.completed,1);
    }finally{first.resolve();second.resolve();clock.restore();}
  });
  test('a 12s translation timeout still fails the in-flight line and skips the merged queue',async()=>{
    const captions:Record<string,unknown>[]=[],jobs:Promise<unknown>[]=[],seen:string[]=[];
    installChrome(activeSession(),speechLocal(),captions);
    const clock=installClock(1_700_000_000_000),first=deferred();
    const translate=translating(seen,jobs,async index=>{if(index===1)await first.promise;});
    try{
      const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,translate,cancel(){},pipelineConcurrency:1});
      await speech.route(transcript('hold','占位句。'),offscreen);
      await speech.route(transcript('a','甲。'),offscreen);
      await speech.route(transcript('b','乙。'),offscreen);
      clock.advance(12000);
      const timedOut=await speech.route({type:'speech:status'},ui) as {state:string;message:string};
      assert.equal(timedOut.state,'active');
      assert.equal(timedOut.message,'文字翻译超时，已跳过，继续识别。');
      assert.equal(/重新开始/.test(timedOut.message),false);
      first.resolve();await drain(jobs);
      const report=await speech.route({type:'speech:diagnostics'},ui) as {rows:{sourceChars:number;outcome?:string}[];outcomes:Record<string,number>};
      assert.equal(report.rows.find(row=>row.sourceChars==='占位句。'.length)?.outcome,'failed');
      assert.equal(report.outcomes.skipped,2);assert.equal(report.outcomes.completed,0);
      assert.equal(seen.length,1);
      await speech.route(transcript('next','下一句仍然要译。'),offscreen);
      await drain(jobs);
      assert.deepEqual(seen,['占位句。','下一句仍然要译。']);
      const continued=await speech.route({type:'speech:status'},ui) as {state:string;message:string};
      assert.equal(continued.state,'active');
      assert.equal(continued.message,'正在识别并翻译标签页声音。');
    }finally{first.resolve();clock.restore();}
  });
  test('one timed-out sentence cannot cancel parallel results or discard fresh queued speech',async()=>{
    const captions:Record<string,unknown>[]=[],controllers:AbortController[]=[],seen:string[]=[],jobs:Promise<unknown>[]=[];
    installChrome(activeSession(),speechLocal(),captions);
    const clock=installClock(1_700_000_000_000),first=deferred();
    const request=translating(seen,jobs,async index=>{if(index===1)await first.promise;});
    const speech=createSpeechController({
      ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,cancel(){assert.fail('the session must keep running');},
      translate:(input,tab,observer,controller)=>{controllers.push(controller);return request(input,tab,observer);}
    });
    try{
      await speech.route(transcript('slow','超时。'),offscreen);
      clock.advance(9000);
      await speech.route(transcript('ready','已完成。'),offscreen);
      await speech.route(transcript('queued','新内容。'),offscreen);
      await drain([]);
      assert.deepEqual(seen,['超时。','已完成。','新内容。']);
      assert.ok(!captions.some(m=>m.translation&&!m.partial));
      clock.advance(3000);await drain([]);
      assert.deepEqual(controllers.map(c=>c.signal.aborted),[true,false,false]);
      first.resolve();await drain(jobs);
      assert.deepEqual(captions.filter(m=>m.translation&&!m.partial).map(m=>m.source),['已完成。','新内容。']);
      assert.ok(!captions.some(m=>m.translation&&m.source==='超时。'));
      const report=await speech.route({type:'speech:diagnostics'},ui) as any;
      assert.equal(report.outcomes.failed,1);assert.equal(report.outcomes.completed,2);
      assert.equal(report.outcomes.skipped,0);
    }finally{first.resolve();clock.restore();}
  });
  test('a rate limit waits out the backoff before the next live request and keeps recognition running',async()=>{
    const captions:Record<string,unknown>[]=[];
    installChrome(activeSession(),speechLocal(),captions);
    const clock=installClock(1_700_000_000_000);
    let calls=0;
    const translate=(input:TranslationInput)=>{
      calls++;
      const text=input.blocks[0].segments[0].text;
      if(text.startsWith('限流'))return Promise.reject(new RateLimitError('请求过于频繁，请稍后再试。'));
      return Promise.resolve({segments:[{id:'live',text:'译：'+text}],cached:false,usage:{input:1,output:1,estimatedCost:0}});
    };
    const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
    try{
      const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,translate,cancel(){}});
      await speech.route(transcript('a','限流一。'),offscreen);
      await flush();
      const paused=await speech.route({type:'speech:status'},ui) as {state:string;message:string};
      assert.equal(paused.state,'active');
      assert.equal(paused.message,'请求过于频繁，稍候继续识别。');
      assert.equal(/重新开始/.test(paused.message),false);
      await speech.route(transcript('b','限流二。'),offscreen);
      await flush();
      assert.equal(calls,1);
      clock.advance(rateLimitBackoffMs(0)-1);
      await flush();
      assert.equal(calls,1,'退避结束前不能发出下一次翻译');
      clock.advance(1);
      await flush();
      assert.equal(calls,2);
      await speech.route(transcript('c','恢复一句。'),offscreen);
      await flush();
      assert.equal(calls,2);
      clock.advance(rateLimitBackoffMs(1)-1);
      await flush();
      assert.equal(calls,2);
      clock.advance(1);
      await flush();
      assert.equal(calls,3);
      const continued=await speech.route({type:'speech:status'},ui) as {state:string;message:string;completed:number};
      assert.equal(continued.state,'active');
      assert.equal(continued.message,'正在识别并翻译标签页声音。');
      assert.equal(continued.completed,1);
      const report=await speech.route({type:'speech:diagnostics'},ui) as {outcomes:Record<string,number>};
      assert.equal(report.outcomes.failed,2);assert.equal(report.outcomes.completed,1);
    }finally{clock.restore();}
  });
  test('a translation failure other than rate limiting continues without that pause',async()=>{
    const captions:Record<string,unknown>[]=[];
    installChrome(activeSession(),speechLocal(),captions);
    const clock=installClock(1_700_000_000_000);
    let calls=0;
    const translate=(input:TranslationInput)=>{
      calls++;
      const text=input.blocks[0].segments[0].text;
      if(calls===1)return Promise.reject(new Error('模型返回了空译文。'));
      return Promise.resolve({segments:[{id:'live',text:'译：'+text}],cached:false,usage:{input:1,output:1,estimatedCost:0}});
    };
    const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
    try{
      const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,translate,cancel(){}});
      await speech.route(transcript('a','失败一句。'),offscreen);
      await flush();
      const failed=await speech.route({type:'speech:status'},ui) as {state:string;message:string};
      assert.equal(failed.state,'active');
      assert.match(failed.message,/语音识别仍在继续/);
      assert.equal(/重新开始/.test(failed.message),false);
      await speech.route(transcript('b','下一句。'),offscreen);
      await flush();
      assert.equal(calls,2);
      clock.advance(0);
      const continued=await speech.route({type:'speech:status'},ui) as {state:string;message:string};
      assert.equal(continued.state,'active');
      assert.equal(continued.message,'正在识别并翻译标签页声音。');
    }finally{clock.restore();}
  });
  test('short fillers omit prior history and a context-leaking model output is retried without context',async()=>{
    const captions:Record<string,unknown>[]=[];
    installChrome(activeSession(),speechLocal(),captions);
    const seen:{text:string;context:string}[]=[];
    const translate=(input:TranslationInput,_tab:number,observer?:TranslationObserver)=>{
      const block=input.blocks[0],text=block.segments[0].text;
      seen.push({text,context:block.context});
      if(text==='続きの話です。'&&block.context.length>20){
        const leaked='前段时间在大阪城大厅第一次办了演唱会，周围的设施非常舒适宜人，休息室里还有监视器。'.repeat(4);
        observer?.start?.(true);observer?.text?.(leaked);
        return Promise.resolve({segments:[{id:'live',text:leaked}],cached:false,usage:{input:1,output:1,estimatedCost:0}});
      }
      return Promise.resolve({segments:[{id:'live',text:text==='あと。'?'还有。':'接下来的话题。'}],cached:false,usage:{input:1,output:1,estimatedCost:0}});
    };
    const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
    const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,translate,cancel(){}});
    await speech.route(transcript('hist','大阪城ホールで初めてライブをしました。'.repeat(6)),offscreen);await flush();
    await speech.route(transcript('short','あと。'),offscreen);await flush();
    const shortReq=seen.find(item=>item.text==='あと。');
    assert.equal(shortReq?.context,'');
    await speech.route(transcript('leak','続きの話です。'),offscreen);await flush();
    const leakReqs=seen.filter(item=>item.text==='続きの話です。');
    assert.equal(leakReqs.length,2);
    assert.ok(leakReqs[0].context.length>20);
    assert.equal(leakReqs[1].context,'');
    const finalStatus=await speech.route({type:'speech:status'},ui) as {lastTranslation:string};
    assert.equal(finalStatus.lastTranslation,'接下来的话题。');
    assert.equal(captions.some(m=>typeof m.translation==='string'&&m.translation.includes('大阪城大厅')),false);
  });
  test('3-way ordered pipeline prefetches next sentence concurrently, preserves strict on-screen order, and emits only completed translations',async()=>{
    const captions:Record<string,unknown>[]=[],jobs:Promise<unknown>[]=[],seen:string[]=[];
    installChrome(activeSession(),speechLocal(),captions);
    const gate1=deferred(),gate2=deferred();
    const translate=(input:TranslationInput,_tab:number,observer?:TranslationObserver)=>{
      const text=input.blocks[0].segments[0].text;
      seen.push(text);
      const job=(async()=>{
        observer?.start?.(true);
        if(text==='第一句。'){
          observer?.text?.('第一');
          await gate1.promise;
          return {segments:[{id:'live',text:'第一句译文。'}],cached:false,usage:{input:1,output:1,estimatedCost:0}};
        }
        observer?.text?.('第二提前');
        await gate2.promise;
        return {segments:[{id:'live',text:'第二句译文。'}],cached:false,usage:{input:1,output:1,estimatedCost:0}};
      })();
      jobs.push(job);return job;
    };
    const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,translate,cancel(){}});
    try{
      await speech.route(transcript('p1','第一句。'),offscreen);
      await speech.route(transcript('p2','第二句。'),offscreen);
      for(let i=0;i<10;i++)await Promise.resolve();
      // Both sentences must launch concurrently in the 3-way pipeline without streaming partial translations.
      assert.deepEqual(seen,['第一句。','第二句。']);
      assert.equal(captions.some(m=>m.partial===true),false);
      // Finish Sentence 1 -> only Sentence 1 commits; Sentence 2 stays buffered until complete.
      gate1.resolve();
      for(let i=0;i<20;i++)await Promise.resolve();
      const finalsBeforeGate2=captions.filter(m=>typeof m.translation==='string'&&!m.partial&&!m.preview);
      assert.deepEqual(finalsBeforeGate2.map(m=>m.translation),['第一句译文。']);
      assert.equal(captions.some(m=>m.partial===true),false);
      // Complete Sentence 2 cleanly in order.
      gate2.resolve();
      await drain(jobs);
      const allFinals=captions.filter(m=>typeof m.translation==='string'&&!m.partial&&!m.preview).map(m=>m.translation);
      assert.deepEqual(allFinals,['第一句译文。','第二句译文。']);
      assert.equal(captions.some(m=>m.partial===true),false);
    }finally{gate1.resolve();gate2.resolve();}
  });
  test('a full stop arriving after an already translated prefix separates the following sentence',async()=>{
    const captions:any[]=[],seen:string[]=[],jobs:Promise<unknown>[]=[];
    installChrome(activeSession(),speechLocal(),captions);
    const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,
      translate:translating(seen,jobs,async()=>{}),cancel(){}});
    await speech.route(transcript('same','おはようございます'),offscreen);await drain(jobs);
    await speech.route(transcript('same','おはようございます。次の話題です。'),offscreen);await drain(jobs);
    assert.deepEqual(seen,['おはようございます','次の話題です。']);
    assert.deepEqual(captions.filter(m=>m.translation).map(m=>m.startsSentence),[false,true]);
  });
  test('ASR intermediate preview forwards fixed prefix, live draft suffix, and itemId immediately without waiting for translation',async()=>{
    const captions:Record<string,unknown>[]=[];
    installChrome(activeSession(),speechLocal(),captions);
    const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,translate:async()=>({segments:[{id:'live',text:'译'}],cached:false,usage:{input:1,output:1,estimatedCost:0}}),cancel(){}});
    await speech.route({type:'speech:transcript',sessionId:'sess',itemId:'live-asr-1',text:'今日は',preview:'晴れです',final:false,receivedAt:Date.now()},offscreen);
    const previewMsg=captions.find(m=>m.preview===true);
    assert.ok(previewMsg);
    assert.equal(previewMsg.source,'今日は晴れです');
    assert.equal(previewMsg.fixed,'今日は');
    assert.equal(previewMsg.draft,'晴れです');
    assert.equal(previewMsg.itemId,'live-asr-1');
    await speech.route({...transcript('english','Please '),preview:'read alo',final:false},offscreen);
    assert.equal(captions.at(-1)?.source,'Please read alo');
    assert.equal(captions.at(-1)?.fixed,'Please ');
  });
});
function speechLocal(){
  return {speechSettings:{...DEFAULT_SPEECH,apiKey:'secret-speech-key'},settings:{version:1,activeProfileId:'p',target:'zh-Hans',profiles:[{id:'p',model:'deepseek-flash',stream:true}]},captionLayout:{readingMode:'balanced'}};
}
function transcript(itemId:string,text:string){return {type:'speech:transcript',sessionId:'sess',itemId,text,preview:'',final:true,receivedAt:Date.now()};}
function deferred(){let resolve:()=>void=()=>{};const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};}
function translating(seen:string[],jobs:Promise<unknown>[],wait:(index:number)=>Promise<void>){
  let started=0;
  return (input:TranslationInput,_tab:number,observer?:TranslationObserver)=>{
    const text=input.blocks[0].segments[0].text;seen.push(text);
    const index=++started;
    const job=(async()=>{
      await wait(index);observer?.start?.(true);observer?.text?.('译：'+text);
      return {segments:[{id:'live',text:'译：'+text}],cached:false,usage:{input:1,output:1,estimatedCost:0}};
    })();
    jobs.push(job);return job;
  };
}
async function drain(jobs:Promise<unknown>[]){
  let idle=0;
  for(let guard=0;guard<50&&idle<8;guard++){if(jobs.length){idle=0;await Promise.all(jobs.splice(0));}else idle++;await Promise.resolve();}
}
function installClock(start:number){
  const realNow=Date.now,realSetTimeout=globalThis.setTimeout,realClearTimeout=globalThis.clearTimeout;
  let now=start,seq=1;
  const pending=new Map<number,{at:number;fn:()=>void}>();
  Date.now=()=>now;
  globalThis.setTimeout=((fn:TimerHandler,ms?:number)=>{
    const id=seq++;
    pending.set(id,{at:now+Number(ms??0),fn(){if(typeof fn==='function')fn();}});
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout=((id?:ReturnType<typeof setTimeout>)=>{pending.delete(Number(id));}) as typeof clearTimeout;
  return {
    now:()=>now,
    advance(ms:number,fire=true){
      now+=ms;if(!fire)return;
      for(let guard=0;guard<8;guard++){
        const due=[...pending.entries()].filter(([,timer])=>timer.at<=now).sort((a,b)=>a[1].at-b[1].at);
        if(!due.length)return;
        for(const [id,timer] of due){if(!pending.has(id))continue;pending.delete(id);timer.fn();}
      }
    },
    restore(){Date.now=realNow;globalThis.setTimeout=realSetTimeout;globalThis.clearTimeout=realClearTimeout;}
  };
}

test('an older speech snapshot obtains page context once for translations and timeline entries',async()=>{
  const entries:any[]=[],urls:(string|undefined)[]=[],jobs:Promise<unknown>[]=[],url='https://example.test/recovered';
  installChrome(activeSession(),{},[]);
  let queries=0;
  Object.assign(chrome.tabs,{get:async(id:number)=>{queries++;return {id,url,title:'Recovered'};}});
  const request=translating([],jobs,async()=>{});
  const speech=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,cancel(){},
    onTranscript:entry=>entries.push(entry),
    translate:(input,tab,observer,controller,pageUrl)=>{urls.push(pageUrl);return request(input,tab,observer);}});
  for(const text of ['一。','二。'])await speech.route(transcript(text,text),offscreen);
  await drain(jobs);
  assert.equal(queries,1);
  assert.deepEqual(urls,[url,url]);
  assert.deepEqual(entries.map(e=>[e.url,e.title]),[[url,'Recovered'],[url,'Recovered']]);
});

test('default mode suppresses partials including handoff, releases a network slot and retains ordered commits',async()=>{
  const captions:any[]=[],seen:string[]=[],gates=[deferred(),deferred(),deferred(),deferred()],jobs:Promise<unknown>[]=[];
  const session=activeSession(),url='https://www.youtube.com/watch?v=known';
  session.speechState.pageUrl=url;
  installChrome(session,{},captions);
  const c=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,cancel(){},
    translate:(input,tab,observer,controller,pageUrl)=>{
      assert.equal(pageUrl,url);
      assert.equal(observer?.text,undefined);
      return translating(seen,jobs,async()=>gates[seen.length-1].promise)(input,tab,observer);
    }});
  const lines=['一。','二。','三。','四。'];
  try{
    for(const text of lines)await c.route(transcript(text,text),offscreen);
    assert.deepEqual(seen,lines.slice(0,3));
    gates[1].resolve();await drain([]);
    assert.deepEqual(seen,lines);assert.ok(!captions.some(m=>m.translation));
    gates[3].resolve();gates[2].resolve();gates[0].resolve();await drain(jobs);
    assert.deepEqual(captions.filter(m=>m.translation).map(m=>m.source),lines);
    assert.ok(!captions.some(m=>m.partial||m.preview));
  }finally{for(const gate of gates)gate.resolve();}
});

test('earlier preview finalized after a later commit backfills timeline and history without rewinding the reader',async()=>{
  const captions:any[]=[],entries:any[]=[],seen:string[]=[],jobs:Promise<unknown>[]=[];
  installChrome(activeSession(),{},captions);
  const c=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,cancel(){},
    onTranscript:e=>entries.push(e),translate:translating(seen,jobs,async()=>{})});
  await c.route({...transcript('a',''),preview:'先',final:false,beginMs:100},offscreen);
  await c.route({...transcript('b','後です。'),beginMs:900,endMs:1500},offscreen);await drain(jobs);
  await c.route({...transcript('a','先です。'),endMs:880},offscreen);await drain(jobs);
  await c.route(transcript('a','先です。'),offscreen);await drain(jobs);
  assert.deepEqual(entries.map(e=>[e.source,e.startMs]),[['後です。',900],['先です。',100]]);
  const reader=new LiveReader();
  for(const m of captions.filter(m=>m.translation))reader.receive({...m,id:m.pieceId,text:m.translation,final:true,arrivedAt:0},0,'sentence');
  assert.equal(reader.current?.source,'後です。');assert.equal(reader.previous?.source,'先です。');
  assert.equal((await c.route({type:'speech:diagnostics'},ui) as any).outcomes.stale,0);
});
test('an in-flight deletion retracts only the removed sibling',async()=>{
  const captions:any[]=[],seen:string[]=[],jobs:Promise<unknown>[]=[],gate=deferred();
  installChrome(activeSession(),{},captions);const clock=installClock(1700000000000);
  try{
    const c=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,cancel(){},
      translate:translating(seen,jobs,async i=>{if(i===1)await gate.promise;})});
    await c.route({...transcript('a','九時です。始めます。'),final:false},offscreen);
    await c.route(transcript('a','始めます。'),offscreen);clock.advance(120);gate.resolve();await drain(jobs);
    assert.deepEqual(seen,['九時です。始めます。','始めます。']);
    assert.deepEqual(captions.filter(m=>m.translation).map(m=>m.source),['始めます。']);
  }finally{gate.resolve();clock.restore();}
});
test('429 pauses pending revisions as well as ordinary work and settled replacements retain their position',async()=>{
  const captions:any[]=[],seen:string[]=[],gate=deferred();
  installChrome(activeSession(),{},captions);const clock=installClock(1700000000000);
  try{
    const c=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,cancel(){},
      translate:async input=>{
        const text=input.blocks[0].segments[0].text;seen.push(text);
        if(seen.length===1){await gate.promise;throw new RateLimitError();}
        return {segments:[{id:'live',text:'译'+text}],cached:false,usage:{input:0,output:0,estimatedCost:0}};
      }});
    await c.route(transcript('a','限流。'),offscreen);
    await c.route({...transcript('b','金曜日です。'),final:false},offscreen);await drain([]);
    await c.route(transcript('b','土曜日です。'),offscreen);
    gate.resolve();await drain([]);clock.advance(1999);await drain([]);
    assert.deepEqual(seen,['限流。','金曜日です。']);
    clock.advance(1);await drain([]);
    assert.deepEqual(seen,['限流。','金曜日です。','土曜日です。']);
    assert.deepEqual(captions.filter(m=>m.translation).map(m=>m.source),['土曜日です。']);
  }finally{gate.resolve();clock.restore();}
});
test('129 fragments survive version pruning and every retained group member receives its first paint',async()=>{
  const captions:any[]=[],seen:string[]=[],jobs:Promise<unknown>[]=[];
  installChrome(activeSession(),{},captions);
  const c=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,cancel(){},
    translate:translating(seen,jobs,async()=>{})});
  const text='短。'.repeat(129);
  await c.route(transcript('many',text),offscreen);await drain(jobs);
  const finals=captions.filter(m=>m.translation);
  assert.equal(finals.map(m=>m.source).join(''),text);
  for(const m of finals)await c.route({type:'speech:paint',history:true,sessionId:'sess',traceId:m.traceId,at:Date.now()},{id:'ext',tab:{id:7}});
  const report=await c.route({type:'speech:diagnostics'},ui) as any;
  assert.equal(report.metrics.firstPaintMs.samples,100);
  assert.ok(report.rows.every((r:any)=>r.firstRow==='history'&&r.outcome==='completed'));
  assert.ok(c.footprint().latest<=128);
});

test('insertions into a pending group preserve the sibling order and reject the superseded reply',async()=>{
  const captions:any[]=[],seen:string[]=[],jobs:Promise<unknown>[]=[],gate=deferred();
  installChrome(activeSession(),{},captions);
  const clock=installClock(1700000000000);
  try{
    const c=createSpeechController({ready:Promise.resolve(),config:async()=>activeSession().speechConfig as never,cancel(){},
      translate:translating(seen,jobs,async i=>{if(i===1)await gate.promise;})});
    await c.route({...transcript('a','甲。丙。'),final:false},offscreen);
    await c.route(transcript('a','甲。乙。丙。丁。'),offscreen);
    clock.advance(120);gate.resolve();await drain(jobs);
    assert.equal(captions.filter(m=>m.translation).map(m=>m.source).join(''),'甲。乙。丙。丁。');
  }finally{gate.resolve();clock.restore();}
});
