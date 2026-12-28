import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {clipSpeechContextForModel, SPEECH_LANGUAGES, STREAMING_MODEL} from '../src/core/speech.ts';
import {diagnosticSettings} from '../src/core/speech-diagnostics.ts';
import {coalesceShortPieces} from '../src/core/utterances.ts';
import {createSession,createTranscriptRecorder,enforceTranscriptBudget,recordTranscriptEntry,exportSRT,exportVTT} from '../src/core/transcript.ts';
import {parseLivePlainText,streamLiveText} from '../src/core/stream-text.ts';
import {extractPageMetadata} from '../src/core/page-metadata.ts';
import {decodeHtmlEntities,enrichYouTubeTracks,parseYouTubeTimedText,readTimedText,selectYouTubeTrack,timelineWindow,withVttFormat} from '../src/core/youtube-subtitles.ts';
import {CAPTION_SELECTORS,PLAYER_CONTROL_BARS,playerVideoKey,readSiteCaptionLines,seekVideo} from '../src/core/player.ts';
import {nativeCueIndices,NativeCaptionText,subtitleText,YouTubeCaptionTracker} from '../src/core/subtitles.ts';
import {generateNotes} from '../src/core/provider.ts';
import {DEFAULT_SETTINGS} from '../src/core/types.ts';

test('serialized metadata extractor works with just a document and collects metadata once',()=>{
  const document={
    title:'  Fixture  ',
    querySelector:(s:string)=>s.includes('author')?{content:'author'}:s.includes('keywords')?{content:'news,video'}:null,
    querySelectorAll:()=>[{textContent:'#news'}]
  };
  const result=runInNewContext('('+extractPageMetadata.toString()+')()',{document});
  assert.equal(result.title,'Fixture');assert.equal(result.channel,'author');
  assert.deepEqual([...result.tags],['news','video']);
});

test('caption entities decode exactly once and ignore invalid Unicode scalar values',()=>{
  assert.equal(decodeHtmlEntities('&#x110000;&#99999999;&#xD800;&#xDFFF;'),'');
  assert.equal(decodeHtmlEntities('&#38;lt;&amp;lt;&#x26;gt;'),'&lt;&lt;&gt;');
  assert.equal(decodeHtmlEntities('&#x1f601;&#0;&apos;&quot;&lt;&gt;&nbsp;'),'😁\0\'"<> ');
});

test('timedtext enrichment prefers the current track then the newest same-video token and preserves the base URL',()=>{
  const base='https://www.youtube.com/api/timedtext?v=video';
  const track={baseUrl:base+'&lang=en&kind=asr&sig=original',languageCode:'en',kind:'asr'};
  const observed=[
    base+'&lang=en&kind=asr&pot=old',
    base+'&lang=en&kind=asr&pot=exact%2Bvalue&potc=2&sig=ignored',
    base+'&lang=en&pot=human',
    base+'&lang=ja&pot=latest'
  ];
  const [enriched]=enrichYouTubeTracks([track],observed,'video');
  const params=new URL(enriched.baseUrl).searchParams;
  assert.equal(params.get('pot'),'exact+value');
  assert.equal(params.get('potc'),'2');
  assert.equal(params.get('sig'),'original');
  assert.equal(track.baseUrl,base+'&lang=en&kind=asr&sig=original');
  assert.equal(enrichYouTubeTracks([enriched],observed,'video')[0],enriched);
  const other={languageCode:'de',baseUrl:base+'&lang=de'};
  assert.equal(enrichYouTubeTracks([other],observed)[0].baseUrl,other.baseUrl+'&pot=latest');
  assert.equal(withVttFormat(base+'&fmt=json3'),base+'&fmt=vtt');
});

test('timedtext never copies tokens from another video, path, origin or scheme, or into untrusted tracks',()=>{
  const track={languageCode:'en',baseUrl:'https://www.youtube.com/api/timedtext?v=video&lang=en'};
  const ok=track.baseUrl+'&pot=fixture';
  const invalid=[ok.replace('v=video','v=other'),ok.replace('v=video','x=video'),ok.replace('https','http'),
    ok.replace('youtube.com','youtube.com.example.org'),ok.replace('com/','com:8080/'),ok.replace('/api/','/other/'),'invalid'];
  assert.equal(enrichYouTubeTracks([track],invalid,'video')[0],track);
  assert.equal(enrichYouTubeTracks([track],[ok],'other')[0],track);
  for(const url of invalid.slice(2)){
    const destination={...track,baseUrl:url.split('&pot=')[0]};
    assert.equal(enrichYouTubeTracks([destination],[ok],'video')[0],destination);
  }
  assert.equal(enrichYouTubeTracks([track],[invalid[0]])[0],track);
});

test('WebVTT handles cue IDs, both timestamps, cue settings, inline markup and malformed cues',()=>{
  const vtt=[
    '\ufeffWEBVTT - English','Kind: captions','Language: en','',
    'NOTE ignore','00:00.000 --> 00:01.000','Not a cue','',
    'cue-1','00:01.250 --> 00:03.500 align:start position:0%',
    '<c.green>Hello</c><00:00:01.450> &amp;','<c>world&#33;</c>','',
    '00:05.000 --> 00:04.000','backwards','',
    '00:72.000 --> 00:74.000','bad seconds','',
    '01:02:03.004 --> 01:02:05.000 line:90%','&lt;code&gt; &#38;lt;'
  ].join('\r\n');
  const cues=parseYouTubeTimedText(vtt);
  assert.deepEqual(cues.map(c=>[c.start,c.end,c.text]),[[1.25,3.5,'Hello & world!'],[3723.004,3725,'<code> &lt;']]);
  assert.equal(cues[1].context,cues[0].text);
  assert.deepEqual(parseYouTubeTimedText('WEBVTT\n\nbroken'),[]);
  assert.equal(parseYouTubeTimedText('<timedtext><p t="1500" d="1000"><s>srv3</s></p></timedtext>')[0].text,'srv3');
});

test('Squirtle and Twitch adapters read visible leaves once, including bare div captions',()=>{
  assert.match(PLAYER_CONTROL_BARS.bilibili,/\.squirtle-controller-wrap-right/);
  assert.match(CAPTION_SELECTORS.bilibili,/\.squirtle-subtitle-item-text/);
  const element=(innerText:string,parentElement:unknown=null,hidden=false)=>({
    innerText,parentElement,getClientRects:()=>hidden?[]:[{}]
  });
  const container=element('First Second'),line=element('First',container);
  const nodes=[container,line,element('First',line),element('Second',container),element('hidden',container,true)];
  const root={querySelectorAll:(selector:string)=>selector===CAPTION_SELECTORS.twitch?nodes:[element('Squirtle')]};
  const previous=Object.getOwnPropertyDescriptor(globalThis,'getComputedStyle');
  Object.defineProperty(globalThis,'getComputedStyle',{configurable:true,value:()=>({visibility:'visible'})});
  try{
    assert.deepEqual(readSiteCaptionLines('twitch',root as unknown as ParentNode),['First','Second']);
    assert.deepEqual(readSiteCaptionLines('bilibili',root as unknown as ParentNode),['Squirtle']);
  }finally{
    if(previous)Object.defineProperty(globalThis,'getComputedStyle',previous);
    else Reflect.deleteProperty(globalThis,'getComputedStyle');
  }
});

test('bounded timedtext reads accept split UTF-8, stop at the character cap, and release the stream',async()=>{
  const bytes=new TextEncoder().encode('字'.repeat(2_000_000));
  const body=new ReadableStream({start(c){c.enqueue(bytes.slice(0,1));c.enqueue(bytes.slice(1));c.close();}});
  assert.equal((await readTimedText(body,new AbortController().signal)).length,2_000_000);
  let cancelled=false;
  const large=new ReadableStream({start(c){c.enqueue(bytes);c.enqueue(new Uint8Array([65]));},cancel(){cancelled=true;}});
  await assert.rejects(readTimedText(large,new AbortController().signal),/过大/);
  assert.equal(cancelled,true);assert.equal(large.locked,false);
  await assert.rejects(readTimedText(new ReadableStream(),AbortSignal.abort()),{name:'AbortError'});
});

test('aborting a pending timedtext read releases the reader without a subsequent chunk',async()=>{
  const controller=new AbortController();
  let cancelled=false;
  const stream=new ReadableStream<Uint8Array>({cancel(){cancelled=true;}});
  const read=readTimedText(stream,controller.signal);
  controller.abort();
  await assert.rejects(read,{name:'AbortError'});
  assert.equal(cancelled,true);
  assert.equal(stream.locked,false);
});

test('seek requires an attached video, a finite position, and a successful media operation',()=>{
  const video={isConnected:true,currentTime:3} as HTMLVideoElement;
  assert.equal(seekVideo(undefined,2),false);
  assert.equal(seekVideo(video,NaN),false);
  assert.equal(seekVideo(video,Infinity),false);
  assert.equal(video.currentTime,3);
  assert.equal(seekVideo(video,9.25),true);
  assert.equal(video.currentTime,9.25);
  assert.equal(seekVideo({...video,isConnected:false} as HTMLVideoElement,5),false);
  Object.defineProperty(video,'currentTime',{set(){throw new Error('unavailable');}});
  assert.equal(seekVideo(video,5),false);
});

test('YouTube video identity survives chapter links and rejects a previous SPA track',()=>{
  const base='https://www.youtube.com/';
  for(const path of ['watch?v=new&t=30#chapter','shorts/new?x=1','live/new','embed/new']){
    assert.equal(playerVideoKey('youtube',base+path),'new');
  }
  const stale={baseUrl:base+'api/timedtext?v=old',languageCode:'ja',vssId:'.ja'};
  const fresh={baseUrl:base+'api/timedtext?v=new',languageCode:'en'};
  assert.equal(selectYouTubeTrack([stale],undefined,'zh-Hans','new'),undefined);
  assert.equal(selectYouTubeTrack([stale,fresh],{vssId:'.ja'},'zh-Hans','new'),fresh);
  assert.notEqual(playerVideoKey('bilibili','https://www.bilibili.com/video/x?p=2'),playerVideoKey('bilibili','https://www.bilibili.com/video/x'));
});

test('simultaneous timedtext lines remain visible after their first frame and end at the next group',()=>{
  const cues=parseYouTubeTimedText(JSON.stringify({events:[
    {tStartMs:1000,dDurationMs:5000,segs:[{utf8:'one'}]},
    {tStartMs:1000,dDurationMs:2000,segs:[{utf8:'two'}]},
    {tStartMs:2500,dDurationMs:1000,segs:[{utf8:'three'}]}
  ]}));
  assert.deepEqual(cues.map(c=>c.end),[2.5,2.5,3.5]);
  assert.deepEqual(timelineWindow(cues,0,0.5),[]);
  for(const time of [1,1.01,2.49])assert.deepEqual(timelineWindow(cues,time,2.49).map(c=>c.text),['one','two']);
  assert.deepEqual(timelineWindow(cues,2.5,10).map(c=>c.text),['three']);
  assert.deepEqual(timelineWindow(cues,3.5,10),[]);
});

test('native cue markup parses once across ticks and refreshes on in-place edits',()=>{
  const cache=new NativeCaptionText();
  let reads=0;
  const cue={text:'<b>One</b>',getCueAsHTML(){reads++;return {textContent:reads===1?'One':'Two'};}} as unknown as VTTCue;
  for(let tick=0;tick<100;tick++)assert.equal(cache.read(cue),'One');
  assert.equal(reads,1);
  cue.text='Two';
  assert.equal(cache.read(cue),'Two');
  cache.clear();cache.read(cue);
  assert.equal(reads,3);
  assert.equal(subtitleText('a'.repeat(1999)+'😀'),'a'.repeat(1999));
});

test('native captions keep track order when active cues with equal starts move behind the lookahead',()=>{
  const cues=[{startTime:1,endTime:6},{startTime:1,endTime:5},{startTime:4,endTime:7}];
  for(const time of [1,1.2,3.9,4.1]){
    const active=cues.filter(c=>c.startTime<=time&&c.endTime>time);
    assert.deepEqual(nativeCueIndices(cues,active,time,10),[0,1,2]);
  }
  assert.deepEqual(nativeCueIndices(cues,[cues[0],cues[2]],5.1,10),[0,2]);
});

test('a short word inside another word is not a translated rolling prefix',()=>{
  const tracker=new YouTubeCaptionTracker();
  tracker.update(['No'],0);
  tracker.applyTranslations([{source:'No',translation:'不'}],300);
  tracker.update(['Now'],400);
  assert.equal(tracker.display().translation,'');
  assert.deepEqual(tracker.readyToTranslate(699),[]);
  assert.equal(tracker.readyToTranslate(700)[0].text,'Now');
  tracker.update(['No'],800);
  tracker.update(['No way'],900);
  assert.equal(tracker.display().translation,'不');
  assert.deepEqual(tracker.readyToTranslate(1200),[]);
  for(const [word,next] of [['This','Thistle'],['Stop','Stopping']]){
    tracker.update([word],1300);
    tracker.applyTranslations([{source:word,translation:'旧'}],1500);
    tracker.update([next],1700);
    assert.equal(tracker.display().translation,'');
    assert.equal(tracker.readyToTranslate(2000)[0].text,next);
  }
});

test('a later cached line records once, without duplicating a redraw or a rewind',()=>{
  const tracker=new YouTubeCaptionTracker(),rows:unknown[][]=[];
  const show=(lines:string[],time:number)=>tracker.update(lines,time,time,(...row)=>rows.push(row));
  show(['Hi.'],0);
  tracker.applyTranslations([{source:'Hi.',translation:'你好。'}],200);
  show(['Hi.'],5100);
  show([],5200);show(['Hi.'],5300);
  assert.deepEqual(rows,[]);
  show([],5400);show(['Hi.'],10100);show(['Hi.'],10300);
  assert.deepEqual(tracker.readyToTranslate(10300),[]);
  assert.deepEqual(rows,[['Hi.','你好。',10100]]);
  tracker.seek();
  show(['Hi.'],100);show([],500);show(['Hi.'],10100);
  assert.equal(rows.length,1);
});

test('visible captions use first appearance time, drop unrelated replies, and isolate seek context',()=>{
  const tracker=new YouTubeCaptionTracker();
  tracker.update(['We are running'],100,700);
  tracker.update(['We are running'],400,1000);
  assert.equal(tracker.mediaStart('We are running'),700);
  assert.equal(tracker.dispatch('request',400).length,1);
  tracker.update(['We are running late'],500,1100);
  assert.equal(tracker.display().translation,'');
  tracker.update(['We are here.'],600,1200);
  assert.equal(tracker.finish('request',['正在跑'],650)[0].startMs,700);
  assert.equal(tracker.display().translation,'');
  tracker.applyTranslations([{source:'We are here.',translation:'我们到了。'}],680);
  const stable=tracker.display();
  tracker.update(['We are here.'],700,1300);
  assert.equal(tracker.display(),stable);
  tracker.update(['A new sentence.'],800,1400);
  assert.equal(tracker.dispatch('second',999).length,1);
  tracker.seek();
  assert.deepEqual(tracker.finish('second',['新内容'],1000),[]);
  tracker.update(['Unrelated.'],900,10100);
  assert.deepEqual(tracker.readyToTranslate(1100),[{text:'Unrelated.',context:''}]);
  tracker.update(['We are here.'],1200,10400);
  assert.equal(tracker.display().translation,'我们到了。');
  assert.equal(tracker.mediaStart('We are here.'),10400);
  tracker.update(['We are here. And'],1400,10600);
  assert.equal(tracker.display().translation,'我们到了。');
});

test('a disappearing caption cannot display a delayed result and batches stay within the subtitle limit',()=>{
  const tracker=new YouTubeCaptionTracker();
  tracker.update(['Visible.'],0);
  assert.equal(tracker.dispatch('id',150).length,1);
  tracker.update([],200);
  assert.equal(tracker.finish('id',['将要消失'],210).length,1);
  assert.equal(tracker.display().translation,'');
  const lines=Array.from({length:9},(_,i)=>String(i).repeat(1999)+'.');
  tracker.update([lines[0],lines[1],...lines],250);
  const batch=tracker.readyToTranslate(450);
  assert.deepEqual(batch.map(b=>b.text),lines.slice(0,6));
  tracker.applyTranslations(batch.map(({text})=>({source:text,translation:'译文'})),500);
  assert.deepEqual(tracker.readyToTranslate(550).map(b=>b.text),lines.slice(6));
});

test('rolling cues, seeks, equal starts and late revisions keep sequence and both exports ordered',()=>{
  const s=createSession({sourceType:'track'});
  for(const [id,startMs] of [['c',5000],['a',1000],['d',5050],['b',2000],['e',5050],['b',2000]] as const){
    recordTranscriptEntry(s,{id,startMs,endMs:12000,source:id,translation:id.toUpperCase()});
  }
  assert.deepEqual(s.entries.map(e=>e.id),['a','b','c','d','e']);
  s.entries.forEach((e,i)=>{
    assert.equal(e.seq,i+1);assert.ok(e.startMs<e.endMs);
    if(i)assert.ok(s.entries[i-1].endMs<=e.startMs);
  });
  for(const out of [exportSRT(s),exportVTT(s)]){
    const starts=out.split('\n').filter(l=>l.includes(' --> ')).map(l=>l.split(' ')[0]);
    assert.equal(starts.length,5);
    assert.ok(starts.every((v,i)=>!i||v>starts[i-1]));
  }
});

test('small archives skip JSON work, exact budget handles escapes, control characters and lone surrogates',t=>{
  const list=[createSession({sourceType:'speech'}),createSession({sourceType:'youtube'})];
  for(const s of list)recordTranscriptEntry(s,{startMs:0,source:'\u0001'.repeat(1900),translation:'"\\\ud800😄'.repeat(500)});
  const size=Buffer.byteLength(JSON.stringify(list));
  const spy=t.mock.method(TextEncoder.prototype,'encode');
  assert.equal(enforceTranscriptBudget(list),list);
  assert.equal(spy.mock.callCount(),0);
  assert.equal(enforceTranscriptBudget(list,size).length,2);
  assert.equal(enforceTranscriptBudget(list,size-1).length,1);
  assert.ok(spy.mock.callCount()>0);
});

test('speech context does not split surrogate pairs, all supported languages survive diagnostics',()=>{
  assert.equal(clipSpeechContextForModel('あ'.repeat(399)+'🌞',STREAMING_MODEL),'あ'.repeat(399));
  assert.equal(clipSpeechContextForModel('あ'.repeat(2100),'realtime').length,2000);
  assert.equal(SPEECH_LANGUAGES.length,9);
  for(const code of SPEECH_LANGUAGES)assert.equal(diagnosticSettings({language:code}).language,code);
  assert.equal(diagnosticSettings({language:'unknown'}).language,undefined);
  const [merged]=coalesceShortPieces([1,2].map(i=>({id:String(i),text:'句',final:true,order:i,at:i,startMs:i*100,endMs:i*100+70})));
  assert.equal(merged.startMs,100);assert.equal(merged.endMs,270);assert.equal(merged.parts?.[1].startMs,200);
});

test('streamed and final plain output remove uppercase and mixed-case reasoning tags',()=>{
  const text='<THINK>private</ThInK><think>text</THINK>译文';
  assert.equal(streamLiveText(text,'live',500,true),'译文');
  assert.equal(parseLivePlainText(text),'译文');
  assert.equal(streamLiveText('<THINK>hidden','live',500,true),undefined);
});

test('notes retry 429 and 5xx once, propagate abort during backoff and never retry authentication errors',async t=>{
  const profile={...DEFAULT_SETTINGS.profiles[0],stream:false};
  const notes=(signal=new AbortController().signal)=>generateNotes(profile,{system:'system',user:'text'},signal);
  const delays:number[]=[];
  const original=setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn:()=>void,ms:number)=>{
    if(ms===1500||ms===2000){delays.push(ms);return original(fn,1);}
    return original(fn,ms);
  });
  const responses=[429,200,503,503,401,429];
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{
    calls++;
    const status=responses.shift();
    return status===200?Response.json({choices:[{message:{content:'Notes'}}],usage:{completion_tokens:12}}):new Response('',{status});
  });
  assert.equal((await notes()).usage.output,12);
  await assert.rejects(notes(),/503/);assert.equal(calls,4);
  await assert.rejects(notes(),/API Key/);assert.equal(calls,5);
  const controller=new AbortController();
  const last=notes(controller.signal);
  for(let i=0;i<30&&!delays[2];i++)await Promise.resolve();
  controller.abort();await assert.rejects(last,{name:'AbortError'});
  assert.deepEqual(delays,[2000,1500,2000]);assert.equal(calls,6);
});

test('worker recorder maintains the byte bound without rescanning earlier cues and matches exact eviction',()=>{
  const append=createTranscriptRecorder(),active=createSession({id:'a',sourceType:'speech'});
  let list=append([],active,{id:'first',startMs:0,source:'one',translation:'一'});
  const first=active.entries[0],source=first.source;
  let reads=0;
  Object.defineProperty(first,'source',{configurable:true,enumerable:true,get(){reads++;return source;}});
  for(let i=1;i<=1000;i++)list=append(list,active,{id:'id-'+i,startMs:i*100,source:'same',translation:'同'});
  assert.equal(reads,0);assert.equal(active.entries.length,1001);
  Object.defineProperty(first,'source',{value:source,writable:true,enumerable:true});
  const older=createSession({id:'other',sourceType:'track'});
  list=append(list,older,{startMs:1,source:'x',translation:'y'});
  const update={id:'id-20',startMs:2000,source:'\\'.repeat(1900),translation:'\u0001'.repeat(3900)};
  const compare=structuredClone([active,older]);
  recordTranscriptEntry(compare[0],update);
  const limit=Buffer.byteLength(JSON.stringify(compare))-1;
  list=append(list,active,update,limit);
  assert.equal(list.length,1);
  assert.equal(active.entries[20].endMs<=active.entries[21].startMs,true);
  list=append(list,active,{id:'seek',startMs:51,source:'a',translation:'b'},5000);
  assert.ok(Buffer.byteLength(JSON.stringify(list))<=5000);
  list=append(list,active,{id:'new',startMs:101000,source:'c',translation:'d'},5000);
  assert.ok(Buffer.byteLength(JSON.stringify(list))<=5000);
});

test('long timelines reuse measured bytes and evict at the same boundary as full JSON after revisions and seeks',()=>{
  const record=createTranscriptRecorder(),session=createSession({id:'current',sourceType:'track',now:1});
  const older=createSession({id:'older',sourceType:'track',now:0});
  let list=[session,older];
  for(let i=0;i<250;i++){
    list=record(list,session,{id:'c'+i,startMs:i*100,source:'a'.repeat(32),translation:'译',now:i},60000);
  }
  assert.equal(list.length,2);
  let reads=0;
  const first=session.entries[0],source=first.source;
  Object.defineProperty(first,'source',{enumerable:true,configurable:true,get(){reads++;return source;}});
  for(let i=250;i<270;i++)list=record(list,session,{id:'c'+i,startMs:i*100,source:'a',translation:'b',now:i},60000);
  assert.equal(reads,0,'normal appends should not rescan the first cue after measuring');
  Object.defineProperty(first,'source',{enumerable:true,writable:true,value:source});
  for(const [i,change] of [
    {id:'c15',startMs:1500,source:'\u0001'.repeat(15),translation:'测试🌻'},
    {id:'seek',startMs:900,source:'reordered',translation:'"\ud800'},
    {id:'last',startMs:27000,source:'test',translation:'\nend'},
    {id:'last',startMs:27000,source:'test',translation:'updated'}
  ].entries()){
    const expected=structuredClone(list),item={...change,now:1000+i};
    recordTranscriptEntry(expected[0],item);
    const budget=Buffer.byteLength(JSON.stringify(expected))-(i===3?1:0);
    list=record(list,session,item,budget);
    assert.deepEqual(list,enforceTranscriptBudget(expected,budget));
  }
  assert.equal(list.length,1);
});

test('two DOM slots retain scrolled-out lines with distinct occurrence IDs and reset failures on seek',()=>{
  const t=new YouTubeCaptionTracker();
  for(const [i,line] of ['First.','Second.','Third.','Fourth.'].entries()){
    t.update([line],i*400,i*400);
    const batch=t.dispatch('r'+i,i*400+160);
    assert.equal(batch.length,i<2?1:0);
  }
  assert.equal(t.running,2);
  assert.equal(t.finish('r1',['第二'],1500)[0].startMs,400);
  const catchup=t.dispatch('rest',1600);
  assert.deepEqual(catchup.map(c=>c.text).sort(),['Fourth.','Third.']);
  assert.notEqual(catchup[0].id,catchup[1].id);
  t.finish('rest',catchup.map(p=>'译'+p.text),1700);
  t.finish('r0',['第一'],1750);
  assert.equal(t.display().translation,'译Fourth.');
  t.update(['Retry.'],1800);t.dispatch('failed',2000);t.finish('failed',[],2100);
  assert.deepEqual(t.dispatch('again',2500),[]);
  t.seek();t.update(['Retry.'],2600);
  assert.equal(t.dispatch('new',2900).length,1);
  t.seek();assert.deepEqual(t.finish('new',['旧内容'],3000),[]);
  assert.equal(t.running,0);
});
test('rolling DOM revisions share identity and reject reverse completions, equal translations keep distinct sources',()=>{
  const t=new YouTubeCaptionTracker();
  t.update(['We are'],0,100);
  const first=t.dispatch('a',400)[0];
  t.update(['We are here.'],500,600);
  const second=t.dispatch('b',700)[0];
  assert.equal(first.id,second.id);assert.equal(second.startMs,100);
  t.finish('b',['我们到了。'],800);
  assert.deepEqual(t.finish('a',['我们'],900),[]);
  assert.equal(t.display().translation,'我们到了。');
  const session=createSession({sourceType:'youtube'});
  for(const [i,source] of ['はい。','ええ。'].entries())recordTranscriptEntry(session,{startMs:i*700,source,translation:'是的。'});
  assert.deepEqual(session.entries.map(e=>e.source),['はい。','ええ。']);
});
