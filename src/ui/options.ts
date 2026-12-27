import {profileReady,type Settings,type Profile,type TranslationResult} from '../core/types';
import type {CaptionLayout} from '../core/caption-layout';
import type {ContextDraft,ContextStyle,GlossaryStore} from '../core/glossary';
import type {LicenseStatus} from '../core/license';
import {endpointFor,validateSettings} from '../core/validation';
import {rpc,el,value,check,languageOptions,sitePattern,openSidePanelDirect} from './client';
import {clipSpeechContextForModel,normalizeSpeech,isStreaming,speechStatusOrIdle,vadSilenceMs,type SpeechSettings} from '../core/speech';
let settings:Settings,editing='',origins:string[]=[],dirty=false,ready=false,speechReady=false,currentWindowId:number|undefined;
el('app-version').textContent=`VERSION ${chrome.runtime.getManifest().version}`;
function setNavDirty(hash:string,on:boolean){
  const link=document.querySelector<HTMLAnchorElement>(`.nav-link[href="${hash}"]`);
  if(link)link.classList.toggle('has-dirty',on);
}
function feedback(text:string,state=''){const node=el('feedback');node.textContent=text;node.className=state;}
function clearDirty(){dirty=false;setNavDirty('#providers',false);el('save-bar').classList.remove('is-dirty');}
function markDirty(text='有未保存的修改。'){dirty=true;setNavDirty('#providers',true);el('save-bar').classList.add('is-dirty');feedback(text,'dirty');}
function localStatus(id:string,text:string,state=''){const node=el(id);node.textContent=text;node.className=state?`field-status ${state}`:'field-status';}
function speechStatus(text:string,state=''){setNavDirty('#speech',state==='dirty');localStatus('speech-feedback',text,state);}
function paintCaptionOriginal(showOriginal:boolean){el<HTMLInputElement>('caption-original').checked=showOriginal;}
el('caption-original').addEventListener('change',()=>{
  const showOriginal=el<HTMLInputElement>('caption-original').checked;
  void rpc('caption:save',{patch:{showOriginal}}).then(()=>localStatus('reading-feedback','字幕原文显示已更新。','success')).catch(err=>localStatus('reading-feedback',err instanceof Error?err.message:'字幕设置保存失败。','error'));
});
function capture(){
  const profile=settings?.profiles.find(item=>item.id===editing);if(!profile)return;
  Object.assign(profile,{name:value('profile-name').trim(),type:value('profile-type'),baseUrl:value('base-url').trim(),apiKey:value('api-key').trim(),model:value('model').trim(),
    stream:check('stream'),jsonMode:check('json-mode'),disableThinking:check('disable-thinking'),inputPrice:Number(value('input-price'))||0,outputPrice:Number(value('output-price'))||0});
  if(check('is-active'))settings.activeProfileId=profile.id;
}
function syncSpeechProfiles(selected?:string){
  const select=el<HTMLSelectElement>('speech-profile');
  const current=selected!==undefined?selected:select.value;
  select.replaceChildren();
  const def=document.createElement('option');def.value='';def.textContent='跟随当前默认模型';select.append(def);
  for(const profile of settings?.profiles??[]){
    const opt=document.createElement('option');opt.value=profile.id;opt.textContent=`${profile.name||'未命名'}（${profile.model||'未填模型'}）`;select.append(opt);
  }
  select.value=settings?.profiles.some(p=>p.id===current)?current:'';
}
function profileList(){
  el('profile-list').replaceChildren();
  for(const profile of settings.profiles){const option=document.createElement('option');option.value=profile.id;option.textContent=`${profile.name||'未命名'}${profile.id===settings.activeProfileId?' · 默认':''}`;el('profile-list').append(option);}
  el<HTMLSelectElement>('profile-list').value=editing;
  el<HTMLButtonElement>('delete-profile').disabled=settings.profiles.length<=1;
  syncSpeechProfiles();
}
function fillProfile(){
  const profile=settings.profiles.find(item=>item.id===editing);if(!profile)return;
  el<HTMLInputElement>('profile-name').value=profile.name;el<HTMLSelectElement>('profile-type').value=profile.type;el<HTMLInputElement>('base-url').value=profile.baseUrl;el<HTMLInputElement>('api-key').value=profile.apiKey;el<HTMLInputElement>('api-key').type='password';el('toggle-key').textContent='显示';el<HTMLInputElement>('model').value=profile.model;
  el<HTMLInputElement>('input-price').value=profile.inputPrice?String(profile.inputPrice):'';el<HTMLInputElement>('output-price').value=profile.outputPrice?String(profile.outputPrice):'';
  el<HTMLInputElement>('stream').checked=profile.stream;el<HTMLInputElement>('json-mode').checked=profile.jsonMode;el<HTMLInputElement>('disable-thinking').checked=profile.disableThinking;el<HTMLInputElement>('is-active').checked=profile.id===settings.activeProfileId;
  el('thinking-row').hidden=false;profileList();
}
function applyReading(){
  el<HTMLSelectElement>('target').value=settings.target;el<HTMLSelectElement>('display').value=settings.display;el<HTMLSelectElement>('max-chars').value=String(settings.maxPageChars);
  el<HTMLInputElement>('dynamic').checked=settings.dynamic;el<HTMLInputElement>('include-context').checked=settings.includeContext;el<HTMLInputElement>('cache-enabled').checked=settings.cacheEnabled;
}
function gather(){
  capture();
  settings.target=value('target');settings.display=value('display') as Settings['display'];settings.maxPageChars=Number(value('max-chars'));
  settings.dynamic=check('dynamic');settings.includeContext=check('include-context');settings.cacheEnabled=check('cache-enabled');
  for(const profile of settings.profiles){
    if(!profile.name.trim())throw new Error('请填写配置名称。');
    if(!profile.baseUrl.trim())throw new Error('请填写 API 服务地址。');
    if(!profile.model.trim())throw new Error('请填写模型名称。');
  }
  validateSettings(settings);return structuredClone(settings);
}
async function persist(candidate:Settings,grant:Promise<boolean>){
  if(!await grant)throw new Error('API 服务访问权限未授予，设置尚未保存。');
  await rpc('settings:save',{settings:candidate});
  settings=await rpc<Settings>('settings:get');
  if(!settings.profiles.some(profile=>profile.id===editing))editing=settings.activeProfileId;
  clearDirty();applyReading();fillProfile();feedback('设置已保存。','success');
}
// Permission requests are invoked synchronously from the submit/click handlers.
function save(){const candidate=gather();const required=[...new Set(candidate.profiles.map(profile=>endpointFor(profile.baseUrl).permission))];const grant=chrome.permissions.request({origins:required});return persist(candidate,grant);}
el('settings-form').addEventListener('submit',event=>{
  event.preventDefault();if(!settings){feedback('设置仍在加载。','error');return;}
  let saved:Promise<void>;try{saved=save();}catch(err){feedback((err as Error).message,'error');return;}
  el<HTMLButtonElement>('save').disabled=true;el<HTMLButtonElement>('test').disabled=true;
  saved.catch(err=>feedback(err.message,'error')).finally(()=>{el<HTMLButtonElement>('save').disabled=false;el<HTMLButtonElement>('test').disabled=false;});
});
function onSettingsEdit(event:Event){
  if(!ready)return;
  const id=(event.target as HTMLElement).id;
  if(!id||id==='caption-original'||id==='is-active'||id==='profile-list')return;
  markDirty();
}
el('settings-form').addEventListener('input',onSettingsEdit);
el('settings-form').addEventListener('change',onSettingsEdit);
el('reading').addEventListener('input',onSettingsEdit);
el('reading').addEventListener('change',onSettingsEdit);
el('profile-list').addEventListener('change',()=>{if(!settings)return;capture();editing=value('profile-list');fillProfile();});
el('profile-type').addEventListener('change',()=>{el('thinking-row').hidden=false;});
const PROVIDER_PRESETS:Record<string,Omit<Profile,'id'|'apiKey'>>={
  deepseek:{name:'DeepSeek',type:'deepseek',baseUrl:'https://api.deepseek.com',model:'deepseek-chat',stream:true,jsonMode:false,disableThinking:true,inputPrice:0,outputPrice:0},
  dashscope:{name:'阿里云百炼',type:'compatible',baseUrl:'https://dashscope.aliyuncs.com/compatible-mode/v1',model:'qwen-flash',stream:true,jsonMode:false,disableThinking:true,inputPrice:0,outputPrice:0},
  openai:{name:'OpenAI',type:'compatible',baseUrl:'https://api.openai.com/v1',model:'gpt-4o-mini',stream:true,jsonMode:false,disableThinking:false,inputPrice:0,outputPrice:0},
  openrouter:{name:'OpenRouter',type:'compatible',baseUrl:'https://openrouter.ai/api/v1',model:'google/gemini-2.0-flash-001',stream:true,jsonMode:false,disableThinking:false,inputPrice:0,outputPrice:0},
  ollama:{name:'本地 Ollama',type:'compatible',baseUrl:'http://127.0.0.1:11434/v1',model:'qwen2.5:7b',stream:true,jsonMode:false,disableThinking:false,inputPrice:0,outputPrice:0},
};
document.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach(btn=>btn.addEventListener('click',()=>{
  if(!settings)return;capture();
  const preset=PROVIDER_PRESETS[btn.dataset.preset??''];if(!preset)return;
  const current=settings.profiles.find(p=>p.id===editing);
  const tip=btn.dataset.preset==='ollama'?'本机服务可留空 API Key，保存后使用。':'填写 API Key 后保存。';
  if(current&&!current.apiKey.trim()&&!profileReady(current)&&settings.profiles.length===1){
    Object.assign(current,{...preset,apiKey:''});
    settings.activeProfileId=current.id;
    fillProfile();markDirty(`已载入 ${preset.name} 预设。${tip}`);
    return;
  }
  if(settings.profiles.length>=12){feedback('最多保存 12 个服务配置。','error');return;}
  const profile:Profile={id:crypto.randomUUID(),apiKey:'',...preset};
  settings.profiles.push(profile);settings.activeProfileId=profile.id;editing=profile.id;fillProfile();markDirty(`已新增并设为默认：${preset.name}。${tip}`);
}));
el('is-active').addEventListener('change',()=>{
  if(!settings)return;
  if(!check('is-active')){
    const keep=editing===settings.activeProfileId;
    el<HTMLInputElement>('is-active').checked=keep;
    if(keep)feedback(dirty?'有未保存的修改。请保留一个默认服务。':'请保留一个默认服务。',dirty?'dirty':'');
    return;
  }
  capture();profileList();if(ready)markDirty();
});
el('add-profile').addEventListener('click',()=>{
  if(!settings)return;capture();
  if(settings.profiles.length>=12){feedback('最多保存 12 个服务配置。','error');return;}
  const profile:Profile={id:crypto.randomUUID(),name:'新服务',type:'compatible',baseUrl:'',apiKey:'',model:'',stream:true,jsonMode:false,disableThinking:false,inputPrice:0,outputPrice:0};
  settings.profiles.push(profile);editing=profile.id;fillProfile();markDirty('填写服务地址和模型后保存。');
});
el('delete-profile').addEventListener('click',()=>{
  if(!settings||settings.profiles.length<=1)return;
  settings.profiles=settings.profiles.filter(profile=>profile.id!==editing);
  if(!settings.profiles.some(profile=>profile.id===settings.activeProfileId))settings.activeProfileId=settings.profiles[0].id;
  editing=settings.activeProfileId;fillProfile();markDirty('配置已移除，保存后生效。');
});
el('toggle-key').addEventListener('click',()=>{const key=el<HTMLInputElement>('api-key');key.type=key.type==='password'?'text':'password';el('toggle-key').textContent=key.type==='password'?'显示':'隐藏';el('toggle-key').setAttribute('aria-label',key.type==='password'?'显示 API Key':'隐藏 API Key');});
el('toggle-speech-key').addEventListener('click',()=>{const key=el<HTMLInputElement>('speech-key');key.type=key.type==='password'?'text':'password';el('toggle-speech-key').textContent=key.type==='password'?'显示':'隐藏';el('toggle-speech-key').setAttribute('aria-label',key.type==='password'?'显示语音 API Key':'隐藏语音 API Key');});
el('test').addEventListener('click',()=>{
  if(!settings){feedback('设置仍在加载。','error');return;}
  let saved:Promise<void>;try{saved=save();}catch(err){feedback((err as Error).message,'error');el('test-result').textContent='';return;}
  const testProfile=editing;let savedOk=false;
  el<HTMLButtonElement>('test').disabled=true;el<HTMLButtonElement>('save').disabled=true;el('test-result').textContent='正在连接…';
  const heartbeat=setInterval(()=>rpc('task:heartbeat').catch(()=>{}),15000);
  saved.then(()=>{savedOk=true;return rpc<TranslationResult>('translate',{input:{kind:'test',taskId:crypto.randomUUID(),requestId:crypto.randomUUID(),profileId:testProfile,target:settings.target,blocks:[{id:'test',context:'',segments:[{id:'test',text:'Hello, world! こんにちは。'}]}]}});})
    .then(result=>{el('test-result').textContent=`连接成功：${result.segments[0].text}`;void refreshUsage();})
    .catch(err=>{const message=err instanceof Error?err.message:String(err);if(savedOk)el('test-result').textContent=message;else{feedback(message,'error');el('test-result').textContent='';}})
    .finally(()=>{clearInterval(heartbeat);el<HTMLButtonElement>('test').disabled=false;el<HTMLButtonElement>('save').disabled=false;});
});
const ALL_SITES=['https://*/*','http://*/*'];
function originLabel(origin:string){return origin==='https://*/*'?'所有 HTTPS 网站':origin==='http://*/*'?'所有 HTTP 网站':origin;}
let originPaint=0;
async function renderOrigins(){
  const token=++originPaint;
  const rows=await Promise.all(origins.map(async origin=>({origin,granted:await chrome.permissions.contains({origins:[origin]})})));
  if(token!==originPaint)return;
  el('site-list').replaceChildren();
  if(!rows.length){const empty=document.createElement('li');empty.className='site-empty';empty.textContent='尚未指定网站';el('site-list').append(empty);}
  for(const row of rows){
    const li=document.createElement('li'),label=document.createElement('span'),remove=document.createElement('button');
    label.textContent=row.granted?originLabel(row.origin):`${originLabel(row.origin)} · 未授权`;
    if(!row.granted)label.className='ungranted';
    remove.type='button';remove.className='text-button danger';remove.textContent='移除';
    remove.addEventListener('click',()=>saveOrigins(origins.filter(origin=>origin!==row.origin)).catch(err=>localStatus('selection-feedback',err.message,'error')));
    li.append(label,remove);el('site-list').append(li);
  }
  const grantedAll=ALL_SITES.every(pattern=>rows.some(row=>row.origin===pattern&&row.granted));
  const storedAll=ALL_SITES.every(pattern=>origins.includes(pattern));
  const button=el<HTMLButtonElement>('all-sites');
  button.textContent=grantedAll?'已在所有普通网站开启':storedAll?'重新授权所有普通网站':'在所有普通网站开启划词';
  button.setAttribute('aria-pressed',String(grantedAll));
}
async function saveOrigins(next:string[]){origins=await rpc<string[]>('selection:save',{origins:next});await renderOrigins();localStatus('selection-feedback','划词范围已更新。已打开的网页请刷新。','success');}
el('site-form').addEventListener('submit',event=>{
  event.preventDefault();
  let pattern:string;try{pattern=sitePattern(value('site-url'));}catch(err){localStatus('selection-feedback',(err as Error).message,'error');return;}
  const grant=chrome.permissions.request({origins:[pattern]});
  grant.then(ok=>{if(!ok)throw new Error('网站访问权限未授予。');return saveOrigins([...new Set([...origins,pattern])]);}).then(()=>{el<HTMLInputElement>('site-url').value='';}).catch(err=>localStatus('selection-feedback',err.message,'error'));
});
el('all-sites').addEventListener('click',()=>{
  if(el('all-sites').getAttribute('aria-pressed')==='true'){localStatus('selection-feedback','划词已覆盖所有普通网站。','success');return;}
  const grant=chrome.permissions.request({origins:ALL_SITES});
  grant.then(ok=>{if(!ok)throw new Error('网站访问权限未授予。');return saveOrigins(ALL_SITES);}).catch(err=>localStatus('selection-feedback',err.message,'error'));
});
async function refreshUsage(){
  const data=await rpc<{usage:{requests:number;input:number;output:number;estimatedCost:number};cache:{entries:number;bytes:number}}>('usage:get');
  el('usage-requests').textContent=data.usage.requests.toLocaleString();el('usage-tokens').textContent=(data.usage.input+data.usage.output).toLocaleString();el('usage-cost').textContent=data.usage.estimatedCost?data.usage.estimatedCost.toFixed(4):'—';
  el('cache-summary').textContent=`会话缓存 ${data.cache.entries} 条 · ${(data.cache.bytes/1024).toFixed(1)} KB / 4 MB`;
}
el('clear-cache').addEventListener('click',()=>rpc('cache:clear').then(refreshUsage).then(()=>localStatus('data-feedback','译文缓存已清除。','success')).catch(err=>localStatus('data-feedback',err.message,'error')));
el('clear-usage').addEventListener('click',()=>rpc('usage:clear').then(refreshUsage).then(()=>localStatus('data-feedback','用量统计已重置。','success')).catch(err=>localStatus('data-feedback',err.message,'error')));
function paintSpeech(speech:SpeechSettings){
  for(const [id,key] of [['speech-key','apiKey'],['speech-endpoint','endpoint'],['speech-model','model'],['speech-language','language'],['speech-context','context']] as const)el<HTMLInputElement>(id).value=speech[key];
  el<HTMLInputElement>('speech-key').type='password';el('toggle-speech-key').textContent='显示';el('toggle-speech-key').setAttribute('aria-label','显示语音 API Key');
  el<HTMLSelectElement>('speech-vad').value=String(vadSilenceMs(speech.silenceDurationMs));
  syncSpeechProfiles(speech.profileId??'');
  readSpeechAddress();speechModelHelp();
}
async function init(){
  try{
    chrome.windows?.getCurrent().then(win=>{currentWindowId=win.id;}).catch(()=>{});
    settings=await rpc<Settings>('settings:get');editing=settings.activeProfileId;
    languageOptions(el<HTMLSelectElement>('target'));applyReading();fillProfile();ready=true;
    try{paintSpeech(await rpc<SpeechSettings>('speech:settings-get'));}catch(error){speechStatus(error instanceof Error?error.message:'无法读取语音配置。','error');}
    try{origins=await rpc<string[]>('selection:origins');await renderOrigins();}catch(error){localStatus('selection-feedback',error instanceof Error?error.message:'无法读取划词范围。','error');}
    try{await refreshUsage();}catch(error){localStatus('data-feedback',error instanceof Error?error.message:'无法读取用量。','error');}
    try{paintCaptionOriginal((await rpc<CaptionLayout>('caption:get')).showOriginal);}catch(error){localStatus('reading-feedback',error instanceof Error?error.message:'无法读取字幕设置。','error');}
    try{await refreshGlossaries();}catch{}
    try{await refreshLicense();}catch{}
  }finally{speechReady=true;}
}
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area!=='local'||!settings)return;
  if(changes.captionLayout?.newValue&&typeof changes.captionLayout.newValue.showOriginal==='boolean')paintCaptionOriginal(changes.captionLayout.newValue.showOriginal);
  if(changes.selectionOrigins){origins=changes.selectionOrigins.newValue??[];void renderOrigins();}
  if(changes.glossaryStore?.newValue){
    glossaryStore=changes.glossaryStore.newValue;
    renderGlossaries(true);
  }
  if(changes.settings?.newValue&&!dirty){settings=changes.settings.newValue;if(!settings.profiles.some(profile=>profile.id===editing))editing=settings.activeProfileId;applyReading();fillProfile();}
});
chrome.permissions.onAdded.addListener(()=>void renderOrigins());
chrome.permissions.onRemoved.addListener(()=>void renderOrigins());
void init().catch(err=>feedback(err.message,'error'));
let speechBusy=false;
async function saveSpeech(test=false){
  if(speechBusy)return;speechBusy=true;
  el<HTMLButtonElement>('speech-save').disabled=true;el<HTMLButtonElement>('speech-test').disabled=true;
  const profileId=value('speech-profile').trim();
  const data:SpeechSettings={apiKey:value('speech-key').trim(),endpoint:value('speech-endpoint').trim(),model:value('speech-model').trim(),language:value('speech-language') as SpeechSettings['language'],context:value('speech-context').trim(),silenceDurationMs:Number(value('speech-vad')) as SpeechSettings['silenceDurationMs'],...(profileId?{profileId}:{})};
  // A new draft has no saved id. Saving voice settings must not overwrite the active pack with its terms.
  if(creatingGlossary)data.context=glossaryStore?.profiles.find(p=>p.id===glossaryStore?.activeId)?.terms??'';
  try{
    const next=normalizeSpeech({...data,context:clipSpeechContextForModel(data.context,data.model)});
    await rpc('speech:settings-save',{settings:{...next,context:data.context}});
    el<HTMLInputElement>('speech-endpoint').value=next.endpoint;readSpeechAddress();speechStatus('语音配置已保存。','success');
    if(test){await rpc('speech:test');const deadline=Date.now()+18000;while(Date.now()<deadline){await new Promise(resolve=>setTimeout(resolve,400));const state=speechStatusOrIdle(await rpc('speech:status'));speechStatus(state.message,state.state==='error'?'error':'');if(state.state!=='connecting')return;}speechStatus('连接测试超时，请检查网络与地域。','error');}
  }catch(error){speechStatus(error instanceof Error?error.message:'语音配置保存失败。','error');}
  finally{speechBusy=false;el<HTMLButtonElement>('speech-save').disabled=false;el<HTMLButtonElement>('speech-test').disabled=false;}
}
el('speech-form').addEventListener('submit',event=>{event.preventDefault();void saveSpeech();});
el('speech-test').addEventListener('click',()=>void saveSpeech(true));
el('speech-form').addEventListener('input',event=>{
  const id=(event.target as HTMLElement)?.id;
  if(['glossary-name','glossary-background','glossary-style','context-hint','context-enabled','context-wiki'].includes(id))return;
  if(speechReady&&!speechBusy)speechStatus('有未保存的语音配置。','dirty');
});
el('speech-vad').addEventListener('change',()=>{if(speechReady&&!speechBusy)speechStatus('有未保存的语音配置。','dirty');});
el('speech-profile').addEventListener('change',()=>{if(speechReady&&!speechBusy)speechStatus('有未保存的语音配置。','dirty');});
function speechModelHelp(){const streaming=isStreaming(value('speech-model').trim());el<HTMLTextAreaElement>('speech-context').maxLength=2000;el('speech-context-help').textContent=streaming?'场景包最多 2000 字。3.1 Streaming 仅同步前 400 字用于语音识别。':'原版术语最多 2000 字。直播翻译会附上精简后的同一段。';el('speech-address-help').textContent=streaming?'3.1 需要业务空间地址。填写 Workspace ID 后自动生成，Key 须匹配地域和业务空间。':'可使用默认地址或业务空间地址，Key 须匹配地域。';}
function readSpeechAddress(){try{const url=new URL(value('speech-endpoint')),match=url.hostname.match(/^([a-zA-Z0-9-]+)\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/);el<HTMLInputElement>('speech-workspace').value=match?.[1]??'';el<HTMLSelectElement>('speech-region').value=match?.[2]??(url.hostname==='dashscope-intl.aliyuncs.com'?'ap-southeast-1':'cn-beijing');}catch{}}
function buildSpeechAddress(){
  const workspace=value('speech-workspace').trim(),region=value('speech-region'),streaming=isStreaming(value('speech-model').trim());speechModelHelp();
  if(workspace&&!/^[a-zA-Z0-9-]+$/.test(workspace)){speechStatus('Workspace ID 只填写业务空间 ID，不包含域名、网址或空格。','error');return;}
  let local:URL|undefined;try{const parsed=new URL(value('speech-endpoint'));if(parsed.protocol==='ws:'&&['127.0.0.1','localhost','[::1]'].includes(parsed.hostname)&&!workspace)local=parsed;}catch{}
  const host=workspace?`${workspace}.${region}.maas.aliyuncs.com`:region==='ap-southeast-1'?'dashscope-intl.aliyuncs.com':'dashscope.aliyuncs.com';
  el<HTMLInputElement>('speech-endpoint').value=`${local?.origin??'wss://'+host}/api-ws/v1/${streaming?'inference':'realtime'}`;
  speechStatus(streaming&&!workspace&&!local?'请填写对应地域的 Workspace ID，或粘贴完整业务空间地址。':'有未保存的语音配置。',streaming&&!workspace&&!local?'error':'dirty');
}
for(const id of ['speech-model','speech-region','speech-workspace'])el(id).addEventListener('change',buildSpeechAddress);
el('speech-workspace').addEventListener('input',buildSpeechAddress);
el('speech-endpoint').addEventListener('change',readSpeechAddress);
const navLinks=[...document.querySelectorAll<HTMLAnchorElement>('.nav-link')];
function setActiveNav(id:string){
  for(const link of navLinks){
    const on=link.getAttribute('href')===`#${id}`;
    link.classList.toggle('active',on);
    if(on)link.setAttribute('aria-current','true');else link.removeAttribute('aria-current');
  }
}
function sectionFromScroll(){
  const items=navLinks.map(link=>{const id=link.getAttribute('href')?.slice(1)||'';return {id,section:id?document.getElementById(id):null};}).filter(item=>item.section);
  if(!items.length)return 'providers';
  // Hash wins only while its heading is near the top, so a tall window does not keep the last section lit.
  const hash=location.hash.slice(1),hashBand=Math.min(640,window.innerHeight*0.72);
  if(hash){const target=items.find(item=>item.id===hash);const top=target?.section!.getBoundingClientRect().top??Number.POSITIVE_INFINITY;if(top>=-8&&top<=hashBand)return hash;}
  const atEnd=window.scrollY>0&&window.scrollY+window.innerHeight>=document.documentElement.scrollHeight-4;
  if(atEnd)return items[items.length-1].id;
  const marker=Math.min(160,Math.max(72,window.innerHeight*0.24));let crossed=items[0].id;
  for(const item of items){const rect=item.section!.getBoundingClientRect();if(rect.top<=marker&&rect.bottom>marker)return item.id;if(rect.top<=marker)crossed=item.id;}
  return crossed;
}
function syncNav(){setActiveNav(sectionFromScroll());}
for(const link of navLinks)link.addEventListener('click',()=>{const id=link.getAttribute('href')?.slice(1);if(id)setActiveNav(id);});
document.addEventListener('scroll',syncNav,{passive:true});
window.addEventListener('hashchange',syncNav);
window.addEventListener('resize',syncNav);
syncNav();
requestAnimationFrame(()=>requestAnimationFrame(syncNav));

// Multi-glossary scene context packs, encrypted config backup, and Ed25519 offline Pro license
let glossaryStore:GlossaryStore|undefined;
let creatingGlossary=false,glossaryDirty=false;
for(const id of ['glossary-name','glossary-background','glossary-style','speech-context']){
  el(id).addEventListener('input',()=>{glossaryDirty=true;});
}
el('glossary-style').addEventListener('change',()=>{glossaryDirty=true;});
function renderGlossaries(preserveDraft=false){
  if(!glossaryStore)return;
  el<HTMLInputElement>('context-enabled').checked=glossaryStore.enabled!==false;
  el<HTMLInputElement>('context-wiki').checked=glossaryStore.wikiLookup===true;
  if(preserveDraft&&(creatingGlossary||glossaryDirty))return;
  glossaryDirty=false;
  const sel=el<HTMLSelectElement>('glossary-list');
  sel.replaceChildren();
  for(const p of glossaryStore.profiles){
    const opt=document.createElement('option');opt.value=p.id;opt.textContent=p.name;sel.append(opt);
  }
  sel.value=glossaryStore.activeId;
  const current=glossaryStore.profiles.find(p=>p.id===glossaryStore!.activeId)??glossaryStore.profiles[0];
  el<HTMLTextAreaElement>('speech-context').value=current?.terms??'';
  el<HTMLInputElement>('glossary-name').value=current?.name??'';
  el<HTMLTextAreaElement>('glossary-background').value=current?.background??'';
  el<HTMLSelectElement>('glossary-style').value=current?.style??'natural';
  el<HTMLButtonElement>('glossary-delete').disabled=glossaryStore.profiles.length<=1;
}
async function refreshGlossaries(){
  const res=await rpc<{store:GlossaryStore}>('glossary:get');
  glossaryStore=res.store;
  creatingGlossary=false;
  renderGlossaries();
}
function clearSpeechContextDirty(){
  setNavDirty('#speech',false);
  const node=el('speech-feedback');
  if(node.classList.contains('dirty')){node.textContent='';node.className='field-status';}
}
el('context-enabled').addEventListener('change',async()=>{
  const enabled=el<HTMLInputElement>('context-enabled').checked;
  try{
    glossaryStore=await rpc<GlossaryStore>('glossary:toggle',{enabled});
    renderGlossaries(true);
    localStatus('glossary-feedback',enabled?'已启用背景记忆（作用于字幕、语音与网页翻译）。':'已暂停使用背景记忆。','success');
  }catch(err){localStatus('glossary-feedback',err instanceof Error?err.message:'切换背景记忆失败。','error');}
});
el('context-wiki').addEventListener('change',async()=>{
  const wikiLookup=el<HTMLInputElement>('context-wiki').checked;
  try{
    glossaryStore=await rpc<GlossaryStore>('glossary:toggle',{wikiLookup});
    renderGlossaries(true);
    localStatus('glossary-feedback',wikiLookup?'已开启维基百科检索（仅在点击 AI 提炼背景时查询）。':'已关闭维基百科检索。','success');
  }catch(err){localStatus('glossary-feedback',err instanceof Error?err.message:'切换维基百科检索失败。','error');}
});
el('glossary-list').addEventListener('change',async()=>{
  creatingGlossary=false;
  try{
    glossaryStore=await rpc<GlossaryStore>('glossary:select',{id:value('glossary-list')});
    renderGlossaries();
    const active=glossaryStore.profiles.find(p=>p.id===glossaryStore!.activeId);
    if(active)el<HTMLTextAreaElement>('speech-context').value=active.terms;
    clearSpeechContextDirty();
    localStatus('glossary-feedback',`已切换至「${active?.name??''}」。`,'success');
  }catch(err){localStatus('glossary-feedback',err instanceof Error?err.message:'切换背景记忆失败。','error');}
});
el('glossary-new').addEventListener('click',()=>{
  creatingGlossary=true;
  el<HTMLInputElement>('glossary-name').value='';
  el<HTMLTextAreaElement>('glossary-background').value='';
  el<HTMLSelectElement>('glossary-style').value='natural';
  el<HTMLTextAreaElement>('speech-context').value='';
  el<HTMLButtonElement>('glossary-delete').disabled=true;
  el<HTMLInputElement>('glossary-name').focus();
  localStatus('glossary-feedback','请输入名称、背景与术语，或点「AI 提炼背景」，再点「保存」。','dirty');
});
el('glossary-save').addEventListener('click',async()=>{
  const id=creatingGlossary?undefined:value('glossary-list');
  const name=value('glossary-name').trim()||(creatingGlossary?`背景记忆 ${(glossaryStore?.profiles.length??1)+1}`:'');
  const background=value('glossary-background').trim();
  const style=value('glossary-style') as ContextStyle;
  const enabled=el<HTMLInputElement>('context-enabled').checked;
  try{
    glossaryStore=await rpc<GlossaryStore>('glossary:save',{...(id?{id}:{}),name,background,style,terms:value('speech-context').trim(),enabled});
    creatingGlossary=false;
    renderGlossaries();
    clearSpeechContextDirty();
    localStatus('glossary-feedback',id?'背景记忆已保存并生效。':`已新建并启用背景记忆「${name}」。`,'success');
  }catch(err){localStatus('glossary-feedback',err instanceof Error?err.message:'保存背景记忆失败。','error');}
});
el('glossary-clear').addEventListener('click',async()=>{
  if(creatingGlossary){creatingGlossary=false;renderGlossaries();localStatus('glossary-feedback','已取消新建。');return;}
  try{
    glossaryStore=await rpc<GlossaryStore>('glossary:clear',{id:value('glossary-list')});
    renderGlossaries();
    el<HTMLTextAreaElement>('speech-context').value='';
    clearSpeechContextDirty();
    localStatus('glossary-feedback','已清空当前背景记忆内容。','success');
  }catch(err){localStatus('glossary-feedback',err instanceof Error?err.message:'清空背景记忆失败。','error');}
});
el('glossary-delete').addEventListener('click',async()=>{
  if(creatingGlossary){creatingGlossary=false;renderGlossaries();localStatus('glossary-feedback','已取消新建。');return;}
  try{
    glossaryStore=await rpc<GlossaryStore>('glossary:delete',{id:value('glossary-list')});
    renderGlossaries();
    const active=glossaryStore.profiles.find(p=>p.id===glossaryStore!.activeId);
    if(active)el<HTMLTextAreaElement>('speech-context').value=active.terms;
    clearSpeechContextDirty();
    localStatus('glossary-feedback','已删除该条背景记忆。','success');
  }catch(err){localStatus('glossary-feedback',err instanceof Error?err.message:'删除背景记忆失败。','error');}
});
el('context-generate').addEventListener('click',async()=>{
  const btn=el<HTMLButtonElement>('context-generate');
  const hint=value('context-hint').trim();
  const useWiki=el<HTMLInputElement>('context-wiki').checked;
  btn.disabled=true;
  localStatus('glossary-feedback',useWiki?'正在优先检索维基百科并调用模型提炼简报…':'正在调用你的模型提炼背景简报与专词表…');
  const heartbeat=setInterval(()=>void rpc('task:heartbeat').catch(()=>{}),15000);
  try{
    const res=await rpc<{draft:ContextDraft;sourceTitle?:string;wiki?:{lang:string;title:string;url:string};wikiStatus?:string}>('glossary:generate',{hint,useActiveTab:!hint,useWiki});
    el<HTMLInputElement>('glossary-name').value=res.draft.name;
    el<HTMLTextAreaElement>('glossary-background').value=res.draft.background;
    el<HTMLSelectElement>('glossary-style').value=res.draft.style;
    el<HTMLTextAreaElement>('speech-context').value=res.draft.terms;
    glossaryDirty=true;
    const wikiNote=res.wiki?.title
      ?`已参考维基百科《${res.wiki.title}》`
      :res.wikiStatus==='not_found'
        ?'维基百科未匹配到确切词条，已保守提炼'
        :res.wikiStatus==='unreachable'
          ?'维基百科暂不可达，已仅按已有线索提炼'
          :res.sourceTitle
            ?`来源：${res.sourceTitle.slice(0,28)}`
            :'';
    localStatus('glossary-feedback',`已生成背景简报${wikiNote?`（${wikiNote}）`:''}，核对无误后点击「保存」即可写入记忆。`,'dirty');
  }catch(err){
    localStatus('glossary-feedback',err instanceof Error?err.message:'提炼背景失败。','error');
  }finally{
    clearInterval(heartbeat);
    btn.disabled=false;
  }
});

function downloadJson(filename:string,content:string){
  const url=URL.createObjectURL(new Blob([content],{type:'application/json;charset=utf-8'}));
  const a=document.createElement('a');a.href=url;a.download=filename;a.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}
el('export-redacted').addEventListener('click',async()=>{
  try{
    const res=await rpc<{json:string}>('backup:export',{mode:'redacted'});
    downloadJson('si-translate-config-redacted.json',res.json);
    localStatus('data-feedback','已导出脱敏配置（不含 API Key）。','success');
  }catch(err){localStatus('data-feedback',err instanceof Error?err.message:'导出失败。','error');}
});
el('export-encrypted').addEventListener('click',async()=>{
  try{
    const res=await rpc<{json:string}>('backup:export',{mode:'encrypted',passphrase:value('backup-passphrase')});
    downloadJson('si-translate-backup-encrypted.sitranslate',res.json);
    localStatus('data-feedback','已导出 AES-GCM 口令加密备份（含 API Key 与术语库）。','success');
  }catch(err){localStatus('data-feedback',err instanceof Error?err.message:'加密导出失败。','error');}
});
el('import-backup').addEventListener('click',()=>el<HTMLInputElement>('backup-file').click());
el('backup-file').addEventListener('change',async()=>{
  const file=el<HTMLInputElement>('backup-file').files?.[0];
  el<HTMLInputElement>('backup-file').value='';
  if(!file)return;
  try{
    const rawJson=await file.text();
    const res=await rpc<{mode:string;profiles:number;vocabCount:number;missingOrigins?:string[]}>('backup:import',{rawJson,passphrase:value('backup-passphrase')});
    await init();
    clearDirty();
    if(res.missingOrigins?.length){
      localStatus('data-feedback',`已导入${res.mode==='encrypted'?'加密':'脱敏'}备份（${res.profiles} 个配置，${res.vocabCount} 条生词）。有 ${res.missingOrigins.length} 个接口域名尚未授权，请点击底部「保存设置」授权。`,'dirty');
      markDirty('导入的接口域名需要点击「保存设置」授予访问权限。');
    }else{
      feedback('');
      localStatus('data-feedback',`已导入${res.mode==='encrypted'?'加密':'脱敏'}备份（${res.profiles} 个模型配置，${res.vocabCount} 条生词）。`,'success');
    }
  }catch(err){localStatus('data-feedback',err instanceof Error?err.message:'导入失败。','error');}
});

function paintLicense(status:LicenseStatus){
  const badge=el('pro-badge');
  badge.textContent=status.active?(status.plan==='lifetime'&&status.exp===undefined?'Pro 永久':'Pro 已激活'):'免费版';
  badge.classList.toggle('live',status.active);
  el('pro-status-text').textContent=status.message;
  el('license-deactivate').hidden=!status.active;
}
async function refreshLicense(){
  paintLicense(await rpc<LicenseStatus>('license:status'));
}
el('license-activate').addEventListener('click',async()=>{
  try{
    const status=await rpc<LicenseStatus>('license:activate',{token:value('license-token')});
    paintLicense(status);
    el<HTMLTextAreaElement>('license-token').value='';
    localStatus('pro-feedback','离线验签通过，思译 Pro 已激活！','success');
  }catch(err){localStatus('pro-feedback',err instanceof Error?err.message:'激活失败。','error');}
});
el('license-deactivate').addEventListener('click',async()=>{
  try{
    paintLicense(await rpc<LicenseStatus>('license:deactivate'));
    localStatus('pro-feedback','已解除本机 Pro 激活，恢复开源免费版。');
  }catch(err){localStatus('pro-feedback',err instanceof Error?err.message:'操作失败。','error');}
});
el('open-welcome').addEventListener('click',()=>void rpc('onboarding:open').catch(()=>{}));
el('open-sidepanel-opt').addEventListener('click',()=>{
  void openSidePanelDirect(currentWindowId!==undefined?{windowId:currentWindowId}:undefined).catch(()=>{});
});
