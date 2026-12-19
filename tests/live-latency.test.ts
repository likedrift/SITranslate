import {test} from 'node:test';import assert from 'node:assert/strict';
import {streamLiveText,parseLivePlainText,streamSegment} from '../src/core/stream-text.ts';
import {SmoothTextPacer} from '../src/core/live-pacer.ts';
import {LiveReader,readingMs,sentenceHoldMs,type LiveCaption} from '../src/core/live-reader.ts';
import {AudioClock} from '../src/core/audio-clock.ts';
import {SpeechDiagnostics,diagnosticSettings} from '../src/core/speech-diagnostics.ts';
const prefix='{"segments":[{"id":"live","text":"';
test('Incremental translation decoding exposes real text before final JSON and handles escapes across chunks',()=>{
  assert.equal(streamSegment(prefix+'你','live'),'你');assert.equal(streamSegment(prefix+'你好\\n世','live'),'你好\n世');assert.equal(streamSegment(prefix+'你\\u4f','live'),'你');assert.equal(streamSegment(prefix+'你\\u4f60\\uD83D','live'),'你你');assert.equal(streamSegment(prefix+'\\uD83D\\uDE00','live'),'😀');
  assert.equal(streamSegment(prefix+'a\\\\','live'),'a\\');assert.equal(streamSegment(prefix+'a\\','live'),'a');assert.equal(streamSegment(prefix+'a\\"b','live'),'a"b');assert.equal(streamSegment('{"segments":[{"text":"译文","id":"live"}]}','live'),'译文');
});
test('Progress never treats reasoning, wrong segment IDs, scaffolding or oversized text as a translation',()=>{
  for(const raw of ['reasoning '+prefix+'bad',prefix.replace('live','other')+'bad','{"segments":[{"id":"live",',prefix+'x'.repeat(501),prefix+'a\\q'])assert.equal(streamSegment(raw,'live',500),undefined);
});
const cue=(id:string,text=id,final=true,at=0):LiveCaption=>({id,version:id,source:'source',text,final,arrivedAt:at,traceId:id});
test('Reading buffer gives the current caption time, then retains its completed predecessor',()=>{
  const r=new LiveReader();r.receive(cue('one','第一句字幕。'),0);r.receive(cue('two','第二句字幕。'),100);assert.equal(r.current?.id,'one');r.tick(readingMs('第一句字幕。')-1);assert.equal(r.current?.id,'one');r.tick(readingMs('第一句字幕。'));assert.equal(r.current?.id,'two');assert.equal(r.previous?.id,'one');
});
test('Balanced mode protects reading time even when the next caption streams, while live mode advances immediately',()=>{
  const r=new LiveReader();r.receive(cue('old','第一句完整译文需要看完。'),0);
  r.receive(cue('next','开',false,100),100);
  // 200 ms after streamed arrival must NOT cut off the current readable caption in balanced mode.
  r.tick(300);assert.equal(r.current?.id,'old');
  r.receive(cue('next','开始流式翻译。',true,400),400);
  r.tick(readingMs('第一句完整译文需要看完。')-1);assert.equal(r.current?.id,'old');
  r.tick(readingMs('第一句完整译文需要看完。'));assert.equal(r.current?.text,'开始流式翻译。');assert.equal(r.previous?.id,'old');
  r.paused=true;r.receive(cue('third','新',false,2600),2600);r.tick(9000);assert.equal(r.current?.id,'next');
  // Backlog >= 2 accelerates moderately (1400 ms) so live speech does not fall far behind.
  const busy=new LiveReader();busy.receive(cue('old','长'.repeat(80)),0);
  busy.receive(cue('q1','第一条排队。',true,100),100);busy.receive(cue('q2','第二条排队。',true,200),200);
  busy.tick(1499);assert.equal(busy.current?.id,'old');
  busy.tick(1500);assert.equal(busy.current?.id,'q1');
  // Live mode switches immediately on streamed first token.
  const live=new LiveReader();live.receive(cue('old','长'.repeat(80)),0,'live');
  live.receive(cue('next','开',false,100),100,'live');assert.equal(live.current?.text,'开');assert.equal(live.previous?.id,'old');
});
test('Stream updates extend one caption, final text gets a reading grace, and explicit live mode has no buffer delay',()=>{
  const r=new LiveReader();r.receive(cue('one','半',false,0),0);r.receive(cue('one','半句话',false,100),100);assert.equal(r.items.length,1);assert.equal(r.current?.arrivedAt,0);r.receive(cue('one','完整的一句话',true,700),700);r.receive(cue('two'),800);r.tick(1899);assert.equal(r.current?.id,'one');r.tick(1900);assert.equal(r.current?.id,'two');r.receive(cue('three'),2000,'live');assert.equal(r.current?.id,'three');
});
test('Pause and review never stop incoming translations or allow unbounded history / pending captions',()=>{
  const r=new LiveReader();r.receive(cue('0'),0);r.paused=true;for(let i=1;i<30;i++)r.receive(cue(String(i)),i);assert.equal(r.current?.id,'0');assert.ok(r.items.length<=8);assert.equal(r.pending,3);assert.ok(r.dropped.length>0);r.latest(10000);assert.equal(r.current?.id,'29');r.back(10001);assert.equal(r.current?.id,'28');assert.ok(r.paused);r.forward(10002);assert.equal(r.current?.id,'29');
});
test('Rejected provisional text is withdrawn while the previous completed translation remains available',()=>{
  const r=new LiveReader();r.receive(cue('good'),0);r.receive(cue('bad','partial',false),2000,'live');r.withdraw('bad','bad',2100);assert.ok(!r.items.some(c=>c.id==='bad'));assert.equal(r.current?.id,'good');
  r.receive({...cue('good','failed revision',false),version:'revision'},2200);r.withdraw('good','revision',2300);assert.equal(r.current?.text,'good');assert.equal(r.current?.final,true);
});
test('Reading grace is bounded and stale pending captions cannot turn into a long live backlog',()=>{
  const r=new LiveReader();r.receive(cue('one','长'.repeat(100)),0);r.receive(cue('two','second',true,100),100);r.tick(2899);assert.equal(r.current?.id,'one');r.tick(2900);assert.equal(r.current?.id,'two');
  const delayed=new LiveReader();delayed.receive(cue('current','长'.repeat(100)),0);delayed.paused=true;delayed.receive(cue('old','old',true,100),100);delayed.receive(cue('fresh','fresh',true,5000),5000);delayed.paused=false;delayed.tick(6000);assert.equal(delayed.current?.id,'fresh');assert.ok(delayed.dropped.some(c=>c.id==='old'));
});
test('ASR clock maps server timestamps to uploaded audio metadata and resets at reconnect',()=>{
  const c=new AudioClock();c.upload(1600,1100);c.upload(1600,1200);assert.equal(c.endAt(150),1150);assert.equal(c.endAt(250),undefined);assert.equal(c.endAt(NaN),undefined);c.reset();assert.equal(c.endAt(150),undefined);for(let i=0;i<400;i++)c.upload(1600,10000+i*100);assert.equal(c.endAt(1),undefined);
});
test('Local diagnostics keep at most 100 numeric samples, exclude unknown metrics, and compute measured percentiles',()=>{
  const d=new SpeechDiagnostics();for(let i=0;i<120;i++)d.add({id:String(i),createdAt:i,sourceChars:20,firstTextMs:i*10});const report=d.report();assert.equal(report.samples,100);assert.equal(report.metrics.firstTextMs.samples,100);assert.equal(report.metrics.firstTextMs.p50,690);assert.equal(report.metrics.firstTextMs.p95,1140);assert.ok(!report.metrics.asrMs);assert.equal(report.outcomes.pending,100);assert.ok(!JSON.stringify(report).includes('sourceText'));d.load(Array.from({length:140},(_,i)=>({id:String(i),createdAt:i,sourceChars:1})));assert.equal(d.rows.length,100);assert.equal(d.rows[0].id,'40');assert.equal(d.rows.at(-1)?.id,'139');d.clear();assert.equal(d.report().samples,0);
});
test('Diagnostic reports count outcomes and comparison settings omit secrets and addresses',()=>{
  const d=new SpeechDiagnostics();d.add({id:'a',createdAt:1,sourceChars:4,outcome:'completed',asrMs:120});d.add({id:'b',createdAt:2,sourceChars:4,outcome:'stale'});d.add({id:'c',createdAt:3,sourceChars:4});
  const report=d.report();assert.equal(report.schema,2);assert.deepEqual(report.outcomes,{completed:1,failed:0,stale:1,skipped:0,cancelled:0,pending:1});assert.equal(report.metrics.asrMs.samples,1);
  const settings=diagnosticSettings({asrModel:'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',language:'ja',textModel:'deepseek-flash',textStream:false,readingMode:'live',target:'zh-Hans'});
  assert.equal(settings.asrModel,undefined);assert.equal(settings.language,'ja');assert.equal(settings.textModel,'deepseek-flash');assert.equal(settings.textStream,false);assert.equal(settings.readingMode,'live');assert.equal(settings.target,'zh-Hans');
  assert.equal(diagnosticSettings({asrModel:'qwen3-asr-flash-realtime',language:'ja',textModel:'https://evil.example/model',readingMode:'fast',target:'not a language'}).textModel,undefined);
  assert.equal(diagnosticSettings({terms:true}).terms,true);assert.equal(diagnosticSettings({terms:false}).terms,false);assert.equal(diagnosticSettings({terms:'山田太郎'}).terms,undefined);
  assert.ok(!JSON.stringify(settings).includes('dashscope'));assert.ok(!JSON.stringify(diagnosticSettings({terms:'山田太郎'})).includes('山田太郎'));
});

test('SmoothTextPacer smooths bursty arrivals at 60fps, accelerates on backlog, preserves common prefix, and snaps for history',()=>{
  const pacer=new SmoothTextPacer();
  // First burst of 12 chars reveals first char immediately (0ms TTFB tax) and smoothly paces the rest.
  const initial=pacer.setTarget('k1','这是一段突如其来的长字幕',0);
  assert.equal(initial,'这');
  assert.equal(pacer.hasPending(),true);
  const frames:string[]=[initial];
  let t=0;
  for(let i=0;i<20&&pacer.hasPending();i++){t+=16;const step=pacer.step(t);if(step.delta)frames.push(step.text);}
  assert.equal(pacer.displayed,'这是一段突如其来的长字幕');
  assert.ok(frames.length>=4,`Expected multi-frame smooth pacing, got ${frames.length} steps`);
  // Revision sharing prefix never clears already-shown prefix.
  const rev=pacer.setTarget('k1','这是一段突如其来的新译文',t+16);
  assert.equal(rev.startsWith('这是一段突如其来的'),true);
  // Urgent drain finishes a large backlog rapidly.
  pacer.setTarget('k2','快速追赶测试文本内容一共二十四个字符左右。',1000,{urgent:true});
  for(let i=1;i<=12;i++)pacer.step(1000+i*16);
  assert.equal(pacer.hasPending(),false,'Urgent backlog must drain within ~200ms');
  // Snap reveals immediately for paused/history review.
  assert.equal(pacer.setTarget('hist','历史回看字幕',2000,{snap:true}),'历史回看字幕');
  assert.equal(pacer.hasPending(),false);
});

test('streamLiveText streams plain text from token #1, strips leaked think blocks, and falls back to JSON cleanly',()=>{
  assert.equal(streamLiveText('你','live',500,true),'你');
  assert.equal(streamLiveText('你好，世界。','live',500,true),'你好，世界。');
  assert.equal(streamLiveText('<think>reasoning','live',500,true),undefined);
  assert.equal(streamLiveText('<think>reasoning</think>你好','live',500,true),'你好');
  assert.equal(streamLiveText('{"segments":[{"id":"live","text":"兼容JSON','live',500,true),'兼容JSON');
  assert.equal(parseLivePlainText('<think>secret</think>"最终译文"',500),'最终译文');
  assert.throws(()=>parseLivePlainText('<think>only reasoning</think>',500));
});

test('Sentence reading protects a long paragraph and only accelerates for multiple finished translations',()=>{
  assert.equal(sentenceHoldMs('第一句完整译文。'),1500);
  assert.equal(sentenceHoldMs('长'.repeat(40)),3900);
  assert.equal(sentenceHoldMs('😀'.repeat(80)),5200);
  const r=new LiveReader();
  r.receive(cue('one','长'.repeat(45)),0,'sentence');
  r.receive(cue('two','下一句',true,50),50,'sentence');
  r.receive(cue('three','流式中',false,90),90,'sentence');
  r.tick(2499,'sentence');assert.equal(r.current?.id,'one');
  r.tick(2500,'sentence');assert.equal(r.current?.id,'two');
  const busy=new LiveReader();
  busy.receive(cue('a','长'.repeat(45)),0,'sentence');
  for(const id of ['b','c','d'])busy.receive(cue(id,'长'.repeat(40),true,100),100,'sentence');
  busy.tick(1399,'sentence');assert.equal(busy.current?.id,'a');
  busy.tick(1400,'sentence');assert.equal(busy.current?.id,'b');
  busy.tick(2549,'sentence');assert.equal(busy.current?.id,'b');
  busy.tick(2550,'sentence');assert.equal(busy.current?.id,'c');
});
test('Sentence mode waits for complete paired sentences, ignores partial flicker, and reports cleanly in diagnostics',()=>{
  const r=new LiveReader();
  r.receive(cue('s1','半',false,0),0,'sentence');
  assert.equal(r.current,undefined,'Sentence mode must not flash unfinished partial text before first completion');
  r.receive(cue('s1','第一句完整译文。',true,300),300,'sentence');
  assert.equal(r.current?.text,'第一句完整译文。');
  // Incoming partial of sentence 2 must not disturb the static complete sentence 1.
  r.receive(cue('s2','第二',false,500),500,'sentence');
  r.tick(2000,'sentence');
  assert.equal(r.current?.id,'s1');
  // Sentence 1 has already had its 1500 ms reading period when sentence 2 finishes.
  r.receive(cue('s2','第二句完整译文。',true,2100),2100,'sentence');
  assert.equal(r.current?.text,'第二句完整译文。');
  assert.equal(r.previous?.text,'第一句完整译文。');
  assert.equal(diagnosticSettings({readingMode:'sentence'}).readingMode,'sentence');
});
