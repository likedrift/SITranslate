import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import http from 'node:http';
import {generateKeyPairSync,createHash} from 'node:crypto';
import {mkdir,cp,readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {mockASR} from './fixtures/mock-asr.mjs';
const results=[],requests=[],prompts=[],streamTimings=[];let translationDelay=0,glossaryPromptAt=Number.POSITIVE_INFINITY;
const opening='新しいモデルについては',continuation='社内で議論中で、一部の利用者の意見を聞いてから公開時期を決めます。';
const paragraph='关于新模型，公司内部一直在讨论。我们准备先邀请一部分用户试用，听听他们的意见，再根据反馈调整发布计划，确保大家都能顺利使用新功能。';
const longSource='長い字幕を最後のページまで表示できるかどうか確認します。';
const schedulePrefix='次回の東京会場で予定している新しい字幕システムの公開テストの日程については、';
const scheduleEnd='来週の金曜日に正式な発表を行います。',nextTopic='それでは次の話題に進みます。';
// Handwritten references test transport, scheduling and display, not the model's fluency.
const japaneseReplay=new Map([
  ['音聞こえますか','能听到声音吗？'],
  ['今週の配信は金曜日です。','这周五直播。'],
  ['今週の配信は土曜日です。','这周六直播。'],
  ['来られますか？','能来吗？'],
  ['まだ決まっていません','还没定。'],
  ['次回の配信は土曜日です。','下次直播在周六。'],
  ['来週の土曜日は。東京の会場に。集合です。','下周六在东京的会场集合。'],
  ['昨日は雨が降って、','昨天下雨了，'],
  ['友達と映画を見た','我和朋友一起看了电影。'],
  ['今日は時間がないので','今天时间不够，'],
  [schedulePrefix,'东京新字幕系统的公测日程，'],
  [scheduleEnd,'将在下周五正式公布。'],
  [nextTopic,'接下来说下一个话题。']
]);
const replayMetrics={};
const translatedText=text=>text===opening+continuation?paragraph:text===longSource?'这是一段正在生成的中文字幕。'.repeat(7)+'末页新字':text==='皆さん、こんにちは。'?'大家好。':text==='閲読一。'?'第一句字幕需要保留足够的时间才能看完。':text==='閲読二。'?'第二句字幕已经到达，前一句也应该可以回看。':text==='検証失敗。'?'需要撤回的临时译文':text.startsWith('検証')?'译：'+text:'这是直播中文字幕。';
const server=http.createServer(async(req,res)=>{
  if(req.url==='/v1/chat/completions'){
    let raw='';for await(const c of req)raw+=c;const input=JSON.parse(raw),blocks=JSON.parse(input.messages[1].content).blocks;requests.push(blocks);prompts.push(String(input.messages?.[0]?.content??''));
    const delay=translationDelay;
    if(delay)await new Promise(r=>setTimeout(r,delay));
    const segments=blocks.flatMap(b=>b.segments.map(s=>({id:s.id,text:japaneseReplay.get(s.text)??translatedText(s.text)})));
    if(input.stream){const timing={startedAt:Date.now(),firstAt:0,doneAt:0,cancelled:false};streamTimings.push(timing);res.on('close',()=>{if(!timing.doneAt)timing.cancelled=true;});res.setHeader('Content-Type','text/event-stream');const emit=value=>{if(!res.destroyed)res.write('data: '+JSON.stringify(value)+'\n\n');};const send=content=>emit({choices:[{delta:{content},finish_reason:null}]});
      emit({choices:[{delta:{reasoning_content:'must-not-show-reasoning'},finish_reason:null}]});await new Promise(r=>setTimeout(r,150));timing.firstAt=Date.now();send('{"segments":[{"id":"live","text":"'+segments[0].text.slice(0,2));
      await new Promise(r=>setTimeout(r,180));send(segments[0].text.slice(2,3));await new Promise(r=>setTimeout(r,20));send(segments[0].text.slice(3)+'"}]}');await new Promise(r=>setTimeout(r,700));
      emit({choices:[{delta:{},finish_reason:blocks[0].segments[0].text==='検証失敗。'?'content_filter':'stop'}],usage:{prompt_tokens:10,completion_tokens:10}});timing.doneAt=Date.now();if(!res.destroyed)res.end('data: [DONE]\n\n');return;
    }
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({segments})}}],usage:{prompt_tokens:10,completion_tokens:10}}));return;
  }
  // Keep the capture clock running with digital silence. No oscillator or audible test source.
  res.setHeader('Content-Type','text/html');res.end('<!doctype html><html><head><meta charset="utf-8"></head><body><h1>Silent capture fixture</h1><video style="width:720px;height:405px;background:#202438"></video><button id="silent-audio">Start silent fixture</button><script>document.querySelector("#silent-audio").onclick=async()=>{window.audio=new AudioContext();const source=audio.createConstantSource();source.offset.value=0;source.connect(audio.destination);source.start();await audio.resume();};</script></body></html>');
});
const mock=mockASR(server);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin=`http://127.0.0.1:${server.address().port}`,ws=origin.replace('http:','ws:')+'/api-ws/v1/realtime';
await mkdir('artifacts',{recursive:true});const extension=path.resolve('artifacts/speech-extension');await cp('dist',extension,{recursive:true});
const {publicKey}=generateKeyPairSync('rsa',{modulusLength:2048}),der=publicKey.export({type:'spki',format:'der'}),id=createHash('sha256').update(der).digest('hex').slice(0,32).replace(/[0-9a-f]/g,c=>String.fromCharCode(97+parseInt(c,16)));
const manifest=JSON.parse(await readFile(path.join(extension,'manifest.json'),'utf8'));manifest.key=der.toString('base64');if(!manifest.host_permissions.includes('ws://127.0.0.1/*'))manifest.host_permissions.push('ws://127.0.0.1/*');await writeFile(path.join(extension,'manifest.json'),JSON.stringify(manifest));
// Chromium allowlist supplies the toolbar invocation grant in this isolated automated profile only.
// Mute this isolated browser, including the offscreen playback monitor. Never unmute for a test.
const context=await chromium.launchPersistentContext(path.resolve('artifacts',`speech-profile-${Date.now()}`),{channel:'chromium',headless:true,args:['--mute-audio','--disable-gpu','--disable-background-networking',`--disable-extensions-except=${extension}`,`--load-extension=${extension}`,`--allowlisted-extension-id=${id}`,'--autoplay-policy=no-user-gesture-required']});
const errors=[];context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
let worker=context.serviceWorkers()[0]??await context.waitForEvent('serviceworker');assert.equal(new URL(worker.url()).host,id);
const ui=await context.newPage();await ui.goto(`chrome-extension://${id}/options.html`);const page=await context.newPage();await page.goto(origin);await page.locator('#silent-audio').click();const popup=await context.newPage();await popup.goto(`chrome-extension://${id}/popup.html`);
const tabId=await worker.evaluate(async url=>(await chrome.tabs.query({url:url+'/*'}))[0].id,origin);
const rpc=(type,extra={})=>ui.evaluate(async({type,extra})=>{const r=await chrome.runtime.sendMessage({type,...extra});if(!r?.ok)throw new Error(r?.error??'No response');return r.data;},{type,extra});
const activate=()=>worker.evaluate(id=>chrome.tabs.update(id,{active:true}),tabId);
async function until(fn,timeout=18000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(resolve=>setTimeout(resolve,100));}throw new Error('Condition timed out: '+JSON.stringify(await rpc('speech:status')));}
async function step(name,fn){await fn();results.push({name,passed:true});console.log('PASS '+name);}
async function captionTexts(){const cdp=await context.newCDPSession(page);try{return (await cdp.send('Accessibility.getFullAXTree')).nodes.filter(n=>n.role?.value==='StaticText').map(n=>n.name?.value??'');}finally{await cdp.detach();}}
async function captionCard(){
  return worker.evaluate(async tabId=>(await chrome.scripting.executeScript({target:{tabId},func:()=>{
    const host=document.querySelector('[data-si-owned=video]');
    const root=host&&chrome.dom.openOrClosedShadowRoot(host);
    const card=root?.querySelector('.caption'),target=root?.querySelector('.target'),prev=root?.querySelector('.prev-line:not(.older)'),older=root?.querySelector('.older');
    if(!card||!target||!prev)return null;
    const style=getComputedStyle(target);
    return {paragraph:card.dataset.paragraph,align:style.textAlign,wrap:style.textWrap,target:target.textContent,source:root.querySelector('.source')?.textContent,
      older:older.hidden?'':older.textContent,previous:prev.hidden?'':prev.textContent,lines:Math.round(target.getBoundingClientRect().height/parseFloat(style.lineHeight))};
  }}))[0].result,tabId);
}
async function captionHas(name){const cdp=await context.newCDPSession(page);try{return (await cdp.send('Accessibility.getFullAXTree')).nodes.some(n=>n.role?.value==='button'&&n.name?.value===name);}finally{await cdp.detach();}}
async function captionClick(name){const cdp=await context.newCDPSession(page);try{const node=(await cdp.send('Accessibility.getFullAXTree')).nodes.find(n=>n.role?.value==='button'&&n.name?.value===name);assert.ok(node,'Missing caption control: '+name);const {model}=await cdp.send('DOM.getBoxModel',{backendNodeId:node.backendDOMNodeId});await page.mouse.click((model.content[0]+model.content[2])/2,(model.content[1]+model.content[5])/2);}finally{await cdp.detach();}}
try{
  await step('Offline AudioWorklet resamples and mixes nonzero stereo into 100 ms mono frames without any audio device',async()=>{
    const result=await ui.evaluate(async()=>{
      // OfflineAudioContext never opens a speaker. Exercise the built production worklet.
      const offline=new OfflineAudioContext(1,3200,16000);await offline.audioWorklet.addModule(chrome.runtime.getURL('audio-worklet.js'));
      const source=offline.createBufferSource(),buffer=offline.createBuffer(2,9600,48000);buffer.getChannelData(0).fill(.25);buffer.getChannelData(1).fill(.75);source.buffer=buffer;
      const processor=new AudioWorkletNode(offline,'si-pcm'),frames=[];
      let deadline;const received=new Promise((resolve,reject)=>{deadline=setTimeout(()=>reject(new Error('Offline worklet did not produce two frames')),5000);processor.port.onmessage=e=>{frames.push(e.data);if(frames.length===2)resolve();};});
      try{source.connect(processor);processor.connect(offline.destination);source.start();const rendered=await offline.startRendering();await received;return {lengths:frames.map(f=>f.length),nonzero:frames.every(f=>f.some(v=>v>.4)),mixed:frames[0][800],silent:rendered.getChannelData(0).every(v=>v===0)};}
      finally{clearTimeout(deadline);processor.port.onmessage=null;processor.disconnect();source.disconnect();}
    });
    assert.deepEqual(result.lengths,[1600,1600]);assert.ok(result.nonzero);assert.ok(Math.abs(result.mixed-.5)<.001);assert.ok(result.silent);
  });
  await step('Configure independent speech settings via UI without starting capture',async()=>{
    await ui.locator('#speech-key').fill('test-speech-key');await ui.locator('#speech-endpoint').fill(ws);await ui.locator('#speech-language').selectOption('ja');await ui.locator('#speech-save').click();await until(async()=>await ui.locator('#speech-feedback').textContent()==='语音配置已保存。');
    const s=await rpc('settings:get');s.profiles[0]={...s.profiles[0],type:'compatible',baseUrl:origin+'/v1',apiKey:'test-text-key',model:'mock',stream:false};await rpc('settings:save',{settings:s});
    assert.equal(mock.stats.authorized,0);assert.equal((await rpc('speech:status')).state,'idle');
  });
  await step('Speech-only translation profile controls stream warnings and diagnostics until removed',async()=>{
    const settings=await rpc('settings:get'),speech=await rpc('speech:settings-get');
    const profiles=[...settings.profiles,{...settings.profiles[0],id:'voice',model:'voice-model',stream:true}];
    await rpc('settings:save',{settings:{...settings,profiles}});
    await rpc('speech:settings-save',{settings:{...speech,profileId:'voice'}});
    await until(async()=>await popup.locator('#speech-stream-warning').isHidden());
    await popup.reload();await until(async()=>await popup.locator('#profile').inputValue()===settings.activeProfileId);
    assert.equal(await popup.locator('#speech-stream-warning').isHidden(),true);
    assert.equal((await rpc('speech:diagnostics')).settings.textModel,'voice-model');
    await rpc('settings:save',{settings});
    assert.equal((await rpc('speech:settings-get')).profileId,undefined);
    await until(async()=>await popup.locator('#speech-stream-warning').isVisible());
  });
  await step('Connection test verifies websocket authentication and Japanese session without recording audio',async()=>{
    await rpc('speech:test');await until(async()=> {const s=await rpc('speech:status');if(s.state==='error')throw new Error(s.message);return s.state==='stopped';});assert.match((await rpc('speech:status')).message,/连接成功/);assert.equal(mock.stats.config.input_audio_transcription.language,'ja');assert.equal(mock.stats.config.turn_detection.silence_duration_ms,600);assert.equal(mock.stats.frames,0);
    assert.equal((await worker.evaluate(()=>chrome.declarativeNetRequest.getSessionRules())).length,0);
  });
  await step('Advanced VAD silence tiers are stored and sent on the next realtime session',async()=>{
    await ui.locator('#speech-advanced > summary').click();
    await until(async()=>await ui.locator('#speech-vad').isVisible());
    const help=await ui.locator('#speech-vad-help').textContent()??'';
    assert.match(help,/更短更灵敏，句子更碎/);assert.match(help,/更长更稳，延迟更高/);
    for(const ms of ['400','800','600']){
      await ui.locator('#speech-vad').selectOption(ms);
      await ui.locator('#speech-save').click();
      await until(async()=>await ui.locator('#speech-feedback').textContent()==='语音配置已保存。');
      assert.equal((await rpc('speech:settings-get')).silenceDurationMs,Number(ms));
      await rpc('speech:test');
      await until(async()=>{const s=await rpc('speech:status');if(s.state==='error')throw new Error(s.message);return s.state==='stopped';});
      assert.equal(mock.stats.config.turn_detection.silence_duration_ms,Number(ms));
      assert.equal(mock.stats.config.turn_detection.threshold,0.2);
      assert.equal((await rpc('speech:diagnostics')).policy.silenceDurationMs,Number(ms));
    }
    await ui.locator('#speech').screenshot({path:'artifacts/vad-silence-setting.png'});
  });
  await step('Muted tabCapture and AudioWorklet send silent PCM16 frames and translate mock Japanese without site captions',async()=>{
    await activate();await rpc('speech:start');await until(async()=> (await rpc('speech:status')).completed>0&&mock.stats.audioBytes>3200);const s=await rpc('speech:status');assert.equal(s.state,'active');assert.equal(s.lastTranslation,'大家好。');assert.equal(mock.stats.nonzero,false);assert.equal(mock.stats.config.sample_rate,16000);
    const latency=await rpc('speech:diagnostics');assert.ok(latency.metrics.asrMs?.samples>0,'默认模型应能从 audio_end_ms 导出识别延迟');assert.equal(latency.settings?.asrModel,'qwen3-asr-flash-realtime');assert.equal(latency.settings?.language,'ja');assert.equal(latency.settings?.terms,false);assert.ok(latency.outcomes?.completed>=1);assert.equal(latency.policy?.maxQueue,8);assert.equal(latency.policy?.expireAfterMs,15000);assert.equal(latency.policy?.silenceDurationMs,600);
    assert.ok(prompts.length>0);assert.ok(prompts.every(text=>!text.includes('Speech terms')));
    assert.equal((await worker.evaluate(()=>chrome.tabCapture.getCapturedTabs()))[0].status,'active');assert.ok(requests.some(b=>b[0].segments[0].text==='皆さん、こんにちは。'));
    await page.screenshot({path:'artifacts/live-audio.png'});
  });
  await step('Reopening popup preserves live state and ordinary web pages never receive the speech auth header',async()=>{
    await activate();await popup.reload();await until(async()=>await popup.locator('#speech-start').textContent()==='重新开始');
    assert.equal(await popup.locator('#speech-stream-warning').isVisible(),true);assert.match(await popup.locator('#speech-stream-warning').textContent()??'',/流式响应/);assert.match(await popup.locator('#speech-stream-warning').textContent()??'',/延迟/);
    await page.evaluate(url=>new Promise(resolve=>{const s=new WebSocket(url+'?model=qwen3-asr-flash-realtime');s.onerror=()=>resolve();s.onopen=()=>{s.close();resolve();};}),ws);assert.ok(mock.stats.unauthorized>0);
    const denied=await worker.evaluate(id=>chrome.scripting.executeScript({target:{tabId:id},func:async()=>{try{return await chrome.runtime.sendMessage({type:'speech:settings-get'});}catch{return null;}}}),tabId);assert.equal(denied[0].result?.ok,false);
  });
  await step('Stop releases capture, offscreen document, auth rule and overlay',async()=>{
    await rpc('speech:stop');const before=mock.stats.frames;await new Promise(resolve=>setTimeout(resolve,400));assert.equal(mock.stats.frames,before);assert.equal((await worker.evaluate(()=>chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']}))).length,0);assert.equal((await worker.evaluate(()=>chrome.declarativeNetRequest.getSessionRules())).length,0);assert.equal(await page.locator('[data-si-owned=video]').count(),0);
  });
  await step('Growing confirmed sentences are deduplicated, pending revisions coalesce, and stale responses do not replace captions',async()=>{
    await activate();await rpc('speech:start');await until(async()=> (await rpc('speech:status')).completed>0);translationDelay=650;
    const before=requests.length,completed=(await rpc('speech:status')).completed;
    const emit=text=>mock.emit({type:'conversation.item.input_audio_transcription.text',item_id:'coalesce',text,stash:'未確認の語'});
    emit('検証の最初の文です。');await until(()=>requests.length>before);emit('検証の訂正の文です。');emit('検証の最新の文です。');
    mock.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'coalesce',transcript:'検証の最新の文です。'});
    await until(async()=> (await rpc('speech:status')).lastTranslation==='译：検証の最新の文です。');
    assert.deepEqual(requests.slice(before).flatMap(b=>b.flatMap(x=>x.segments.map(s=>s.text))),['検証の最初の文です。','検証の最新の文です。']);assert.equal((await rpc('speech:status')).completed,completed+1);
    const next=requests.length;mock.emit({type:'conversation.item.input_audio_transcription.text',item_id:'prefix',text:'検証の前半です。',stash:'まだ翻訳しない'});await until(()=>requests.length>next);
    mock.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'prefix',transcript:'検証の前半です。検証の後半です。'});await until(async()=> (await rpc('speech:status')).lastTranslation==='译：検証の後半です。');
    assert.deepEqual(requests.slice(next).flatMap(b=>b.flatMap(x=>x.segments.map(s=>s.text))),['検証の前半です。','検証の後半です。']);assert.ok(!requests[next][0].context.includes('前半'));assert.ok(requests[next+1][0].context.includes('前半'));
    await activate();await popup.reload();await until(async()=>await popup.locator('#speech-timing').isVisible());assert.match(await popup.locator('#speech-timing').textContent(),/识别文本确认后/);
    translationDelay=0;await rpc('speech:stop');
  });
  await step('Japanese replay preserves a corrected date, a concurrent question and confirmed text followed by an empty final',async()=>{
    await activate();await rpc('speech:start');
    try{
      await until(async()=>(await captionCard())?.target==='大家好。');
      const {sessionId}=await rpc('speech:status');
      await rpc('speech:diagnostics-clear');
      const before=requests.length;
      const ranges={check:[600,1200],date:[1300,2400],question:[2600,3300],answer:[3500,4400]};
      const times=id=>({audio_start_ms:ranges[id][0],audio_end_ms:ranges[id][1]});
      const fixed=(item_id,text,stash)=>mock.emit({type:'conversation.item.input_audio_transcription.text',item_id,text,stash,...times(item_id)});
      const final=(item_id,transcript)=>mock.emit({type:'conversation.item.input_audio_transcription.completed',item_id,transcript,...times(item_id)});
      const [audio,oldDay,day,question,answer]=japaneseReplay.keys();
      fixed('check','音','聞こえないかも');
      await until(async()=>(await rpc('speech:status')).lastSource==='音聞こえないかも');
      assert.equal(requests.length,before);
      final('check',audio);
      await until(async()=>(await rpc('speech:status')).lastTranslation===japaneseReplay.get(audio));
      const trace=(await rpc('speech:diagnostics')).rows[0];
      assert.ok(trace.commitMs<600,'A complete Japanese question must not wait for the 600 ms clause timer');
      replayMetrics.finalToQueueMs=trace.commitMs;
      translationDelay=700;
      fixed('date',oldDay,'えーと');
      await until(()=>requests.length===before+2);
      translationDelay=0;
      final('question',question);
      await until(()=>requests.length===before+3);
      final('date',day);
      await until(async()=>(await rpc('speech:status')).lastTranslation===japaneseReplay.get(question));
      async function expectPair(line,previous){
        let card;
        await until(async()=>(card=await captionCard())?.target===japaneseReplay.get(line));
        assert.equal(card.source,line);
        assert.equal(card.previous,japaneseReplay.get(previous));
      }
      await expectPair(question,day);
      assert.equal((await captionCard()).older,japaneseReplay.get(audio));
      await page.screenshot({path:'artifacts/speech-ordered-history.png'});
      await captionClick('字幕操作');await captionClick('上一条译文');
      await expectPair(day,audio);
      await captionClick('回到最新');await expectPair(question,day);
      fixed('answer',answer,'来週かも');
      final('answer','');
      await expectPair(answer,question);
      const received=requests.slice(before).map(blocks=>blocks[0].segments[0].text);
      assert.deepEqual(received,[audio,oldDay,question,day,answer]);
      const session=(await rpc('transcript:list')).sessions.find(s=>s.id==='speech-'+sessionId);
      assert.deepEqual(session.entries.slice(-4).map(e=>[e.source,e.translation]),
        [audio,day,question,answer].map(line=>[line,japaneseReplay.get(line)]));
      await until(async()=>(await rpc('speech:diagnostics')).metrics.firstPaintMs?.samples>=4);
      const diag=await rpc('speech:diagnostics');
      assert.equal(diag.outcomes.completed,4);
      assert.equal(diag.outcomes.stale,1);
      assert.equal(diag.outcomes.skipped,0);
      assert.equal(diag.metrics.displayWaitMs.samples,4);
      assert.ok(diag.rows.filter(row=>row.outcome==='completed').every(row=>['history','main'].includes(row.firstRow)));
      assert.ok(diag.rows.some(row=>row.firstRow==='main'));
      replayMetrics.finalToPaint=diag.metrics.firstPaintMs;
      // Keep per-cue costs in ASR arrival order (the corrected date follows the question).
      replayMetrics.timings=diag.rows.filter(row=>row.outcome==='completed').map(
        ({commitMs,queueMs,schedulerMs,translationMs,displayWaitMs,firstPaintMs})=>
          ({commitMs,queueMs,schedulerMs,translationMs,displayWaitMs,firstPaintMs}));
      replayMetrics.outcomes=diag.outcomes;
      console.log('Japanese replay (fixture):',JSON.stringify(replayMetrics));
    }finally{translationDelay=0;await rpc('speech:stop');}
  });
  await step('A stable Japanese continuation and an earlier clause correction each send one complete request',async()=>{
    await activate();await rpc('speech:start');
    try{
      await until(async()=>(await captionCard())?.target==='大家好。');
      const before=requests.length;
      const fixed=(item_id,text,stash='')=>mock.emit({type:'conversation.item.input_audio_transcription.text',item_id,text,stash});
      const final=(item_id,transcript)=>mock.emit({type:'conversation.item.input_audio_transcription.completed',item_id,transcript});
      const first='次回の配信は土曜日です。',second='来週の土曜日は。東京の会場に。集合です。';
      final('topic','次回の配信は');
      fixed('reply','','金曜日です。');
      fixed('reply','土曜日です。','未確認の続き');
      await until(async()=>(await captionCard())?.target===japaneseReplay.get(first));
      final('reply','土曜日です。');
      fixed('correction','来週の金曜日は。東京の会場に。');
      fixed('correction','来週の土曜日は。東京の会場に。');
      final('correction',second);
      await until(async()=>(await captionCard())?.target===japaneseReplay.get(second));
      assert.deepEqual(requests.slice(before).flatMap(b=>b.flatMap(x=>x.segments.map(s=>s.text))),[first,second]);
    }finally{await rpc('speech:stop');}
  });
  await step('Slow translation merges adjacent short pending sentences instead of dropping them',async()=>{
    await activate();await rpc('speech:start');await until(async()=> (await rpc('speech:status')).completed>0);translationDelay=1000;const before=requests.length;
    await worker.evaluate(()=>{
      const get=chrome.tabs.get;
      let calls=0;
      chrome.tabs.get=(...args)=>{calls++;return get.apply(chrome.tabs,args);};
      globalThis.endTabProbe=()=>{chrome.tabs.get=get;delete globalThis.endTabProbe;return calls;};
    });
    try{
      const emit=n=>mock.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'bounded-'+n,transcript:`検証待機${n}。`});emit(1);await until(()=>requests.length>before);
      for(let n=2;n<=6;n++){emit(n);await new Promise(r=>setTimeout(r,25));}
      const merged=[4,5,6].map(n=>`検証待機${n}。`).join('');
      await until(async()=> (await rpc('speech:status')).lastTranslation==='译：'+merged);assert.deepEqual(requests.slice(before).flatMap(b=>b.flatMap(x=>x.segments.map(s=>s.text))),['検証待機1。','検証待機2。','検証待機3。',merged]);
    }finally{
      const calls=await worker.evaluate(()=>globalThis.endTabProbe());
      translationDelay=0;await rpc('speech:stop');
      await writeFile('artifacts/live-ipc.json',JSON.stringify({sentences:6,translationRequests:requests.length-before,tabLookups:calls},null,2));
      assert.equal(calls,0,'known live session URL must cover both translation and timeline writes');
    }
  });
  await step('Default sentence mode stitches a Japanese breath into one request and shows a four-line paragraph with an unlabelled predecessor',async()=>{
    assert.equal((await rpc('caption:get')).readingMode,'sentence');
    assert.equal(await popup.locator('#caption-reading option[value=sentence]').textContent(),'分句快译（整句直出 · 推荐）');
    await activate();await rpc('speech:start');
    await until(async()=>(await captionCard())?.target==='大家好。');
    const short=await captionCard();
    assert.equal(short.align,'center');assert.match(short.wrap,/balance/);
    const before=requests.length;
    mock.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'thought-start',transcript:opening});
    await until(async()=>(await rpc('speech:status')).lastSource===opening);
    await new Promise(r=>setTimeout(r,200));
    mock.emit({type:'conversation.item.input_audio_transcription.text',item_id:'thought-end',text:'',stash:'社内で議論中'});
    await until(async()=>(await rpc('speech:status')).lastSource==='社内で議論中');
    // The draft crosses the 600 ms silence deadline but cannot be sent to the model.
    await new Promise(r=>setTimeout(r,550));
    assert.equal(requests.length,before);
    mock.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'thought-end',transcript:continuation});
    await until(async()=>(await captionCard())?.target===paragraph);
    const card=await captionCard();
    assert.equal(card.paragraph,'true');assert.equal(card.align,'center');assert.match(card.wrap,/balance/);
    assert.equal(card.lines,4);assert.equal(card.previous,'大家好。');
    assert.ok(!(await captionTexts()).some(t=>t.includes('上一条：')));
    assert.deepEqual(requests.slice(before).map(blocks=>blocks[0].segments[0].text),[opening+continuation]);
    assert.equal(requests.at(-1)[0].context,'皆さん、こんにちは。 => 大家好。');
    await rpc('speech:stop');
  });
  await step('Sentence mode immediately queues clauses and unpunctuated finals with bilingual context and two history lines',async()=>{
    await activate();await rpc('speech:start');
    try{
      await until(async()=>(await captionCard())?.target==='大家好。');
      await rpc('speech:diagnostics-clear');
      const before=requests.length,lines=['昨日は雨が降って、','友達と映画を見た','今日は時間がないので'];
      const turns=['皆さん、こんにちは。 => 大家好。'];
      for(const [index,line] of lines.entries()){
        mock.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'clause-'+index,transcript:line});
        let card;
        await until(async()=>(card=await captionCard())?.target===japaneseReplay.get(line));
        assert.equal(card.source,line);
        assert.equal(card.previous,index?japaneseReplay.get(lines[index-1]):'大家好。');
        if(index===2)assert.equal(card.older,japaneseReplay.get(lines[0]));
        assert.equal(requests[before+index][0].context,turns.join('\n'));
        turns.push(line+' => '+japaneseReplay.get(line));
      }
      assert.deepEqual(requests.slice(before).flatMap(blocks=>blocks.flatMap(b=>b.segments.map(s=>s.text))),lines);
      const {rows}=await rpc('speech:diagnostics');
      assert.equal(rows.length,lines.length);
      assert.ok(rows.every(row=>row.commitMs<600),'Confirmed clauses must bypass the 600 ms silence timer');
      console.log('Clause final-to-queue ms (fixture):',rows.map(row=>row.commitMs));
    }finally{await rpc('speech:stop');}
  });
  await step('Two independently translated parts of one sentence share the main row and retain both paint timings',async()=>{
    await activate();await page.bringToFront();await rpc('speech:start');
    try{
      await until(async()=>(await captionCard())?.target==='大家好。');
      await rpc('speech:diagnostics-clear');
      // A 38-character leading clause cannot be coalesced by the pending queue.
      // Both requests must reach the reader separately, even if they finish in one frame.
      const before=requests.length,source=schedulePrefix+scheduleEnd;
      const target=japaneseReplay.get(schedulePrefix)+japaneseReplay.get(scheduleEnd);
      const final=transcript=>mock.emit({type:'conversation.item.input_audio_transcription.completed',
        item_id:'replay:schedule',transcript,audio_start_ms:0,audio_end_ms:mock.stats.audioMs});
      final(source);
      let card;
      await until(async()=>(card=await captionCard())?.target===target);
      assert.equal(card.source,source);assert.equal(card.previous,'大家好。');assert.equal(card.older,'');
      assert.deepEqual(requests.slice(before).map(blocks=>blocks[0].segments[0].text),[schedulePrefix,scheduleEnd]);
      await until(async()=>(await rpc('speech:diagnostics')).metrics.firstPaintMs?.samples===2);
      const {rows,metrics}=await rpc('speech:diagnostics');
      assert.deepEqual(rows.map(r=>r.sourceChars),[schedulePrefix.length,scheduleEnd.length]);
      assert.equal(new Set(rows.map(r=>r.groupId)).size,2);
      assert.ok(rows.every(r=>r.outcome==='completed'&&r.firstRow==='main'&&r.firstPaintMs>=0));
      assert.equal(metrics.audioToPaintMs?.samples,2);
      await page.screenshot({path:'artifacts/speech-merged-sentence.png'});
      // An extension to the same snapshot after a full stop starts a new sentence.
      final(source+nextTopic);
      await until(async()=>(card=await captionCard())?.target===japaneseReplay.get(nextTopic));
      assert.equal(card.source,nextTopic);assert.equal(card.previous,target);
      assert.deepEqual(requests.slice(before).map(blocks=>blocks[0].segments[0].text),[schedulePrefix,scheduleEnd,nextTopic]);
    }finally{await rpc('speech:stop');}
  });
  await step('A realtime timed prefix is translated once and the final cumulative snapshot sends only new words',async()=>{
    await rpc('caption:save',{patch:{readingMode:'balanced'}});
    await activate();await rpc('speech:start');await until(async()=>(await rpc('speech:status')).completed>0);
    const before=requests.length,prefix='検証の前半の紹介を詳しく始めます',suffix='検証の後半も説明します。';
    mock.emit({type:'conversation.item.input_audio_transcription.text',item_id:'timed-growth',text:prefix,stash:'まだ未確認'});
    await until(async()=>(await rpc('speech:status')).lastTranslation==='译：'+prefix);
    mock.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'timed-growth',transcript:prefix+suffix});
    await until(async()=>(await rpc('speech:status')).lastTranslation==='译：'+suffix);
    assert.deepEqual(requests.slice(before).flatMap(b=>b.flatMap(x=>x.segments.map(s=>s.text))),[prefix,suffix]);
    assert.ok(requests.at(-1)[0].context.includes(prefix));
    await until(async()=>(await captionCard())?.target===translatedText(prefix)+translatedText(suffix));
    const card=await captionCard();
    assert.equal(card.source,prefix+suffix);assert.equal(card.previous,'大家好。');
    await rpc('speech:stop');
    await rpc('caption:save',{patch:{readingMode:'sentence'}});
  });
  await step('Worker restart keeps the capture session and restores its translation configuration',async()=>{
    await activate();await rpc('speech:start');await until(async()=> (await rpc('speech:status')).state==='active');
    const session=await context.newCDPSession(ui),versions=new Map();session.on('ServiceWorker.workerVersionUpdated',e=>{for(const v of e.versions)versions.set(v.versionId,v);});await session.send('ServiceWorker.enable');await until(()=>[...versions.values()].some(v=>v.scriptURL===worker.url()));const version=[...versions.values()].find(v=>v.scriptURL===worker.url()),backgroundUrl=worker.url();
    await session.send('ServiceWorker.stopWorker',{versionId:version.versionId});await rpc('speech:status');worker=context.serviceWorkers().find(w=>w.url()===backgroundUrl)??worker;
    const before=requests.length;mock.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'after-restart',transcript:'今日は日本語のライブ配信です。'});await until(async()=>requests.length>before&&(await rpc('speech:status')).lastTranslation==='这是直播中文字幕。');await session.detach();await rpc('speech:stop');
  });
  await step('Interrupted websocket reconnects without retaining old audio buffers',async()=>{
    await activate();await rpc('speech:start');await until(async()=> (await rpc('speech:status')).state==='active');const before=mock.stats.authorized,frames=mock.stats.frames;mock.disconnect();await until(()=>mock.stats.authorized>before);await until(async()=>mock.stats.frames>=frames+6&&(await rpc('speech:status')).lastTranslation==='大家好。');mock.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'reconnect',transcript:'接続を再開しました。'});await until(async()=> (await rpc('speech:status')).lastTranslation==='这是直播中文字幕。');await rpc('speech:stop');
  });
  await step('Refresh restores captions and recognition using the same capture and explicit session',async()=>{
    await activate();await rpc('speech:start');await until(async()=> (await rpc('speech:status')).state==='active');
    const before=await rpc('speech:status'),frames=mock.stats.frames;
    await page.reload();await page.locator('#silent-audio').click();
    await until(async()=>{const s=await rpc('speech:status');return s.state==='active'&&s.recognitionId!==before.recognitionId&&s.completed>before.completed&&mock.stats.frames>frames;});
    assert.equal((await rpc('speech:status')).sessionId,before.sessionId);
    assert.equal((await worker.evaluate(()=>chrome.tabCapture.getCapturedTabs()))[0].status,'active');
    assert.equal((await worker.evaluate(()=>chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']}))).length,1);
    await until(async()=>(await captionTexts()).includes('大家好。'));
    // A late initial source on an empty SPA player is not a switch away from a playing video.
    await page.locator('video').evaluate(v=>v.dispatchEvent(new Event('emptied')));await new Promise(r=>setTimeout(r,300));assert.equal((await rpc('speech:status')).state,'active');
    await rpc('speech:stop');await page.reload();await new Promise(r=>setTimeout(r,400));
    assert.equal((await rpc('speech:status')).state,'stopped');assert.equal(await page.locator('[data-si-owned=video]').count(),0);
  });
  await step('Live edge and buffer seeks keep capture; a large rewind resyncs automatically',async()=>{
    await page.locator('#silent-audio').click();
    const inPage=(time,arm)=>worker.evaluate(async({tabId,time,arm})=>{
      await chrome.scripting.executeScript({target:{tabId},args:[time,arm],func:(time,arm)=>{
        const video=document.querySelector('video');
        if(arm){
          let playhead=time;
          const duration=Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,'duration');
          const current=Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,'currentTime');
          if(!duration?.configurable||!current?.configurable)throw new Error('media time properties are not configurable');
          Object.defineProperty(video,'duration',{configurable:true,get:()=>Infinity});
          Object.defineProperty(video,'currentTime',{configurable:true,get:()=>playhead,set:value=>{playhead=Number(value);}});
          if(video.duration!==Infinity||video.currentTime!==time)throw new Error('live media mock was not applied');
          return;
        }
        video.currentTime=time;video.dispatchEvent(new Event('seeking'));video.dispatchEvent(new Event('seeked'));
      }});
    },{tabId,time,arm});
    await inPage(500,true);
    await activate();await rpc('speech:start');await until(async()=>(await rpc('speech:status')).state==='active'&&mock.stats.frames>0);
    const seek=async time=>{
      const frames=mock.stats.frames;await inPage(time,false);await new Promise(r=>setTimeout(r,600));
      assert.equal((await rpc('speech:status')).state,'active');
      assert.ok(mock.stats.frames>frames,'capture frames stopped during a tolerated live seek');
      assert.equal((await worker.evaluate(()=>chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']}))).length,1);
    };
    await seek(560);await seek(548);await seek(548-15);
    const before=await rpc('speech:status');await inPage(500,false);
    await until(async()=>{const s=await rpc('speech:status');return s.state==='active'&&s.recognitionId!==before.recognitionId;});
    assert.equal((await rpc('speech:status')).sessionId,before.sessionId);
    assert.equal((await worker.evaluate(()=>chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']}))).length,1);
    await rpc('speech:stop');
    await page.evaluate(()=>{document.querySelector('video')?.remove();const video=document.createElement('video');video.style.cssText='width:720px;height:405px;background:#202438';document.body.prepend(video);});
  });
  await step('Repeated VOD seeks reset recognition once, discard old translations and preserve capture',async()=>{
    await page.locator('#silent-audio').click();await activate();await rpc('speech:start');await until(async()=>(await rpc('speech:status')).state==='active'&&await captionHas('字幕操作'));assert.ok(!(await captionTexts()).some(t=>t.includes('暂停滚动仍在采集和计费')));
    const before=await rpc('speech:status'),connections=mock.stats.authorized;
    translationDelay=1200;const requestCount=requests.length;
    mock.emit({type:'conversation.item.input_audio_transcription.completed',item_id:'pre-seek',transcript:'検証旧位置。'});
    await until(()=>requests.length>requestCount);
    await page.locator('video').evaluate(v=>{v.dispatchEvent(new Event('seeking'));v.dispatchEvent(new Event('seeked'));v.dispatchEvent(new Event('seeking'));});
    await until(async()=>(await rpc('speech:status')).resumePending===true);
    const pausedFrames=mock.stats.frames;await new Promise(r=>setTimeout(r,700));assert.equal(mock.stats.frames,pausedFrames);assert.equal(mock.stats.authorized,connections);
    assert.equal((await worker.evaluate(()=>chrome.tabCapture.getCapturedTabs()))[0].status,'active');
    translationDelay=0;await page.locator('video').evaluate(v=>v.dispatchEvent(new Event('seeked')));
    await until(async()=>{const s=await rpc('speech:status');return s.state==='active'&&s.recognitionId!==before.recognitionId&&mock.stats.frames>pausedFrames;});
    assert.equal(mock.stats.authorized,connections+1);assert.equal((await rpc('speech:status')).sessionId,before.sessionId);
    await new Promise(r=>setTimeout(r,1500));assert.ok(!(await captionTexts()).some(t=>t.includes('旧位置')));
  });
  await step('Switching videos still stops explicitly; manual stop removes the overlay',async()=>{
    await rpc('speech:start');await until(async()=>(await rpc('speech:status')).state==='active');await page.locator('video').evaluate(v=>v.remove());
    await until(async()=>(await rpc('speech:status')).state==='stopped'&&/视频已切换/.test((await rpc('speech:status')).message));
    await until(async()=>(await captionTexts()).some(t=>t.includes('开始实时翻译')));assert.equal(await page.locator('[data-si-owned=video]').count(),1);
    await page.evaluate(()=>{const video=document.createElement('video');video.style.cssText='width:720px;height:405px;background:#202438';document.body.prepend(video);});
    await rpc('speech:start');await until(async()=>(await rpc('speech:status')).state==='active');await rpc('speech:stop');await new Promise(r=>setTimeout(r,400));assert.equal(await page.locator('[data-si-owned=video]').count(),0);
  });
  await step('Provider error stops recording and clears credentials and exposes a useful message',async()=>{
    await page.locator('#silent-audio').click();await activate();await rpc('speech:start');await until(async()=> (await rpc('speech:status')).state==='active');mock.emit({type:'error',error:{message:'must-not-display-secret'}});await until(async()=> (await rpc('speech:status')).state==='error');assert.ok(!(await rpc('speech:status')).message.includes('must-not-display-secret'));assert.equal((await worker.evaluate(()=>chrome.declarativeNetRequest.getSessionRules())).length,0);
  });
  await step('The video stop control also stops the audio session instead of only hiding its captions',async()=>{
    await activate();await rpc('speech:start');await until(async()=> (await rpc('speech:status')).state==='active');await rpc('video:action',{action:'stop'});assert.equal((await rpc('speech:status')).state,'stopped');assert.equal((await worker.evaluate(()=>chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']}))).length,0);
  });
  await step('Streaming settings generate regional workspace addresses, validate missing workspace, and preserve the key when switching models',async()=>{
    const authorized=mock.stats.authorized;await ui.locator('#speech-endpoint').fill('wss://dashscope.aliyuncs.com/api-ws/v1/realtime');await ui.locator('#speech-endpoint').press('Tab');await ui.locator('#speech-model').fill('qwen-audio-3.1-asr-flash-streaming');await ui.locator('#speech-model').press('Tab');await ui.locator('#speech-save').click();await until(async()=>/Workspace ID/.test(await ui.locator('#speech-feedback').textContent()));assert.equal(mock.stats.authorized,authorized);
    await ui.locator('#speech-region').selectOption('ap-southeast-1');await ui.locator('#speech-workspace').fill('workspace-test');assert.equal(await ui.locator('#speech-endpoint').inputValue(),'wss://workspace-test.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/inference');
    await ui.locator('#speech-model').fill('qwen3-asr-flash-realtime');await ui.locator('#speech-model').press('Tab');assert.ok((await ui.locator('#speech-endpoint').inputValue()).endsWith('/realtime'));assert.equal(await ui.locator('#speech-key').inputValue(),'test-speech-key');
    await ui.locator('#speech-model').fill('qwen-audio-3.1-asr-flash-streaming');await ui.locator('#speech-model').press('Tab');await ui.locator('#speech-endpoint').fill(origin.replace('http:','ws:')+'/api-ws/v1/inference');await ui.locator('#speech-context').fill('出演者は山田太郎です。');await ui.locator('#speech-save').click();await until(async()=>(await rpc('speech:settings-get')).model==='qwen-audio-3.1-asr-flash-streaming');assert.equal((await rpc('speech:settings-get')).endpoint,origin.replace('http:','ws:')+'/api-ws/v1/inference');assert.equal(mock.stats.authorized,authorized);glossaryPromptAt=prompts.length;
    await ui.screenshot({path:'artifacts/streaming-settings.png'});
  });
  await step('Streaming connection test uses run-task and finish-task with exact websocket auth and sends no audio',async()=>{
    mock.setReadyDelay(250);const frames=mock.stats.frames,started=mock.stats.streamingStarts,finished=mock.stats.streamingFinishes;await rpc('speech:test');await until(async()=>(await rpc('speech:status')).state==='stopped');await until(()=>mock.stats.streamingFinishes>finished);
    assert.match((await rpc('speech:status')).message,/连接成功/);assert.equal(mock.stats.frames,frames);assert.equal(mock.stats.streamingStarts,started+1);assert.equal(mock.stats.urls.at(-1),'/api-ws/v1/inference');assert.deepEqual(mock.stats.lastRun.payload.parameters.language_hints,['ja']);assert.equal(mock.stats.lastRun.payload.parameters.max_sentence_silence,600);assert.equal(mock.stats.lastRun.payload.input.context[0].content[0].text,'出演者は山田太郎です。');assert.equal((await worker.evaluate(()=>chrome.declarativeNetRequest.getSessionRules())).length,0);
  });
  await step('Frames captured before streaming ready are flushed afterwards and capped at about two seconds',async()=>{
    const premature=mock.stats.prematureFrames,readyMark=mock.stats.lastReadyAt,frames=mock.stats.frames;
    mock.setReadyDelay(4500);
    try{
      await page.locator('#silent-audio').click();await activate();await rpc('speech:start');
      await until(()=>mock.stats.lastReadyAt>readyMark&&mock.stats.frames>frames);
      await new Promise(r=>setTimeout(r,1200));
      assert.equal(mock.stats.prematureFrames,premature);
      // 100 ms frames. The cap is 20; the next ~1s of live audio is still inside this opening window.
      console.log(`opening buffer: ${mock.stats.openingFrames} frames, ${mock.stats.openingBytes} bytes`);
      assert.ok(mock.stats.openingFrames>=20&&mock.stats.openingFrames<=36,`opening burst ${mock.stats.openingFrames} frames is outside about 2s plus the observation window`);
      assert.ok(mock.stats.openingBytes>=20*3200&&mock.stats.openingBytes<=36*3200,`opening PCM bytes ${mock.stats.openingBytes}`);
      await rpc('speech:stop');
      const stoppedFrames=mock.stats.frames,stoppedPremature=mock.stats.prematureFrames;
      mock.setReadyDelay(8000);await rpc('speech:start');await new Promise(r=>setTimeout(r,700));await rpc('speech:stop');await new Promise(r=>setTimeout(r,400));
      assert.equal(mock.stats.frames,stoppedFrames);assert.equal(mock.stats.prematureFrames,stoppedPremature);
    }finally{mock.setReadyDelay(0);await rpc('speech:stop').catch(()=>{});}
  });
  await step('Streaming captures real binary PCM only after task-started and exposes timestamps and cumulative usage',async()=>{
    const binary=mock.stats.binaryFrames,legacy=mock.stats.legacyFrames;await activate();await rpc('speech:start');await until(async()=> (await rpc('speech:status')).lastTranslation==='大家好。'&&!!(await rpc('speech:status')).asrUsage);
    assert.ok(prompts.slice(glossaryPromptAt).some(text=>text.includes('Speech terms')&&text.includes('出演者は山田太郎です。')));assert.equal((await rpc('speech:diagnostics')).settings?.terms,true);
    assert.ok(mock.stats.binaryFrames>binary);assert.equal(mock.stats.legacyFrames,legacy);assert.equal(mock.stats.prematureFrames,0);assert.equal(mock.stats.protocolErrors,0);assert.deepEqual((await rpc('speech:status')).sourceTime,{beginMs:0,endMs:1800});assert.deepEqual((await rpc('speech:status')).asrUsage,{inputTokens:85,outputTokens:6,totalTokens:91});
    const unauthorized=mock.stats.unauthorized;await page.evaluate(url=>new Promise(resolve=>{const ws=new WebSocket(url);ws.onerror=()=>resolve();ws.onopen=()=>{ws.close();resolve();};}),origin.replace('http:','ws:')+'/api-ws/v1/inference');assert.equal(mock.stats.unauthorized,unauthorized+1);
    mock.emitStreaming({heartbeat:true,sentence_id:0,text:'must-not-display'},{input_tokens:85,output_tokens:6});await new Promise(r=>setTimeout(r,1100));assert.equal((await rpc('speech:status')).lastSource,'皆さん、こんにちは。');assert.equal((await rpc('speech:status')).asrUsage.totalTokens,91);
    await activate();await popup.reload();await until(async()=>await popup.locator('#speech-usage').isVisible());assert.match(await popup.locator('#speech-usage').textContent(),/输入 85/);await page.screenshot({path:'artifacts/streaming-captions.png'});
  });
  await step('Streaming partial snapshots never send draft words and stable prefixes are not retransmitted on sentence completion',async()=>{
    const before=requests.length;mock.emitStreaming({sentence_id:2,begin_time:1900,end_time:null,sentence_end:false,text:'検証の未確認の途中結果です。',words:[{text:'検証の未確認の途中結果です。',fixed:false}]});
    // Default sentence mode keeps the previous paired bilingual sentence steady without flashing unconfirmed drafts.
    await new Promise(r=>setTimeout(r,300));
    assert.ok(!(await captionTexts()).join('\n').includes('検証の未確認の途中結果です。'));
    assert.ok((await captionTexts()).join('\n').includes('大家好。'));
    // Switching to live mode exposes the decoupled real-time ASR original track immediately with zero translation requests.
    await rpc('caption:save',{patch:{readingMode:'live'}});
    await until(async()=>{const joined=(await captionTexts()).join('\n');return joined.includes('検証の未確認の途中結果です。')&&joined.includes('大家好。');});
    await new Promise(r=>setTimeout(r,2000));assert.equal(requests.length,before);
    mock.emitStreaming({sentence_id:2,begin_time:1900,end_time:null,sentence_end:false,text:'検証の前半です。未確認の後半',words:[{text:'検証の前半です。',fixed:true},{text:'未確認の後半',fixed:false}]});await until(async()=>(await rpc('speech:status')).lastTranslation==='译：検証の前半です。');
    await until(async()=>(await captionTexts()).join('').includes('未確認の後半'));
    mock.emitStreaming({sentence_id:2,begin_time:1900,end_time:4300,sentence_end:true,text:'検証の前半です。検証の後半です。'},{input_tokens:500,output_tokens:20});await until(async()=>(await rpc('speech:status')).lastTranslation==='译：検証の後半です。');assert.deepEqual(requests.slice(before).flatMap(b=>b.flatMap(x=>x.segments.map(s=>s.text))),['検証の前半です。','検証の後半です。']);await until(async()=>(await rpc('speech:status')).asrUsage.inputTokens===500);
  });
  await step('Streaming fixed tails, absent fixed markers and punctuation corrections cannot replay completed speech',async()=>{
    const before=requests.length,prefix='検証の途中の言葉を詳しく紹介します',suffix='検証の新しい内容です。';
    mock.emitStreaming({sentence_id:70,sentence_end:false,text:prefix,words:[{text:prefix,fixed:true}]});
    await until(async()=>(await rpc('speech:status')).lastTranslation==='译：'+prefix);
    mock.emitStreaming({sentence_id:70,sentence_end:false,text:prefix+suffix});
    mock.emitStreaming({sentence_id:70,sentence_end:true,text:prefix+'、'+suffix});
    await until(async()=>(await rpc('speech:status')).lastTranslation==='译：'+suffix);
    assert.deepEqual(requests.slice(before).flatMap(b=>b.flatMap(x=>x.segments.map(s=>s.text))),[prefix,suffix]);
    await until(async()=>(await captionCard())?.target===translatedText(prefix)+translatedText(suffix));
    assert.equal((await captionCard()).previous,translatedText('検証の後半です。'));
  });
  await step('Streaming reconnect starts a new task, ignores old task results, and adds cumulative usage without double counting',async()=>{
    const old=mock.stats.lastRun.header.task_id,started=mock.stats.streamingStarts;mock.disconnect();await until(()=>mock.stats.streamingStarts>started);await until(async()=>(await rpc('speech:status')).lastTranslation==='大家好。'&&(await rpc('speech:status')).asrUsage.inputTokens===585);assert.notEqual(mock.stats.lastRun.header.task_id,old);
    mock.emit({header:{task_id:old,event:'task-failed',error_message:'must-not-display-secret'},payload:{}});await new Promise(r=>setTimeout(r,300));assert.equal((await rpc('speech:status')).state,'active');assert.equal(mock.stats.protocolErrors,0);
  });
  await step('Streaming task failure stops audio and removes authorization without exposing provider errors',async()=>{
    mock.emit({header:{task_id:mock.stats.lastRun.header.task_id,event:'task-failed',error_message:'must-not-display-secret'},payload:{}});await until(async()=>(await rpc('speech:status')).state==='error');assert.ok(!(await rpc('speech:status')).message.includes('must-not-display-secret'));assert.equal((await worker.evaluate(()=>chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']}))).length,0);assert.equal((await worker.evaluate(()=>chrome.declarativeNetRequest.getSessionRules())).length,0);
  });
  await step('Switching back to the existing model restores its wire protocol and still stops all resources',async()=>{
    const s=await rpc('speech:settings-get');await rpc('speech:settings-save',{settings:{...s,model:'qwen3-asr-flash-realtime'}});assert.equal((await rpc('speech:settings-get')).endpoint,ws);const frames=mock.stats.legacyFrames,binary=mock.stats.binaryFrames;
    await activate();await rpc('speech:start');await until(async()=>(await rpc('speech:status')).lastTranslation==='大家好。');assert.ok(mock.stats.legacyFrames>frames);assert.equal(mock.stats.binaryFrames,binary);await rpc('speech:stop');assert.equal(mock.stats.prematureFrames,0);assert.equal(mock.stats.protocolErrors,0);
  });
  await step('Sentence mode keeps SSE transport and paints only the completed translation',async()=>{
    await rpc('caption:save',{patch:{readingMode:'sentence'}});
    const settings=await rpc('settings:get');settings.profiles[0].stream=true;await rpc('settings:save',{settings});
    await rpc('cache:clear');await activate();await page.bringToFront();
    const count=streamTimings.length;
    await rpc('speech:start');
    await until(()=>streamTimings.length>count&&streamTimings.at(-1).firstAt);
    await new Promise(r=>setTimeout(r,350));
    assert.equal(streamTimings.at(-1).doneAt,0);
    assert.equal((await captionCard()).target,'');
    await until(async()=>(await captionCard())?.target==='大家好。');
    assert.ok(streamTimings.at(-1).doneAt);
    await rpc('speech:stop');await rpc('cache:clear');
  });
  await step('Live mode keeps SSE transport, streams ASR source text, and paints only complete whole-line translations',async()=>{
    await rpc('caption:save',{patch:{readingMode:'live'}});
    const settings=await rpc('settings:get');settings.profiles[0].stream=true;await rpc('settings:save',{settings});await until(async()=>await popup.locator('#speech-stream-warning').isHidden());const speech=await rpc('speech:settings-get');await rpc('speech:settings-save',{settings:{...speech,model:'qwen-audio-3.1-asr-flash-streaming'}});await rpc('speech:diagnostics-clear');await activate();await page.bringToFront();
    const count=streamTimings.length;
    await rpc('speech:start');
    await until(()=>streamTimings.length>count&&streamTimings.at(-1).firstAt);
    await new Promise(r=>setTimeout(r,350));
    assert.equal(streamTimings.at(-1).doneAt,0);
    assert.equal((await captionCard()).target,'','Live mode must not render partial streamed translations');
    assert.ok(!(await captionTexts()).join('\n').includes('must-not-show-reasoning'));
    await until(async()=>(await rpc('speech:status')).completed===1&&(await captionCard())?.target==='大家好。');
    assert.ok(streamTimings.at(-1).doneAt);
    await until(async()=>(await rpc('speech:diagnostics')).metrics.firstPaintMs?.samples>0);const d=await rpc('speech:diagnostics'),row=d.rows[0];assert.equal(row.streaming,true);
    await writeFile('artifacts/live-latency.json',JSON.stringify({fixture:'local mock ASR and chunked text API; not real service latency',diagnostics:d,streamTimings},null,2));
  });
  await step('Reading controls preserve the current sentence while new translations arrive and allow reviewing the previous caption',async()=>{
    await page.evaluate(()=>{globalThis.pageClicks=0;document.body.addEventListener('click',()=>globalThis.pageClicks++);});
    const end=mock.stats.audioMs;await new Promise(r=>setTimeout(r,120));mock.emitStreaming({sentence_id:20,begin_time:0,end_time:end,sentence_end:true,text:'閲読一。'});
    await until(async()=>(await captionTexts()).includes(translatedText('閲読一。')));assert.ok(!(await captionTexts()).some(t=>t.includes('暂停滚动仍在采集和计费')));assert.match(await popup.locator('#caption-pause-note').textContent()??'',/不会停止采集和计费/);await captionClick('字幕操作');assert.ok((await captionTexts()).some(t=>t.includes('暂停滚动仍在采集和计费')));await captionClick('暂停字幕滚动');mock.emitStreaming({sentence_id:21,begin_time:end,end_time:mock.stats.audioMs,sentence_end:true,text:'閲読二。'});await until(async()=>(await rpc('speech:status')).lastTranslation===translatedText('閲読二。'));
    assert.ok((await captionTexts()).includes(translatedText('閲読一。')));assert.ok(!(await captionTexts()).includes(translatedText('閲読二。')));await captionClick('回到最新');await until(async()=>(await captionTexts()).includes(translatedText('閲読二。')));assert.equal((await captionCard()).previous,translatedText('閲読一。'));await captionClick('上一条译文');assert.ok((await captionTexts()).includes(translatedText('閲読一。')));await page.screenshot({path:'artifacts/live-reading-controls.png'});await captionClick('回到最新');
    const d=await rpc('speech:diagnostics');assert.ok(d.metrics.asrMs?.samples>0);assert.ok(d.metrics.displayWaitMs?.samples>0);assert.equal(await page.evaluate(()=>globalThis.pageClicks),0);
  });
  await step('Balanced mode protects reading time while live mode switches immediately once a translation finishes',async()=>{
    await rpc('caption:save',{patch:{readingMode:'balanced'}});await rpc('cache:clear');
    const done=(await rpc('speech:status')).completed;
    mock.emitStreaming({sentence_id:40,begin_time:0,end_time:mock.stats.audioMs,sentence_end:true,text:longSource});
    // In balanced mode, the just-shown current sentence stays readable instead of being evicted within 200 ms.
    await new Promise(r=>setTimeout(r,500));
    assert.ok((await captionTexts()).includes(translatedText('閲読二。')));
    assert.ok((await captionTexts()).includes('閲読二。'),'the original stays paired with the held translation');
    assert.ok(!(await captionTexts()).includes(longSource),'balanced mode must not show the next source early');
    await until(async()=>(await rpc('speech:status')).completed>done);
    await until(async()=>(await captionTexts()).some(t=>t.includes('正在生成的中文字幕')));
    assert.equal((await captionCard()).previous,translatedText('閲読二。'));
    // Live mode keeps streaming original preview while still rendering the completed translation as a whole line.
    await rpc('caption:save',{patch:{readingMode:'live'}});await rpc('cache:clear');
    const liveDone=(await rpc('speech:status')).completed;
    const beforeStream=streamTimings.length;
    mock.emitStreaming({sentence_id:401,begin_time:0,end_time:mock.stats.audioMs,sentence_end:true,text:longSource});
    await until(()=>streamTimings.length>beforeStream&&streamTimings.at(-1).firstAt);
    await new Promise(r=>setTimeout(r,200));
    assert.equal((await rpc('speech:status')).completed,liveDone);
    assert.ok(!(await captionTexts()).some(t=>t.includes('末页新字')),'live mode must wait for the full translation instead of painting partial fragments');
    await until(async()=>(await rpc('speech:status')).completed>liveDone);
    await until(async()=>(await captionTexts()).some(t=>t.includes('正在生成的中文字幕')));
    // Restore the predecessor expected by the subsequent error-retention test.
    mock.emitStreaming({sentence_id:41,begin_time:0,end_time:mock.stats.audioMs,sentence_end:true,text:'閲読二。'});
    await until(async()=>(await captionTexts()).includes(translatedText('閲読二。')));
  });
  await step('A failed translation never flashes partial output and leaves the previous completed subtitle readable',async()=>{
    await rpc('caption:save',{patch:{readingMode:'live'}});mock.emitStreaming({sentence_id:42,begin_time:0,end_time:mock.stats.audioMs,sentence_end:true,text:'検証失敗。'});await until(async()=>(await rpc('speech:status')).message.includes('文字翻译失败'));assert.ok(!(await captionTexts()).some(t=>t.includes('需要撤回')));assert.ok((await captionTexts()).includes(translatedText('閲読二。')));assert.ok((await rpc('speech:diagnostics')).rows.some(r=>r.outcome==='failed'));
  });
  await step('Worker restart cancels an in-flight translation cleanly and new subtitles still display',async()=>{
    const beforeStream=streamTimings.length;
    mock.emitStreaming({sentence_id:24,begin_time:0,end_time:mock.stats.audioMs,sentence_end:true,text:'検証中断。'});await until(()=>streamTimings.length>beforeStream&&streamTimings.at(-1).firstAt);
    const cdp=await context.newCDPSession(ui),versions=new Map();cdp.on('ServiceWorker.workerVersionUpdated',e=>{for(const v of e.versions)versions.set(v.versionId,v);});await cdp.send('ServiceWorker.enable');await until(()=>[...versions.values()].some(v=>v.scriptURL===worker.url()));const version=[...versions.values()].find(v=>v.scriptURL===worker.url()),backgroundUrl=worker.url();await cdp.send('ServiceWorker.stopWorker',{versionId:version.versionId});await rpc('speech:status');worker=context.serviceWorkers().find(w=>w.url()===backgroundUrl)??worker;
    mock.emitStreaming({sentence_id:25,begin_time:0,end_time:mock.stats.audioMs,sentence_end:true,text:'検証復帰。'});await until(async()=>(await rpc('speech:status')).lastTranslation===translatedText('検証復帰。')&&(await captionTexts()).includes(translatedText('検証復帰。')));await cdp.detach();
  });
  await step('ASR reconnect cancels in-flight translation so an interrupted request cannot block later subtitles',async()=>{
    const beforeStream=streamTimings.length;
    mock.emitStreaming({sentence_id:26,begin_time:0,end_time:mock.stats.audioMs,sentence_end:true,text:'検証再接続。'});await until(()=>streamTimings.length>beforeStream&&streamTimings.at(-1).firstAt);const started=mock.stats.streamingStarts;mock.disconnect();await until(()=>mock.stats.streamingStarts>started);await until(async()=>(await rpc('speech:status')).lastTranslation==='大家好。'&&(await captionTexts()).includes('大家好。'));assert.ok(!(await captionTexts()).some(t=>t.includes('再接続')));assert.ok((await rpc('speech:diagnostics')).rows.some(r=>r.outcome==='cancelled'));
  });
  await step('Local diagnostic export omits all text, audio, credentials and URLs; stopping cancels in-flight translations',async()=>{
    await activate();await popup.reload();await popup.locator('#speech-diagnostics summary').click();await until(async()=>(await popup.locator('#speech-diagnostics-text').textContent()).includes('P50'));const download=popup.waitForEvent('download');await popup.locator('#speech-diagnostics-export').click();const file=await download;await file.saveAs('artifacts/exported-latency.json');const raw=await readFile('artifacts/exported-latency.json','utf8');for(const secret of ['test-speech-key','test-text-key',origin,'皆さん','第一句字幕','sourceEndAt','山田太郎','apiKey','dashscope'])assert.ok(!raw.includes(secret),'Diagnostic leak: '+secret);
    const exported=JSON.parse(raw);assert.equal(typeof exported.outcomes?.completed,'number');assert.equal(exported.settings?.language,'ja');assert.equal(exported.settings?.textStream,true);assert.equal(exported.settings?.readingMode,'live');assert.equal(exported.settings?.terms,true);assert.equal(exported.policy?.skipAfterMs,12000);assert.equal(exported.policy?.silenceDurationMs,600);
    const beforeStream=streamTimings.length;
    await activate();await page.bringToFront();mock.emitStreaming({sentence_id:23,begin_time:0,end_time:mock.stats.audioMs,sentence_end:true,text:'検証停止。'});await until(()=>streamTimings.length>beforeStream&&streamTimings.at(-1).firstAt);await rpc('speech:stop');await new Promise(r=>setTimeout(r,1300));assert.equal(await page.locator('[data-si-owned=video]').count(),0);assert.ok(streamTimings.some(t=>t.cancelled));await rpc('speech:diagnostics-clear');assert.equal((await rpc('speech:diagnostics')).samples,0);
  });
  await step('YouTube controls start/stop authorized audio, restore state on reload and cannot control another tab',async()=>{
    // This suite supplies an invocation grant via the isolated allowlist. browser.mjs separately tests the ungranted path.
    const html='<!doctype html><html><head><meta charset="utf-8"></head><body><div id="movie_player" style="width:720px"><video style="width:720px;height:405px;background:#202438"></video><div class="ytp-right-controls" style="height:48px;text-align:right;background:#202438"></div></div></body></html>';
    await context.route('https://www.youtube.com/watch*',route=>route.fulfill({contentType:'text/html',body:html}));
    await page.goto('https://www.youtube.com/watch?v=speech-controls');await activate();
    const controls=page.locator('#si-player-controls'),toggle=controls.locator('#toggle'),button=controls.locator('#speech');
    await toggle.click();await until(async()=>await button.isEnabled());const before=mock.stats.authorized;assert.equal((await rpc('speech:status')).state,'stopped');
    await button.click();await until(async()=> (await rpc('speech:status')).state==='active');assert.ok(mock.stats.authorized>before);assert.equal(await button.getAttribute('aria-checked'),'true');
    const session=(await rpc('speech:status')).sessionId;
    const recognition=(await rpc('speech:status')).recognitionId,connections=mock.stats.authorized;
    await page.evaluate(()=>{location.hash='chapter';});
    await page.waitForURL('**#chapter');
    await new Promise(r=>setTimeout(r,350));
    assert.equal((await rpc('speech:status')).recognitionId,recognition);
    assert.equal(mock.stats.authorized,connections);
    // No page message may borrow the sender's permissions to act on the tabId in its payload.
    const other=await context.newPage();await other.goto('https://www.youtube.com/watch?v=other');
    const otherId=await worker.evaluate(async()=> (await chrome.tabs.query({url:'https://www.youtube.com/watch?v=other'}))[0].id);
    await worker.evaluate(id=>chrome.tabs.update(id,{active:true}),otherId);
    for(const action of ['start','stop']){
      await rpc('video:action',{action});
      const live=await rpc('speech:status');
      assert.equal(live.state,'active');assert.equal(live.sessionId,session);assert.equal(live.recognitionId,recognition);
    }
    const response=await worker.evaluate(async({otherId,tabId})=>(await chrome.scripting.executeScript({target:{tabId:otherId},func:tabId=>chrome.runtime.sendMessage({type:'player:action',mode:'speech',action:'stop',tabId}),args:[tabId]}))[0].result,{otherId,tabId});
    assert.equal(response.ok,false);assert.match(response.error,/其他标签页/);assert.equal((await rpc('speech:status')).sessionId,session);await other.close();
    await activate();await page.reload();await until(async()=> (await rpc('speech:status')).state==='active'&&await toggle.getAttribute('data-active')==='true');
    assert.equal((await rpc('speech:status')).sessionId,session);await toggle.click();await until(async()=>await button.getAttribute('aria-checked')==='true');
    await button.click();await until(async()=>(await rpc('speech:status')).state==='stopped');assert.equal(await page.locator('[data-si-owned=video]').count(),0);
    assert.equal((await worker.evaluate(()=>chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']}))).length,0);
    await rpc('speech:start');await until(async()=>await toggle.getAttribute('data-active')==='true');await rpc('speech:stop');await until(async()=>await toggle.getAttribute('data-active')==='false');
    await context.unroute('https://www.youtube.com/watch*');
  });
  assert.equal(mock.stats.nonzero,false);assert.deepEqual(errors,[]);await writeFile('artifacts/speech-tests.json',JSON.stringify({passed:results.length,tests:results,replayMetrics,audioVerification:'muted real tabCapture with silent PCM; nonzero processing separately verified in OfflineAudioContext without an output device',metrics:{frames:mock.stats.frames,audioBytes:mock.stats.audioBytes,nonzero:mock.stats.nonzero}},null,2));
}catch(error){await writeFile('artifacts/speech-tests.json',JSON.stringify({passed:results.length,tests:results,error:error.stack,state:await rpc('speech:status'),metrics:mock.stats,errors},null,2));throw error;}
finally{await context.close();mock.close();await new Promise(resolve=>server.close(resolve));}
