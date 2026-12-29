import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import http from 'node:http';
import {readFile,writeFile,mkdir,cp} from 'node:fs/promises';
import path from 'node:path';
import {performance} from 'node:perf_hooks';

const root=process.cwd(),results=[],requests=[];
const pkgVersion=JSON.parse(await readFile('package.json','utf8')).version;
let behavior='normal',delay=0;
const fixture=await readFile('tests/fixtures/article.html','utf8');
const selectionFixture=await readFile('tests/fixtures/selection.html','utf8');
const videoFixture=await readFile('tests/fixtures/video.html','utf8');
const silence=Buffer.alloc(44+120*8000*2);silence.write('RIFF');silence.writeUInt32LE(silence.length-8,4);silence.write('WAVEfmt ',8);silence.writeUInt32LE(16,16);silence.writeUInt16LE(1,20);silence.writeUInt16LE(1,22);silence.writeUInt32LE(8000,24);silence.writeUInt32LE(16000,28);silence.writeUInt16LE(2,32);silence.writeUInt16LE(16,34);silence.write('data',36);silence.writeUInt32LE(silence.length-44,40);
const vtt='WEBVTT\n\n00:00.000 --> 00:05.000\nHello world.\n\n00:05.000 --> 00:10.000\nSecond subtitle.\n\n00:10.000 --> 00:15.000\nEnglish and 日本語 mixed.\n\n01:00.000 --> 01:05.000\nA late subtitle.\n';
const dictionary={'Hello world.':'你好，世界。','English and 日本語 mixed.':'英语和日语混合。','This is the selected sentence.':'这是选中的句子。','Original content.':'原始内容。','New dynamic content.':'动态新增内容。','Updated by the website.':'网站更新了内容。','Read ':'阅读','documentation':'文档',' carefully.':'时请仔细。'};
const server=http.createServer(async(req,res)=>{
  if(req.url==='/silence.wav'){res.setHeader('Content-Type','audio/wav');res.setHeader('Accept-Ranges','bytes');const match=req.headers.range?.match(/bytes=(\d+)-(\d*)/);if(match){const start=Number(match[1]),end=match[2]?Math.min(Number(match[2]),silence.length-1):silence.length-1;res.writeHead(206,{'Content-Range':`bytes ${start}-${end}/${silence.length}`,'Content-Length':end-start+1});res.end(silence.subarray(start,end+1));}else res.end(silence);return;}
  if(req.url==='/subtitles.vtt'){res.setHeader('Content-Type','text/vtt; charset=utf-8');res.end(vtt);return;}
  if(req.url==='/v1/chat/completions'){
    let body='';for await(const chunk of req)body+=chunk;const input=JSON.parse(body);
    if(String(input.messages?.[0]?.content??'').includes('translation context brief')){
      const draftJson=JSON.stringify({name:'乐队纪录片',background:'这是一部关于日本四人摇滚乐队「星海乐队」的巡演纪录片，成员包括主唱小葵与吉他手阿明。',style:'documentary',terms:'Starry Sea=星海乐队\nSoundcheck=试音'});
      if(input.stream){
        res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
        res.end(`data: ${JSON.stringify({choices:[{delta:{content:draftJson},finish_reason:'stop'}]})}\n\ndata: {"choices":[],"usage":{"prompt_tokens":60,"completion_tokens":40}}\n\ndata: [DONE]\n\n`);
      }else{
        res.writeHead(200,{'Content-Type':'application/json'});
        res.end(JSON.stringify({choices:[{message:{content:draftJson}}],usage:{prompt_tokens:60,"completion_tokens":40}}));
      }
      return;
    }
    const blocks=JSON.parse(input.messages[1].content).blocks;requests.push({input,blocks,at:Date.now()});
    if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
    if(behavior==='auth'){res.writeHead(401);res.end('private diagnostic');return;}
    let segments=blocks.flatMap(b=>b.segments).map(s=>({id:s.id,text:behavior==='absorb'&&s.text==='Read '?'':behavior==='absorb'&&s.text==='documentation'?'仔细阅读文档':(dictionary[s.text]??(behavior==='html'?'<img src=x onerror="window.hacked=true">':'译：'+s.text))}));
    if(behavior==='invalid')segments=segments.slice(1);
    const truncated=behavior==='truncate'&&segments.length>6;
    const content=truncated?'{"segments":[':JSON.stringify({segments});
    if(input.stream){res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
      for(let i=0;i<content.length;i+=17){res.write(`data: ${JSON.stringify({choices:[{delta:{content:content.slice(i,i+17)}}]})}\n\n`);}
      if(segments[0]?.text==='译：Whole line from SSE.')await new Promise(r=>setTimeout(r,700));
      res.end(`data: ${JSON.stringify({choices:[{delta:{},finish_reason:truncated?'length':'stop'}]})}\n\ndata: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":50}}\n\ndata: [DONE]\n\n`);
    }else{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{message:{content}}],usage:{prompt_tokens:100,completion_tokens:50}}));}
    return;
  }
  res.setHeader('Content-Type','text/html; charset=utf-8');res.end(req.url?.startsWith('/video')?videoFixture:req.url?.startsWith('/selection')?selectionFixture:fixture);
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const origin=`http://127.0.0.1:${server.address().port}`;
await mkdir('artifacts',{recursive:true});
// Load a copy of the production extension in an isolated profile; all fixtures and API calls stay on loopback.
const testExtension=path.join(root,'artifacts','test-extension');await cp('dist',testExtension,{recursive:true});
const context=await chromium.launchPersistentContext(path.join(root,'artifacts',`browser-profile-${Date.now()}`),{
  channel:'chromium',headless:true,viewport:{width:1280,height:900},args:['--mute-audio','--disable-gpu','--disable-background-networking',`--disable-extensions-except=${testExtension}`,`--load-extension=${testExtension}`]
});
const browserErrors=[];context.on('page',page=>page.on('pageerror',error=>browserErrors.push(error.message)));
let worker=context.serviceWorkers()[0]??await context.waitForEvent('serviceworker');const extensionId=new URL(worker.url()).host;
const ui=await context.newPage();await ui.goto(`chrome-extension://${extensionId}/options.html`);
const page=await context.newPage();await page.goto(`${origin}/article`);
const popup=await context.newPage();await popup.goto(`chrome-extension://${extensionId}/popup.html`);
const tabId=await worker.evaluate(async(url)=>(await chrome.tabs.query({url:url+'/*'}))[0].id,origin);
async function rpc(type,extra={}){return ui.evaluate(async({type,extra})=>{const result=await chrome.runtime.sendMessage({type,...extra});if(!result.ok)throw new Error(result.error);return result.data;},{type,extra});}
async function activate(){await worker.evaluate(id=>chrome.tabs.update(id,{active:true}),tabId);}
async function isInjected(){const result=await worker.evaluate(id=>chrome.scripting.executeScript({target:{tabId:id},func:()=>!!globalThis.__siTranslate}),tabId);return result[0]?.result;}
async function act(action){await activate();return rpc('tab:action',{action});}
async function displayPage(display){return worker.evaluate(({id,display})=>chrome.tabs.sendMessage(id,{type:'page:display',display},{frameId:0}),{id:tabId,display});}
async function status(){return worker.evaluate(id=>chrome.tabs.sendMessage(id,{type:'page:get-status'},{frameId:0}),tabId);}
async function until(predicate,timeout=12000){const start=performance.now();while(performance.now()-start<timeout){if(await predicate())return;await new Promise(resolve=>setTimeout(resolve,60));}throw new Error('Condition timed out');}
async function complete(){await until(async()=>['watching','done'].includes((await status()).state));}
async function step(name,fn){const start=performance.now();await fn();results.push({name,passed:true,ms:Math.round(performance.now()-start)});console.log(`PASS ${name}`);}
async function dragSelection(selector,start=0,end,backward=false){
  await page.keyboard.press('Escape');await page.locator(selector).scrollIntoViewIfNeeded();
  const points=await page.locator(selector).evaluate((el,{start,end})=>{
    // Start a fresh selection rather than initiating the browser's native drag of already-selected text.
    getSelection().removeAllRanges();
    const node=el.firstChild;end??=node.length;const range=document.createRange();
    range.setStart(node,start);range.setEnd(node,start+1);const first=range.getBoundingClientRect();
    range.setStart(node,end-1);range.setEnd(node,end);const last=range.getBoundingClientRect();
    return {start:{x:first.left+.25,y:(first.top+first.bottom)/2},end:{x:last.right-.25,y:(last.top+last.bottom)/2}};
  },{start,end});
  const from=backward?points.end:points.start,to=backward?points.start:points.end;
  await page.mouse.move(from.x,from.y);await page.mouse.down();await page.mouse.move(to.x,to.y,{steps:12});await page.mouse.up();
  return {from,to};
}
async function assertSelectionPosition(selector,backward=false){
  await until(async()=>await page.locator('[data-si-owned=panel]').count()===1);
  const expected=await page.locator(selector).evaluate((el,backward)=>{
    const root=el.getRootNode(),selection=root instanceof ShadowRoot?root.getSelection():getSelection();
    const rects=[...selection.getRangeAt(0).getClientRects()].filter(r=>r.width>0&&r.height>0&&r.bottom>0&&r.top<innerHeight);
    return (backward?rects[0]:rects.at(-1)).toJSON();
  },backward);
  await until(async()=>{
    const box=await page.locator('[data-si-owned=panel]').boundingBox();
    return box&&Math.abs(box.x-expected.right-8)<1&&Math.abs(box.y+box.height/2-(expected.top+expected.bottom)/2)<1;
  });
  return expected;
}
try{
  await step('Configure provider through the actual settings UI',async()=>{
    await until(async()=>await ui.locator('#stream').isChecked()&&await ui.locator('#dynamic').isChecked()&&await ui.locator('#cache-enabled').isChecked());
    await ui.locator('#profile-type').selectOption('compatible');await ui.locator('#base-url').fill(origin+'/v1');await ui.locator('#api-key').fill('test-key-not-a-real-secret');await ui.locator('#model').fill('mock-translator');
    assert.equal(await ui.locator('#app-version').innerText(),`VERSION ${pkgVersion}`);
    await ui.locator('#settings-form').evaluate(form=>form.requestSubmit());await until(async()=>await ui.locator('#feedback').textContent()==='设置已保存。');
    const settings=await rpc('settings:get');assert.equal(settings.profiles[0].baseUrl,origin+'/v1');
    await activate();await popup.reload();await until(async()=>await popup.locator('#video-start').textContent()==='翻译视频字幕');assert.equal(await popup.locator('#video-start').isDisabled(),false);
    await ui.screenshot({path:'artifacts/settings-light.png',fullPage:true});await popup.setViewportSize({width:360,height:640});await popup.screenshot({path:'artifacts/popup-light.png'});
    await popup.emulateMedia({colorScheme:'dark'});await popup.locator('#video-fold > summary').click();await popup.screenshot({path:'artifacts/popup-dark.png'});await popup.locator('#video-fold > summary').click();await popup.emulateMedia({colorScheme:'light'});
    await ui.emulateMedia({colorScheme:'dark'});await ui.screenshot({path:'artifacts/settings-dark.png',fullPage:true});await ui.emulateMedia({colorScheme:'light'});
    const welcome=await context.newPage();await welcome.setViewportSize({width:840,height:900});await welcome.emulateMedia({colorScheme:'dark'});await welcome.goto(`chrome-extension://${extensionId}/welcome.html`);await until(async()=>await welcome.locator('#w-model').inputValue()==='mock-translator');await welcome.screenshot({path:'artifacts/welcome-dark.png',fullPage:true});await welcome.close();
  });
  await step('Settings nav follows the visible section, switches reload from storage, and speech save stays separate',async()=>{
    await ui.evaluate(()=>window.scrollTo(0,0));
    await until(async()=>await ui.locator('a.nav-link[href="#providers"]').evaluate(el=>el.classList.contains('active')));
    await ui.locator('a.nav-link[href="#speech"]').click();
    await until(async()=>await ui.locator('a.nav-link[href="#speech"]').evaluate(el=>el.classList.contains('active')));
    const navPaint=await ui.evaluate(()=>{
      const providers=document.querySelector('a.nav-link[href="#providers"]'),speech=document.querySelector('a.nav-link[href="#speech"]');
      return {providersActive:providers.classList.contains('active'),speechActive:speech.classList.contains('active'),providers:getComputedStyle(providers).backgroundColor,speech:getComputedStyle(speech).backgroundColor};
    });
    assert.equal(navPaint.providersActive,false);assert.equal(navPaint.speechActive,true);assert.notEqual(navPaint.providers,navPaint.speech);
    await ui.locator('a.nav-link[href="#selection"]').click();
    await until(async()=>await ui.locator('a.nav-link[href="#selection"]').evaluate(el=>el.classList.contains('active')));
    assert.equal(await ui.locator('a.nav-link[href="#data"]').evaluate(el=>el.classList.contains('active')),false);
    await ui.locator('a.nav-link[href="#data"]').click();
    await until(async()=>await ui.locator('a.nav-link[href="#data"]').evaluate(el=>el.classList.contains('active')));
    const viewport=ui.viewportSize();
    await ui.setViewportSize({width:1280,height:3600});
    await ui.evaluate(()=>window.scrollTo(0,0));
    await until(async()=>await ui.locator('a.nav-link[href="#providers"]').evaluate(el=>el.classList.contains('active')));
    await ui.setViewportSize({width:390,height:844});
    const narrow=await ui.evaluate(()=>({scroll:document.documentElement.scrollWidth,width:window.innerWidth,nav:document.querySelector('nav').clientWidth,navScroll:document.querySelector('nav').scrollWidth}));
    assert.ok(narrow.scroll<=narrow.width+1,`narrow settings page overflows: ${narrow.scroll}>${narrow.width}`);
    assert.ok(narrow.navScroll>narrow.nav,'section links should scroll inside the nav');
    await ui.setViewportSize(viewport??{width:1280,height:900});
    await ui.evaluate(()=>window.scrollTo(0,0));
    await until(async()=>await ui.locator('a.nav-link[href="#providers"]').evaluate(el=>el.classList.contains('active')));
    await until(async()=>await ui.locator('#model').inputValue()==='mock-translator'&&await ui.locator('#stream').isChecked()&&await ui.locator('#dynamic').isChecked()&&await ui.locator('#cache-enabled').isChecked()&&await ui.locator('#is-active').isChecked()&&await ui.locator('#caption-original').isChecked());
    assert.equal(await ui.locator('#json-mode').isChecked(),false);assert.equal(await ui.locator('#include-context').isChecked(),false);
    await ui.locator('#cache-enabled').setChecked(false);await until(async()=>await ui.locator('#feedback').textContent()==='有未保存的修改。');
    await ui.reload();await until(async()=>await ui.locator('#model').inputValue()==='mock-translator'&&await ui.locator('#cache-enabled').isChecked());
    await ui.locator('#cache-enabled').setChecked(false);await ui.locator('#settings-form').evaluate(form=>form.requestSubmit());await until(async()=>await ui.locator('#feedback').textContent()==='设置已保存。');
    await ui.reload();await until(async()=>await ui.locator('#model').inputValue()==='mock-translator'&&!(await ui.locator('#cache-enabled').isChecked()));
    await ui.locator('#cache-enabled').setChecked(true);await ui.locator('#settings-form').evaluate(form=>form.requestSubmit());await until(async()=>await ui.locator('#feedback').textContent()==='设置已保存。');
    assert.equal(await ui.locator('#delete-profile').isDisabled(),true);
    await ui.locator('#add-profile').click();await until(async()=>await ui.locator('#feedback').textContent()==='填写服务地址和模型后保存。');
    assert.equal(await ui.locator('#delete-profile').isDisabled(),false);await ui.locator('#delete-profile').click();
    assert.equal(await ui.locator('#delete-profile').isDisabled(),true);assert.equal((await rpc('settings:get')).profiles.length,1);
    await until(async()=>/已在所有普通网站开启|重新授权所有普通网站/.test(await ui.locator('#all-sites').textContent()??''));
    await ui.locator('#profile-name').fill('临时名称');await until(async()=>await ui.locator('#feedback').textContent()==='有未保存的修改。');
    await ui.locator('#speech-key').fill('temporary-speech-key');await until(async()=>await ui.locator('#speech-feedback').textContent()==='有未保存的语音配置。');await ui.locator('#speech-key').press('Enter');
    await until(async()=>await ui.locator('#speech-feedback').textContent()==='语音配置已保存。');
    assert.equal(await ui.locator('#feedback').textContent(),'有未保存的修改。');
    await ui.locator('#profile-name').fill('DeepSeek');await ui.locator('#settings-form').evaluate(form=>form.requestSubmit());await until(async()=>await ui.locator('#feedback').textContent()==='设置已保存。');
    await ui.locator('#speech-key').fill('');await ui.locator('#speech-save').click();await until(async()=>await ui.locator('#speech-feedback').textContent()==='语音配置已保存。');
  });
  await step('Selection is on by default, reopening popup restores state, and disabling updates the current page',async()=>{
    await until(isInjected);assert.deepEqual(await rpc('selection:origins'),['https://*/*','http://*/*']);
    await activate();await popup.reload();await until(async()=>await popup.locator('#grant-site').textContent()==='划词已开启 · 管理网站');
    const before=requests.length;
    await page.locator('#selection').evaluate(el=>{const range=document.createRange();range.selectNodeContents(el);getSelection().removeAllRanges();getSelection().addRange(range);el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));});
    await page.locator('[data-si-owned=panel]').waitFor();assert.equal(requests.length,before);
    await rpc('selection:save',{origins:[]});await until(async()=>await page.locator('[data-si-owned=panel]').count()===0);
    await until(async()=>await popup.locator('#grant-site').textContent()==='开启所有网站划词');
    await page.locator('#selection').evaluate(el=>el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true})));await new Promise(resolve=>setTimeout(resolve,200));assert.equal(await page.locator('[data-si-owned=panel]').count(),0);
    await rpc('selection:save',{origins:['http://127.0.0.1/*']});await activate();await popup.reload();await until(async()=>await popup.locator('#grant-site').textContent()==='划词已开启 · 管理网站');
    await rpc('selection:save',{origins:['https://*/*','http://*/*']});await page.keyboard.press('Escape');
  });
  await step('Whole-page translation preserves links, listeners, inputs, code and protected text',async()=>{
    await act('start');await complete();
    assert.equal(await page.locator('#plain').textContent(),'你好，世界。');assert.equal(await page.locator('#mixed').textContent(),'英语和日语混合。');
    assert.equal(await page.locator('#link').getAttribute('href'),'#details');assert.equal(await page.locator('#link').textContent(),'文档');
    await page.locator('#button').click();assert.equal(await page.locator('#click-count').textContent(),'1');
    assert.equal(await page.locator('#input').inputValue(),'Do not translate my input');assert.equal(await page.locator('#editable').textContent(),'Editable content');assert.match(await page.locator('#code').textContent(),/Do not translate code/);
    assert.equal(await page.locator('#hidden').textContent(),'Hidden content');assert.equal(await page.locator('#protected').textContent(),'Protected content');
    const strings=requests.flatMap(r=>r.blocks.flatMap(b=>b.segments.map(s=>s.text))).join('\n');assert.ok(!strings.includes('Do not translate my input'));assert.ok(!strings.includes('Do not translate code'));assert.ok(!strings.includes('Hidden content'));
    await page.screenshot({path:'artifacts/translated-page.png'});
  });
  await step('Anchor navigation and history.pushState keep dynamic translation and the original budget',async()=>{
    const budget=()=>worker.evaluate(async()=>Object.keys((await chrome.storage.session.get('taskBudgets')).taskBudgets));
    const initial=await budget();assert.ok(initial.some(k=>k.startsWith(tabId+':0:')));
    for(const path of ['#chapter','/article?route=two']){
      await page.evaluate(path=>{if(path.startsWith('#'))location.hash=path;else history.pushState({},'',path);},path);
      await page.locator('#dynamic').evaluate((el,path)=>{
        const p=document.createElement('p');p.className='spa';p.textContent='New route '+path;el.append(p);
      },path);
      await until(async()=>await page.locator('.spa').last().textContent()==='译：New route '+path);
      assert.deepEqual(await budget(),initial);assert.equal((await status()).failed,0);
    }
    await page.evaluate(()=>{history.replaceState({},'','/article');document.querySelectorAll('.spa').forEach(p=>p.remove());});
  });
  await step('Dynamic additions translate once and translation writes do not loop',async()=>{
    const before=requests.length;await page.locator('#dynamic').evaluate(el=>{const p=document.createElement('p');p.id='added';p.textContent='New dynamic content.';el.append(p);});
    await until(async()=>await page.locator('#added').textContent()==='动态新增内容。');await new Promise(resolve=>setTimeout(resolve,800));assert.equal(requests.length,before+1);
  });
  await step('Continuous page updates do not starve translation or send whitespace-only chunks',async()=>{
    const before=requests.length,source='While the clock keeps ticking.'+' '.repeat(2200);
    await page.locator('#dynamic').evaluate((el,source)=>{
      const p=document.createElement('p'),clock=document.createElement('span');
      p.id='ticking';p.textContent=source;el.append(p,clock);
      globalThis.clockTimer=setInterval(()=>clock.classList.toggle('tick'),60);
    },source);
    try{
      await until(async()=>await page.locator('#ticking').textContent()==='译：'+source,4000);
      assert.equal(requests.length,before+1);
      assert.ok(requests.at(-1).blocks.every(b=>b.segments.every(s=>s.text.trim())));
    }finally{await page.evaluate(()=>clearInterval(globalThis.clockTimer));}
  });
  await step('Style churn skips translated leaves and still reveals hidden descendants and open shadow content',async()=>{
    await page.locator('#dynamic').evaluate(parent=>{
      const host=document.createElement('div');
      host.id='style-probe';
      host.innerHTML='<style>#style-parent:not(.shown)>span{display:none}</style><p id="style-parent">Container.<span>Hidden child.</span></p><test-card id="style-shadow">Slot.</test-card>';
      host.querySelector('test-card').attachShadow({mode:'open'}).innerHTML='<slot></slot><span id="style-shadow-text" style="display:var(--show,none)">Hidden shadow.</span>';
      parent.append(host);
    });
    await until(async()=>await page.locator('#style-parent').textContent()==='译：Container.Hidden child.'&&await page.locator('#style-shadow').textContent()==='译：Slot.');
    assert.equal(await page.locator('#style-shadow-text').textContent(),'Hidden shadow.');
    await worker.evaluate(id=>chrome.scripting.executeScript({target:{tabId:id},func:()=>{
      const walker=document.createTreeWalker;
      const scans=globalThis.styleScans={plain:0,container:0,shadow:0};
      document.createTreeWalker=function(root,...args){
        if(root.id==='plain')scans.plain++;
        if(root.id==='style-parent')scans.container++;
        if(root.id==='style-shadow')scans.shadow++;
        return walker.call(this,root,...args);
      };
    }}),tabId);
    try{
      for(const mode of ['replace','bilingual']){
        await displayPage(mode);
        await page.locator('#plain').evaluate((plain,mode)=>{
          for(let i=0;i<100;i++){
            plain.classList.toggle('pulsing');
            plain.style.setProperty('--tick',String(i));
          }
          if(mode==='replace')document.querySelector('#style-parent').classList.add('shown');
          else document.querySelector('#style-shadow').style.setProperty('--show','inline');
        },mode);
        if(mode==='replace')await until(async()=>await page.locator('#style-parent>span').textContent()==='译：Hidden child.');
        else await until(async()=>await page.locator('#style-shadow-text').textContent()==='Hidden shadow. 译：Hidden shadow.');
      }
      const scans=await worker.evaluate(async id=>(await chrome.scripting.executeScript({target:{tabId:id},func:()=>globalThis.styleScans}))[0].result,tabId);
      await writeFile('artifacts/dynamic-observer.json',JSON.stringify({leafAttributeWrites:400,treeWalkerScans:scans},null,2));
      assert.equal(scans.plain,0);
      assert.ok(scans.container>0&&scans.shadow>0);
      assert.equal(await page.locator('#plain [data-si-owned=translation]').count(),1);
    }finally{
      await worker.evaluate(id=>chrome.scripting.executeScript({target:{tabId:id},func:()=>{delete document.createTreeWalker;delete globalThis.styleScans;}}),tabId);
      await displayPage('replace');
      await page.evaluate(()=>{document.querySelector('#style-probe').remove();document.querySelector('#plain').style.removeProperty('--tick');});
    }
  });
  await step('Open Shadow DOM and newly revealed text translate without exposing closed roots',async()=>{
    await page.evaluate(()=>{const host=document.createElement('article-card');host.id='shadow-card';host.attachShadow({mode:'open'}).innerHTML='<p>Shadow article text.</p>';document.body.append(host);const closed=document.createElement('closed-card');closed.attachShadow({mode:'closed'}).innerHTML='<p>Closed hidden text.</p>';document.body.append(closed);document.querySelector('#hidden').style.display='block';});
    await until(async()=>await page.locator('#shadow-card p').textContent()==='译：Shadow article text.');
    await until(async()=>await page.locator('#hidden').textContent()==='译：Hidden content');
    assert.ok(!requests.some(r=>r.blocks.some(b=>b.segments.some(s=>s.text==='Closed hidden text.'))));
  });
  await step('Removing an isolated node never schedules a body scan',async()=>{
    const count=()=>worker.evaluate(async id=>(await chrome.scripting.executeScript({target:{tabId:id},func:()=>globalThis.bodyScans}))[0].result,tabId);
    await worker.evaluate(id=>chrome.scripting.executeScript({target:{tabId:id},func:()=>{
      globalThis.bodyScans=0;
      const walker=document.createTreeWalker;
      document.createTreeWalker=function(root,...args){if(root===document.body)globalThis.bodyScans++;return walker.call(this,root,...args);};
    }}),tabId);
    await page.locator('closed-card').evaluate(el=>el.remove());
    await new Promise(r=>setTimeout(r,550));
    assert.equal(await count(),0);
  });
  await step('Revealing a hidden paragraph applies the latest display mode without another translation',async()=>{
    const before=requests.length,chars=(await status()).chars,plain=page.locator('#plain');
    await plain.evaluate(el=>el.hidden=true);
    await displayPage('bilingual');
    assert.equal(await plain.textContent(),'你好，世界。');
    await plain.evaluate(el=>el.hidden=false);
    await until(async()=>await plain.textContent()==='Hello world.你好，世界。');
    await plain.evaluate(el=>el.hidden=true);
    await displayPage('replace');
    assert.equal(await plain.textContent(),'Hello world.你好，世界。');
    await plain.evaluate(el=>el.hidden=false);
    await until(async()=>await plain.textContent()==='你好，世界。');
    assert.equal((await status()).chars,chars);assert.equal(requests.length,before);
  });
  await step('Editing a detached paragraph before reinsertion replaces stale bilingual text exactly once',async()=>{
    await displayPage('bilingual');
    const added=page.locator('#added'),before=requests.length;
    assert.equal(await added.textContent(),'New dynamic content.动态新增内容。');
    await added.evaluate(async el=>{
      const parent=el.parentElement;
      el.remove();
      await Promise.resolve(); // let the removal observer run before changing the detached text
      el.firstChild.data='Reused paragraph.';
      parent.append(el);
    });
    await until(async()=>await added.textContent()==='Reused paragraph.译：Reused paragraph.');
    assert.equal(await added.locator('[data-si-owned=translation]').count(),1);
    assert.equal(requests.length,before+1);
  });
  await step('Display switch and restore keep website updates',async()=>{
    const settings=await rpc('settings:get');await rpc('preferences:save',{target:settings.target,display:'bilingual',profileId:settings.activeProfileId});await act('display');
    assert.equal(await page.locator('#plain').evaluate(el=>el.firstChild.textContent),'Hello world.');assert.equal(await page.locator('#plain [data-si-owned=translation]').textContent(),'你好，世界。');assert.equal(await page.locator('#plain [data-si-owned=translation]').evaluate(el=>getComputedStyle(el).display),'block');
    await page.locator('#changing').evaluate(el=>{el.textContent='Updated by the website.';});await act('restore');
    assert.equal(await page.locator('#plain').textContent(),'Hello world.');assert.equal(await page.locator('#changing').textContent(),'Updated by the website.');assert.equal(await page.locator('[data-si-owned=translation]').count(),0);
    assert.equal(await page.locator('#ticking').textContent(),'While the clock keeps ticking.'+' '.repeat(2200));
    assert.equal(await page.locator('#added').textContent(),'Reused paragraph.');
    await rpc('preferences:save',{target:settings.target,display:'replace',profileId:settings.activeProfileId});
  });
  await step('Selection makes no network call before explicit click and then streams a floating result',async()=>{
    const before=requests.length;await page.locator('#selection').evaluate(el=>{const range=document.createRange();range.selectNodeContents(el);const selection=getSelection();selection.removeAllRanges();selection.addRange(range);el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));});
    await page.locator('[data-si-owned=panel]').waitFor();await new Promise(resolve=>setTimeout(resolve,250));assert.equal(requests.length,before);
    const box=await page.locator('[data-si-owned=panel]').boundingBox();await page.mouse.click(box.x+box.width/2,box.y+box.height/2);
    await until(()=>requests.length===before+1);assert.equal(requests.at(-1).blocks[0].context,'');assert.equal(requests.at(-1).blocks[0].segments[0].text,'This is the selected sentence.');
    const cdp=await context.newCDPSession(page);await until(async()=>{const tree=await cdp.send('Accessibility.getFullAXTree');return tree.nodes.some(n=>n.name?.value==='这是选中的句子。');});await cdp.detach();
    await page.screenshot({path:'artifacts/selection-result.png'});
    // Favorite button toggles cleanly between saved and unsaved, including on a reopened card.
    const save=await captionButton('☆ 收藏');assert.ok(save);await page.mouse.click(save.x,save.y);
    await until(async()=>!!await captionButton('★ 已收藏'));
    assert.deepEqual((await rpc('vocab:list')).items.map(i=>i.term),['This is the selected sentence.']);
    const unsave=await captionButton('★ 已收藏');assert.ok(unsave);await page.mouse.click(unsave.x,unsave.y);
    await until(async()=>!!await captionButton('☆ 收藏'));
    assert.equal((await rpc('vocab:list')).items.length,0);
    const saveAgain=await captionButton('☆ 收藏');await page.mouse.click(saveAgain.x,saveAgain.y);
    await until(async()=>!!await captionButton('★ 已收藏'));
    await page.keyboard.press('Escape');assert.equal(await page.locator('[data-si-owned=panel]').count(),0);
    await page.locator('#selection').evaluate(el=>{const range=document.createRange();range.selectNodeContents(el);const selection=getSelection();selection.removeAllRanges();selection.addRange(range);el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));});
    await page.locator('[data-si-owned=panel]').waitFor();
    const box2=await page.locator('[data-si-owned=panel]').boundingBox();await page.mouse.click(box2.x+box2.width/2,box2.y+box2.height/2);
    await until(async()=>!!await captionButton('★ 已收藏'));
    const unsaveReopened=await captionButton('★ 已收藏');await page.mouse.click(unsaveReopened.x,unsaveReopened.y);
    await until(async()=>!!await captionButton('☆ 收藏'));
    assert.equal((await rpc('vocab:list')).items.length,0);
    await page.keyboard.press('Escape');assert.equal(await page.locator('[data-si-owned=panel]').count(),0);
  });
  await step('Opt-in selection context excludes protected text and a pinned card survives another selection',async()=>{
    const settings=await rpc('settings:get'),before=requests.length;
    await rpc('settings:save',{settings:{...settings,includeContext:true}});
    try{
      await page.locator('#selection').evaluate(el=>{
        el.innerHTML='<b>Pick me</b> in this paragraph.<span hidden>secret</span><em style="display:none">hidden</em><span translate="no">protected</span><i contenteditable>draft</i><script>private</script>';
        const sel=getSelection();sel.selectAllChildren(el.firstChild);el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
      });
      const panel=page.locator('[data-si-owned=panel]');await panel.waitFor();
      assert.equal(requests.length,before);
      const box=await panel.boundingBox();await page.mouse.click(box.x+17,box.y+17);
      await until(async()=>!!await captionButton('复制'));
      assert.equal(requests.at(-1).blocks[0].context,'Pick me in this paragraph.');
      const pin=await captionButton('钉住窗口');await page.mouse.click(pin.x,pin.y);
      await until(async()=>!!await captionButton('取消钉住'));
      await page.locator('#plain').evaluate(el=>{getSelection().selectAllChildren(el);el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));});
      await new Promise(r=>setTimeout(r,200));
      assert.ok(await captionButton('取消钉住'));assert.equal(requests.length,before+1);
    }finally{await page.keyboard.press('Escape');await rpc('settings:save',{settings});}
  });
  await step('Real mouse selection inside nested Shadow DOM anchors next to the comment and clicks translate only that text',async()=>{
    await page.goto(`${origin}/selection`);await until(isInjected);const before=requests.length;
    await dragSelection('#shadow-sentence',1,8);await assertSelectionPosition('#shadow-sentence');
    const text=await page.evaluate(()=>getSelection().toString());assert.equal(text,'长得像打舞萌的');
    await page.screenshot({path:'artifacts/selection-shadow-position.png'});assert.equal(requests.length,before);
    const box=await page.locator('[data-si-owned=panel]').boundingBox();await page.mouse.click(box.x+18,box.y+18);
    await until(()=>requests.length===before+1);assert.equal(requests.at(-1).blocks[0].segments[0].text,text);assert.equal(requests.at(-1).blocks[0].context,'');
    await until(async()=>{const cdp=await context.newCDPSession(page);try{return (await cdp.send('Accessibility.getFullAXTree')).nodes.some(n=>n.name?.value==='译：'+text);}finally{await cdp.detach();}});
    await page.keyboard.press('Escape');
  });
  await step('Triple-click full-line selection across nested Shadow DOM boundaries still shows and translates the button',async()=>{
    const before=requests.length;
    const target=page.locator('#shadow-inline-reply');
    await target.scrollIntoViewIfNeeded();
    const spanBox=await target.boundingBox();
    await page.mouse.click(spanBox.x+120,spanBox.y+spanBox.height/2,{clickCount:3});
    await until(async()=>await page.locator('[data-si-owned=panel]').count()===1);
    assert.equal(requests.length,before);
    const lastRect=await target.evaluate(el=>{const r=document.createRange();r.selectNodeContents(el);const rect=[...r.getClientRects()].at(-1);return {left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom};});
    const panelBox=await page.locator('[data-si-owned=panel]').boundingBox();
    assert.ok(Math.abs(panelBox.x-(lastRect.right+8))<8,`expected button beside reply end, got ${panelBox.x} vs ${lastRect.right+8}`);
    await page.mouse.click(panelBox.x+17,panelBox.y+17);
    await until(()=>requests.length===before+1);
    const expected='Ask grok is currently available to subscribers only.';
    assert.equal(requests.at(-1).blocks[0].segments[0].text,expected);
    await until(async()=>{const cdp=await context.newCDPSession(page);try{return (await cdp.send('Accessibility.getFullAXTree')).nodes.some(n=>n.name?.value==='译：'+expected);}finally{await cdp.detach();}});
    await page.keyboard.press('Escape');
  });
  await step('Single-clicking blank space or dragging user-select:none areas in nested Shadow DOM never shows the button',async()=>{
    const before=requests.length;
    const target=page.locator('#shadow-inline-reply');
    await target.scrollIntoViewIfNeeded();
    const spanBox=await target.boundingBox();
    // First create a real selection, then single-click blank area to the right of the comment.
    await dragSelection('#shadow-sentence',1,8);await assertSelectionPosition('#shadow-sentence');
    await page.mouse.click(spanBox.x+spanBox.width+80,spanBox.y+spanBox.height/2);
    await new Promise(r=>setTimeout(r,200));
    assert.equal(await page.locator('[data-si-owned=panel]').count(),0);
    // Repeated single-click on empty space inside nested Shadow DOM must remain quiet.
    await page.mouse.click(spanBox.x+spanBox.width+120,spanBox.y+spanBox.height/2);
    await new Promise(r=>setTimeout(r,200));
    assert.equal(await page.locator('[data-si-owned=panel]').count(),0);
    // Dragging inside a user-select:none header (#user) must not overshoot into the comment text.
    const userBox=await page.locator('#user').boundingBox();
    await page.mouse.move(userBox.x+4,userBox.y+userBox.height/2);
    await page.mouse.down();
    await page.mouse.move(userBox.x+userBox.width-4,userBox.y+userBox.height/2,{steps:8});
    await page.mouse.up();
    await new Promise(r=>setTimeout(r,200));
    assert.equal(await page.locator('[data-si-owned=panel]').count(),0);
    assert.equal(requests.length,before);
  });
  await step('Unchanged ranges on unselectable headers, ordinary clicks and secondary buttons never reopen a trigger',async()=>{
    const before=requests.length,button=page.locator('[data-si-owned=panel]');
    const quiet=async()=>{await page.waitForTimeout(160);assert.equal(await button.count(),0);};
    const target=page.locator('#shadow-inline-reply'),box=await target.boundingBox();
    await page.mouse.click(box.x+45,box.y+box.height/2,{clickCount:2});
    await assertSelectionPosition('#shadow-inline-reply');
    assert.equal((await page.evaluate(()=>getSelection().toString())).trim(),'grok');
    await page.mouse.click(box.x+45,box.y+box.height/2,{button:'right'});
    await quiet();
    await dragSelection('#shadow-sentence',1,7);await assertSelectionPosition('#shadow-sentence');
    const user=await page.locator('#user').boundingBox(),y=user.y+user.height/2;
    await page.mouse.move(user.x+5,y);await page.mouse.down();await page.mouse.move(user.x+45,y,{steps:5});await page.mouse.up();
    await quiet();
    await page.mouse.click(user.x+5,y,{clickCount:2});await quiet();
    // No animation frame between selecting and clicking elsewhere. The delayed
    // selectionchange belongs to the previous range, not to the header click.
    await target.evaluate(el=>{
      getSelection().setBaseAndExtent(el.firstChild,0,el.firstChild,8);
      const header=el.getRootNode().host.getRootNode().getElementById('user');
      for(const type of ['pointerdown','pointerup'])header.dispatchEvent(new PointerEvent(type,
        {pointerType:'mouse',pointerId:4,button:0,bubbles:true,composed:true,clientX:301,clientY:740}));
    });
    await quiet();
    await dragSelection('#light',1,6);await assertSelectionPosition('#light');
    await page.mouse.click(120,250);await quiet();
    assert.equal(requests.length,before);
  });
  await step('Shift expansion, CSS select-all, stationary touch selection and cancelled touches respect the actual range',async()=>{
    const before=requests.length,button=page.locator('[data-si-owned=panel]');
    const target=page.locator('#shadow-inline-reply'),box=await target.boundingBox(),y=box.y+box.height/2;
    await page.mouse.click(box.x+33,y);
    await page.keyboard.down('Shift');await page.mouse.move(box.x+135,y);await page.mouse.down();
    await page.keyboard.up('Shift');await page.mouse.up();
    await assertSelectionPosition('#shadow-inline-reply');
    const light=page.locator('#light');
    await light.evaluate(el=>el.style.userSelect='all');
    try{
      await light.click();await assertSelectionPosition('#light');
      assert.equal(await page.evaluate(()=>getSelection().toString()),'This is the selected sentence.');
    }finally{await light.evaluate(el=>el.style.removeProperty('user-select'));}
    // Emulate the selection established by the platform's long-press recognizer.
    for(const cancel of [false,true]){
      await page.keyboard.press('Escape');
      await target.evaluate((el,cancel)=>{
        const fire=type=>el.dispatchEvent(new PointerEvent(type,{bubbles:true,composed:true,
          pointerType:'touch',pointerId:11,isPrimary:true,clientX:440,clientY:730,button:0}));
        fire('pointerdown');
        getSelection().setBaseAndExtent(el.firstChild,0,el.firstChild,cancel?3:8);
        if(cancel)fire('pointercancel');
        fire('pointerup');
      },cancel);
      if(cancel){await page.waitForTimeout(160);assert.equal(await button.count(),0);}
      else await assertSelectionPosition('#shadow-inline-reply');
    }
    assert.equal(requests.length,before);
  });
  async function checkSelectionRequest(expected,before){
    const trigger=page.locator('[data-si-owned=panel]');
    await trigger.waitFor({timeout:4000});
    assert.equal(requests.length,before);
    const box=await trigger.boundingBox();
    await page.mouse.click(box.x+17,box.y+17);
    await until(()=>requests.length===before+1);
    assert.equal(requests.at(-1).blocks[0].segments[0].text,expected);
    await page.keyboard.press('Escape');
  }
  await step('Forward and backward drags across sibling roots include both endpoints and exclude hidden and unselected siblings',async()=>{
    await page.evaluate(()=>{
      getSelection().removeAllRanges();
      const el=document.createElement('div');el.id='range-fixture';el.style='position:fixed;left:30px;top:90px';
      document.body.append(el);
      const root=el.attachShadow({mode:'open'});
      root.innerHTML='<div id="first"></div><span style="user-select:none">skip</span><div id="second"></div><div>outside</div>';
      root.querySelector('#first').attachShadow({mode:'open'}).innerHTML='<span id="part-a">First word</span><span style="display:none">secret</span>';
      root.querySelector('#second').attachShadow({mode:'open'}).innerHTML='<span style="visibility:hidden">secret</span><span id="part-b">Second word</span>';
    });
    try{
      const boundary=(selector,index)=>page.locator(selector).evaluate((el,i)=>{
        const r=document.createRange();r.setStart(el.firstChild,i);r.collapse(true);
        const rect=r.getBoundingClientRect();return [rect.left,rect.top+rect.height/2];
      },index);
      const a=await boundary('#part-a',6),b=await boundary('#part-b',6);
      for(const [start,end] of [[a,b],[b,a]]){
        await rpc('cache:clear');
        await page.evaluate(()=>getSelection().removeAllRanges());
        const before=requests.length;
        await page.mouse.move(...start);await page.mouse.down();await page.mouse.move(...end,{steps:10});await page.mouse.up();
        await checkSelectionRequest('word\nSecond',before);
      }
      // Exercise exact element boundaries, including a Text child at the
      // exclusive end offset and an end immediately before an unselected sibling.
      for(const offset of [0,1,2]){
        const before=requests.length;
        try{
          await worker.evaluate(({tabId,offset})=>chrome.scripting.executeScript({target:{tabId},args:[offset],func:offset=>{
            const root=document.querySelector('#range-fixture').shadowRoot;
            const start=root.getElementById('first').shadowRoot.getElementById('part-a');
            const end=root.getElementById('second').shadowRoot.getElementById('part-b');
            end.innerHTML='<b>Boundary</b> tail';
            globalThis.__savedComposedRanges=Selection.prototype.getComposedRanges;
            Selection.prototype.getComposedRanges=()=>[new StaticRange({startContainer:start.firstChild,startOffset:2,endContainer:end,endOffset:offset})];
            getSelection().setBaseAndExtent(start.firstChild,2,start.firstChild,10);
            start.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,composed:true}));
          }}),{tabId,offset});
          await checkSelectionRequest(['rst word','rst word\nBoundary','rst word\nBoundary tail'][offset],before);
        }finally{
          await worker.evaluate(id=>chrome.scripting.executeScript({target:{tabId:id},func:()=>{
            Selection.prototype.getComposedRanges=globalThis.__savedComposedRanges;delete globalThis.__savedComposedRanges;
          }}),tabId);
        }
      }
    }finally{await page.locator('#range-fixture').evaluate(el=>el.remove());}
  });
  await step('Triple-click includes direct shadow text and assigned slots without hidden or fallback content',async()=>{
    const before=requests.length;
    await page.evaluate(()=>{
      getSelection().removeAllRanges();
      const host=document.querySelector('#comments').shadowRoot.lastElementChild.shadowRoot.querySelector('#rich');
      host.innerHTML='<span id="assigned-word">slotted</span>';
      host.shadowRoot.innerHTML='before <span style="display:none">private</span><slot>fallback</slot><span style="visibility:hidden">hidden</span> after';
    });
    try{
      await page.locator('#assigned-word').click({clickCount:3});
      await checkSelectionRequest('before slotted after',before);
    }finally{await page.reload();await until(isInjected);}
  });
  await step('Closing a loading selection allows another selection and cancelled late results do not reopen it',async()=>{
    const before=requests.length;delay=600;
    try{
      await dragSelection('#shadow-sentence',9,14);await assertSelectionPosition('#shadow-sentence');
      const box=await page.locator('[data-si-owned=panel]').boundingBox();await page.mouse.click(box.x+18,box.y+18);await until(()=>requests.length===before+1);
      await page.keyboard.press('Escape');assert.equal(await page.locator('[data-si-owned=panel]').count(),0);
      await dragSelection('#light');await assertSelectionPosition('#light');
      await new Promise(resolve=>setTimeout(resolve,700));await assertSelectionPosition('#light');assert.equal(requests.length,before+1);
    }finally{delay=0;await page.keyboard.press('Escape');}
  });
  await step('Selection follows keyboard changes, multiline direction, scrolled page coordinates and viewport reflow without requests',async()=>{
    const before=requests.length;
    await dragSelection('#shadow-sentence',1,7);await assertSelectionPosition('#shadow-sentence');
    await page.keyboard.press('Shift+ArrowRight');await assertSelectionPosition('#shadow-sentence');
    await dragSelection('#shadow-multi');const last=await assertSelectionPosition('#shadow-multi');
    await dragSelection('#shadow-multi',0,undefined,true);const first=await assertSelectionPosition('#shadow-multi',true);assert.ok(last.top>first.top+28);
    await page.evaluate(()=>window.scrollTo(0,250));await dragSelection('#light');await assertSelectionPosition('#light');
    await page.setViewportSize({width:500,height:900});await assertSelectionPosition('#light');
    await page.setViewportSize({width:1280,height:900});await page.keyboard.press('Escape');assert.equal(requests.length,before);
  });
  await step('Legacy Chromium shadow selection, screen edges and nested scroll stay usable without sending text',async()=>{
    const before=requests.length;
    await worker.evaluate(id=>chrome.scripting.executeScript({target:{tabId:id},func:()=>{globalThis.__savedComposedRanges=Selection.prototype.getComposedRanges;Selection.prototype.getComposedRanges=undefined;}}),tabId);
    try{
      await dragSelection('#shadow-sentence',1,8);await assertSelectionPosition('#shadow-sentence');
      const reply=page.locator('#shadow-inline-reply');
      await reply.click({clickCount:2});await assertSelectionPosition('#shadow-inline-reply');
      await reply.click({clickCount:3});await page.waitForTimeout(170);
      if(!await page.evaluate(()=>getSelection().toString().trim()))assert.equal(await page.locator('[data-si-owned=panel]').count(),0);
    }
    finally{await worker.evaluate(id=>chrome.scripting.executeScript({target:{tabId:id},func:()=>{Selection.prototype.getComposedRanges=globalThis.__savedComposedRanges;delete globalThis.__savedComposedRanges;}}),tabId);}
    await dragSelection('#edge');await until(async()=>await page.locator('[data-si-owned=panel]').count()===1);
    const edge=await page.locator('#edge').boundingBox(),button=await page.locator('[data-si-owned=panel]').boundingBox(),viewport=page.viewportSize();
    assert.ok(button.x+button.width<=edge.x-7);assert.ok(button.x>=12&&button.y>=12&&button.x+button.width<=viewport.width-12&&button.y+button.height<=viewport.height-12);
    await dragSelection('#scroll-sentence');await assertSelectionPosition('#scroll-sentence');
    await page.locator('#scroller').evaluate(el=>el.scrollTop=30);await until(async()=>await page.locator('[data-si-owned=panel]').count()===0);assert.equal(requests.length,before);
  });
  await step('Unavailable shadow geometry uses the current pointer, while editable shadow text and inputs stay excluded',async()=>{
    const before=requests.length;await page.keyboard.press('Escape');await page.locator('#closed').scrollIntoViewIfNeeded();
    await page.locator('#closed').evaluate(host=>host.innerHTML='<span>Unrendered light DOM</span>');
    const closed=await page.locator('#closed').boundingBox(),from={x:closed.x+18.25,y:closed.y+14},to={x:closed.x+125.75,y:closed.y+14};
    await page.mouse.move(from.x,from.y);await page.mouse.down();await page.mouse.move(to.x,to.y,{steps:10});await page.mouse.up();
    await until(async()=>await page.locator('[data-si-owned=panel]').count()===1);
    const box=await page.locator('[data-si-owned=panel]').boundingBox();assert.ok(Math.abs(box.x-to.x-8)<1);assert.ok(Math.abs(box.y+box.height/2-to.y)<1);
    await page.keyboard.press('Shift+ArrowRight');await until(async()=>await page.locator('[data-si-owned=panel]').count()===0);
    await dragSelection('#shadow-editable');await new Promise(resolve=>setTimeout(resolve,200));assert.equal(await page.locator('[data-si-owned=panel]').count(),0);
    await page.locator('#shadow-input').click({clickCount:3});await new Promise(resolve=>setTimeout(resolve,200));assert.equal(await page.locator('[data-si-owned=panel]').count(),0);assert.equal(requests.length,before);
  });
  await step('Optional selection permission persists a lightweight listener for fresh pages',async()=>{
    await rpc('selection:save',{origins:['http://127.0.0.1/*']});
    await page.goto(`${origin}/article?fresh`);await until(isInjected);
    const injected=await worker.evaluate(()=>chrome.scripting.getRegisteredContentScripts());assert.equal(injected[0].id,'selection-listener');
  });
  await step('Invalid model output leaves original text, exposes failure and retries only failed batches',async()=>{
    await rpc('cache:clear');behavior='invalid';await act('start');await complete();assert.equal(await page.locator('#plain').textContent(),'Hello world.');assert.ok((await status()).failed>0);
    const before=requests.length;
    await page.evaluate(()=>{document.querySelector('#mixed').hidden=true;document.querySelector('#link').setAttribute('translate','no');});
    behavior='normal';await act('retry');await complete();assert.equal(await page.locator('#plain').textContent(),'你好，世界。');
    const s=await status();assert.equal(s.failed,0);assert.equal(s.total,s.completed);
    assert.doesNotMatch(JSON.stringify(requests.slice(before).map(r=>r.blocks)),/documentation|English and 日本語 mixed/);
    assert.equal(await page.locator('#link').textContent(),'documentation');
    await act('restore');
    await page.evaluate(()=>{document.querySelector('#mixed').hidden=false;document.querySelector('#link').removeAttribute('translate');});
  });
  await step('Late response cannot overwrite newer website content',async()=>{
    const before=requests.length;
    await rpc('cache:clear');delay=500;await act('start');await until(()=>requests.slice(before).some(r=>r.blocks.some(b=>b.segments.some(s=>s.text==='Original content.'))));
    await page.locator('#mixed').evaluate(el=>el.contentEditable='true');
    await page.locator('#changing').evaluate(el=>{el.textContent='Updated by the website.';});await complete();await until(async()=>await page.locator('#changing').textContent()==='网站更新了内容。');
    assert.equal(await page.locator('#mixed').textContent(),'English and 日本語 mixed.');
    await page.locator('#mixed').evaluate(el=>el.removeAttribute('contenteditable'));
    await until(async()=>await page.locator('#mixed').textContent()==='英语和日语混合。');
    await act('restore');assert.equal(await page.locator('#changing').textContent(),'Updated by the website.');delay=0;
  });
  await step('Output truncation automatically subdivides without writing incomplete translations',async()=>{
    await rpc('cache:clear');behavior='truncate';await act('start');await complete();assert.equal((await status()).failed,0);assert.equal(await page.locator('#plain').textContent(),'你好，世界。');await act('restore');behavior='normal';
  });
  await step('Absorbed empty inline segments render cleanly in replace and bilingual modes and restore intact',async()=>{
    await rpc('cache:clear');behavior='absorb';await act('start');await complete();
    assert.equal((await status()).failed,0);
    assert.equal(await page.locator('#inline').textContent(),'仔细阅读文档 时请仔细。');
    assert.equal(await page.locator('#link').textContent(),'仔细阅读文档');
    await rpc('preferences:save',{target:'zh-Hans',display:'bilingual',profileId:'deepseek-default'});await act('display');
    const annotations=await page.locator('#inline [data-si-owned=translation]').allTextContents();
    assert.ok(annotations.length>0&&annotations.every(text=>text.trim().length>0));
    await act('restore');
    assert.equal(await page.locator('#inline').textContent(),'Read documentation carefully.');
    await rpc('preferences:save',{target:'zh-Hans',display:'replace',profileId:'deepseek-default'});
    behavior='normal';
  });
  await step('Stop cancels requests and prevents later DOM writes',async()=>{
    await rpc('cache:clear');delay=700;const before=requests.length;await act('start');await until(()=>requests.length>before);await act('stop');await new Promise(resolve=>setTimeout(resolve,900));assert.equal((await status()).state,'stopped');assert.equal(await page.locator('#plain').textContent(),'Hello world.');await act('restore');delay=0;
  });
  await step('Model markup is inserted as plain text and never executes',async()=>{
    await rpc('cache:clear');behavior='html';await act('start');await complete();assert.equal(await page.locator('img').count(),0);assert.equal(await page.evaluate(()=>globalThis.hacked),undefined);assert.match(await page.locator('h1').textContent(),/<img/);await act('restore');behavior='normal';
  });
  await step('API authentication error is visible and preserves page',async()=>{
    await rpc('cache:clear');behavior='auth';await act('start');await complete();assert.match((await status()).message,/API Key/);assert.equal(await page.locator('#plain').textContent(),'Hello world.');await act('restore');behavior='normal';
  });
  await step('Cache prevents repeated successful requests and contains no API key',async()=>{
    await rpc('cache:clear');await act('start');await complete();await act('restore');const before=requests.length;await act('start');await complete();assert.equal(requests.length,before);
    const cached=await worker.evaluate(()=>chrome.storage.session.get('translationCache'));assert.ok(!JSON.stringify(cached).includes('test-key-not-a-real-secret'));await act('restore');
  });
  await step('Restored pages reuse paragraphs after scrolling, reordering, additions and edits',async()=>{
    const before=requests.length;
    await page.evaluate(()=>{
      const p=document.createElement('p');p.id='cache-added';p.textContent='A newly added cache paragraph.';document.body.prepend(p);
      document.body.append(document.querySelector('#plain'));
      document.querySelector('#changing').textContent='A changed cache paragraph.';
      window.scrollTo(0,document.body.scrollHeight);
    });
    await act('start');await complete();
    const texts=requests.slice(before).flatMap(r=>r.blocks.flatMap(b=>b.segments.map(s=>s.text)));
    assert.deepEqual(texts.sort(),['A newly added cache paragraph.','A changed cache paragraph.'].sort());
    assert.equal(await page.locator('#plain').textContent(),'你好，世界。');
    assert.equal(await page.locator('#cache-added').textContent(),'译：A newly added cache paragraph.');
    await act('restore');await page.evaluate(()=>window.scrollTo(0,0));
    const repeat=requests.length;await act('start');await complete();assert.equal(requests.length,repeat);await act('restore');
  });
  await step('Content script cannot read API configuration storage',async()=>{
    const result=await worker.evaluate(async(id)=>await chrome.scripting.executeScript({target:{tabId:id},func:async()=>{try{return await chrome.storage.local.get('settings');}catch{return 'denied';}}}),tabId);
    assert.ok(result[0].result==='denied'||!result[0].result.settings);
  });
  await step('Background suspension preserves settings and cache without requiring a permanently alive worker',async()=>{
    const session=await context.newCDPSession(ui),versions=new Map(),stopped=new Set();
    session.on('ServiceWorker.workerVersionUpdated',event=>{for(const v of event.versions){versions.set(v.versionId,v);if(v.runningStatus==='stopped')stopped.add(v.versionId);}});await session.send('ServiceWorker.enable');
    await until(()=>[...versions.values()].some(v=>v.scriptURL===worker.url()));const version=[...versions.values()].find(v=>v.scriptURL===worker.url());
    const backgroundUrl=worker.url();await worker.evaluate(()=>chrome.storage.session.set({jobHistory:{'forced-interruption':{state:'running',time:Date.now()}}}));
    // A UI poll may restart the worker before the next sampling tick; retain the actual stopped event.
    stopped.delete(version.versionId);await session.send('ServiceWorker.stopWorker',{versionId:version.versionId});await until(()=>stopped.has(version.versionId));
    const config=await rpc('settings:get');await until(()=>versions.get(version.versionId).runningStatus==='running');worker=context.serviceWorkers().find(w=>w.url()===backgroundUrl)??worker;assert.equal(config.profiles[0].model,'mock-translator');
    const metadata=await worker.evaluate(()=>chrome.storage.session.get('jobHistory'));assert.equal(metadata.jobHistory['forced-interruption'].state,'interrupted');
    const before=requests.length;await act('start');await complete();assert.equal(requests.length,before);await act('restore');await session.detach();
  });
  await step('Content and video teardown detach old message handlers and observers before reinjection',async()=>{
    await act('start');await complete();
    await worker.evaluate(id=>chrome.scripting.executeScript({target:{tabId:id},files:['video.js']}),tabId);
    await page.evaluate(()=>document.dispatchEvent(new CustomEvent('si-translate:teardown')));
    const replies=await worker.evaluate(id=>Promise.all(['page:get-status','video:get-status'].map(type=>
      chrome.tabs.sendMessage(id,{type},{frameId:0}).catch(()=>undefined))),tabId);
    assert.ok(replies.every(r=>!r));
    const before=requests.length;
    await page.evaluate(()=>{const p=document.createElement('p');p.textContent='No lingering translation';document.body.append(p);});
    await new Promise(r=>setTimeout(r,500));
    assert.equal(requests.length,before);
  });
  await step('100K-character page scan and render remain responsive with bounded script footprint',async()=>{
    await page.goto(`${origin}/article?performance`);await until(isInjected);
    await page.evaluate(()=>{document.body.replaceChildren();for(let i=0;i<1800;i++){const p=document.createElement('p');p.textContent=`Paragraph ${i}: Clear language makes a better reading experience.`;document.body.append(p);}globalThis.longTasks=[];new PerformanceObserver(list=>globalThis.longTasks.push(...list.getEntries().map(e=>e.duration))).observe({type:'longtask',buffered:false});});
    const cdp=await context.newCDPSession(page);await cdp.send('Performance.enable');const metrics=async()=>Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(m=>[m.name,m.value]));
    await cdp.send('HeapProfiler.collectGarbage');const baseline=await metrics(),before=requests.length;
    const loadedChars=await page.evaluate(()=>{globalThis.longTasks=[];globalThis.firstTranslationMs=0;globalThis.translationStarted=performance.now();const p=document.querySelector('p');const first=new MutationObserver(()=>{globalThis.firstTranslationMs=performance.now()-globalThis.translationStarted;first.disconnect();});first.observe(p,{characterData:true,subtree:true});return document.body.textContent.length;});
    const start=performance.now();await act('start');await complete();const durationMs=Math.round(performance.now()-start),tasks=await page.evaluate(()=>globalThis.longTasks),firstTranslationMs=await page.evaluate(()=>globalThis.firstTranslationMs);
    await cdp.send('HeapProfiler.collectGarbage');const after=await metrics();
    const data={loadedChars,sourceChars:(await status()).chars,durationMs,firstTranslationMs:Math.round(firstTranslationMs),baselineHeapBytes:Math.round(baseline.JSHeapUsedSize),translatedHeapBytes:Math.round(after.JSHeapUsedSize),heapDeltaBytes:Math.round(after.JSHeapUsedSize-baseline.JSHeapUsedSize),longTasks:tasks,maxLongTaskMs:Math.round(Math.max(0,...tasks)),requests:requests.length-before};
    await writeFile('artifacts/performance.json',JSON.stringify(data,null,2));assert.ok((await status()).limited);assert.ok((await status()).chars<=100000);assert.equal(tasks.length,0,'No added main-thread task over 50 ms');assert.ok(data.requests<=40,'Short paragraphs must be batched to control API overhead');await cdp.detach();
  });
  await step('Switching display during a yielded long-page restore cannot repaint restored paragraphs',async()=>{
    await displayPage('bilingual');
    const annotations=page.locator('[data-si-owned=translation]'),count=await annotations.count();
    assert.ok(count>1000);
    // Intercept only the first zero-delay yield in the isolated world to reproduce the race.
    await worker.evaluate(id=>chrome.scripting.executeScript({target:{tabId:id},func:()=>{
      const schedule=globalThis.setTimeout;
      let time=performance.now();
      performance.now=()=>time+=7;
      globalThis.setTimeout=(fn,delay,...args)=>{
        if(delay!==0)return schedule(fn,delay,...args);
        globalThis.setTimeout=schedule;delete performance.now;
        globalThis.resumeRestore=()=>fn(...args);
      };
    }}),tabId);
    const restoring=act('restore');
    try{
      await until(async()=>await annotations.count()===count-1);
      await displayPage('replace');
    }finally{
      await worker.evaluate(id=>chrome.scripting.executeScript({target:{tabId:id},func:()=>{
        globalThis.resumeRestore?.();delete globalThis.resumeRestore;
      }}),tabId);
      await restoring;
    }
    assert.equal((await status()).state,'idle');
    assert.equal(await annotations.count(),0);
    assert.ok(await page.locator('p').evaluateAll(ps=>ps.every((el,i)=>el.textContent===`Paragraph ${i}: Clear language makes a better reading experience.`)));
  });
  async function videoAct(action,bilingual){await activate();return rpc('video:action',{action,...(typeof bilingual==='boolean'?{bilingual}:{})});}
  async function captionText(){const session=await context.newCDPSession(page);try{const tree=await session.send('Accessibility.getFullAXTree');return tree.nodes.filter(n=>n.role?.value==='StaticText').map(n=>n.name?.value??'').join('\n');}finally{await session.detach();}}
  async function captionButton(name){const session=await context.newCDPSession(page);try{const tree=await session.send('Accessibility.getFullAXTree'),node=tree.nodes.find(n=>n.role?.value==='button'&&n.name?.value===name);if(!node)return;const {model}=await session.send('DOM.getBoxModel',{backendNodeId:node.backendDOMNodeId});return {x:(model.content[0]+model.content[2])/2,y:(model.content[1]+model.content[5])/2};}finally{await session.detach();}}
  const captionHandle=()=>captionButton('拖动字幕位置，方向键可移动');
  await step('Video captions load only on click, prefetch native VTT and preserve subtitle modes',async()=>{
    await page.goto(`${origin}/video`);await until(async()=>await page.locator('video').evaluate(v=>Number.isFinite(v.duration)));
    const before=requests.length;await new Promise(resolve=>setTimeout(resolve,300));assert.equal(requests.length,before);
    assert.equal(await page.evaluate(()=>!!globalThis.__siVideoTranslate),false);await activate();assert.equal((await rpc('video:status')).state,'idle');
    await activate();await popup.reload();await popup.locator('#video-fold > summary').click();await popup.locator('#video-start').click();
    await until(async()=> (await captionText()).includes('你好，世界。'));
    const texts=requests.slice(before).flatMap(r=>r.blocks.flatMap(b=>b.segments.map(s=>s.text)));
    assert.ok(texts.includes('Second subtitle.'));assert.ok(!texts.includes('A late subtitle.'));
    assert.equal(await page.locator('video').evaluate(v=>v.textTracks[0].mode),'hidden');
    await activate();await popup.reload();await until(async()=>await popup.locator('#video-start').textContent()==='重新开始');
    await page.screenshot({path:'artifacts/video-bilingual.png'});
  });
  const idleMetrics={};
  async function measureIdleCaption(mode){
    await page.bringToFront();
    const result=await worker.evaluate(async tabId=>(await chrome.scripting.executeScript({target:{tabId},func:async()=>{
      // Count in the extension's isolated world. The test's own geometry reads
      // use the original method and never contribute to the render counters.
      const video=document.querySelector('video'),host=document.querySelector('[data-si-owned=video]');
      const root=chrome.dom.openOrClosedShadowRoot(host);
      const videoRect=video.getBoundingClientRect,hostRect=host.getBoundingClientRect;
      const {width,transform}=video.style;
      let polls=0,heightReads=0,writes=0;
      const observer=new MutationObserver(records=>{writes+=records.length;});
      try{
        video.getBoundingClientRect=()=>{polls++;return videoRect.call(video);};
        host.getBoundingClientRect=()=>{heightReads++;return hostRect.call(host);};
        observer.observe(host,{attributes:true});
        observer.observe(root,{attributes:true,childList:true,characterData:true,subtree:true});
        const start=performance.now();
        while(polls<4&&performance.now()-start<5000)await new Promise(resolve=>setTimeout(resolve,50));
        const idle={polls,heightReads,writes:writes+observer.takeRecords().length,elapsedMs:Math.round(performance.now()-start)};
        const initial=hostRect.call(host);
        // A pure position change must follow the video without remeasuring.
        video.style.transform='translate(25px, 17px)';
        const waitForPoll=async()=>{
          const before=polls;
          while(polls===before&&performance.now()-start<8000)await new Promise(resolve=>setTimeout(resolve,50));
        };
        await waitForPoll();
        const moved=hostRect.call(host);
        const movement={x:moved.x-initial.x,y:moved.y-initial.y,heightReads:heightReads-idle.heightReads};
        const beforeResize=heightReads;
        video.style.width='620px';
        await waitForPoll();
        const resize={widthDelta:hostRect.call(host).width-initial.width,heightReads:heightReads-beforeResize};
        return {idle,movement,resize};
      }finally{
        observer.disconnect();
        delete video.getBoundingClientRect;delete host.getBoundingClientRect;
        video.style.width=width;video.style.transform=transform;
        window.dispatchEvent(new Event('resize'));
      }
    }}))[0].result,tabId);
    idleMetrics[mode]=result;
    await writeFile('artifacts/video-idle.json',JSON.stringify(idleMetrics,null,2));
    assert.ok(result.idle.polls>=4);
    assert.equal(result.idle.heightReads,0);assert.equal(result.idle.writes,0);
    assert.ok(Math.abs(result.movement.x-25)<1&&Math.abs(result.movement.y-17)<1);
    assert.equal(result.movement.heightReads,0);
    assert.ok(result.resize.widthDelta<-20);assert.equal(result.resize.heightReads,1);
  }
  await step('Idle video polls avoid overlay measurements and writes while following player geometry',async()=>{
    await measureIdleCaption('track');
  });
  await step('Caption studio synchronizes preview, popup and closed video shadow without model or font requests',async()=>{
    // Use a freshly loaded form so earlier provider edits cannot mask a spurious dirty transition.
    await ui.reload();
    await until(async()=>await ui.locator('#model').inputValue()==='mock-translator');
    assert.equal(await ui.locator('#save-bar.is-dirty').count(),0);
    const before=requests.length,fontRequests=[];
    const track=request=>{if(request.resourceType()==='font')fontRequests.push(request.url());};
    context.on('request',track);
    const control=id=>ui.locator('#opt-caption-'+id);
    const change=async(id,value)=>control(id).evaluate((input,value)=>{
      input.value=String(value);
      input.dispatchEvent(new Event('input',{bubbles:true}));
      input.dispatchEvent(new Event('change',{bubbles:true}));
    },value);
    async function compare(){
      const {preview,video}=await ui.evaluate(async tabId=>{
        function snapshot(){
          const host=document.querySelector('[data-si-owned=video]');
          const root=host?chrome.dom.openOrClosedShadowRoot(host):document.getElementById('caption-stage');
          const card=root.querySelector('.caption'),surface=card.querySelector('.surface');
          const source=card.querySelector('.source'),target=card.querySelector('.target'),chip=target.querySelector('.line-chip');
          const s=getComputedStyle(source),t=getComputedStyle(target);
          return {style:{
            family:t.fontFamily,weight:t.fontWeight,size:t.fontSize,sourceSize:s.fontSize,sourceWeight:s.fontWeight,
            color:t.color,sourceColor:s.color,stroke:t.webkitTextStrokeWidth,strokeColor:t.webkitTextStrokeColor,
            shadow:t.textShadow,paint:t.paintOrder,lineHeight:t.lineHeight,align:t.textAlign,
            order:card.dataset.order,sourceOrder:s.order,shape:card.dataset.bgShape,edge:card.dataset.edge,
            background:getComputedStyle(card).backgroundColor,surface:getComputedStyle(surface).backgroundColor,
            blur:getComputedStyle(surface).backdropFilter,line:getComputedStyle(chip).backgroundColor,
            clone:getComputedStyle(chip).webkitBoxDecorationBreak
          },target:target.textContent,source:source.textContent,first:target.offsetTop<source.offsetTop,
            fit:surface.offsetWidth<card.offsetWidth-8};
        }
        const [result]=await chrome.scripting.executeScript({target:{tabId},func:snapshot});
        return {preview:snapshot(),video:result.result};
      },tabId);
      assert.deepEqual(video.style,preview.style);
      assert.equal(video.source,'Hello world.');assert.equal(video.target,'你好，世界。');
      assert.equal(preview.source,'今日は新しい字幕スタイルを試してみましょう。');
      assert.equal(preview.target,'今天我们来试试全新的字幕外观样式，看看长句换行后的对齐效果。');
      return video;
    }
    const waitLayout=async fields=>until(async()=>{
      const saved=await rpc('caption:get');
      return Object.entries(fields).every(([key,value])=>saved[key]===value);
    });
    await popup.getByText('字幕位置与显示',{exact:true}).click();
    await popup.locator('details:has(#caption-open-studio)').screenshot({path:'artifacts/caption-popup.png',animations:'disabled'});
    await popup.locator('#caption-open-studio').click();
    await until(()=>ui.url().endsWith('options.html#captions'));
    await until(async()=>await ui.locator('a[href="#captions"]').getAttribute('aria-current')==='true');
    const studioScreenshot=async scheme=>{
      const viewport=ui.viewportSize();
      await ui.emulateMedia({colorScheme:scheme});
      await ui.setViewportSize({width:1280,height:1560});
      await ui.locator('#captions').evaluate(card=>card.scrollIntoView({block:'start'}));
      await ui.locator('#captions').screenshot({path:'artifacts/caption-studio-'+scheme+'.png',animations:'disabled'});
      await ui.setViewportSize(viewport);
    };
    await studioScreenshot('dark');
    assert.equal(await ui.locator('#opt-caption-presets [aria-pressed=true]').textContent(),'通透磨砂');
    const initial=await compare();
    assert.ok(initial.fit);assert.equal(initial.style.shape,'fit');assert.match(initial.style.blur,/blur/);
    assert.equal(initial.style.background,'rgba(0, 0, 0, 0)');
    assert.ok(parseFloat(initial.style.stroke)>=1.6);
    for(const scene of ['light','color','split','dark']){
      await ui.locator('.caption-scenes [data-scene='+scene+']').click();
      assert.equal(await ui.locator('#caption-stage').getAttribute('data-scene'),scene);
    }
    await ui.locator('#opt-caption-presets [data-caption-preset=netflix-outline]').click();
    await waitLayout({style:'minimal',textEdge:'heavy-outline'});
    assert.equal(await ui.locator('#save-bar.is-dirty').count(),0);
    assert.equal(await control('line-height').inputValue(),'1.45');
    assert.match(await ui.locator('#caption-readability').textContent(),/描边增强可读/);
    await control('font-family').selectOption('custom');
    await control('custom-font').fill('Bad;url(test)');
    assert.equal(await control('custom-font').getAttribute('aria-invalid'),'true');
    // A host document can register the same family as a local font. Using this
    // face inside even a closed shadow would start a request to the fixture server.
    await page.evaluate(()=>{
      const face=new FontFace('Site Alias','url(/unused-caption-font.woff2)');
      document.fonts.add(face);
      window.siteFont=face;
    });
    await control('custom-font').fill('Site Alias, Consolas');
    await waitLayout({customFont:'Site Alias, Consolas'});
    await until(async()=>await worker.evaluate(async tabId=>(await chrome.scripting.executeScript({target:{tabId},func:()=>{
      const host=document.querySelector('[data-si-owned=video]');
      return getComputedStyle(chrome.dom.openOrClosedShadowRoot(host).querySelector('.target')).fontFamily.startsWith('Consolas');
    }}))[0].result,tabId));
    assert.equal(await page.evaluate(()=>window.siteFont.status),'unloaded');
    await control('custom-font').fill('Consolas, Microsoft YaHei');
    await change('font-size',32);await change('source-scale',80);
    await change('text-color','#ffe879');
    await ui.locator('.caption-color:has(#opt-caption-source-color) [data-color="#93c5fd"]').click();
    await change('edge-color','#101114');
    await control('order').selectOption('target-first');
    await waitLayout({fontSize:32,sourceScale:.8,textColor:'#ffe879',sourceColor:'#93c5fd',edgeColor:'#101114',bilingualOrder:'target-first'});
    const outline=await compare();
    assert.ok(outline.first);assert.match(outline.style.family,/^Consolas/);
    assert.equal(outline.style.size,'32px');assert.equal(outline.style.sourceSize,'25.6px');
    assert.equal(outline.style.color,'rgb(255, 232, 121)');assert.equal(outline.style.sourceColor,'rgb(147, 197, 253)');
    assert.equal(outline.style.strokeColor,'rgb(16, 17, 20)');assert.ok(parseFloat(outline.style.stroke)>=4.79);
    assert.match(outline.style.paint,/stroke/);assert.equal(outline.style.surface,'rgba(0, 0, 0, 0)');
    assert.equal(await ui.locator('#opt-caption-presets [aria-pressed=true]').count(),0);
    await page.locator('#movie_player').screenshot({path:'artifacts/video-custom-outline.png'});
    await control('style').selectOption('solid');await control('bg-shape').selectOption('line');
    await control('edge').selectOption('shadow');
    await control('align').selectOption('left');await change('opacity',40);await change('bg-color','#000000');
    await waitLayout({style:'solid',bgShape:'line',textEdge:'shadow',textAlign:'left',opacity:.4,bgColor:'#000000'});
    const line=await compare();
    assert.equal(line.style.align,'left');assert.equal(line.style.stroke,'0px');assert.notEqual(line.style.shadow,'none');
    assert.equal(line.style.line,'rgba(0, 0, 0, 0.4)');assert.equal(line.style.clone,'clone');
    assert.equal(line.style.surface,'rgba(0, 0, 0, 0)');assert.equal(line.style.background,line.style.surface);
    assert.ok((await captionText()).split('\n').includes('你好，世界。'));
    await change('opacity',84);await waitLayout({opacity:.84});
    await page.locator('#movie_player').screenshot({path:'artifacts/video-custom-line.png'});
    await control('bg-shape').selectOption('bar');await control('font-family').selectOption('serif');
    await control('font-weight').selectOption('500');await control('line-height').selectOption('1.65');
    await waitLayout({bgShape:'bar',fontFamily:'serif',fontWeight:500,lineHeight:1.65});
    const bar=await compare();
    assert.equal(bar.style.background,'rgba(0, 0, 0, 0.84)');assert.match(bar.style.family,/Source Han Serif SC/);
    assert.equal(bar.style.weight,'500');assert.equal(bar.style.sourceWeight,'400');
    assert.equal(bar.style.line,'rgba(0, 0, 0, 0)');
    await control('show-original').setChecked(false);
    await until(async()=>!(await ui.locator('#caption-original').isChecked())&&!(await popup.locator('#video-bilingual').isChecked()));
    await ui.locator('#caption-original').setChecked(true);await waitLayout({showOriginal:true});
    assert.ok(await control('show-original').isChecked());
    await popup.locator('#caption-presets [data-caption-preset=bilingual-focus]').click();
    await until(async()=>await control('line-height').inputValue()==='1.52');
    assert.equal(await control('bg-shape').inputValue(),'fit');
    await popup.locator('#caption-edge').selectOption('raised');
    await until(async()=>await control('edge').inputValue()==='raised');
    await control('reset').click();await waitLayout({fontSize:22,textEdge:'outline',bilingualOrder:'source-first',customFont:''});
    assert.equal(await ui.locator('#save-bar.is-dirty').count(),0);
    await ui.emulateMedia({colorScheme:'light'});
    await ui.locator('.caption-scenes [data-scene=split]').click();
    await studioScreenshot('light');
    await activate();
    context.off('request',track);assert.deepEqual(fontRequests,[]);assert.equal(requests.length,before);
  });
  await step('Video timeline and layout still operate after a real MV3 worker restart',async()=>{
    await until(async()=>(await rpc('transcript:list')).sessions.some(s=>s.entries.length));
    const prior=(await rpc('transcript:list')).sessions.find(s=>s.entries.length);
    await until(()=>ui.evaluate(async id=>{
      const key='transcriptSession:'+id;
      const saved=await chrome.storage.local.get(['transcriptIndex',key,'transcriptSessions']);
      return saved.transcriptIndex?.includes(id)&&saved[key]?.entries.length&&!('transcriptSessions' in saved);
    },prior.id));
    const session=await context.newCDPSession(ui),versions=new Map(),stopped=new Set();
    session.on('ServiceWorker.workerVersionUpdated',event=>{for(const v of event.versions){versions.set(v.versionId,v);if(v.runningStatus==='stopped')stopped.add(v.versionId);}});await session.send('ServiceWorker.enable');
    await until(()=>[...versions.values()].some(v=>v.scriptURL===worker.url()));const version=[...versions.values()].find(v=>v.scriptURL===worker.url());
    const backgroundUrl=worker.url();
    // A UI poll may restart the worker before the next sampling tick; retain the actual stopped event.
    stopped.delete(version.versionId);await session.send('ServiceWorker.stopWorker',{versionId:version.versionId});await until(()=>stopped.has(version.versionId));
    const config=await rpc('settings:get');await until(()=>versions.get(version.versionId).runningStatus==='running');worker=context.serviceWorkers().find(w=>w.url()===backgroundUrl)??worker;assert.equal(config.profiles[0].model,'mock-translator');
    await session.detach();
    const restored=(await rpc('transcript:list')).sessions.find(s=>s.id===prior.id);
    assert.deepEqual(restored.entries.slice(0,prior.entries.length),prior.entries);
    const before=requests.length;
    const result=await worker.evaluate(async id=>(await chrome.scripting.executeScript({target:{tabId:id},func:async()=>{
      const send=message=>chrome.runtime.sendMessage(message);
      return Promise.all([
        send({type:'caption:quick',patch:{showOriginal:false}}),
        send({type:'transcript:record',sessionId:'restart-test',startMs:8123,source:'restart',translation:'恢复'})
      ]);
    }}))[0].result,tabId);
    assert.ok(result.every(r=>r.ok));
    assert.equal((await rpc('video:status')).bilingual,false);
    assert.equal((await rpc('transcript:list')).sessions.find(s=>s.id==='restart-test').entries[0].translation,'恢复');
    await rpc('transcript:delete',{id:'restart-test'});
    await rpc('caption:save',{patch:{showOriginal:true}});
    assert.equal((await rpc('video:status')).bilingual,true);assert.equal(requests.length,before);
  });
  await step('Fullscreen containers preserve caption overlays and page translation does not stop the video session',async()=>{
    await page.locator('#fullscreen').click();await until(async()=>await page.evaluate(()=>document.fullscreenElement?.id==='movie_player'));
    await until(async()=>await page.locator('#movie_player [data-si-owned=video]').count()===1);
    assert.ok((await captionText()).includes('你好，世界。'));
    await page.evaluate(()=>document.exitFullscreen());await act('start');await complete();assert.equal((await rpc('video:status')).state,'active');await act('restore');
  });
  await step('Caption dragging persists across timers and restart, fullscreen positions are independent, and layout changes send no model requests',async()=>{
    const before=requests.length,initial=await page.locator('[data-si-owned=video]').boundingBox();assert.ok(initial);assert.equal(await captionHandle(),undefined);const fontBefore=(await rpc('caption:get')).fontSize;
    const point={x:initial.x+initial.width/2,y:initial.y+initial.height/2};await page.mouse.move(point.x,point.y);await page.mouse.down();await page.mouse.move(point.x+45,point.y-80,{steps:6});await page.mouse.up();
    await until(async()=>!!(await rpc('caption:get')).normal);assert.equal((await rpc('caption:get')).fontSize,fontBefore);const moved=await page.locator('[data-si-owned=video]').boundingBox();assert.ok(moved.y<initial.y-40);assert.ok(moved.x>initial.x+20);
    await new Promise(r=>setTimeout(r,500));const stable=await page.locator('[data-si-owned=video]').boundingBox();assert.ok(Math.abs(stable.y-moved.y)<2);
    await videoAct('stop');await videoAct('start');await until(async()=> (await captionText()).includes('你好，世界。'));const reopened=await page.locator('[data-si-owned=video]').boundingBox();assert.ok(Math.abs(reopened.y-moved.y)<2);
    const normal=(await rpc('caption:get')).normal;await page.locator('#fullscreen').click();await until(async()=>!!await page.evaluate(()=>document.fullscreenElement));await until(async()=>!!await captionButton('左上角缩放字幕'));const fullBox=await page.locator('[data-si-owned=video]').boundingBox();assert.ok(fullBox);const fullPoint={x:fullBox.x+fullBox.width/2,y:fullBox.y+fullBox.height/2};await page.mouse.move(fullPoint.x,fullPoint.y);await page.mouse.down();await page.mouse.move(fullPoint.x-30,fullPoint.y-35,{steps:4});await page.mouse.up();await until(async()=>!!(await rpc('caption:get')).fullscreen);assert.deepEqual((await rpc('caption:get')).normal,normal);assert.equal(await captionHandle(),undefined);await page.evaluate(()=>document.exitFullscreen());
    await rpc('caption:save',{patch:{locked:true,fontSize:28,width:80,opacity:.5,mode:'screen'}});await until(async()=>!await captionButton('左上角缩放字幕'));await activate();await popup.reload();await popup.getByText('字幕位置与显示',{exact:true}).click();assert.equal(await popup.locator('#caption-font').inputValue(),'28');assert.ok(await popup.locator('#caption-lock').isChecked());
    await popup.locator('#caption-reset').click();await until(async()=>!(await rpc('caption:get')).normal);assert.ok(!(await rpc('caption:get')).locked);await until(async()=>!!await captionButton('右下角缩放字幕'));assert.equal(await captionHandle(),undefined);assert.equal(requests.length,before);
    await page.screenshot({path:'artifacts/video-layout.png'});
  });
  await step('Dragging the caption body and all four resize corners persist geometry, preserve opposite anchors, cancel safely and respect locking',async()=>{
    const before=requests.length,box=()=>page.locator('[data-si-owned=video]').boundingBox();
    await rpc('caption:save',{patch:{mode:'screen'}});
    await page.evaluate(()=>{globalThis.captionPageClicks=0;document.body.addEventListener('click',()=>globalThis.captionPageClicks++);});
    const initial=await box(),point={x:initial.x+initial.width/2,y:initial.y+initial.height/2};
    await page.mouse.move(point.x,point.y);await page.mouse.down();await page.mouse.move(point.x-45,point.y-45,{steps:5});await page.mouse.up();
    await until(async()=>!!(await rpc('caption:get')).normal);assert.equal((await rpc('caption:get')).fontSize,22);let moved=await box();assert.ok(Math.abs(moved.x-initial.x+45)<2&&Math.abs(moved.y-initial.y+45)<2);assert.equal(await captionHandle(),undefined);
    for(const [label,west,north] of [['左上角',true,true],['右上角',false,true],['左下角',true,false],['右下角',false,false]]){
      const old=await box(),grip=await captionButton(label+'缩放字幕');assert.ok(grip);
      await page.mouse.move(grip.x,grip.y);await page.mouse.down();await page.mouse.move(grip.x+(west?-30:30),grip.y+(north?-20:20),{steps:5});await page.mouse.up();
      await until(async()=>{const b=await box();return b.width>old.width+25&&b.height>old.height+15;});
      const b=await box();assert.ok(Math.abs((west?b.x+b.width:b.x)-(west?old.x+old.width:old.x))<2);assert.ok(Math.abs((north?b.y+b.height:b.y)-(north?old.y+old.height:old.y))<2);
      await until(async()=>!!(await rpc('caption:get')).normalSize);
    }
    await new Promise(r=>setTimeout(r,300));const resized=await box(),normal=await rpc('caption:get');assert.ok(normal.normalSize);assert.ok(normal.fontSize>22);
    assert.equal(await page.evaluate(()=>globalThis.captionPageClicks),0);
    const grip=await captionButton('左上角缩放字幕');await page.mouse.move(grip.x,grip.y);await page.mouse.down();await page.mouse.move(grip.x-35,grip.y-30);await page.keyboard.press('Escape');await page.mouse.up();
    assert.deepEqual((await rpc('caption:get')).normalSize,normal.normalSize);const cancelled=await box();assert.ok(Math.abs(cancelled.width-resized.width)<2&&Math.abs(cancelled.y-resized.y)<2);
    await videoAct('stop');await videoAct('start');await until(async()=> (await captionText()).includes('你好，世界。'));moved=await box();assert.ok(Math.abs(moved.width-resized.width)<2&&Math.abs(moved.height-resized.height)<2&&Math.abs(moved.y-resized.y)<2);
    await page.locator('#fullscreen').click();await until(async()=>!!await page.evaluate(()=>document.fullscreenElement));await until(async()=>!!await captionButton('左上角缩放字幕'));const fullGrip=await captionButton('左上角缩放字幕');await page.mouse.move(fullGrip.x,fullGrip.y);await page.mouse.down();await page.mouse.move(fullGrip.x-20,fullGrip.y-15,{steps:3});await page.mouse.up();
    await until(async()=>!!(await rpc('caption:get')).fullscreenSize);assert.deepEqual((await rpc('caption:get')).normalSize,normal.normalSize);await page.evaluate(()=>document.exitFullscreen());
    await rpc('caption:save',{patch:{locked:true}});await until(async()=>!await captionButton('左上角缩放字幕'));assert.equal(await captionHandle(),undefined);assert.deepEqual((await rpc('caption:get')).normalSize,normal.normalSize);
    await rpc('caption:save',{patch:{locked:false}});await until(async()=>!!await captionButton('右下角缩放字幕'));await page.screenshot({path:'artifacts/video-resize.png'});
    await rpc('caption:save',{patch:{opacity:.6}});assert.deepEqual((await rpc('caption:get')).normalSize,normal.normalSize);
    await rpc('caption:save',{patch:{width:75}});assert.equal((await rpc('caption:get')).normalSize,undefined);assert.equal((await rpc('caption:get')).fullscreenSize,undefined);
    await rpc('caption:reset');assert.equal(requests.length,before);
  });
  await step('Video caption seek, pause, speed, bilingual switch and replay cache stay synchronized',async()=>{
    await page.locator('video').evaluate(async v=>{v.currentTime=4.8;await v.play();});await until(async()=>await page.locator('video').evaluate(v=>v.currentTime>=5.1));
    await page.locator('video').evaluate(v=>v.pause());await until(async()=> (await captionText()).includes('译：Second subtitle.'));
    await page.locator('video').evaluate(v=>v.currentTime=6);await until(async()=> (await captionText()).includes('译：Second subtitle.'));
    await page.locator('video').evaluate(v=>{v.playbackRate=2;v.pause();});const stable=await captionText();await new Promise(resolve=>setTimeout(resolve,350));assert.equal(await captionText(),stable);
    await videoAct('display',false);await until(async()=>!(await captionText()).split('\n').includes('Second subtitle.'));
    assert.equal((await rpc('caption:get')).showOriginal,false);
    await until(async()=>!(await ui.locator('#caption-original').isChecked())&&!(await popup.locator('#video-bilingual').isChecked()));
    await ui.locator('#caption-original').setChecked(true);await until(async()=>(await captionText()).split('\n').includes('Second subtitle.'));
    await ui.locator('#caption-original').setChecked(false);await until(async()=>!(await captionText()).split('\n').includes('Second subtitle.'));
    const before=requests.length;await page.locator('video').evaluate(v=>v.currentTime=1);await until(async()=> (await captionText()).includes('你好，世界。'));assert.equal(requests.length,before);
    await page.locator('video').evaluate(v=>v.currentTime=61);await until(async()=> (await captionText()).includes('译：A late subtitle.'));
    assert.ok(!((await captionText()).includes('你好，世界。')));
    await videoAct('stop');assert.equal(await page.locator('[data-si-owned=video]').count(),0);assert.equal(await page.locator('video').evaluate(v=>v.textTracks[0].mode),'disabled');
    const stopped=requests.length;await new Promise(resolve=>setTimeout(resolve,350));assert.equal(requests.length,stopped);
    await videoAct('start');await until(async()=> (await captionText()).includes('译：A late subtitle.'));
    assert.ok(!(await captionText()).split('\n').includes('A late subtitle.'));assert.equal((await rpc('caption:get')).showOriginal,false);
    assert.equal(requests.length,stopped);await videoAct('stop');
  });
  await step('Seeking and stopping drop late subtitle responses; failures retain readable source',async()=>{
    await rpc('cache:clear');await page.locator('video').evaluate(v=>{v.playbackRate=1;v.currentTime=1;});delay=500;
    const before=requests.length;await videoAct('start');await until(()=>requests.length>before);
    await page.locator('video').evaluate(v=>v.currentTime=61);await until(async()=> (await captionText()).includes('译：A late subtitle.'));
    assert.ok(!(await captionText()).includes('你好，世界。'));await videoAct('stop');delay=0;
    await rpc('cache:clear');behavior='auth';await videoAct('start');await until(async()=> (await rpc('video:status')).message.includes('API Key'));
    assert.ok((await captionText()).includes('A late subtitle.'));await new Promise(resolve=>setTimeout(resolve,1100));assert.match((await rpc('video:status')).message,/API Key/);behavior='normal';await videoAct('retry');await until(async()=> (await captionText()).includes('译：A late subtitle.'));await videoAct('stop');
  });
  await step('Long captions remain readable through page controls and viewport changes instead of silent clipping',async()=>{
    const before=requests.length;await rpc('caption:save',{patch:{mode:'screen',fontSize:40,width:35}});
    const send=data=>worker.evaluate(async({id,data})=>chrome.tabs.sendMessage(id,data),{id:tabId,data});
    await send({type:'video:live-start',sessionId:'layout-test'});await send({type:'video:live-caption',sessionId:'layout-test',source:'日本語の長い説明。'.repeat(10),translation:'这是需要完整显示的较长字幕。'.repeat(8)+'结尾标记'});
    await until(async()=>!!await captionButton('字幕操作'));assert.equal(await captionButton('下一页字幕'),undefined);const opener=await captionButton('字幕操作');await page.mouse.click(opener.x,opener.y);
    await until(async()=>!!await captionButton('下一页字幕'));let sawEnd=false;
    for(let i=0;i<20;i++){if((await captionText()).includes('结尾标记')){sawEnd=true;break;}const next=await captionButton('下一页字幕');await page.mouse.click(next.x,next.y);}
    assert.ok(sawEnd);await page.setViewportSize({width:640,height:480});await until(async()=>{const bounds=await page.locator('[data-si-owned=video]').boundingBox();return bounds.x>=0&&bounds.x+bounds.width<=640&&bounds.y>=0&&bounds.y+bounds.height<=480;});
    await page.screenshot({path:'artifacts/video-long-caption.png'});await page.setViewportSize({width:1280,height:900});
    await rpc('caption:save',{patch:{showOriginal:false}});
    await send({type:'video:live-caption',sessionId:'layout-test',preview:true,source:'识别草稿不应出现'});
    await send({type:'video:live-caption',sessionId:'layout-test',source:'原文不应出现',translation:'只显示译文'});
    await until(async()=>(await captionText()).includes('只显示译文'));
    const liveText=await captionText();assert.ok(!liveText.includes('原文不应出现'));assert.ok(!liveText.includes('识别草稿不应出现'));assert.ok(!liveText.split('\n').some(line=>line.startsWith('识别中')));
    await send({type:'video:stop'});await rpc('caption:reset');assert.equal(requests.length,before);
  });
  await step('Line backgrounds keep confirmed text and provisional ASR drafts separate at 48px',async()=>{
    const before=requests.length;
    await rpc('caption:save',{patch:{readingMode:'live',bgShape:'line',style:'solid',fontSize:48}});
    const send=data=>worker.evaluate(async({id,data})=>chrome.tabs.sendMessage(id,data),{id:tabId,data});
    const sessionId='line-draft-test';
    await send({type:'video:live-start',sessionId});
    await send({type:'video:live-caption',sessionId,preview:true,source:'原文草稿',fixed:'原文',draft:'草稿'});
    await until(async()=>await worker.evaluate(async tabId=>(await chrome.scripting.executeScript({target:{tabId},func:()=>{
      const host=document.querySelector('[data-si-owned=video]');
      const chip=host&&chrome.dom.openOrClosedShadowRoot(host).querySelector('.source .line-chip');
      return chip?.textContent==='原文草稿'&&chip.querySelector('.draft')?.textContent==='草稿';
    }}))[0].result,tabId));
    await send({type:'video:live-caption',sessionId,preview:true,source:'原文已确认',fixed:'原文已确认',draft:''});
    await until(async()=>(await captionText()).split('\n').includes('原文已确认'));
    await send({type:'video:stop'});await rpc('caption:reset');assert.equal(requests.length,before);
  });
  await step('Live source snapshots paint whole words directly without animation, stale fallback or node churn',async()=>{
    const before=requests.length,sessionId='instant-source';
    await page.bringToFront();await rpc('caption:save',{patch:{readingMode:'live',showOriginal:true}});
    const send=(payload,type='video:live-caption')=>worker.evaluate(({id,data})=>chrome.tabs.sendMessage(id,data),
      {id:tabId,data:{type,sessionId,...payload}});
    const preview=(itemId,fixed,draft='')=>send({itemId,preview:true,source:fixed+draft,fixed,draft});
    await send({},'video:live-start');
    // No trace on this fixture. Diagnostic two-frame callbacks are tested separately.
    await send({pieceId:'old:0',source:'Older source.',translation:'上一句。'});
    const inspect=(action='read')=>worker.evaluate(async({id,action})=>(await chrome.scripting.executeScript({
      target:{tabId:id},args:[action],func:action=>{
        const host=document.querySelector('[data-si-owned=video]'),root=chrome.dom.openOrClosedShadowRoot(host);
        const line=root.querySelector('.source'),chip=line.querySelector('.line-chip'),draft=chip.querySelector('.draft');
        if(action==='start'){
          const raf=window.requestAnimationFrame;
          const probe=globalThis.sourceProbe={fixed:chip.firstChild,draft,draftText:draft.firstChild,frames:0,rebuilds:0,raf};
          window.requestAnimationFrame=cb=>{probe.frames++;return raf.call(window,cb);};
          probe.observer=new MutationObserver(records=>{probe.rebuilds+=records.length;});
          probe.observer.observe(chip,{childList:true,subtree:true});
        }
        const probe=globalThis.sourceProbe;
        if(action==='end'){
          window.requestAnimationFrame=probe.raf;probe.observer.disconnect();delete globalThis.sourceProbe;
        }
        const style=getComputedStyle(line);
        return {source:line.textContent,hidden:line.hidden,fixed:chip.firstChild.nodeValue,draft:draft.textContent,
          reused:probe.fixed===chip.firstChild&&probe.draft===draft&&probe.draftText===draft.firstChild,
          frames:probe.frames,rebuilds:probe.rebuilds,lines:line.getBoundingClientRect().height/parseFloat(style.lineHeight),
          columns:Math.floor((host.getBoundingClientRect().width-40)/parseFloat(style.fontSize)),
          transitions:[...root.querySelectorAll('button,.resize')].some(el=>getComputedStyle(el).transitionDuration!=='0s'),
          animations:root.getAnimations().length};
      }
    }))[0].result,{id:tabId,action});
    const initial=await inspect('start');
    try{
      await preview('a','I am ','still spea');
      const first=await inspect();assert.equal(first.fixed,'I am ');assert.equal(first.draft,'still');
      await preview('a','I am ','still speaking ');
      assert.equal((await inspect()).source,'I am still speaking');
      await preview('a','I was speaking',' yesterday!');
      assert.equal((await inspect()).source,'I was speaking yesterday!');
      await preview('b','次回は金曜日','の予定');
      assert.equal((await inspect()).source,'次回は金曜日の予定');
      await preview('b','次回は土曜日','の予定です');
      await preview('b','');
      await preview('c','');
      assert.equal((await inspect()).source,'次回は土曜日の予定です');
      await preview('c','','hel');
      const pending=await inspect();assert.equal(pending.source,'');assert.equal(pending.hidden,true);
      await preview('c','','hello ');
      assert.equal((await inspect()).source,'hello');
      const full='春'.repeat(initial.columns*2);
      await preview('long',full);const whole=await inspect();
      await preview('long',full+'終');
      await new Promise(resolve=>setTimeout(resolve,310));
      const tail=await inspect();
      assert.equal(whole.source,full);assert.equal(tail.source,full.slice(1)+'終');
      assert.ok(tail.lines>1&&tail.lines<=2.05,JSON.stringify(tail));
      assert.ok(tail.reused);assert.equal(tail.rebuilds,0);assert.equal(tail.frames,0);
      assert.equal(tail.animations,0);assert.equal(tail.transitions,false);
      await send({resetProvisional:true});assert.equal((await inspect()).source,'Older source.');
      await writeFile('artifacts/live-source.json',JSON.stringify({frames:tail.frames,rebuilds:tail.rebuilds,
        reused:tail.reused,lines:tail.lines,windowChars:[whole.source.length,tail.source.length]},null,2));
      assert.equal(requests.length,before);
    }finally{await inspect('end');await send({},'video:stop');await rpc('caption:reset');}
  });
  await step('A revised fragment replaces only its part of the main bilingual pair before moving to history',async()=>{
    const sessionId='merged-corrections';
    const send=(payload,type='video:live-caption')=>worker.evaluate(({id,data})=>chrome.tabs.sendMessage(id,data),
      {id:tabId,data:{type,sessionId,...payload}});
    const read=()=>worker.evaluate(async id=>(await chrome.scripting.executeScript({target:{tabId:id},func:()=>{
      const root=chrome.dom.openOrClosedShadowRoot(document.querySelector('[data-si-owned=video]'));
      return [root.querySelector('.source').textContent,root.querySelector('.target').textContent,
        ...[...root.querySelectorAll('.prev-line')].filter(line=>!line.hidden).map(line=>line.textContent)];
    }}))[0].result,tabId);
    await send({},'video:live-start');
    try{
      await send({pieceId:'talk:0',version:'first',source:'I will',translation:'我会'});
      await send({pieceId:'talk:1',version:'second',source:'go tomorrow.',translation:'明天去。'});
      assert.deepEqual(await read(),['I will go tomorrow.','我会明天去。']);
      await send({pieceId:'talk:0',version:'fix-first',source:'We will',translation:'我们会',late:true});
      await send({pieceId:'talk:1',version:'fix-second',source:'go today.',translation:'今天去。'});
      assert.deepEqual(await read(),['We will go today.','我们会今天去。']);
      await send({pieceId:'talk:2',version:'next',source:'See you!',translation:'再见！'});
      assert.deepEqual(await read(),['See you!','再见！','我们会今天去。']);
    }finally{await send({},'video:stop');}
  });
  await step('Fit stays centered through 24/25 characters, newlines, pagination and explicit alignments',async()=>{
    const send=data=>worker.evaluate(({id,data})=>chrome.tabs.sendMessage(id,data),{id:tabId,data});
    const snapshot=()=>worker.evaluate(async tabId=>(await chrome.scripting.executeScript({target:{tabId},func:()=>{
      const host=document.querySelector('[data-si-owned=video]'),root=chrome.dom.openOrClosedShadowRoot(host);
      const surface=root.querySelector('.surface').getBoundingClientRect(),box=host.getBoundingClientRect();
      const target=root.querySelector('.target'),source=root.querySelector('.source');
      return {shift:surface.left+surface.width/2-box.left-box.width/2,align:getComputedStyle(target).textAlign,
        source:source.textContent,target:target.textContent,height:box.height,top:box.top,bottom:box.bottom,
        history:[...root.querySelectorAll('.prev-line')].filter(el=>!el.hidden).map(el=>el.textContent)};
    }}))[0].result,tabId);
    const sessionId='stable';await rpc('caption:reset');
    await send({type:'video:live-start',sessionId});
    const spoken=['皆さん、こんにちは。','聞こえますか？','配信は土曜日です。','一緒にどう？','もちろん。','またその時に！'];
    const emit=(pieceId,translation)=>send({type:'video:live-caption',sessionId,pieceId,traceId:pieceId==='one'?undefined:'test-'+pieceId,source:spoken[pieceId]??'今日の話題です。',translation});
    for(const align of ['center','auto','left']){
      if(align!=='center')await rpc('caption:save',{patch:{textAlign:align}});
      for(const text of ['夏'.repeat(24),'夏'.repeat(25),'上段\n下段','長'.repeat(85)]){
        await emit('one',text);
        const snap=await snapshot();
        assert.ok(Math.abs(snap.shift)<1,JSON.stringify(snap));
        const expected=align==='auto'?(text.length>24||text.includes('\n')?'left':'center'):align;
        assert.equal(snap.align,expected);
        if(text.length>80){
          await worker.evaluate(async tabId=>chrome.scripting.executeScript({target:{tabId},func:()=>{
            const root=chrome.dom.openOrClosedShadowRoot(document.querySelector('[data-si-owned=video]'));
            root.querySelector('[aria-label="下一页字幕"]').click();
          }}),tabId);
          const last=await snapshot();
          assert.ok(last.target.length<24);assert.equal(last.align,expected);assert.ok(Math.abs(last.shift)<1);
        }
      }
    }
    await send({type:'video:stop'});await rpc('caption:reset');
    await send({type:'video:live-start',sessionId});
    const turns=['大家好。','能听到吗？','周六开播。','要一起吗？','当然。','到时候见！'];
    // Capture real double-frame paint acknowledgements in the isolated world.
    const paintLog=action=>worker.evaluate(async({tabId,action})=>(await chrome.scripting.executeScript({target:{tabId},args:[action],func:action=>{
      if(action==='start'){
        const send=chrome.runtime.sendMessage;
        globalThis.restorePaint=()=>{chrome.runtime.sendMessage=send;};
        globalThis.testPaint=[];
        chrome.runtime.sendMessage=function(m,...rest){
          if(m.type==='speech:paint'){globalThis.testPaint.push([m.traceId,m.history]);return Promise.resolve({ok:true});}
          return send.call(chrome.runtime,m,...rest);
        };
      }
      if(action==='end'){globalThis.restorePaint();delete globalThis.restorePaint;}
      return globalThis.testPaint;
    }}))[0].result,{tabId,action});
    await page.bringToFront();await paintLog('start');
    for(const [i,text] of turns.entries())await emit(String(i),text);
    const first=await snapshot();
    assert.deepEqual([...first.history,first.target],turns.slice(0,3));
    await until(async()=>(await snapshot()).target===turns.at(-1));
    assert.deepEqual((await snapshot()).history,turns.slice(3,5));
    assert.equal((await snapshot()).source,spoken[5]);
    await until(async()=>(await paintLog('read')).length>=6);
    const painted=await paintLog('end');
    assert.deepEqual(painted.map(([id])=>id).sort(),turns.map((_,i)=>'test-'+i));
    assert.ok(painted.some(([,history])=>history));
    assert.ok(painted.some(([,history])=>!history));
    await page.mouse.move(5,5);
    await page.locator('#movie_player').screenshot({path:'artifacts/video-burst-bilingual.png'});
    await measureIdleCaption('live');
    await rpc('caption:save',{patch:{showOriginal:false}});
    const single=await snapshot();assert.equal(single.source,'');assert.deepEqual(single.history,turns.slice(3,5));
    await page.locator('#movie_player').screenshot({path:'artifacts/video-burst-translation.png'});
    await rpc('caption:save',{patch:{mode:'screen',fontSize:48,showOriginal:true}});
    for(const [height,count] of [[290,1],[240,0]]){
      await page.setViewportSize({width:840,height});
      await until(async()=>(await snapshot()).history.length===count);
      const state=await snapshot();
      assert.ok(state.top>=0&&state.bottom<=height,JSON.stringify(state));
    }
    await page.screenshot({path:'artifacts/video-compact-48px.png'});
    await page.setViewportSize({width:1280,height:900});
    await send({type:'video:stop'});await rpc('caption:reset');
  });
  await step('Unsupported videos explain missing captions and dynamic player removal releases overlays',async()=>{
    await page.locator('video').evaluate(v=>v.querySelector('track').remove());const unsupported=await videoAct('start');assert.equal(unsupported.state,'error');assert.match(unsupported.message,/没有可读取的字幕/);assert.match(unsupported.message,/开始实时翻译/);assert.doesNotMatch(unsupported.message,/后续版本/);assert.equal(await page.locator('[data-si-owned=video]').count(),0);
    await page.goto(`${origin}/video`);await until(async()=>await page.locator('video').evaluate(v=>Number.isFinite(v.duration)));await videoAct('start');await until(async()=>await page.locator('[data-si-owned=video]').count()===1);
    await page.locator('video').evaluate(v=>v.remove());await until(async()=> (await rpc('video:status')).state==='stopped');assert.equal(await page.locator('[data-si-owned=video]').count(),0);
  });
  await step('YouTube visible-caption adapter translates caption changes and releases on SPA video switch',async()=>{
    const html=videoFixture.replace('src="/silence.wav"',`src="${origin}/silence.wav"`).replace(/<track[^>]*>/,'');
    await context.route('https://www.youtube.com/watch*',route=>route.fulfill({contentType:'text/html',body:html}));
    await page.goto('https://www.youtube.com/watch?v=fixture');await activate();
    const before=requests.length;await videoAct('start');assert.equal(requests.length,before);
    await page.locator('.ytp-caption-segment').evaluate(e=>e.textContent='Hello world.');await until(async()=> (await captionText()).includes('你好，世界。'));
    await act('start');await complete();assert.equal(await page.locator('.ytp-caption-segment').textContent(),'Hello world.');await act('restore');
    await page.locator('.ytp-caption-segment').evaluate(e=>e.textContent='English and 日本語 mixed.');await until(async()=> (await captionText()).includes('英语和日语混合。'));
    const changeLine=text=>page.locator('.ytp-caption-segment').evaluate((e,t)=>e.textContent=t,text);
    const started=text=>requests.find(r=>r.blocks.some(b=>b.segments.some(s=>s.text===text)));
    delay=1700;
    try{
      await changeLine('First long request.');await until(()=>started('First long request.'));
      await changeLine('Second long request.');await until(()=>started('Second long request.'));
      assert.ok(started('Second long request.').at-started('First long request.').at<delay);
      await changeLine('Brief third line.');await new Promise(r=>setTimeout(r,450));
      await changeLine('Current fourth line.');
      await until(()=>started('Brief third line.')&&started('Current fourth line.'));
      await until(async()=> (await captionText()).includes('译：Current fourth line.'));
      const visible=await captionText();
      assert.ok(!visible.includes('Brief third line.'));
      await until(async()=>(await rpc('transcript:list')).sessions.some(s=>s.entries.some(e=>e.source==='Brief third line.')));
    }finally{delay=0;}
    // A complete line shorter than one 200 ms poll still reaches the transcript.
    await changeLine('Quick interjection!');
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    await changeLine('Whole line from SSE.');
    await until(()=>started('Quick interjection!'));
    await until(()=>started('Whole line from SSE.'));
    assert.equal(started('Whole line from SSE.').input.stream,true);
    await new Promise(r=>setTimeout(r,280));
    assert.ok(!(await captionText()).includes('译：Whole'));
    await until(async()=> (await captionText()).includes('译：Whole line from SSE.'));
    // Auto-generated YouTube captions update every ~200 ms without pausing; max-wait must still translate and show them.
    delay=250;
    try{
      const rolling=['Auto caption word','Auto caption word one','Auto caption word one two','Auto caption word one two three','Auto caption word one two three four','Auto caption word one two three four five'];
      for(const sample of rolling){await page.locator('.ytp-caption-segment').evaluate((e,t)=>{e.textContent=t;},sample);await new Promise(r=>setTimeout(r,200));}
      await until(async()=>(await captionText()).includes('译：Auto caption word'));
    }finally{delay=0;}
    await page.locator('.ytp-caption-window-container').evaluate(e=>e.style.display='none');await until(async()=>await page.locator('[data-si-owned=video]').isHidden());
    await page.evaluate(()=>history.pushState({},'','/watch?v=another'));await until(async()=> (await rpc('video:status')).state==='stopped');assert.equal(await page.locator('[data-si-owned=video]').count(),0);
    await context.unroute('https://www.youtube.com/watch*');
  });
  await step('YouTube player controls mount without selection access or requests, remount once, and sync subtitle start/stop',async()=>{
    const origins=await rpc('selection:origins');await rpc('selection:save',{origins:[]});
    const html=videoFixture.replace('src="/silence.wav"',`src="${origin}/silence.wav"`).replace(/<track[^>]*>/,'');
    await context.route('https://www.youtube.com/watch*',route=>route.fulfill({contentType:'text/html',body:html}));
    const before=requests.length;await page.goto('https://www.youtube.com/watch?v=controls');await activate();
    const controls=page.locator('#si-player-controls'),toggle=controls.locator('#toggle'),captions=controls.locator('#captions');
    await until(async()=>await controls.count()===1);assert.equal(requests.length,before);
    assert.equal(await controls.evaluate(el=>el.parentElement.className),'ytp-right-controls');
    await page.evaluate(()=>{window.playerClicks=0;document.querySelector('#movie_player').addEventListener('click',()=>window.playerClicks++);});
    await toggle.click();await until(async()=>await captions.isEnabled());
    // Synthetic site clicks must not start translation. The following keyboard press is a real user gesture.
    await captions.evaluate(el=>el.click());assert.equal((await rpc('video:status')).state,'idle');
    await captions.focus();await page.keyboard.press('Enter');await until(async()=>await captions.getAttribute('aria-checked')==='true');
    assert.equal(await page.evaluate(()=>window.playerClicks),0);
    await page.locator('.ytp-caption-segment').evaluate(el=>el.textContent='Hello world.');await until(async()=>(await captionText()).includes('你好，世界。'));
    assert.ok(await controls.locator('#panel').evaluate(el=>el.matches(':popover-open')));
    await controls.locator('#caption-style').click();await until(async()=>await controls.locator('#caption-style-val').textContent()==='无框描边');
    await controls.locator('#caption-style').click();await until(async()=>await controls.locator('#caption-style-val').textContent()==='深色高对比');
    await controls.locator('#caption-style').click();await until(async()=>await controls.locator('#caption-style-val').textContent()==='轻磨砂');
    await controls.locator('#font-inc').click();await until(async()=>await controls.locator('#font-size-val').textContent()==='24px');
    await controls.locator('#font-dec').click();await until(async()=>await controls.locator('#font-size-val').textContent()==='22px');
    await page.screenshot({path:'artifacts/player-controls.png'});
    const fromPlayer=message=>worker.evaluate(async({tabId,message})=>(await chrome.scripting.executeScript({
      target:{tabId},func:payload=>chrome.runtime.sendMessage(payload),args:[message]
    }))[0].result,{tabId,message});
    const savedLayout=await rpc('caption:get'),count=requests.length;
    for(const patch of [{preset:'unknown'},{textColor:'#bad'},{customFont:'unsafe;url()'},{fontSize:49}]){
      assert.equal((await fromPlayer({type:'player:caption',patch})).ok,false);
    }
    assert.equal((await fromPlayer({type:'player:settings',hash:'../popup.html'})).ok,false);
    assert.deepEqual(await rpc('caption:get'),savedLayout);
    assert.ok((await fromPlayer({type:'player:caption',patch:{preset:'high-contrast',fontSize:46,textAlign:'center'}})).ok);
    await until(async()=>await controls.locator('#font-size-val').textContent()==='46px');
    await controls.locator('#font-inc').click();
    await until(async()=>await controls.locator('#font-inc').isDisabled()&&(await rpc('caption:get')).fontSize===48);
    assert.equal(await ui.locator('#opt-caption-font-size').inputValue(),'48');
    assert.equal(await ui.locator('#opt-caption-align').inputValue(),'center');
    assert.equal(await ui.locator('#opt-caption-presets [aria-pressed=true]').textContent(),'高对比');
    await rpc('caption:reset');assert.equal(requests.length,count);
    await ui.locator('a[href="#reading"]').click();
    await controls.locator('#caption-customize').click();
    await until(()=>ui.url().endsWith('options.html#captions'));
    await until(async()=>await ui.locator('a[href="#captions"]').getAttribute('aria-current')==='true');
    await activate();
    const sp=await context.newPage();await sp.setViewportSize({width:380,height:680});await sp.emulateMedia({colorScheme:'dark'});await sp.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await until(async()=>(await sp.locator('#timeline-list').textContent()??'').includes('你好，世界。'));
    await sp.screenshot({path:'artifacts/sidepanel-dark.png'});await sp.close();
    await captions.click();await until(async()=>await captions.getAttribute('aria-checked')==='false');
    await videoAct('start');await until(async()=>await captions.getAttribute('aria-checked')==='true');
    await page.keyboard.press('Escape');assert.equal(await toggle.getAttribute('aria-expanded'),'false');
    await videoAct('stop');await until(async()=>await toggle.getAttribute('data-active')==='false');
    await page.locator('.ytp-right-controls').evaluate(el=>{const next=document.createElement('div');next.className=el.className;next.append(...[...el.children].filter(c=>!c.hasAttribute('data-si-owned')));el.replaceWith(next);});
    await until(async()=>await controls.count()===1);assert.equal(await page.locator('.ytp-subtitles-button').count(),1);
    const after=requests.length;await page.reload();await until(async()=>await controls.count()===1);assert.equal(requests.length,after);
    await toggle.click();await until(async()=>await captions.isEnabled());assert.equal(await captions.getAttribute('aria-checked'),'false');
    await page.locator('#fullscreen').click();await until(async()=>await page.evaluate(()=>!!document.fullscreenElement));
    assert.ok(await toggle.isVisible());await toggle.click();assert.ok(await captions.isVisible());
    await page.evaluate(()=>document.exitFullscreen());await until(async()=>await page.evaluate(()=>!document.fullscreenElement));
    await rpc('selection:save',{origins});
  });
  await step('Only an explicit audio start shows the Chrome invocation hint, even after a previous denial',async()=>{
    const settings=await rpc('speech:settings-get');await rpc('speech:settings-save',{settings:{...settings,apiKey:'test-activation-key'}});
    const controls=page.locator('#si-player-controls'),toggle=controls.locator('#toggle');
    if(await toggle.getAttribute('aria-expanded')!=='true')await toggle.click();
    const feedback=controls.locator('#feedback'),shortcuts=controls.locator('#shortcuts');
    const assertQuiet=async()=>{
      await until(async()=>await controls.locator('#speech').isEnabled());
      assert.equal(await feedback.textContent(),'');
      assert.equal(await shortcuts.isVisible(),false);
    };
    await assertQuiet();
    await controls.locator('#speech').click();await until(async()=> (await rpc('speech:status')).state==='error');
    assert.equal((await rpc('speech:status')).needsActivation,true);
    const commands=await worker.evaluate(()=>chrome.commands.getAll()),shortcut=commands.find(c=>c.name==='toggle-speech').shortcut;
    await until(async()=>{const text=await controls.locator('#feedback').textContent();return shortcut?text.includes(shortcut):text.includes('先设置');});
    assert.match(await controls.locator('#feedback').textContent(),/授权/);
    assert.equal(await shortcuts.isVisible(),true);
    await toggle.click();await toggle.click();await assertQuiet();
    await page.reload();await toggle.click();await assertQuiet();
    assert.equal((await rpc('speech:status')).needsActivation,true);
    await controls.locator('#speech').click();
    await until(async()=>await shortcuts.isVisible());
    assert.match(await feedback.textContent(),/授权/);
    assert.equal((await worker.evaluate(()=>chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']}))).length,0);
    assert.equal(await controls.locator('#speech').isEnabled(),true);
    const manifest=await worker.evaluate(()=>chrome.runtime.getManifest());assert.equal(manifest.commands['translate-page'].suggested_key.default,'Alt+Shift+T');assert.equal(manifest.commands['toggle-speech'].suggested_key.default,'Alt+Shift+Y');
    await rpc('speech:settings-save',{settings});await context.unroute('https://www.youtube.com/watch*');
  });
  await step('Player observer excludes chat and bullet comments, recovers after full player replacement and tracks pushState',async()=>{
    const url='https://www.youtube.com/watch?v=observer',before=requests.length;
    const html='<section><div id="movie_player"><div id="bullets"></div><div class="ytp-right-controls" style="height:48px"><button>CC</button></div></div></section><aside id="chat"></aside>';
    await page.route(url,r=>r.fulfill({contentType:'text/html',body:html}));
    const toggle=page.locator('#si-player-controls #toggle');
    try{
      await page.goto(url);await activate();await toggle.waitFor();
      // Instrument only the isolated-world player entry point. A separate native
      // observer provides the old document-wide baseline on exactly the same writes.
      await worker.evaluate(async tabId=>{
        const target={tabId};
        await chrome.scripting.executeScript({target,func:()=>{
          document.dispatchEvent(new CustomEvent('si-translate:teardown'));
          const Native=globalThis.MutationObserver;
          const stats=globalThis.playerObserverStats={callbacks:0,records:0,discovery:0};
          globalThis.restorePlayerObserver=()=>{globalThis.MutationObserver=Native;};
          globalThis.MutationObserver=class extends Native{
            constructor(fn){super((records,observer)=>{stats.callbacks++;stats.records+=records.length;fn(records,observer);});}
            observe(el,options){
              if(el===document.documentElement&&options.subtree)stats.discovery++;
              super.observe(el,options);
            }
          };
        }});
        try{await chrome.scripting.executeScript({target,files:['player-controls.js']});}
        finally{await chrome.scripting.executeScript({target,func:()=>{globalThis.restorePlayerObserver();delete globalThis.restorePlayerObserver;}});}
      },tabId);
      await toggle.waitFor();
      const stats=()=>worker.evaluate(async tabId=>(await chrome.scripting.executeScript({target:{tabId},func:()=>globalThis.playerObserverStats}))[0].result,tabId);
      const burst=async()=>{
        const start=await stats();
        const baseline=await page.evaluate(async()=>{
          const sample={callbacks:0,records:0};
          const observer=new MutationObserver(records=>{sample.callbacks++;sample.records+=records.length;});
          observer.observe(document.documentElement,{childList:true,subtree:true});
          const targets=[document.querySelector('#chat'),document.querySelector('#bullets')];
          for(let i=0;i<200;i++){
            for(const el of targets)el.append(document.createElement('span'));
            await Promise.resolve();
          }
          observer.disconnect();return sample;
        });
        const end=await stats(),mounted={callbacks:end.callbacks-start.callbacks,records:end.records-start.records};
        assert.equal(baseline.records,400);assert.ok(baseline.callbacks>0);
        assert.deepEqual(mounted,{callbacks:0,records:0});
        return {baseline,mounted};
      };
      const classic=await burst();
      await page.locator('#si-player-controls').evaluate(el=>el.remove());
      await toggle.waitFor();assert.ok((await stats()).callbacks>0,'local control removal must be observed');
      const previous=(await stats()).discovery;
      await page.locator('body > section').evaluate(el=>el.remove());
      await until(async()=>(await stats()).discovery>previous);
      await page.evaluate(async()=>{
        document.body.insertAdjacentHTML('afterbegin','<div id="movie_player"><div id="bullets"></div><div><div id="delhi" style="height:48px"><button>CC</button></div></div></div>');
        // A framework may assign the matching classes after the childList batch.
        await new Promise(resolve=>requestAnimationFrame(resolve));
        const bar=document.querySelector('#delhi');
        bar.parentElement.className='ytp-right-controls';
        bar.className='ytp-right-controls-left';
      });
      await page.locator('.ytp-right-controls-left > #si-player-controls').waitFor();
      assert.equal(await page.locator('#si-player-controls').count(),1);
      const delhi=await burst();
      await toggle.click();assert.equal(await toggle.getAttribute('aria-expanded'),'true');
      await page.evaluate(()=>history.pushState({},'','/watch?v=after-observer'));
      await until(async()=>await toggle.getAttribute('aria-expanded')==='false');
      assert.equal(requests.length,before);
      await writeFile('artifacts/player-observer.json',JSON.stringify({classic,delhi},null,2));
    }finally{await page.unroute(url);}
  });
  await step('Empty page-status replies stay idle and the popup does not crash',async()=>{
    await worker.evaluate(()=>chrome.scripting.unregisterContentScripts({ids:['selection-listener']}).catch(()=>{}));
    const bare=await context.newPage();
    await bare.goto(`${origin}/article?bare=1`);
    const bareId=await worker.evaluate(async origin=>{const tabs=await chrome.tabs.query({url:origin+'/*'});return tabs.find(tab=>tab.url?.includes('bare=1'))?.id;},origin);
    assert.equal(typeof bareId,'number');
    const injected=await worker.evaluate(id=>chrome.scripting.executeScript({target:{tabId:id},func:()=>!!globalThis.__siTranslate}),bareId);
    assert.equal(injected[0].result,false);
    await worker.evaluate(id=>chrome.scripting.executeScript({target:{tabId:id},files:['video.js']}),bareId);
    const videoInjected=await worker.evaluate(id=>chrome.scripting.executeScript({target:{tabId:id},func:()=>!!globalThis.__siVideoTranslate}),bareId);
    assert.equal(videoInjected[0].result,true);
    await worker.evaluate(async id=>chrome.storage.session.set({[`page:${id}`]:{state:'translating',total:4,completed:2,failed:0,chars:12,limited:false,message:'正在翻译',display:'replace'}}),bareId);
    await worker.evaluate(id=>chrome.tabs.update(id,{active:true}),bareId);
    const direct=await worker.evaluate(async id=>{try{return {value:await chrome.tabs.sendMessage(id,{type:'page:get-status'},{frameId:0})};}catch(error){return {threw:String(error)};}},bareId);
    assert.ok(direct.value==null&&!direct.threw,`expected an empty page status reply, got ${JSON.stringify(direct)}`);
    const pageStatus=await rpc('tab:status');
    assert.equal(pageStatus.state,'idle');assert.equal(pageStatus.message,'');assert.equal(pageStatus.total,4);assert.equal(pageStatus.completed,2);
    const videoStatus=await rpc('video:status');
    assert.equal(videoStatus.state,'idle');assert.match(videoStatus.message,/有字幕的视频可开启翻译/);
    const displayed=await rpc('video:action',{action:'display',bilingual:true});
    assert.equal(displayed.state,'idle');assert.equal(typeof displayed.message,'string');
    const speech=await rpc('speech:status');
    assert.ok(['idle','connecting','active','stopped','error'].includes(speech.state));assert.equal(typeof speech.message,'string');
    await popup.reload();
    await until(async()=>await popup.locator('#count').textContent()==='2 / 4');
    assert.equal(await popup.locator('#error').isHidden(),true);
    assert.equal(await popup.locator('#state').textContent(),'准备翻译');
    assert.equal(await popup.locator('#video-start').textContent(),'翻译视频字幕');
    assert.doesNotMatch(await popup.locator('body').innerText(),/Cannot read properties/);
    await bare.close();
  });
  await step('Backup import preserves unique language options, Bilibili controls mount and translate DOM captions, and SidePanel updates incrementally',async()=>{
    // 1. Export + re-import backup through real options UI file input and verify #target options do not duplicate.
    const exported=await rpc('backup:export',{mode:'redacted'});
    const beforeCount=await ui.locator('#target option').count();
    await ui.locator('#backup-file').setInputFiles({name:'backup.json',mimeType:'application/json',buffer:Buffer.from(exported.json,'utf8')});
    await until(async()=>(await ui.locator('#data-feedback').textContent()??'').includes('已导入'));
    assert.equal(await ui.locator('#target option').count(),beforeCount);
    // Restore test API key after redacted import.
    const restored=await rpc('settings:get');restored.profiles[0].apiKey='test-key-not-a-real-secret';await rpc('settings:save',{settings:restored});

    // 2. Bilibili player controls (adaptive alignment matching sibling icon buttons) & DOM subtitle adapter.
    const biliHtml=`<!doctype html><html><head><style>
      .bpx-player-control-bottom-right{display:flex;align-items:flex-start;justify-content:flex-end;height:36px;padding-top:6px;background:#111;color:#fff;font:13px sans-serif}
      .bpx-player-ctrl-btn{display:inline-flex;align-items:center;justify-content:center;height:22px;line-height:22px;margin-right:10px;padding:0;border:0;background:transparent;color:#fff}
      .bpx-player-ctrl-quality{width:88px}
      .bpx-player-ctrl-rate,.bpx-player-ctrl-subtitle{width:42px}
      .bpx-player-ctrl-volume,.bpx-player-ctrl-setting{width:36px}
    </style></head><body><div class="bpx-player-container"><video src="${origin}/silence.wav" muted width="640" height="360"></video><div class="bpx-player-subtitle-panel-text"></div><div class="bpx-player-control-bottom-right"><button class="bpx-player-ctrl-btn bpx-player-ctrl-quality">1080P 高码率</button><button class="bpx-player-ctrl-btn bpx-player-ctrl-rate">倍速</button><button class="bpx-player-ctrl-btn bpx-player-ctrl-subtitle">字幕</button><button class="bpx-player-ctrl-btn bpx-player-ctrl-volume" id="bili-vol"><svg width="20" height="20" viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" fill="currentColor"/></svg></button><button class="bpx-player-ctrl-btn bpx-player-ctrl-setting"><svg width="20" height="20" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" fill="currentColor"/></svg></button></div></div></body></html>`;
    await context.route('https://www.bilibili.com/video/*',route=>route.fulfill({contentType:'text/html; charset=utf-8',body:biliHtml}));
    await page.goto('https://www.bilibili.com/video/BV1audit123');await activate();
    const controls=page.locator('#si-player-controls'),toggle=controls.locator('#toggle'),captions=controls.locator('#captions');
    await until(async()=>await controls.count()===1);
    assert.equal(await controls.evaluate(el=>el.parentElement.className),'bpx-player-control-bottom-right');
    // Adaptive placement & optical alignment check: sits before first icon button (volume), height=22, vertical center matches volume SVG within 1px, no overlap with preceding text button.
    const biliGeom=await page.evaluate(()=>{
      const host=document.getElementById('si-player-controls');
      const svg=host.shadowRoot.querySelector('#toggle svg');
      const vol=document.getElementById('bili-vol');
      const volSvg=vol.querySelector('svg');
      const prev=host.previousElementSibling;
      const hr=host.getBoundingClientRect(),sr=svg.getBoundingClientRect(),vr=volSvg.getBoundingClientRect(),pr=prev.getBoundingClientRect();
      return {
        nextId:host.nextElementSibling?.id,
        prevText:prev?.textContent?.trim(),
        hostHeight:Math.round(hr.height),
        hostLeft:hr.left,
        prevRight:pr.right,
        centerDeltaY:Math.abs((sr.top+sr.height/2)-(vr.top+vr.height/2))
      };
    });
    assert.equal(biliGeom.nextId,'bili-vol','Adaptive mount should insert before first icon button rather than text labels');
    assert.equal(biliGeom.prevText,'字幕');
    assert.equal(biliGeom.hostHeight,22,'Host height must adapt to sibling 22px icon button');
    assert.ok(biliGeom.hostLeft>=biliGeom.prevRight-0.5,'Host must not overlap preceding text button');
    assert.ok(biliGeom.centerDeltaY<=1,`Icon vertical center delta too large: ${biliGeom.centerDeltaY}px`);
    await toggle.click();await until(async()=>await captions.isEnabled());
    await captions.focus();await page.keyboard.press('Enter');await until(async()=>await captions.getAttribute('aria-checked')==='true');
    await page.locator('.bpx-player-subtitle-panel-text').evaluate(el=>el.textContent='Hello world.');
    await until(async()=>(await captionText()).includes('你好，世界。'));

    // 3. SidePanel incremental DOM update preserves node identity and starring syncs vocab.
    const sp=await context.newPage();await sp.setViewportSize({width:360,height:640});await sp.emulateMedia({colorScheme:'dark'});
    // Deliver the empty startup snapshot after the first save. The "saved"
    // indicator, count and list must agree even while a read is outstanding.
    await sp.addInitScript(()=>{
      const send=chrome.runtime.sendMessage.bind(chrome.runtime);
      const gate=new Promise(resolve=>{globalThis.releaseVocabRead=resolve;});
      chrome.runtime.sendMessage=async message=>{
        const reply=await send(message);
        if(message.type==='vocab:list'){
          globalThis.vocabReadPending=true;
          await gate;
        }
        return reply;
      };
    });
    await sp.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await until(()=>sp.evaluate(()=>globalThis.vocabReadPending));
    await until(async()=>(await sp.locator('#timeline-list .sp-entry').count())>=1);
    await sp.locator('#timeline-list .sp-entry').first().evaluate(el=>{el.dataset.auditMarker='kept';});
    await page.locator('.bpx-player-subtitle-panel-text').evaluate(el=>el.textContent='English and 日本語 mixed.');
    await until(async()=>(await sp.locator('#timeline-list').textContent()??'').includes('英语和日语混合。'));
    assert.equal(await sp.locator('#timeline-list .sp-entry[data-audit-marker="kept"]').count(),1,'Incremental render must preserve existing timeline entry DOM node');
    const star=sp.locator('#timeline-list .sp-entry [data-role="star"]').first();
    const vocabState=()=>sp.evaluate(()=>({
      label:document.querySelector('#timeline-list [data-role="star"]').textContent,
      count:Number(document.querySelector('#vocab-count').textContent),
      terms:[...document.querySelectorAll('#vocab-list .sp-term')].map(el=>el.textContent)
    }));
    const saved={label:'★ 已藏',count:1,terms:['Hello world.']};
    await star.click();
    await until(async()=>await star.textContent()===saved.label);
    assert.deepEqual(await vocabState(),saved);
    await sp.evaluate(()=>globalThis.releaseVocabRead());
    const {items}=await rpc('vocab:list');
    assert.deepEqual(items.map(item=>item.term),saved.terms);
    assert.deepEqual(await vocabState(),saved,'a late empty snapshot must not undo a newer save');
    await star.click();
    await until(async()=>await star.textContent()==='☆ 收藏');
    assert.deepEqual(await vocabState(),{label:'☆ 收藏',count:0,terms:[]});
    assert.equal((await rpc('vocab:list')).items.length,0);
    await sp.close();
    await videoAct('stop');
    await page.locator('.bpx-player-control-bottom-right').evaluate(el=>el.outerHTML='<div class="bpx-player-control-bottom-right"><button>CC</button></div>');
    await page.locator('.bpx-player-control-bottom-right > #si-player-controls #toggle').waitFor();
    assert.equal(await controls.count(),1);
    await context.unroute('https://www.bilibili.com/video/*');
  });
  await step('Bilibili Squirtle and legacy bars remount on rebuild and translate the current visible caption',async()=>{
    const url='https://www.bilibili.com/bangumi/play/ep123';
    await page.route(url,r=>r.fulfill({contentType:'text/html',body:`
      <video muted width="640" height="360"></video><div class="squirtle-controller-wrap-right"><button>CC</button></div>
      <div class="squirtle-subtitle-item-text">Squirtle line.</div>`}));
    try{
      await page.goto(url);
      await page.locator('.squirtle-controller-wrap-right > #si-player-controls').waitFor();
      assert.equal((await videoAct('start')).state,'active');
      await until(async()=>(await captionText()).includes('译：Squirtle line.'));
      await page.evaluate(()=>{
        document.querySelector('.squirtle-controller-wrap-right').outerHTML='<div class="bilibili-player-video-control-bottom-right"><button>CC</button></div>';
        document.querySelector('.squirtle-subtitle-item-text').outerHTML='<div class="bilibili-player-video-subtitle-item-text">Legacy line.</div>';
      });
      await page.locator('.bilibili-player-video-control-bottom-right > #si-player-controls').waitFor();
      assert.equal(await page.locator('#si-player-controls').count(),1);
      await until(async()=>(await captionText()).includes('译：Legacy line.'));
      await videoAct('stop');
    }finally{await page.unroute(url);}
  });
  await step('Twitch mixed spans, bare divs and hidden copies send only visible leaf lines',async()=>{
    const url='https://www.twitch.tv/fixture';
    await page.route(url,r=>r.fulfill({contentType:'text/html',body:`
      <video muted width="640" height="360"></video>
      <div data-a-target="player-controls"><div class="new-right-control-group"><button>CC</button></div></div>
      <div data-a-target="player-captions-container"><div><span>Nested line.</span></div>
        <div>Direct line.<span hidden>Hidden copy.</span></div><div hidden>Stale line.</div></div>`}));
    try{
      await page.goto(url);
      await page.locator('.new-right-control-group > #si-player-controls').waitFor();
      const before=requests.length;
      assert.equal((await videoAct('start')).state,'active');
      await until(async()=>(await captionText()).includes('译：Direct line.'));
      assert.deepEqual(requests.slice(before).flatMap(r=>r.blocks.flatMap(b=>b.segments.map(s=>s.text))),['Nested line.','Direct line.']);
      await videoAct('stop');
      await page.locator('[data-a-target="player-controls"]').evaluate(el=>el.outerHTML='<div class="player-controls__right-control-group"><button>CC</button></div>');
      await page.locator('.player-controls__right-control-group > #si-player-controls #toggle').waitFor();
      assert.equal(await page.locator('#si-player-controls').count(),1);
    }finally{await page.unroute(url);}
  });
  await step('Scene context packs and one-click AI briefing inject static system background into translations and work from player controls',async()=>{
    // 1. Settings UI: AI generate draft from user hint, save pack, and verify it injects into translation system prompt.
    await ui.locator('#context-hint').fill('日本四人摇滚乐队巡演纪录片');
    await ui.locator('#context-generate').click();
    await until(async()=>await ui.locator('#glossary-name').inputValue()==='乐队纪录片');
    assert.match(await ui.locator('#glossary-background').inputValue(),/星海乐队/);
    assert.equal(await ui.locator('#glossary-style').inputValue(),'documentary');
    assert.match(await ui.locator('#speech-context').inputValue(),/Soundcheck=试音/);
    await ui.locator('#glossary-save').click();
    await until(async()=>(await ui.locator('#glossary-feedback').textContent()??'').includes('已保存并生效'));

    // Translate article with scene context enabled -> system prompt carries Scene background & style.
    await rpc('cache:clear');
    await page.goto(`${origin}/article?scene=1`);await activate();
    const beforeScene=requests.length;
    await act('start');await complete();
    const sceneSys=requests.slice(beforeScene).map(r=>String(r.input.messages?.[0]?.content??'')).join('\n');
    assert.match(sceneSys,/Scene background/);
    assert.match(sceneSys,/星海乐队/);
    assert.match(sceneSys,/documentary/);
    await act('restore');

    // Disable scene context -> subsequent translation omits Scene background (and misses scene cache).
    await ui.locator('#context-enabled').setChecked(false);
    await until(async()=>(await ui.locator('#glossary-feedback').textContent()??'').includes('已暂停'));
    const beforeOff=requests.length;
    await act('start');await complete();
    assert.ok(requests.length>beforeOff,'Disabling scene context must isolate cache key');
    const offSys=requests.slice(beforeOff).map(r=>String(r.input.messages?.[0]?.content??'')).join('\n');
    assert.ok(!offSys.includes('Scene background'));
    await act('restore');

    // Clear persistent global pack back to clean empty default before testing per-video ephemeral AI context isolation.
    await ui.locator('#glossary-clear').click();
    await until(async()=>(await ui.locator('#glossary-feedback').textContent()??'').includes('已清空'));
    assert.equal(await ui.locator('#glossary-background').inputValue(),'');

    // 2. Player Controls: one-click AI recognize video background stays scoped to THIS video only (never mutates global pack or speechSettings, and resets on video switch).
    await ui.locator('#context-wiki').setChecked(true);
    await until(async()=>(await ui.locator('#glossary-feedback').textContent()??'').includes('已开启维基百科检索'));
    assert.equal((await rpc('glossary:get')).store.wikiLookup,true);
    await ui.locator('#context-wiki').setChecked(false);
    await until(async()=>(await ui.locator('#glossary-feedback').textContent()??'').includes('已关闭维基百科检索'));
    const ytDocHtml=`<!doctype html><html><head><title>Starry Sea Band Documentary</title><meta name="description" content="Tour documentary following rock band Starry Sea."><meta name="keywords" content="Starry Sea,Rock Band,Documentary"></head><body><div id="owner"><div id="channel-name">Starry Sea Official</div></div><div id="movie_player"><video src="${origin}/silence.wav" muted width="640" height="360"></video><div class="ytp-right-controls"><button class="ytp-subtitles-button">CC</button></div></div></body></html>`;
    await context.route('https://www.youtube.com/watch*',route=>route.fulfill({contentType:'text/html',body:ytDocHtml}));
    await page.goto('https://www.youtube.com/watch?v=banddoc');await activate();
    const controls=page.locator('#si-player-controls'),toggle=controls.locator('#toggle');
    await until(async()=>await controls.count()===1);
    await toggle.click();await until(async()=>await controls.locator('#context-ai').isEnabled());
    await controls.locator('#context-ai').click();
    await until(async()=>await controls.locator('#scene-context-val').textContent()==='本片·乐队纪录片');
    assert.match(await controls.locator('#feedback').textContent()??'',/仅对本视频启用/);
    // Global persistent pack and speechSettings.context MUST remain empty (unpolluted).
    const afterPlayerAi=await rpc('glossary:get');
    assert.equal(afterPlayerAi.store.profiles[0].background,'');
    assert.equal((await rpc('speech:settings-get')).context,'');
    await controls.locator('#scene-context').click();
    await until(async()=>await controls.locator('#scene-context-val').textContent()==='已关闭');
    // Switching to another video must NOT inherit video A's ephemeral context.
    await page.goto('https://www.youtube.com/watch?v=othervideo');await activate();
    await until(async()=>await controls.count()===1);
    await toggle.click();await until(async()=>await controls.locator('#scene-context').isEnabled());
    assert.equal(await controls.locator('#scene-context-val').textContent(),'未配置');
    await context.unroute('https://www.youtube.com/watch*');
  });
  await step('Invalidated extension context cleans stale captions, shows Chinese recovery notice with reload action, and teardown unmounts cleanly',async()=>{
    const ytHtml=`<!doctype html><html><head><title>Reload Recovery Fixture</title></head><body><div id="movie_player"><video src="${origin}/silence.wav" muted width="640" height="360"></video><div data-si-owned="video">Stale caption</div><div class="ytp-right-controls"><button class="ytp-subtitles-button">CC</button></div></div></body></html>`;
    await context.route('https://www.youtube.com/watch*',route=>route.fulfill({contentType:'text/html',body:ytHtml}));
    await page.goto('https://www.youtube.com/watch?v=invalidation');await activate();
    const controls=page.locator('#si-player-controls'),toggle=controls.locator('#toggle');
    await until(async()=>await controls.count()===1);
    await toggle.click();await until(async()=>await controls.locator('#captions').isEnabled());
    // Simulate Chrome invalidating the extension context on reload in this tab's isolated world.
    await worker.evaluate(id=>chrome.scripting.executeScript({target:{tabId:id},func:()=>{chrome.runtime.sendMessage=()=>{throw new Error('Extension context invalidated.');};}}),tabId);
    await controls.locator('#captions').click();
    await until(async()=>await controls.locator('#status-pill').textContent()==='需刷新恢复');
    assert.equal(await page.locator('[data-si-owned="video"]').count(),0,'Stale caption overlay must be removed on context invalidation');
    const fb=await controls.locator('#feedback').textContent()??'';
    assert.match(fb,/扩展已更新或重新加载/);
    assert.doesNotMatch(fb,/Extension context invalidated/i);
    assert.equal(await controls.locator('#reload-page').isVisible(),true);
    assert.equal(await toggle.getAttribute('data-active'),'false');
    // Dispatching si-translate:teardown cleans up the orphaned player controls cleanly.
    await page.evaluate(()=>document.dispatchEvent(new CustomEvent('si-translate:teardown')));
    await until(async()=>await controls.count()===0);
    await context.unroute('https://www.youtube.com/watch*');
  });
  await step('Non-secure HTTP pages (without crypto.randomUUID or navigator.clipboard) translate whole pages and selections cleanly',async()=>{
    const httpHtml='<!doctype html><html><head><title>Maintenance</title></head><body><h1>ただいまシステムメンテナンス中です</h1><p id="jp-body">システムのメンテナンスを実施させていただいております。</p></body></html>';
    await rpc('selection:save',{origins:['https://*/*','http://*/*']});
    await context.route('http://sorry.example.test/**',route=>route.fulfill({contentType:'text/html; charset=utf-8',body:httpHtml}));
    try{
      await page.goto('http://sorry.example.test/maintenance.html');await activate();
      const env=await page.evaluate(()=>({secure:window.isSecureContext,hasRandomUUID:typeof crypto?.randomUUID==='function'}));
      assert.equal(env.secure,false,'Fixture must exercise a genuine non-secure HTTP context');
      assert.equal(env.hasRandomUUID,false,'crypto.randomUUID must be absent on non-secure HTTP pages');
      await act('start');
      await complete();
      const s=await status();
      assert.equal(s.failed,0);
      assert.ok(s.total>=2&&s.completed===s.total,`Expected all blocks translated on HTTP page, got ${s.completed}/${s.total}`);
      assert.equal(await page.locator('h1').textContent(),'译：ただいまシステムメンテナンス中です');
      assert.equal(await page.locator('#jp-body').textContent(),'译：システムのメンテナンスを実施させていただいております。');
      await act('restore');
      // Selection translation must also open the floating card and render translation on non-secure HTTP pages.
      const before=requests.length;
      await page.locator('#jp-body').evaluate(el=>{
        const range=document.createRange();range.selectNodeContents(el);
        const sel=getSelection();sel.removeAllRanges();sel.addRange(range);
        el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
      });
      await page.locator('[data-si-owned=panel]').waitFor();
      const box=await page.locator('[data-si-owned=panel]').boundingBox();
      await page.mouse.click(box.x+box.width/2,box.y+box.height/2);
      await until(()=>requests.length===before+1);
      await until(async()=>{const cdp=await context.newCDPSession(page);try{return (await cdp.send('Accessibility.getFullAXTree')).nodes.some(n=>n.name?.value==='译：システムのメンテナンスを実施させていただいております。');}finally{await cdp.detach();}});
      await page.keyboard.press('Escape');
    }finally{await context.unroute('http://sorry.example.test/**');}
  });
  await step('YouTube timedtext auto-captions prefetch ahead of playback for zero-delay paired bilingual display and hide native captions cleanly',async()=>{
    const ytTimelineHtml=`<!doctype html><html><head><meta charset="utf-8"><title>YouTube Auto Timeline Fixture</title><script>
      window.ytInitialPlayerResponse={
        videoDetails:{videoId:'ytpref1'},
        captions:{playerCaptionsTracklistRenderer:{captionTracks:[{
          baseUrl:'https://www.youtube.com/api/timedtext?v=ytpref1&lang=en&kind=asr',
          languageCode:'en',
          kind:'asr',
          vssId:'a.en',
          name:{simpleText:'English (auto-generated)'}
        }]}}
      };
    </script></head><body><div id="movie_player"><video src="${origin}/silence.wav" muted width="640" height="360"></video><div class="ytp-caption-window-container"><span class="ytp-caption-segment">Native fallback</span></div><div class="ytp-right-controls"><button class="ytp-subtitles-button">CC</button></div></div></body></html>`;
    let json3Body=JSON.stringify({
      events:[
        {tStartMs:0,dDurationMs:1500,segs:[{utf8:'Hello'}]},
        {tStartMs:1500,dDurationMs:1500,segs:[{utf8:'world.'}]},
        {tStartMs:5000,dDurationMs:3000,segs:[{utf8:'Second prefetched sentence.'}]}
      ]
    });
    await context.route('https://www.youtube.com/watch*',route=>route.fulfill({contentType:'text/html; charset=utf-8',body:ytTimelineHtml}));
    await context.route('https://www.youtube.com/api/timedtext*',route=>route.fulfill({contentType:'application/json; charset=utf-8',body:json3Body}));
    try{
      await rpc('cache:clear');
      await page.goto('https://www.youtube.com/watch?v=ytpref1');await activate();
      await page.locator('video').evaluate(v=>{v.pause();v.currentTime=0.5;});
      const before=requests.length;
      const started=await videoAct('start');
      assert.equal(started.state,'active');
      assert.match(started.source,/YouTube 自动字幕/);
      // Both cue 1 ("Hello world." regrouped from two ASR fragments) AND future cue 2 at t=5s are prefetched immediately!
      await until(async()=>(await captionText()).includes('你好，世界。'));
      await until(()=>requests.slice(before).some(r=>r.blocks.some(b=>b.segments.some(s=>s.text==='Second prefetched sentence.'))));
      assert.equal(await page.locator('[data-si-owned="video-hide-yt"]').count(),1,'Native YouTube caption layer should be suppressed while timeline mode is active');
      // Seeking to t=6s displays prefetched paired bilingual cue 2 with ZERO extra model requests!
      const afterPrefetch=requests.length;
      await page.locator('video').evaluate(v=>{v.currentTime=6;v.dispatchEvent(new Event('seeked'));});
      await until(async()=>{const t=await captionText();return t.includes('Second prefetched sentence.')&&t.includes('译：Second prefetched sentence.');});
      assert.equal(requests.length,afterPrefetch,'Prefetched future cue must display with zero new model requests');
      await videoAct('stop');
      assert.equal(await page.locator('[data-si-owned="video-hide-yt"]').count(),0,'Stopping must restore native YouTube captions');
      json3Body=JSON.stringify({events:[{tStartMs:100000,dDurationMs:5000,segs:[{utf8:'Long opening.'}]}]});
      await rpc('caption:save',{patch:{showOriginal:false}});
      const quiet=await videoAct('start');
      assert.equal(quiet.bilingual,false);assert.match(quiet.source,/YouTube 自动字幕/);
      await new Promise(r=>setTimeout(r,6100));
      assert.doesNotMatch((await rpc('video:status')).message,/未读到字幕/);
      await videoAct('stop');await rpc('caption:reset');
      let pending;
      await context.route('https://www.youtube.com/api/timedtext*',route=>{pending=route;});
      const start=videoAct('start');await until(()=>!!pending);
      await videoAct('stop');
      assert.equal((await start).state,'stopped');
      await pending.abort().catch(()=>{});
      assert.equal(await page.locator('[data-si-owned="video"]').count(),0);
    }finally{
      await context.unroute('https://www.youtube.com/watch*');
      await context.unroute('https://www.youtube.com/api/timedtext*');
    }
  });
  await step('YouTube Delhi adopts a late bar, isolates resource timings by video, and falls back from VTT to visible lines',async()=>{
    const url='https://www.youtube.com/watch?v=delhi',base='https://www.youtube.com/api/timedtext?v=delhi&lang=en';
    const track={baseUrl:base,languageCode:'en'};
    await page.route(url,r=>r.fulfill({contentType:'text/html',body:`<div id="movie_player">
      <video muted width="640" height="360"></video><div class="ytp-right-controls"><button>CC</button></div>
      <div class="ytp-caption-window-container"><div class="caption-visual-line"><span class="new-caption-segment">Visible</span><span class="new-caption-segment">fallback.</span></div></div>
      </div><script>window.ytInitialPlayerResponse={videoDetails:{videoId:'delhi'},captions:{playerCaptionsTracklistRenderer:{captionTracks:[${JSON.stringify(track)}]}}};</script>`}));
    const formats=[],pattern='https://www.youtube.com/api/timedtext*';
    let empty=false;
    await page.route(pattern,r=>{
      const p=new URL(r.request().url()).searchParams;
      if(p.has('fixture'))return r.fulfill({body:''});
      formats.push([p.get('fmt'),p.get('pot'),p.get('potc')]);
      return r.fulfill({contentType:'text/vtt',body:!empty&&p.get('fmt')==='vtt'?'WEBVTT\n\n00:00.000 --> 00:05.000\n<c>Delhi</c> line.':''});
    });
    try{
      await page.goto(url);
      await page.locator('.ytp-right-controls > #si-player-controls').waitFor();
      await page.evaluate(async base=>{
        document.querySelector('.ytp-right-controls').insertAdjacentHTML('beforeend','<div class="ytp-right-controls-left"><button>CC</button></div>');
        await fetch(base+'&fixture=1&pot=valid&potc=2').then(r=>r.text());
        await fetch(base.replace('v=delhi','v=other')+'&fixture=1&pot=wrong').then(r=>r.text());
      },base);
      await page.locator('.ytp-right-controls-left > #si-player-controls.ytp-button').waitFor();
      assert.deepEqual(formats,[]);
      assert.match((await videoAct('start')).source,/YouTube 字幕/);
      assert.deepEqual(formats,['json3',null,'vtt'].map(fmt=>[fmt,'valid','2']));
      await until(async()=>(await captionText()).includes('译：Delhi line.'));
      await videoAct('stop');
      empty=true;
      assert.equal((await videoAct('start')).source,'YouTube 当前字幕');
      await until(async()=>(await captionText()).includes('译：Visible fallback.'));
      await videoAct('stop');
    }finally{await page.unroute(url);await page.unroute(pattern);}
  });
  await step('3.1 voice settings reload the complete scene pack and only send 400 characters to ASR',async()=>{
    const saved=await rpc('speech:settings-get'),terms='长术语'.repeat(300);
    await rpc('speech:settings-save',{settings:{...saved,model:'qwen-audio-3.1-asr-flash-streaming',
      endpoint:'wss://workspace-test.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference',context:terms}});
    await ui.reload();
    await until(async()=>await ui.locator('#speech-context').inputValue()===terms);
    await ui.locator('#speech-save').click();
    await until(async()=>await ui.locator('#speech-feedback').textContent()==='语音配置已保存。');
    assert.equal((await rpc('speech:settings-get')).context,terms.slice(0,400));
    const {store}=await rpc('glossary:get');
    assert.equal(store.profiles.find(p=>p.id===store.activeId).terms,terms);
    await rpc('speech:settings-save',{settings:saved});
  });
  await step('Options preserve unsaved context when toggling flags or cancelling a new pack',async()=>{
    await ui.reload();
    await until(async()=>await ui.locator('#glossary-list option').count()>0);
    const initial=await ui.locator('#speech-context').inputValue();
    const wiki=ui.locator('#context-wiki'),checked=await wiki.isChecked();
    await ui.locator('#glossary-name').fill('未保存的草稿');
    await ui.locator('#speech-context').fill('未保存的术语');
    await wiki.setChecked(!checked);
    await until(async()=>(await rpc('glossary:get')).store.wikiLookup!==checked);
    assert.equal(await ui.locator('#glossary-name').inputValue(),'未保存的草稿');
    assert.equal(await ui.locator('#speech-context').inputValue(),'未保存的术语');
    await wiki.setChecked(checked);
    await until(async()=>(await rpc('glossary:get')).store.wikiLookup===checked);
    await ui.locator('#glossary-new').click();
    await ui.locator('#speech-context').fill('新草稿');
    await ui.locator('#glossary-clear').click();
    assert.equal(await ui.locator('#speech-context').inputValue(),initial);
  });
  await step('Isolated side panel fixture hides unrelated summaries and cancels the generating session on pagehide',async()=>{
    const sp=await context.newPage();
    try{
      await sp.goto('chrome-extension://'+extensionId+'/sidepanel.html');
      await sp.evaluate(()=>{
        const sessions=['alpha','beta'].map(id=>({id,title:id,url:'',sourceType:'track',
          entries:[{id,seq:1,startMs:0,endMs:1000,source:id,translation:id}]}));
        let calls=0;
        chrome.runtime.sendMessage=async m=>{
          if(m.type==='transcript:list')return {ok:true,data:{sessions,license:{active:true,state:'active'}}};
          if(m.type==='transcript:delete')globalThis.deletedSession=m.id;
          if(m.type==='transcript:summarize'){
            if(++calls===1)return {ok:true,data:{markdown:'Summary of alpha'}};
            return new Promise(resolve=>{globalThis.finishSummary=()=>resolve({ok:true,data:{markdown:'Late summary'}});});
          }
          if(m.type==='transcript:summarize-cancel')globalThis.cancelled=m.sessionId;
          return {ok:true};
        };
      });
      await ui.evaluate(()=>chrome.runtime.sendMessage({type:'transcript:updated'}).catch(()=>{}));
      const select=sp.locator('#session-select');
      await until(async()=>await select.inputValue()==='alpha');
      await sp.locator('#ai-summary-btn').click();
      await until(async()=>await sp.locator('#summary-box').isVisible());
      await select.selectOption('beta');
      assert.equal(await sp.locator('#summary-box').isHidden(),true);
      await sp.locator('#ai-summary-btn').click();
      await select.selectOption('alpha');
      const cancelled=await sp.evaluate(()=>{
        window.dispatchEvent(new PageTransitionEvent('pagehide'));
        globalThis.finishSummary();
        return globalThis.cancelled;
      });
      assert.equal(cancelled,'beta');
      await until(async()=>await sp.locator('#ai-summary-btn').isEnabled());
      assert.equal(await sp.locator('#summary-box').isHidden(),true);
      await sp.locator('#delete-session').click();
      await select.selectOption('beta');
      await sp.locator('#delete-session').click();
      assert.equal(await sp.evaluate(()=>globalThis.deletedSession),undefined);
      // Cancelling an active summary keeps the Chinese notice even if the promise rejects with AbortError.
      await sp.evaluate(()=>{
        const orig=chrome.runtime.sendMessage;
        chrome.runtime.sendMessage=async m=>{
          if(m.type==='transcript:summarize')return new Promise((_res,rej)=>{globalThis.abortSummary=()=>rej(new DOMException('The user aborted a request.','AbortError'));});
          if(m.type==='transcript:summarize-cancel'){queueMicrotask(()=>globalThis.abortSummary?.());return {ok:true};}
          return orig(m);
        };
      });
      await sp.locator('#ai-summary-btn').click();
      await until(async()=>await sp.locator('#ai-summary-cancel').isVisible());
      await sp.locator('#ai-summary-cancel').click();
      await until(async()=>await sp.locator('#ai-summary-btn').isEnabled());
      assert.equal(await sp.locator('#sp-notice').textContent(),'已取消生成纪要。');
    }finally{await sp.close();}
  });
  await step('Player menu detaches cleanly, preserves rapid font steps, and UI resets stale errors and dirty state',async()=>{
    // 1. Removing the player control bar while the popover is open must not throw InvalidStateError,
    // and rapid font + clicks must not roll back when an earlier save settles late.
    const ytUrl='https://www.youtube.com/watch?v=popover-race';
    await page.route(ytUrl,r=>r.fulfill({contentType:'text/html',body:`<div id="movie_player"><video muted width="640" height="360"></video><div class="ytp-right-controls"><div class="ytp-right-controls-left"><button>CC</button></div></div></div>`}));
    const pageErrors=[];
    const onErr=e=>pageErrors.push(e.message);
    page.on('pageerror',onErr);
    try{
      await page.goto(ytUrl);
      const ctrl=page.locator('#si-player-controls');
      await ctrl.waitFor();
      await ctrl.locator('#toggle').click();
      await until(async()=>await ctrl.locator('#font-inc').isEnabled());
      const startFont=parseInt(await ctrl.locator('#font-size-val').textContent(),10);
      await ctrl.locator('#font-inc').click();
      await ctrl.locator('#font-inc').click();
      await until(async()=>await ctrl.locator('#font-size-val').textContent()===`${startFont+4}px`);
      await page.evaluate(()=>document.querySelector('.ytp-right-controls').remove());
      await until(async()=>await ctrl.count()===0);
      assert.deepEqual(pageErrors,[]);
      await rpc('caption:reset');
    }finally{page.off('pageerror',onErr);await page.unroute(ytUrl);}

    // 2. Popup clears stale missing-key errors and polls only the active panels at 1 s.
    const pop=await context.newPage();
    try{
      await pop.addInitScript(()=>{
        const send=chrome.runtime.sendMessage.bind(chrome.runtime);
        const video={state:'idle',source:'',completed:0,bilingual:false,message:''};
        const speech={state:'idle',sessionId:'',tabId:-1,message:'未开始',seconds:0,sentBytes:0,hasAudio:false,completed:0,lastSource:'',lastTranslation:''};
        // Virtualize this popup's intervals only. Use the actual callbacks and count their IPCs.
        const timers=new Map();
        let serial=0,calls;
        window.setInterval=(callback,ms)=>{timers.set(++serial,{callback,ms});return serial;};
        window.clearInterval=id=>timers.delete(id);
        globalThis.samplePolls=async()=>{
          calls={video:0,speech:0,diagnostics:0};
          for(let t=1000;t<=5000;t+=1000){
            for(const {ms,callback} of [...timers.values()])if(t%ms===0)callback();
            await new Promise(resolve=>setTimeout(resolve,0));
          }
          const result={intervals:[...timers.values()].map(x=>x.ms),...calls};
          calls=undefined;
          return result;
        };
        chrome.runtime.sendMessage=async m=>{
          if(m?.type==='settings:get'){
            const r=await send(m);
            const ready=r.data.profiles[0];
            const empty={...ready,id:'empty-profile',name:'未配置',baseUrl:'https://api.deepseek.com',apiKey:''};
            return {ok:true,data:{...r.data,activeProfileId:empty.id,profiles:[empty,ready]}};
          }
          if(m?.type==='tab:status')return {ok:true,data:{state:'idle',total:0,completed:0,failed:0,limited:false,display:'replace',message:''}};
          if(m?.type==='preferences:save')return {ok:true,data:true};
          if(m?.type==='video:action'){video.state=m.action==='start'?'active':'stopped';return {ok:true,data:video};}
          if(m?.type==='video:status'){if(calls)calls.video++;return {ok:true,data:video};}
          if(m?.type==='speech:start'){speech.state='connecting';return {ok:true,data:speech};}
          if(m?.type==='speech:stop'){speech.state='stopped';return {ok:true,data:speech};}
          if(m?.type==='speech:status'){if(calls)calls.speech++;return {ok:true,data:speech};}
          if(m?.type==='speech:diagnostics'){if(calls)calls.diagnostics++;return {ok:true,data:{samples:0,counters:{asrIntermediate:0,asrStableIntermediate:0},rows:[],metrics:{}}};}
          return send(m);
        };
      });
      await pop.goto(`chrome-extension://${extensionId}/popup.html`);
      await until(async()=>/API Key/.test(await pop.locator('#error').textContent()??''));
      const readyId=await pop.locator('#profile option').nth(1).getAttribute('value');
      await pop.locator('#profile').selectOption(readyId);
      await until(async()=>await pop.locator('#error').isHidden());
      await until(async()=>await pop.locator('#video-start').isEnabled());
      const sample=()=>pop.evaluate(()=>globalThis.samplePolls());
      const idle=await sample();
      await pop.locator('#video-fold > summary').click();
      await pop.locator('#video-start').click();
      await until(async()=>await pop.locator('#video-badge').textContent()==='运行中');
      const video=await sample();
      await pop.locator('#video-stop').click();
      await until(async()=>await pop.locator('#video-stop').isDisabled());
      await pop.locator('#speech-fold > summary').click();
      await pop.locator('#speech-start').click();
      await until(async()=>await pop.locator('#speech-badge').textContent()==='连接中');
      assert.equal(await pop.locator('#speech-start').isDisabled(),true);
      const connecting=await sample();
      await pop.locator('#speech-stop').click();
      await until(async()=>await pop.locator('#speech-stop').isDisabled());
      await pop.locator('#speech-diagnostics > summary').click();
      await until(async()=>/最近 0/.test(await pop.locator('#speech-diagnostics-summary').textContent()));
      const diagnostics=await sample();
      await pop.locator('#speech-diagnostics > summary').click();
      await pop.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)));
      const closed=await sample();
      await writeFile('artifacts/popup-polling.json',JSON.stringify({simulatedMs:5000,idle,video,connecting,diagnostics,closed},null,2));
      assert.deepEqual(idle,{intervals:[5000],video:1,speech:1,diagnostics:0});
      assert.deepEqual(video,{intervals:[1000],video:5,speech:5,diagnostics:0});
      assert.deepEqual(connecting,video);
      assert.deepEqual(diagnostics,{...video,diagnostics:5});
      assert.deepEqual(closed,idle);
    }finally{await pop.close();}

    // 3. Importing a backup with no missing origins clears unsaved dirty state in options.
    await ui.reload();
    await until(async()=>await ui.locator('#profile-name').inputValue()!=='');
    const exported=await rpc('backup:export',{mode:'redacted'});
    await ui.locator('#profile-name').fill('未保存的临时名称');
    assert.equal(await ui.locator('#save-bar').evaluate(el=>el.classList.contains('is-dirty')),true);
    await ui.locator('#backup-file').setInputFiles({name:'backup.json',mimeType:'application/json',buffer:Buffer.from(exported.json,'utf8')});
    await until(async()=>await ui.locator('#save-bar').evaluate(el=>!el.classList.contains('is-dirty')));
  });
  assert.deepEqual(browserErrors,[]);await writeFile('artifacts/browser-tests.json',JSON.stringify({passed:results.length,tests:results},null,2));
  console.log(`${results.length} browser tests passed. Screenshots and performance report: artifacts/`);
}catch(error){await writeFile('artifacts/browser-tests.json',JSON.stringify({passed:results.length,tests:results,error:error.stack,browserErrors},null,2));await page.screenshot({path:'artifacts/failure.png'}).catch(()=>{});throw error;}
finally{await context.close();await new Promise(resolve=>server.close(resolve));}
