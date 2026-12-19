import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {clipSpeechContextForModel, SPEECH_LANGUAGES, STREAMING_MODEL} from '../src/core/speech.ts';
import {diagnosticSettings} from '../src/core/speech-diagnostics.ts';
import {coalesceShortPieces} from '../src/core/utterances.ts';
import {createSession,createTranscriptRecorder,enforceTranscriptBudget,recordTranscriptEntry,exportSRT,exportVTT} from '../src/core/transcript.ts';
import {parseLivePlainText,streamLiveText} from '../src/core/stream-text.ts';
import {extractPageMetadata} from '../src/core/page-metadata.ts';
import {decodeHtmlEntities,readTimedText} from '../src/core/youtube-subtitles.ts';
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
