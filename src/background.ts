import {DEFAULT_SETTINGS, LANGUAGES, configFor, isPageStatus, isVideoStatus, migrateDefaultProfile, pageStatusOrIdle, videoStatusOrEmpty, type Settings, type TranslationInput, type TranslationResult,type TranslationObserver} from './core/types';
import {endpointFor,validateSettings,validateInput} from './core/validation';
import {Scheduler} from './core/scheduler';
import {adapterFor,generateNotes,retryDelayMs} from './core/provider';
import {TranslationCache,cacheKey} from './core/cache';
import {SharedWork,pruneTabState} from './core/shared';
import {createSpeechController} from './speech-background';
import {detectPlayerSite,isSupportedPlayerPage,type PlayerState} from './core/player';
import {DEFAULT_CAPTION,captionGeometryPatch,migrateCaption,normalizeCaption,validateCaption,type CaptionLayout} from './core/caption-layout';
import {streamLiveText,streamSegment} from './core/stream-text';
import {isLiveSubtitle,isPlainLiveRequest,liveMaxTranslationChars,LIVE_LEAK_CONTEXT_MIN_CHARS} from './core/live-translate';
import {DEFAULT_SPEECH,isStreaming,normalizeSpeech,type SpeechSettings} from './core/speech';
import {FREE_LICENSE_STATUS,effectiveLicenseStatus,hasProFeature,verifyLicenseToken,type LicenseStatus} from './core/license';
import {DEFAULT_GLOSSARIES,MAX_GLOSSARY_PROFILES,activeGlossary,buildContextDraftPrompt,buildTranslationContext,clearGlossaryContent,deleteGlossary,hasSceneContent,normalizeGlossaries,normalizePageContextKey,normalizeStyle,parseContextDraft,resolveEffectiveContext,upsertGlossary,type ContextBriefSource,type ContextDraft,type GlossaryStore,type PageContextEntry} from './core/glossary';
import {lookupWikiReference,type WikiLookupResult,type WikiReference} from './core/wiki';
import {addVocabItem,normalizeVocab,removeVocabItem,type VocabItem} from './core/vocab';
import {exportBackup,importBackup} from './core/backup';
import {buildSummaryChunks,buildSummaryPrompt,createSession,recordTranscriptEntry,upsertTranscriptSession,type TranscriptSession,type TranscriptSourceType} from './core/transcript';

const scheduler=new Scheduler(2,2),cache=new TranslationCache();
const sharedRequests=new SharedWork<TranslationResult>();
const jobs=new Map<string,{controller:AbortController;tabId:number;frameId:number;taskId:string}>();
const taskBudget=new Map<string,{chars:number;limit:number}>();
const cancelledTasks=new Set<string>();
let settings:Settings=structuredClone(DEFAULT_SETTINGS);
let jobHistory:Record<string,{state:string;time:number}>={};
let cacheEpoch=0;
let storageWrites=Promise.resolve();
let transcriptWrites=Promise.resolve();
let vocabWrites=Promise.resolve();
let cachePersistTimer:ReturnType<typeof setTimeout>|undefined;
let transcriptPersistTimer:ReturnType<typeof setTimeout>|undefined;
let transcriptSessions:TranscriptSession[]=[];
const activeTabTranscript=new Map<number,string>();
const summaryJobs=new Map<string,AbortController>();
let cachedLicense:LicenseStatus={...FREE_LICENSE_STATUS};
let glossaryStore:GlossaryStore=structuredClone(DEFAULT_GLOSSARIES);
const pageContexts=new Map<string,PageContextEntry>();
const MAX_PAGE_CONTEXTS=24;
const videoTabs=new Set<number>();
const write=(values:Record<string,unknown>)=> {storageWrites=storageWrites.catch(()=>{}).then(()=>chrome.storage.session.set(values));return storageWrites;};
function persistTranscriptSoon(){
  if(transcriptPersistTimer!==undefined)return;
  transcriptPersistTimer=setTimeout(()=>{transcriptPersistTimer=undefined;void flushTranscriptNow();},1200);
}
function flushTranscriptNow(){
  if(transcriptPersistTimer!==undefined){clearTimeout(transcriptPersistTimer);transcriptPersistTimer=undefined;}
  const snapshot=structuredClone(transcriptSessions);
  transcriptWrites=transcriptWrites.catch(()=>{}).then(async()=>{
    try{await chrome.storage.local.set({transcriptSessions:snapshot});}
    catch{
      // If local storage is tight, shed older sessions and retry once so settings remain writable.
      transcriptSessions=transcriptSessions.slice(0,2);
      await chrome.storage.local.set({transcriptSessions:structuredClone(transcriptSessions)}).catch(()=>{});
    }
  });
  return transcriptWrites;
}
function notifyTranscriptUpdated(){
  void chrome.runtime.sendMessage({type:'transcript:updated'}).catch(()=>{});
}
function currentLicense():LicenseStatus{
  cachedLicense=effectiveLicenseStatus(cachedLicense);
  return cachedLicense;
}
async function refreshLicenseStatus():Promise<LicenseStatus>{
  const stored=(await chrome.storage.local.get('licenseToken')).licenseToken;
  cachedLicense=await verifyLicenseToken(typeof stored==='string'?stored:'');
  return cachedLicense;
}
function appendTranscript(input:{tabId?:number;sessionId?:string;title?:string;url?:string;sourceType:TranscriptSourceType;entryId?:string;startMs:number;endMs?:number;source:string;translation:string}){
  const explicitId=input.sessionId?.trim().slice(0,128);
  const keyId=explicitId||(input.tabId!==undefined?activeTabTranscript.get(input.tabId):undefined);
  let session=keyId?transcriptSessions.find(s=>s.id===keyId):undefined;
  if(!session||(!explicitId&&input.url&&session.url&&session.url.split('#')[0]!==input.url.split('#')[0])){
    session=createSession({id:explicitId,title:input.title,url:input.url,sourceType:input.sourceType});
    if(input.tabId!==undefined)activeTabTranscript.set(input.tabId,session.id);
  }else{
    if(input.title&&(!session.title||session.title==='未命名视频'))session.title=input.title.slice(0,160);
    if(input.url&&!session.url)session.url=input.url.slice(0,512);
  }
  recordTranscriptEntry(session,{id:input.entryId,startMs:input.startMs,endMs:input.endMs,source:input.source,translation:input.translation});
  transcriptSessions=upsertTranscriptSession(transcriptSessions,session);
  persistTranscriptSoon();
  notifyTranscriptUpdated();
}
function persistCacheSoon(){
  if(cachePersistTimer!==undefined)return;
  cachePersistTimer=setTimeout(()=>{cachePersistTimer=undefined;void write({translationCache:cache.snapshot()});},600);
}
function flushCacheNow(){
  if(cachePersistTimer===undefined)return Promise.resolve();
  clearTimeout(cachePersistTimer);cachePersistTimer=undefined;
  return write({translationCache:cache.snapshot()});
}
function flushCacheClear(){
  if(cachePersistTimer!==undefined){clearTimeout(cachePersistTimer);cachePersistTimer=undefined;}
  return write({translationCache:[]});
}
const initialized=(async()=>{
  await chrome.storage.local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'});
  await chrome.storage.session.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'});
  const local=await chrome.storage.local.get('settings');
  if(local.settings){try{validateSettings(local.settings);settings=local.settings;if(migrateDefaultProfile(settings))await chrome.storage.local.set({settings});}catch{ /* Keep recoverable defaults if an old configuration is malformed. */ }}
  const session=await chrome.storage.session.get(['translationCache','jobHistory','taskBudgets','pageContexts']);
  cache.load(session.translationCache??[]);
  for(const [key,value] of Object.entries(session.taskBudgets??{}))taskBudget.set(key,value as {chars:number;limit:number});
  if(session.pageContexts&&typeof session.pageContexts==='object'){
    for(const [k,v] of Object.entries(session.pageContexts as Record<string,PageContextEntry>)){
      if(k&&v&&typeof v==='object'&&typeof v.name==='string')pageContexts.set(k,v);
    }
  }
  const history=session.jobHistory??{};jobHistory=history;
  for(const key of Object.keys(history))if(['queued','running'].includes(history[key].state))history[key].state='interrupted';
  await write({jobHistory:history});
  const selectionDefaults=await chrome.storage.local.get('selectionDefaultsVersion');
  if(selectionDefaults.selectionDefaultsVersion!==1)await chrome.storage.local.set({selectionDefaultsVersion:1,selectionOrigins:['https://*/*','http://*/*']});
  const storedCaption=(await chrome.storage.local.get('captionLayout')).captionLayout;
  const migratedCaption=migrateCaption(storedCaption);
  if(migratedCaption)await chrome.storage.local.set({captionLayout:migratedCaption});
  const storedTranscripts=(await chrome.storage.local.get('transcriptSessions')).transcriptSessions;
  if(Array.isArray(storedTranscripts))transcriptSessions=storedTranscripts.slice(0,10);
  const storedGloss=await chrome.storage.local.get(['glossaryStore','speechSettings']);
  glossaryStore=normalizeGlossaries(storedGloss.glossaryStore,String((storedGloss.speechSettings as SpeechSettings|undefined)?.context??''));
  await refreshLicenseStatus();
})();
function getPageContextForUrl(url?:string):PageContextEntry|undefined{
  const key=normalizePageContextKey(url??'');
  return key?pageContexts.get(key):undefined;
}
async function persistPageContexts(){
  await write({pageContexts:Object.fromEntries(pageContexts)});
}
async function setPageContext(entry:PageContextEntry){
  pageContexts.delete(entry.pageKey);
  pageContexts.set(entry.pageKey,entry);
  while(pageContexts.size>MAX_PAGE_CONTEXTS)pageContexts.delete(pageContexts.keys().next().value!);
  await persistPageContexts();
  notifyPlayersRefresh();
}
async function deletePageContext(pageKey:string){
  if(!pageKey||!pageContexts.has(pageKey))return;
  pageContexts.delete(pageKey);
  await persistPageContexts();
  notifyPlayersRefresh();
}
function currentSceneContext(mode:'general'|'live',url?:string){
  const eff=resolveEffectiveContext(glossaryStore,getPageContextForUrl(url));
  return eff.enabled&&eff.profile?buildTranslationContext(eff.profile,true,mode):'';
}
function sceneContextSummary(url?:string){
  const eff=resolveEffectiveContext(glossaryStore,getPageContextForUrl(url));
  const has=hasSceneContent(eff.profile);
  return {
    enabled:eff.enabled&&has,
    activeId:eff.profile?.id??glossaryStore.activeId,
    activeName:eff.activeName,
    hasContent:has,
    count:glossaryStore.profiles.length,
    scope:eff.scope
  };
}
function notifyPlayersRefresh(){
  void chrome.tabs.query({}).then(tabs=>Promise.all(tabs.filter(t=>t.id!==undefined&&isSupportedPlayerPage(t.url??'')).map(t=>chrome.tabs.sendMessage(t.id!,{type:'player:refresh'},{frameId:0}).catch(()=>{})))).catch(()=>{});
}
async function extractTabMetadata(tabId:number):Promise<{title:string;url:string;channel:string;collection:string;tags:string[];description:string}>{
  const tab=await chrome.tabs.get(tabId);
  const url=tab.url??'';
  const fallbackTitle=tab.title??'';
  if(!/^https?:\/\//.test(url))return {title:fallbackTitle,url,channel:'',collection:'',tags:[],description:''};
  const res=await chrome.scripting.executeScript({target:{tabId},func:()=>{
    const pick=(selectors:string[],minLen=1)=>{
      for(const s of selectors){
        const node=document.querySelector(s);
        const text=node?.textContent?.trim();
        if(text&&text.length>=minLen)return text;
      }
      return '';
    };
    const metaDesc=document.querySelector<HTMLMetaElement>('meta[property="og:description"],meta[name="description"]')?.content?.trim()??'';
    const metaAuthor=document.querySelector<HTMLMetaElement>('meta[name="author"],meta[itemprop="author"]')?.content?.trim()??'';
    const metaKeywords=(document.querySelector<HTMLMetaElement>('meta[name="keywords"]')?.content??'').split(/[,，、]+/).map(s=>s.trim()).filter(s=>s.length>=2&&s.length<=40);
    const channel=pick([
      'ytd-channel-name a',
      '#owner #channel-name',
      '.up-detail-top .up-name',
      '.up-name',
      '.room-owner-username',
      'h1.tw-title',
      '[data-a-target="user-channel-header-item"]'
    ],1)||metaAuthor;
    const collection=pick([
      '.video-pod__header .title',
      '.base-video-sections-v1 .first-line-title',
      '.part-title',
      'ytd-playlist-panel-renderer .title'
    ],2);
    const domTags=[...document.querySelectorAll('.tag-link, .video-tag-container a, a[href*="/hashtag/"], [data-a-target="stream-game-link"], .tw-tag')]
      .map(el=>el.textContent?.replace(/^#/,'').trim()??'')
      .filter(s=>s.length>=2&&s.length<=40);
    const tags=[...new Set([...domTags,...metaKeywords])].slice(0,12);
    const siteDesc=pick([
      '#description-inline-expander',
      'ytd-text-inline-expander #snippet-text',
      '.desc-info-text',
      '.basic-desc-info',
      '[data-a-target="stream-title"]',
      'article p',
      'main p'
    ],12);
    const h1=document.querySelector('h1')?.textContent?.trim()??'';
    const title=document.title?.trim()||h1;
    const description=[siteDesc,metaDesc].filter(Boolean).join('\n').slice(0,1500);
    return {title,channel:channel.slice(0,100),collection:collection.slice(0,120),tags,description};
  }}).catch(()=>[]);
  const data=res?.[0]?.result as {title?:string;channel?:string;collection?:string;tags?:string[];description?:string}|undefined;
  return {
    title:data?.title||fallbackTitle,
    url,
    channel:data?.channel??'',
    collection:data?.collection??'',
    tags:Array.isArray(data?.tags)?data.tags:[],
    description:data?.description??''
  };
}
async function generateContextBrief(
  source:ContextBriefSource,
  options:{useWiki?:boolean}={}
):Promise<{draft:ContextDraft;wiki?:WikiReference;wikiStatus:WikiLookupResult['status']|'disabled'}>{
  const profile=settings.profiles.find(p=>p.id===settings.activeProfileId);
  if(!profile?.apiKey)throw new Error('请先在设置中配置文字模型 API Key。');
  if(!await chrome.permissions.contains({origins:[endpointFor(profile.baseUrl).permission]}))throw new Error('API 服务尚未获得访问授权，请先在设置中保存配置。');
  let wiki:WikiReference|undefined;
  let wikiStatus:WikiLookupResult['status']|'disabled'='disabled';
  if(options.useWiki){
    const lookup=await lookupWikiReference(source);
    wiki=lookup.reference;
    wikiStatus=lookup.status;
  }
  const targetName=LANGUAGES.find(([id])=>id===settings.target)?.[1]??settings.target;
  const prompt=buildContextDraftPrompt({...source,...(wiki?{wiki}:{})},targetName);
  const controller=new AbortController();
  const res=await generateNotes(profile,prompt,controller.signal);
  await updateUsage(res.usage);
  return {draft:parseContextDraft(res.content),wiki,wikiStatus};
}
async function savePageDraft(url:string,draft:ContextDraft,wikiTitle?:string):Promise<PageContextEntry>{
  const pageKey=normalizePageContextKey(url);
  if(!pageKey)throw new Error('当前页面不支持绑定临时背景，请在普通网页或视频页使用。');
  const entry:PageContextEntry={
    pageKey,
    name:draft.name,
    background:draft.background,
    style:draft.style,
    terms:draft.terms,
    enabled:true,
    ...(wikiTitle?{wikiTitle}:{}),
    updatedAt:Date.now()
  };
  await setPageContext(entry);
  return entry;
}
async function promoteDraftToPersistent(draft:ContextDraft):Promise<GlossaryStore>{
  const data=await chrome.storage.local.get(['glossaryStore','speechSettings']);
  const speechSaved=normalizeSpeech((data.speechSettings as SpeechSettings|undefined)??DEFAULT_SPEECH);
  const current=normalizeGlossaries(data.glossaryStore,speechSaved.context);
  const active=activeGlossary(current);
  const lic=await refreshLicenseStatus();
  const canCreateNew=hasProFeature(lic,'glossary_profiles')&&hasSceneContent(active)&&current.profiles.length<MAX_GLOSSARY_PROFILES;
  const targetId=canCreateNew?undefined:active.id;
  const next=upsertGlossary(current,{id:targetId,name:draft.name,background:draft.background,style:draft.style,terms:draft.terms,enabled:true});
  const nextActive=activeGlossary(next);
  const asrTermsLimit=isStreaming(speechSaved.model)?400:2000;
  const nextAsrTerms=nextActive.terms.slice(0,asrTermsLimit);
  const termsChanged=nextAsrTerms!==speechSaved.context;
  const validatedSpeech=normalizeSpeech({...speechSaved,context:nextAsrTerms});
  glossaryStore=next;
  if(termsChanged)await speech.stopIfRunning('场景术语已更新，请重新开始实时语音。');
  await chrome.storage.local.set({glossaryStore:next,speechSettings:validatedSpeech});
  await speech.refreshGlossary();
  notifyPlayersRefresh();
  return next;
}
const trusted=(sender:chrome.runtime.MessageSender)=> sender.id===chrome.runtime.id && !!sender.url?.startsWith(chrome.runtime.getURL(''));
let captionWrites=Promise.resolve<unknown>(undefined);
async function captionLayout():Promise<CaptionLayout>{return normalizeCaption((await chrome.storage.local.get('captionLayout')).captionLayout);}
function saveCaption(patch:Partial<CaptionLayout>,reset=false){const next=captionWrites.catch(()=>{}).then(async()=>{const s=reset?structuredClone(DEFAULT_CAPTION):{...await captionLayout(),...patch};validateCaption(s);await chrome.storage.local.set({captionLayout:s});const targets=videoTabs.size?[...videoTabs]:(await chrome.tabs.query({active:true})).filter(t=>t.id!==undefined&&/^https?:\/\//.test(t.url??'')).map(t=>t.id!);await Promise.all(targets.map(id=>chrome.tabs.sendMessage(id,{type:'video:layout',layout:s},{frameId:0}).catch(()=>{})));return s;});captionWrites=next;return next;}
const speech=createSpeechController({ready:initialized,config:safeConfig,onGlossarySync:store=>{glossaryStore=store;notifyPlayersRefresh();},speechTermsForTab:url=>{const entry=getPageContextForUrl(url);return entry?.enabled?entry.terms:undefined;},onTabAttach:id=>{videoTabs.add(id);},onTranscript:entry=>{void chrome.tabs.get(entry.tabId).then(tab=>appendTranscript({tabId:entry.tabId,sessionId:`speech-${entry.sessionId}`,title:tab.title,url:entry.url??tab.url,sourceType:'speech',entryId:entry.id,startMs:entry.startMs,endMs:entry.endMs,source:entry.source,translation:entry.translation}),()=>appendTranscript({tabId:entry.tabId,sessionId:`speech-${entry.sessionId}`,url:entry.url,sourceType:'speech',entryId:entry.id,startMs:entry.startMs,endMs:entry.endMs,source:entry.source,translation:entry.translation}));},translate:async(input,tabId,observer)=>{const tab=await chrome.tabs.get(tabId);return translate(input,{id:chrome.runtime.id,tab,frameId:0,url:tab.url},observer,true);},cancel:taskId=>{for(const job of jobs.values())if(job.taskId===taskId)job.controller.abort();}});
const pageSender=(sender:chrome.runtime.MessageSender)=> sender.id===chrome.runtime.id && sender.tab?.id!==undefined && /^https?:\/\//.test(sender.url??'');
function errorText(error:unknown){return error instanceof Error?error.message:'操作失败，请重试。';}
async function recordJob(key:string,state:string) {
  const history=jobHistory;
  history[key]={state,time:Date.now()};const keys=Object.keys(history).sort((a,b)=>history[a].time-history[b].time);
  for(const old of keys.slice(0,Math.max(0,keys.length-100)))delete history[old];
  await write({jobHistory:structuredClone(history)});
}
async function permissionsForProfiles(s:Settings){
  for(const p of s.profiles){const permission=endpointFor(p.baseUrl).permission;if(!await chrome.permissions.contains({origins:[permission]}))throw new Error('请先授权 API 服务地址的访问权限。');}
}
async function safeConfig(profileId?:string){
  await initialized;
  if(profileId&&settings.profiles.some(p=>p.id===profileId))return configFor({...settings,activeProfileId:profileId});
  return configFor(settings);
}
async function activeTab(){const [tab]=await chrome.tabs.query({active:true,currentWindow:true});if(tab?.id===undefined||!/^https?:\/\//.test(tab.url??''))throw new Error('此页面无法翻译。请打开普通 HTTP 或 HTTPS 网页。');return tab;}
async function pageStatus(tabId:number,live:unknown){if(isPageStatus(live))return live;const stored=await chrome.storage.session.get(`page:${tabId}`);return pageStatusOrIdle(undefined,stored[`page:${tabId}`]);}
async function inject(tabId:number){await chrome.scripting.executeScript({target:{tabId},files:['content.js']});}
async function tabAction(action:string,tabId?:number){
  if(!['start','stop','restore','retry','display'].includes(action))throw new Error('不支持的页面操作。');
  const tab=tabId===undefined?await activeTab():await chrome.tabs.get(tabId);
  if(tab.id===undefined||!/^https?:\/\//.test(tab.url??''))throw new Error('此页面无法翻译。');
  await inject(tab.id);
  const config=await safeConfig();
  if(action==='start'&&!config.ready)throw new Error('请先在设置中填写 API Key 和模型。');
  if(action==='start'||action==='retry'){
    for(const [key,job] of jobs)if(job.tabId===tab.id && job.frameId===0 && !job.taskId.startsWith('selection-')&&!job.taskId.startsWith('subtitle-'))job.controller.abort();
    const taskId=crypto.randomUUID();
    for(const key of taskBudget.keys())if(key.startsWith(`${tab.id}:0:`))taskBudget.delete(key);
    taskBudget.set(`${tab.id}:0:${taskId}`,{chars:0,limit:settings.maxPageChars});
    await write({taskBudgets:Object.fromEntries(taskBudget)});
    return chrome.tabs.sendMessage(tab.id,{type:`page:${action}`,config,taskId},{frameId:0});
  }
  return chrome.tabs.sendMessage(tab.id,{type:`page:${action}`,display:settings.display},{frameId:0});
}
async function translate(input:TranslationInput,sender:chrome.runtime.MessageSender,observer?:TranslationObserver,internalLive=false){
  validateInput(input);const internal=trusted(sender);
  if(internal && !internalLive && input.kind!=='test')throw new Error('无效测试请求。');
  if(!internal && !internalLive){
    if(!pageSender(sender) || input.kind==='test')throw new Error('无效页面请求。');
    if(isLiveSubtitle(input) || input.glossary!==undefined || input.sceneContext!==undefined)throw new Error('页面脚本无权访问实时语音专属通道。');
    if(input.profileId!==settings.activeProfileId)input={...input,profileId:settings.activeProfileId};
  }
  if(input.kind!=='test'){
    const sc=currentSceneContext(isLiveSubtitle(input)?'live':'general',sender.url??sender.tab?.url);
    if(sc)input={...input,sceneContext:sc};
  }
  const profile=settings.profiles.find(p=>p.id===input.profileId);
  if(!profile?.apiKey)throw new Error('请先配置 API Key。');
  if(!await chrome.permissions.contains({origins:[endpointFor(profile.baseUrl).permission]}))throw new Error('API 服务尚未获得访问授权，请打开设置保存配置。');
  const tabId=sender.tab?.id??-1,frameId=sender.frameId??0,key=`${tabId}:${frameId}:${input.requestId}`;
  if(cancelledTasks.has(`${tabId}:${frameId}:${input.taskId}`))throw new Error('翻译已取消。');
  if(jobs.has(key))throw new Error('此请求已在处理中。');
  if(jobs.size>=32 || [...jobs.values()].filter(j=>j.tabId===tabId).length>=6)throw new Error('翻译队列已满，请稍后重试。');
  const controller=new AbortController();jobs.set(key,{controller,tabId,frameId,taskId:input.taskId});
  try{
  if(input.kind==='page'){
    const budget=taskBudget.get(`${tabId}:${frameId}:${input.taskId}`);if(!budget)throw new Error('翻译任务已失效，请重新开始。');
    const chars=input.blocks.reduce((n,b)=>n+b.segments.reduce((m,s)=>m+s.text.length,0),0);
    if(budget.chars+chars>budget.limit*2)throw new Error('已达到本页请求上限。请调整上限或重新开始。');
    budget.chars+=chars;await write({taskBudgets:Object.fromEntries(taskBudget)});
  }
  const epoch=cacheEpoch;
  const lookup=settings.cacheEnabled?await cache.lookupBlocks(profile,input):undefined;
  const networkInput=lookup?{...input,blocks:lookup.missing}:input;
    if(!networkInput.blocks.length)return {segments:lookup!.segments,cached:true,usage:{input:0,output:0,estimatedCost:0}};
  const cachedKey=await cacheKey(profile,networkInput);
    await recordJob(key,'queued');
    const shared=await sharedRequests.run(`${epoch}:${cachedKey}${observer?':'+input.requestId:''}`,controller.signal,networkSignal=>scheduler.enqueue(input.kind==='page'?0:input.kind==='subtitle'?10:20,networkSignal,async()=>{
      await recordJob(key,'running');
      let lastProgress=0,firstToken=false,lastText='',pendingText='',progressTimer:ReturnType<typeof setTimeout>|undefined;observer?.start?.(profile.stream);
      const clearProgress=()=>{if(progressTimer)clearTimeout(progressTimer);progressTimer=undefined;};
      const flushProgress=()=>{clearProgress();if(networkSignal.aborted||!pendingText||pendingText===lastText)return;lastProgress=Date.now();lastText=pendingText;observer?.text?.(pendingText);};
      networkSignal.addEventListener('abort',clearProgress,{once:true});
      const progress=(raw:string)=>{
        if(observer&&!networkSignal.aborted){if(!firstToken&&raw){firstToken=true;observer.token?.();}const source=networkInput.blocks[0]?.segments[0];if(networkInput.blocks.length===1&&networkInput.blocks[0].segments.length===1&&source){const hasLongContext=Array.from(networkInput.blocks[0].context.trim()).length>=LIVE_LEAK_CONTEXT_MIN_CHARS;const limit=isLiveSubtitle(input)&&hasLongContext?liveMaxTranslationChars(source.text,input.target):Math.max(500,source.text.length*12);const allowPlain=isPlainLiveRequest(profile,networkInput);const text=streamLiveText(raw,source.id,limit,allowPlain);if(text&&text!==lastText){pendingText=text;const wait=25-(Date.now()-lastProgress);if(wait<=0)flushProgress();else if(!progressTimer)progressTimer=setTimeout(flushProgress,wait);}}return;}
        // Single-segment non-live subtitle streaming (e.g., YouTube visible captions) previews text early.
        if(input.kind==='subtitle'&&!isLiveSubtitle(input)&&profile.stream&&networkInput.blocks.length===1&&networkInput.blocks[0].segments.length===1&&Date.now()-lastProgress>=25){
          const source=networkInput.blocks[0].segments[0];
          const text=streamSegment(raw,source.id,Math.max(500,source.text.length*12));
          if(text&&text!==lastText){lastProgress=Date.now();lastText=text;chrome.tabs.sendMessage(tabId,{type:'video:subtitle-progress',requestId:input.requestId,text},{frameId}).catch(()=>{});}
          return;
        }
        // Validate single-segment selection streaming with the same bounded parser as live/video subtitles.
        if(input.kind!=='selection'||!profile.stream||networkInput.blocks.length!==1||networkInput.blocks[0].segments.length!==1||Date.now()-lastProgress<25)return;
        const source=networkInput.blocks[0].segments[0];
        const text=streamSegment(raw,source.id,Math.max(500,source.text.length*12));
        if(text&&text!==lastText){lastProgress=Date.now();lastText=text;chrome.tabs.sendMessage(tabId,{type:'selection:progress',requestId:input.requestId,text},{frameId}).catch(()=>{});}
      };
      let result;
      try{for(let attempt=0;attempt<2;attempt++){
        try{result=await adapterFor(profile).translate(profile,networkInput,networkSignal,progress);break;}
        catch(error){const delay=retryDelayMs(error,attempt);if(delay!==undefined){await new Promise<void>((resolve,reject)=>{const timeout=setTimeout(()=>{networkSignal.removeEventListener('abort',abort);resolve();},delay);const abort=()=>{clearTimeout(timeout);reject(new DOMException('已取消','AbortError'));};networkSignal.addEventListener('abort',abort,{once:true});if(networkSignal.aborted)abort();});continue;}throw error;}
      }}finally{clearProgress();networkSignal.removeEventListener('abort',clearProgress);}
      if(!result)throw new Error('翻译失败。');
      if(networkSignal.aborted)throw new DOMException('已取消','AbortError');
      if(settings.cacheEnabled&&epoch===cacheEpoch&&lookup){cache.putBlocks(lookup.keys,input,result);persistCacheSoon();}
      // The scheduler serializes this short update separately from long network calls.
      await updateUsage(result.usage);
      return result;
    },isLiveSubtitle(input)?'live':'shared'));
    await recordJob(key,'completed');
    const ids=networkInput.blocks.flatMap(b=>b.segments.map(s=>s.id));
    const output=new Map([...(lookup?.segments??[]),...shared.value.segments.map((s,i)=>({id:ids[i],text:s.text}))].map(s=>[s.id,s.text]));
    return {...shared.value,segments:input.blocks.flatMap(b=>b.segments.map(s=>({id:s.id,text:output.get(s.id)!}))),usage:shared.shared?{input:0,output:0,estimatedCost:0}:shared.value.usage};
  }catch(error){await recordJob(key,controller.signal.aborted?'cancelled':'failed');throw error;}
  finally{jobs.delete(key);}
}
let usageWrites=Promise.resolve();
function updateUsage(next:TranslationResult['usage']){
  usageWrites=usageWrites.catch(()=>{}).then(async()=>{const data=await chrome.storage.local.get('usage');const old=data.usage??{input:0,output:0,estimatedCost:0,requests:0};await chrome.storage.local.set({usage:{input:old.input+next.input,output:old.output+next.output,estimatedCost:old.estimatedCost+next.estimatedCost,requests:old.requests+(next.requests??1)}});});return usageWrites;
}
let selectionRegistration=Promise.resolve<string[]>([]);
function registerSelection(){
  selectionRegistration=selectionRegistration.catch(()=>[]).then(async()=>{
  const stored=await chrome.storage.local.get('selectionOrigins');const selected:string[]=stored.selectionOrigins??[];
  const allowed:string[]=[];for(const origin of selected)if(await chrome.permissions.contains({origins:[origin]}))allowed.push(origin);
  await chrome.scripting.unregisterContentScripts({ids:['selection-listener']}).catch(()=>{});
  if(allowed.length)await chrome.scripting.registerContentScripts([{id:'selection-listener',matches:allowed,js:['content.js'],runAt:'document_idle',allFrames:true,persistAcrossSessions:true}]);
  const tabs=await chrome.tabs.query({});
  await Promise.all(tabs.filter(t=>t.id!==undefined&&/^https?:\/\//.test(t.url??'')).map(t=>chrome.tabs.sendMessage(t.id!,{type:'selection:refresh'}).catch(()=>{})));
  return allowed;
  });return selectionRegistration;
}
async function selectionState(url:string){
  let parsed:URL;try{parsed=new URL(url);}catch{return {enabled:false,supported:false};}
  if(!['https:','http:'].includes(parsed.protocol))return {enabled:false,supported:false};
  const pattern=`${parsed.protocol}//${parsed.hostname}/*`;
  const stored=await chrome.storage.local.get('selectionOrigins');const origins:string[]=stored.selectionOrigins??[];
  const configured=origins.some(origin=>origin===pattern||origin===`${parsed.protocol}//*/*`);
  return {enabled:configured&&await chrome.permissions.contains({origins:[pattern]}),supported:true};
}
async function playerStatus(tabId:number):Promise<PlayerState>{
  const [voice,video,commands,layout,tab]=await Promise.all([
    speech.statusForTab(tabId),
    chrome.tabs.sendMessage(tabId,{type:'video:player-status'},{frameId:0}).catch(()=>undefined),
    chrome.commands.getAll(),
    captionLayout(),
    chrome.tabs.get(tabId).catch(()=>undefined)
  ]);
  return {
    speech:voice,
    captions:video&&typeof video.state==='string'&&typeof video.message==='string'?{state:video.state,message:video.message}:{state:'idle',message:''},
    shortcut:commands.find(c=>c.name==='toggle-speech')?.shortcut??'',
    showOriginal:layout.showOriginal,
    captionStyle:layout.style??'glass',
    fontSize:layout.fontSize,
    sceneContext:sceneContextSummary(tab?.url)
  };
}
async function route(message:any,sender:chrome.runtime.MessageSender){
  await initialized;if(!message||typeof message.type!=='string')throw new Error('无效消息。');
  if(message.type.startsWith('speech:'))return speech.route(message,sender);
  if(message.type.startsWith('player:')){
    if(!pageSender(sender)||sender.frameId!==0||!isSupportedPlayerPage(sender.url??''))throw new Error('播放器操作只允许来自受支持的视频页面。');
    const tabId=sender.tab!.id!;
    if(message.type==='player:status')return playerStatus(tabId);
    if(message.type==='player:changed'){void chrome.tabs.sendMessage(tabId,{type:'player:refresh'},{frameId:0}).catch(()=>{});return;}
    if(message.type==='player:settings')return chrome.runtime.openOptionsPage();
    if(message.type==='player:shortcuts'){await chrome.tabs.create({url:'chrome://extensions/shortcuts'});return;}
    if(message.type==='player:sidepanel'){if(chrome.sidePanel?.open)await chrome.sidePanel.open({tabId});else await chrome.tabs.create({url:chrome.runtime.getURL('sidepanel.html')});return true;}
    if(message.type==='player:bilingual'){await saveCaption({showOriginal:message.showOriginal!==false});return playerStatus(tabId);}
    if(message.type==='player:caption'){
      const patch:Partial<CaptionLayout>={};
      for(const key of ['showOriginal','style','fontSize'] as const)if(key in (message.patch??{}))(patch as any)[key]=message.patch[key];
      await saveCaption(patch);
      return playerStatus(tabId);
    }
    if(message.type==='player:context-cycle'){
      const pageEntry=getPageContextForUrl(sender.url);
      if(pageEntry){
        await setPageContext({...pageEntry,enabled:!pageEntry.enabled,updatedAt:Date.now()});
        return playerStatus(tabId);
      }
      const data=await chrome.storage.local.get(['glossaryStore','speechSettings']);
      const speechSaved=normalizeSpeech((data.speechSettings as SpeechSettings|undefined)??DEFAULT_SPEECH);
      const current=normalizeGlossaries(data.glossaryStore,speechSaved.context);
      let next:GlossaryStore;
      if(!current.enabled){
        next={...current,enabled:true,activeId:current.profiles[0].id};
      }else if(current.profiles.length>1){
        const idx=current.profiles.findIndex(p=>p.id===current.activeId);
        if(idx<0||idx>=current.profiles.length-1)next={...current,enabled:false};
        else next={...current,enabled:true,activeId:current.profiles[idx+1].id};
      }else{
        next={...current,enabled:false};
      }
      const prevActive=activeGlossary(current),nextActive=activeGlossary(next);
      const asrLimit=isStreaming(speechSaved.model)?400:2000;
      const nextTerms=nextActive.terms.slice(0,asrLimit);
      const termsChanged=prevActive.id!==nextActive.id&&nextTerms!==speechSaved.context;
      const validatedSpeech=normalizeSpeech({...speechSaved,context:nextTerms});
      glossaryStore=next;
      if(termsChanged)await speech.stopIfRunning('场景术语包已切换，请重新开始实时语音。');
      await chrome.storage.local.set({glossaryStore:next,speechSettings:validatedSpeech});
      await speech.refreshGlossary();
      notifyPlayersRefresh();
      return playerStatus(tabId);
    }
    if(message.type==='player:context-generate'){
      const title=String(message.title??sender.tab?.title??'').slice(0,200);
      const channel=String(message.channel??'').slice(0,100);
      const collection=String(message.collection??'').slice(0,120);
      const tags=Array.isArray(message.tags)?message.tags.map((x:unknown)=>String(x??'').slice(0,40)).filter(Boolean).slice(0,12):[];
      const description=String(message.description??'').slice(0,1500);
      const {draft,wiki,wikiStatus}=await generateContextBrief({title,url:sender.url,channel,collection,tags,description},{useWiki:glossaryStore.wikiLookup});
      await savePageDraft(sender.url??'',draft,wiki?.title);
      return {state:await playerStatus(tabId),draft,wiki:wiki?{lang:wiki.lang,title:wiki.title,url:wiki.url}:undefined,wikiStatus};
    }
    if(message.type!=='player:action'||!['speech','captions'].includes(message.mode)||!['start','stop'].includes(message.action))throw new Error('不支持的播放器操作。');
    if(message.mode==='speech')await speech.controlTab(tabId,message.action);
    else{
      const current=await speech.statusForTab(tabId);
      if(message.action==='start'){
        const config=await safeConfig();if(!config.ready)throw new Error('请先在翻译设置中配置 API Key 和模型。');
        if(['active','connecting'].includes(current.state))await speech.controlTab(tabId,'stop');
        await chrome.scripting.executeScript({target:{tabId},files:['video.js']});
        videoTabs.add(tabId);
        await chrome.tabs.sendMessage(tabId,{type:'video:start',config},{frameId:0});
      }else if(!['active','connecting'].includes(current.state)){
        videoTabs.delete(tabId);
        void flushTranscriptNow();
        await chrome.tabs.sendMessage(tabId,{type:'video:stop'},{frameId:0}).catch(()=>{});
      }
    }
    return playerStatus(tabId);
  }
  const ui=trusted(sender);
  const isVideoTab=(tabId:number)=>videoTabs.has(tabId)||speech.activeTabId()===tabId;
  if(message.type==='caption:get'&&(ui||pageSender(sender)))return captionLayout();
  if(message.type==='caption:position'&&pageSender(sender)){
    if(!isVideoTab(sender.tab!.id!))throw new Error('仅视频字幕页面可修改字幕位置。');
    if(!['normal','fullscreen'].includes(message.context))throw new Error('字幕位置类型无效。');
    return saveCaption({[message.context]:message.position});
  }
  if(message.type==='caption:geometry'&&pageSender(sender)){
    if(!isVideoTab(sender.tab!.id!))throw new Error('仅视频字幕页面可修改字幕尺寸。');
    return saveCaption(captionGeometryPatch(String(message.context??''),message.position,message.size,message.fontSize));
  }
  if(message.type==='caption:quick'&&pageSender(sender)){
    if(!isVideoTab(sender.tab!.id!))throw new Error('仅视频字幕页面可修改字幕快捷设置。');
    const patch:Partial<CaptionLayout>={};
    for(const key of ['showOriginal','fontSize','locked'] as const)if(key in (message.patch??{}))(patch as any)[key]=message.patch[key];
    return saveCaption(patch);
  }
  if(message.type==='selection:state'&&(ui||pageSender(sender)))return selectionState(ui?String(message.url??''):sender.url!);
  if(message.type==='selection:settings'&&pageSender(sender))return chrome.runtime.openOptionsPage();
  if(message.type==='transcript:record'&&pageSender(sender)&&sender.frameId===0){
    const tabId=sender.tab!.id!;
    if(!isVideoTab(tabId))throw new Error('当前标签页未开启视频字幕会话。');
    const sourceType:TranscriptSourceType=message.sourceType==='youtube'?'youtube':'track';
    appendTranscript({tabId,sessionId:typeof message.sessionId==='string'?message.sessionId:undefined,title:sender.tab?.title??String(message.title??''),url:sender.url,sourceType,entryId:typeof message.entryId==='string'?message.entryId:undefined,startMs:Number(message.startMs)||0,endMs:Number.isFinite(message.endMs)?Number(message.endMs):undefined,source:String(message.source??''),translation:String(message.translation??'')});
    return true;
  }
  if(message.type==='video:youtube-tracks'&&pageSender(sender)&&sender.frameId===0){
    if(detectPlayerSite(sender.url??'')!=='youtube')return {videoId:'',tracks:[]};
    const res=await chrome.scripting.executeScript({
      target:{tabId:sender.tab!.id!,frameIds:[0]},
      world:'MAIN',
      func:()=>{
        const currentVid=new URL(location.href).searchParams.get('v')||'';
        const player=document.querySelector('#movie_player') as (Element&{getPlayerResponse?:()=>any;getOption?:(m:string,k:string)=>any})|null;
        let resp=player?.getPlayerResponse?.();
        const initResp=(window as unknown as {ytInitialPlayerResponse?:any}).ytInitialPlayerResponse;
        if(!resp?.captions&&initResp?.captions&&(!currentVid||initResp?.videoDetails?.videoId===currentVid))resp=initResp;
        const rawTracks=resp?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
        const active=player?.getOption?.('captions','track');
        const tracks=Array.isArray(rawTracks)?rawTracks.map((t:any)=>({
          baseUrl:typeof t?.baseUrl==='string'?t.baseUrl:'',
          languageCode:typeof t?.languageCode==='string'?t.languageCode:'',
          kind:typeof t?.kind==='string'?t.kind:undefined,
          vssId:typeof t?.vssId==='string'?t.vssId:undefined,
          name:typeof t?.name?.simpleText==='string'?t.name.simpleText:Array.isArray(t?.name?.runs)?t.name.runs.map((r:any)=>r?.text??'').join(''):undefined
        })).filter((t:any)=>t.baseUrl):[];
        const activeTrack=active&&typeof active==='object'?{
          languageCode:typeof active.languageCode==='string'?active.languageCode:undefined,
          vssId:typeof active.vssId==='string'?active.vssId:undefined,
          kind:typeof active.kind==='string'?active.kind:undefined
        }:undefined;
        return {videoId:String(resp?.videoDetails?.videoId||currentVid),activeTrack,tracks};
      }
    }).catch(()=>[]);
    return res?.[0]?.result??{videoId:'',tracks:[]};
  }
  if(message.type==='vocab:has'&&(ui||pageSender(sender))){
    const term=String(message.term??'').trim().toLowerCase();
    if(!term)return false;
    const list=normalizeVocab((await chrome.storage.local.get('vocabItems')).vocabItems);
    return list.some(i=>i.term.toLowerCase()===term);
  }
  if(message.type==='vocab:add'&&(ui||pageSender(sender))){
    let result:{added:VocabItem;updated:boolean;total:number}|undefined;
    vocabWrites=vocabWrites.catch(()=>{}).then(async()=>{
      const raw=(await chrome.storage.local.get('vocabItems')).vocabItems;
      const list=normalizeVocab(raw);
      const out=addVocabItem(list,{term:String(message.term??''),translation:String(message.translation??''),context:String(message.context??''),sourceUrl:String(message.sourceUrl??sender.url??''),sourceTitle:String(message.sourceTitle??sender.tab?.title??''),timestampMs:Number.isFinite(message.timestampMs)?Number(message.timestampMs):undefined});
      await chrome.storage.local.set({vocabItems:out.items});
      result={added:out.added,updated:out.updated,total:out.items.length};
      void chrome.runtime.sendMessage({type:'vocab:updated'}).catch(()=>{});
    });
    await vocabWrites;
    return result;
  }
  if(message.type==='translate')return translate(message.input,sender);
  if(message.type==='page:config'&&pageSender(sender))return safeConfig();
  if(message.type==='page:status'&&pageSender(sender)){
    if(sender.frameId!==0)return;
    const s=message.status;if(!isPageStatus(s)||s.message.length>400)throw new Error('无效进度。');
    if(['done','watching','stopped'].includes(s.state))await flushCacheNow();
    await write({[`page:${sender.tab!.id}`]:s});return;
  }
  if(message.type==='task:heartbeat'&&(pageSender(sender)||ui))return true;
  if(message.type==='task:cancel'&&pageSender(sender)){
    const token=`${sender.tab!.id}:${sender.frameId??0}:${message.taskId}`;cancelledTasks.add(token);
    if(cancelledTasks.size>200)cancelledTasks.delete(cancelledTasks.values().next().value!);
    for(const job of jobs.values())if(job.tabId===sender.tab!.id&&job.frameId===(sender.frameId??0)&&job.taskId===message.taskId)job.controller.abort();return;
  }
  if(!ui)throw new Error('此操作仅允许在扩展界面中执行。');
  switch(message.type){
    case 'caption:save':{const patch:Partial<CaptionLayout>={};for(const key of ['fontSize','width','opacity','mode','locked','showOriginal','readingMode','style'] as const)if(key in (message.patch??{}))(patch as any)[key]=message.patch[key];if('width' in patch){patch.normalSize=undefined;patch.fullscreenSize=undefined;}return saveCaption(patch);}
    case 'caption:reset':return saveCaption({},true);
    case 'settings:get':return settings;
    case 'settings:save':{
      validateSettings(message.settings);await permissionsForProfiles(message.settings);settings=structuredClone(message.settings);
      await chrome.storage.local.set({settings});cacheEpoch++;cache.clear();await flushCacheClear();return true;
    }
    case 'preferences:save':{
      const candidate={...settings,target:message.target,display:message.display,activeProfileId:message.profileId};validateSettings(candidate);settings=candidate;await chrome.storage.local.set({settings});return true;
    }
    case 'tab:action':return tabAction(message.action);
    case 'video:action':{
      if(!['start','stop','display','retry'].includes(message.action))throw new Error('不支持的视频操作。');
      if(message.action==='start'||message.action==='stop')await speech.route({type:'speech:stop'},sender);
      if(message.action==='display'||(message.action==='start'&&typeof message.bilingual==='boolean'))await saveCaption({showOriginal:message.bilingual!==false});
      const tab=await activeTab();await chrome.scripting.executeScript({target:{tabId:tab.id!},files:['video.js']});
      if(message.action==='stop'){videoTabs.delete(tab.id!);void flushTranscriptNow();}else videoTabs.add(tab.id!);
      const config=await safeConfig();if(message.action==='start'&&!config.ready)throw new Error('请先配置 API Key 和模型。');
      const replied=await chrome.tabs.sendMessage(tab.id!,{type:`video:${message.action}`,config,bilingual:message.bilingual!==false},{frameId:0});
      if(isVideoStatus(replied))return replied;
      try{return videoStatusOrEmpty(await chrome.tabs.sendMessage(tab.id!,{type:'video:get-status'},{frameId:0}));}catch{return videoStatusOrEmpty(undefined);}
    }
    case 'video:status':{const tab=await activeTab();try{return videoStatusOrEmpty(await chrome.tabs.sendMessage(tab.id!,{type:'video:get-status'},{frameId:0}));}catch{return videoStatusOrEmpty(undefined);}}
    case 'tab:status':{const tab=await activeTab();try{return await pageStatus(tab.id!,await chrome.tabs.sendMessage(tab.id!,{type:'page:get-status'},{frameId:0}));}catch{return pageStatus(tab.id!,undefined);}}
    case 'selection:origins':{const data=await chrome.storage.local.get('selectionOrigins');return data.selectionOrigins??[];}
    case 'selection:save':{
      if(!Array.isArray(message.origins)||message.origins.length>50)throw new Error('网站授权列表无效。');
      for(const origin of message.origins)if(typeof origin!=='string'||!/^https?:\/\/([^/]+)\/\*$/.test(origin)||!await chrome.permissions.contains({origins:[origin]}))throw new Error('网站尚未获得访问授权。');
      await chrome.storage.local.set({selectionOrigins:[...new Set(message.origins)]});return registerSelection();
    }
    case 'usage:get':return {usage:(await chrome.storage.local.get('usage')).usage??{input:0,output:0,estimatedCost:0,requests:0},cache:cache.size()};
    case 'cache:clear':cacheEpoch++;cache.clear();await flushCacheClear();return true;
    case 'usage:clear':{usageWrites=usageWrites.catch(()=>{}).then(()=>chrome.storage.local.remove('usage'));await usageWrites;return true;}
    case 'onboarding:open':{await chrome.tabs.create({url:chrome.runtime.getURL('welcome.html')});return true;}
    case 'sidepanel:open':{
      await chrome.tabs.create({url:chrome.runtime.getURL('sidepanel.html')});
      return true;
    }
    case 'license:status':return refreshLicenseStatus();
    case 'license:activate':{
      const token=String(message.token??'').trim();
      const verified=await verifyLicenseToken(token);
      if(!verified.active)throw new Error(verified.message);
      await chrome.storage.local.set({licenseToken:token,licenseActivatedAt:Date.now()});
      cachedLicense=verified;
      return verified;
    }
    case 'license:deactivate':{
      await chrome.storage.local.remove(['licenseToken','licenseActivatedAt']);
      cachedLicense={...FREE_LICENSE_STATUS};
      return cachedLicense;
    }
    case 'transcript:list':return {sessions:transcriptSessions,license:currentLicense()};
    case 'transcript:delete':{
      const id=String(message.id??'');
      summaryJobs.get(id)?.abort();summaryJobs.delete(id);
      transcriptSessions=transcriptSessions.filter(s=>s.id!==id);
      await flushTranscriptNow();notifyTranscriptUpdated();
      return transcriptSessions;
    }
    case 'transcript:clear':{
      for(const c of summaryJobs.values())c.abort();summaryJobs.clear();
      transcriptSessions=[];activeTabTranscript.clear();
      await flushTranscriptNow();notifyTranscriptUpdated();
      return true;
    }
    case 'transcript:seek':{
      const timeSec=Math.max(0,Number(message.timeMs||0)/1000);
      const url=String(message.url??'').split('#')[0];
      const tabs=await chrome.tabs.query({currentWindow:true});
      const match=(url?tabs.find(t=>t.id!==undefined&&t.url?.split('#')[0]===url):undefined)??tabs.find(t=>t.active&&t.id!==undefined);
      if(!match?.id)throw new Error('未找到对应的视频标签页。');
      try{
        await chrome.tabs.sendMessage(match.id,{type:'video:seek',timeSec},{frameId:0});
      }catch{
        const res=await chrome.scripting.executeScript({target:{tabId:match.id},func:(sec:number)=>{
          const videos=[...document.querySelectorAll('video')].filter(v=>{const r=v.getBoundingClientRect();return r.width>40&&r.height>30;}).sort((a,b)=>{const x=a.getBoundingClientRect(),y=b.getBoundingClientRect();return y.width*y.height-x.width*x.height;});
          if(!videos[0])return false;videos[0].currentTime=sec;return true;
        },args:[timeSec]}).catch(()=>[]);
        if(!res?.[0]?.result)throw new Error('未在对应页面找到可跳转的视频播放器。');
      }
      return true;
    }
    case 'transcript:summarize-cancel':{
      const id=String(message.sessionId??'');
      summaryJobs.get(id)?.abort();summaryJobs.delete(id);
      return true;
    }
    case 'transcript:summarize':{
      const lic=await refreshLicenseStatus();
      if(!hasProFeature(lic,'ai_summary'))throw new Error('AI 智能纪要为思译 Pro 专属功能，请先在设置中激活 Pro。');
      const sessionId=String(message.sessionId??'');
      if(summaryJobs.has(sessionId))throw new Error('正在为当前会话生成纪要，请稍候或先取消。');
      const session=transcriptSessions.find(s=>s.id===sessionId);
      if(!session||!session.entries.length)throw new Error('当前会话暂无字幕记录，无法生成纪要。');
      const profile=settings.profiles.find(p=>p.id===settings.activeProfileId);
      if(!profile?.apiKey)throw new Error('请先在设置中配置文字模型 API Key。');
      if(!await chrome.permissions.contains({origins:[endpointFor(profile.baseUrl).permission]}))throw new Error('API 服务尚未获得访问授权，请先在设置中保存配置。');
      const allChunks=buildSummaryChunks(session);
      const truncated=allChunks.length>12;
      const chunks=allChunks.slice(0,12);
      const targetName=LANGUAGES.find(([id])=>id===settings.target)?.[1]??settings.target;
      const controller=new AbortController();summaryJobs.set(sessionId,controller);
      const parts:string[]=[];
      try{
        for(let i=0;i<chunks.length;i++){
          if(controller.signal.aborted)throw new DOMException('已取消','AbortError');
          const prompt=buildSummaryPrompt(session,targetName,chunks[i],{index:i+1,total:chunks.length});
          const res=await generateNotes(profile,prompt,controller.signal);
          parts.push(res.content);
          await updateUsage(res.usage);
        }
      }finally{if(summaryJobs.get(sessionId)===controller)summaryJobs.delete(sessionId);}
      const suffix=truncated?`\n\n> 注：本场字幕过长，已总结前 ${chunks.length} 段（共 ${allChunks.length} 段）。`:'';
      return {markdown:parts.join('\n\n---\n\n')+suffix};
    }
    case 'vocab:list':return {items:normalizeVocab((await chrome.storage.local.get('vocabItems')).vocabItems),license:currentLicense()};
    case 'vocab:remove':{
      let nextList:VocabItem[]=[];
      vocabWrites=vocabWrites.catch(()=>{}).then(async()=>{
        nextList=removeVocabItem(normalizeVocab((await chrome.storage.local.get('vocabItems')).vocabItems),String(message.id??''));
        await chrome.storage.local.set({vocabItems:nextList});
        void chrome.runtime.sendMessage({type:'vocab:updated'}).catch(()=>{});
      });
      await vocabWrites;
      return nextList;
    }
    case 'vocab:clear':{
      vocabWrites=vocabWrites.catch(()=>{}).then(async()=>{
        await chrome.storage.local.set({vocabItems:[]});
        void chrome.runtime.sendMessage({type:'vocab:updated'}).catch(()=>{});
      });
      await vocabWrites;
      return true;
    }
    case 'glossary:get':{
      const data=await chrome.storage.local.get(['glossaryStore','speechSettings']);
      const fallback=String((data.speechSettings as SpeechSettings|undefined)?.context??'');
      glossaryStore=normalizeGlossaries(data.glossaryStore,fallback);
      const pageUrl=typeof message.url==='string'?message.url:'';
      const pageKey=normalizePageContextKey(pageUrl);
      const pageContext=pageKey?pageContexts.get(pageKey):undefined;
      return {store:glossaryStore,pageContext,pageKey,license:currentLicense()};
    }
    case 'glossary:clear':{
      const data=await chrome.storage.local.get(['glossaryStore','speechSettings']);
      const speechSaved=normalizeSpeech((data.speechSettings as SpeechSettings|undefined)??DEFAULT_SPEECH);
      const current=normalizeGlossaries(data.glossaryStore,speechSaved.context);
      const targetId=typeof message.id==='string'&&message.id?message.id:current.activeId;
      const next=clearGlossaryContent(current,targetId);
      const active=activeGlossary(next);
      const termsChanged=active.terms!==speechSaved.context;
      const validatedSpeech=normalizeSpeech({...speechSaved,context:active.terms});
      glossaryStore=next;
      if(termsChanged)await speech.stopIfRunning('术语包已清空，请重新开始实时语音。');
      await chrome.storage.local.set({glossaryStore:next,speechSettings:validatedSpeech});
      await speech.refreshGlossary();
      notifyPlayersRefresh();
      return next;
    }
    case 'glossary:page-toggle':{
      const pageKey=normalizePageContextKey(String(message.url??''))||String(message.pageKey??'');
      if(!pageKey)return {pageContext:undefined};
      if(message.clear){
        await deletePageContext(pageKey);
        return {pageContext:undefined};
      }
      const existing=pageContexts.get(pageKey);
      if(!existing)return {pageContext:undefined};
      const updated:PageContextEntry={...existing,enabled:Boolean(message.enabled),updatedAt:Date.now()};
      await setPageContext(updated);
      return {pageContext:updated};
    }
    case 'glossary:promote-page':{
      const pageKey=normalizePageContextKey(String(message.url??''))||String(message.pageKey??'');
      const existing=pageKey?pageContexts.get(pageKey):undefined;
      if(!existing)throw new Error('当前页面没有可写入记忆的背景。');
      const store=await promoteDraftToPersistent({name:existing.name,background:existing.background,style:existing.style,terms:existing.terms});
      return {store,pageContext:existing};
    }
    case 'glossary:toggle':{
      const data=await chrome.storage.local.get(['glossaryStore','speechSettings']);
      const fallback=String((data.speechSettings as SpeechSettings|undefined)?.context??'');
      const current=normalizeGlossaries(data.glossaryStore,fallback);
      const next:GlossaryStore={
        ...current,
        ...(typeof message.enabled==='boolean'?{enabled:message.enabled}:{}),
        ...(typeof message.wikiLookup==='boolean'?{wikiLookup:message.wikiLookup}:{})
      };
      glossaryStore=next;
      await chrome.storage.local.set({glossaryStore:next});
      notifyPlayersRefresh();
      return next;
    }
    case 'glossary:generate':{
      const hint=typeof message.hint==='string'?message.hint.trim():'';
      let meta:{title?:string;url?:string;channel?:string;collection?:string;tags?:string[];description?:string}={};
      if(message.useActiveTab||message.applyToPage){
        const tabs=await chrome.tabs.query({active:true,lastFocusedWindow:true});
        const target=tabs.find(t=>t.id!==undefined&&/^https?:\/\//.test(t.url??''))
          ??(await chrome.tabs.query({active:true})).find(t=>t.id!==undefined&&/^https?:\/\//.test(t.url??''));
        if(target?.id!==undefined)meta=await extractTabMetadata(target.id);
      }
      const useWiki=typeof message.useWiki==='boolean'?message.useWiki:glossaryStore.wikiLookup;
      const {draft,wiki,wikiStatus}=await generateContextBrief({...meta,userHint:hint},{useWiki});
      const wikiMeta=wiki?{lang:wiki.lang,title:wiki.title,url:wiki.url}:undefined;
      if(message.applyToPage||message.applyImmediately){
        const pageContext=await savePageDraft(meta.url??'',draft,wiki?.title);
        return {draft,pageContext,store:glossaryStore,sourceTitle:meta.title??'',wiki:wikiMeta,wikiStatus};
      }
      return {draft,sourceTitle:meta.title??'',wiki:wikiMeta,wikiStatus};
    }
    case 'glossary:save':{
      const data=await chrome.storage.local.get(['glossaryStore','speechSettings']);
      const speechSaved=normalizeSpeech((data.speechSettings as SpeechSettings|undefined)??DEFAULT_SPEECH);
      const current=normalizeGlossaries(data.glossaryStore,speechSaved.context);
      const creatingNew=!message.id||!current.profiles.some(p=>p.id===message.id);
      if(creatingNew&&current.profiles.length>=1){
        const lic=await refreshLicenseStatus();
        if(!hasProFeature(lic,'glossary_profiles'))throw new Error('多套场景背景包为思译 Pro 功能，免费版可直接使用默认场景包。');
      }
      const next=upsertGlossary(current,{
        id:typeof message.id==='string'?message.id:undefined,
        name:String(message.name??''),
        ...(message.background!==undefined?{background:String(message.background)}:{ }),
        ...(message.style!==undefined?{style:normalizeStyle(message.style)}:{ }),
        terms:String(message.terms??''),
        ...(typeof message.enabled==='boolean'?{enabled:message.enabled}:{})
      });
      const active=activeGlossary(next);
      const termsChanged=active.terms!==speechSaved.context;
      const validatedSpeech=normalizeSpeech({...speechSaved,context:active.terms});
      glossaryStore=next;
      if(termsChanged)await speech.stopIfRunning('术语包已更新，请重新开始实时语音。');
      await chrome.storage.local.set({glossaryStore:next,speechSettings:validatedSpeech});
      await speech.refreshGlossary();
      notifyPlayersRefresh();
      return next;
    }
    case 'glossary:select':{
      const data=await chrome.storage.local.get(['glossaryStore','speechSettings']);
      const speechSaved=normalizeSpeech((data.speechSettings as SpeechSettings|undefined)??DEFAULT_SPEECH);
      const current=normalizeGlossaries(data.glossaryStore,speechSaved.context);
      const targetId=String(message.id??'');
      if(!current.profiles.some(p=>p.id===targetId))throw new Error('未找到指定场景包。');
      const next:GlossaryStore={...current,activeId:targetId,enabled:true};
      const active=activeGlossary(next);
      const termsChanged=active.terms!==speechSaved.context;
      const validatedSpeech=normalizeSpeech({...speechSaved,context:active.terms});
      glossaryStore=next;
      if(termsChanged)await speech.stopIfRunning('场景术语包已切换，请重新开始实时语音。');
      await chrome.storage.local.set({glossaryStore:next,speechSettings:validatedSpeech});
      await speech.refreshGlossary();
      notifyPlayersRefresh();
      return next;
    }
    case 'glossary:delete':{
      const data=await chrome.storage.local.get(['glossaryStore','speechSettings']);
      const speechSaved=normalizeSpeech((data.speechSettings as SpeechSettings|undefined)??DEFAULT_SPEECH);
      const current=normalizeGlossaries(data.glossaryStore,speechSaved.context);
      const next=deleteGlossary(current,String(message.id??''));
      const active=activeGlossary(next);
      const termsChanged=active.terms!==speechSaved.context;
      const validatedSpeech=normalizeSpeech({...speechSaved,context:active.terms});
      glossaryStore=next;
      if(termsChanged)await speech.stopIfRunning('术语包已更新，请重新开始实时语音。');
      await chrome.storage.local.set({glossaryStore:next,speechSettings:validatedSpeech});
      await speech.refreshGlossary();
      notifyPlayersRefresh();
      return next;
    }
    case 'backup:export':{
      const data=await chrome.storage.local.get(['speechSettings','glossaryStore','vocabItems']);
      const speechSaved=normalizeSpeech((data.speechSettings as SpeechSettings|undefined)??DEFAULT_SPEECH);
      const mode=message.mode==='encrypted'?'encrypted':'redacted';
      const json=await exportBackup({
        settings:structuredClone(settings),
        speechSettings:speechSaved,
        captionLayout:await captionLayout(),
        glossaries:normalizeGlossaries(data.glossaryStore,speechSaved.context),
        vocab:normalizeVocab(data.vocabItems)
      },{mode,passphrase:typeof message.passphrase==='string'?message.passphrase:undefined});
      return {json,mode};
    }
    case 'backup:import':{
      const res=await importBackup(String(message.rawJson??''),typeof message.passphrase==='string'?message.passphrase:undefined);
      const lic=await refreshLicenseStatus();
      let importedGlossaries=res.bundle.glossaries;
      if(importedGlossaries&&importedGlossaries.profiles.length>1&&!hasProFeature(lic,'glossary_profiles')){
        const active=activeGlossary(importedGlossaries);
        importedGlossaries={activeId:active.id,enabled:importedGlossaries.enabled,wikiLookup:importedGlossaries.wikiLookup,profiles:[active]};
      }
      const speechNext=normalizeSpeech({...res.bundle.speechSettings,...(importedGlossaries?{context:activeGlossary(importedGlossaries).terms}:{})});
      if(importedGlossaries)glossaryStore=importedGlossaries;
      await speech.stopIfRunning('配置已导入，请重新开始实时语音。');
      const missingOrigins:string[]=[];
      for(const p of res.bundle.settings.profiles){
        const perm=endpointFor(p.baseUrl).permission;
        if(!await chrome.permissions.contains({origins:[perm]}))missingOrigins.push(perm);
      }
      settings=structuredClone(res.bundle.settings);
      await chrome.storage.local.set({
        settings,
        speechSettings:speechNext,
        captionLayout:res.bundle.captionLayout,
        ...(importedGlossaries?{glossaryStore:importedGlossaries}:{}),
        ...(res.bundle.vocab?{vocabItems:res.bundle.vocab}:{})
      });
      cacheEpoch++;cache.clear();await flushCacheClear();
      await speech.refreshGlossary();
      return {mode:res.mode,profiles:settings.profiles.length,vocabCount:res.bundle.vocab?.length??0,missingOrigins:[...new Set(missingOrigins)]};
    }
    default:throw new Error('不支持的操作。');
  }
}
chrome.runtime.onMessage.addListener((message,sender,sendResponse)=>{
  if(message?.target==='speech-offscreen')return;
  // Preserve transient Chrome user gesture for sidePanel.open by calling it synchronously before any await.
  if(message?.type==='player:sidepanel'){
    if(!pageSender(sender)||sender.frameId!==0||!isSupportedPlayerPage(sender.url??'')){
      sendResponse({ok:false,error:'播放器操作只允许来自受支持的视频页面。'});return;
    }
    const tabId=sender.tab!.id!;
    const fallback=()=>chrome.tabs.create({url:chrome.runtime.getURL('sidepanel.html')}).then(()=>sendResponse({ok:true,data:true}),err=>sendResponse({ok:false,error:errorText(err)}));
    if(chrome.sidePanel?.open){
      chrome.sidePanel.open({tabId}).then(()=>sendResponse({ok:true,data:true}),fallback);
    }else void fallback();
    return true;
  }
  route(message,sender).then(data=>sendResponse({ok:true,data}),error=>sendResponse({ok:false,error:errorText(error)}));return true;
});
async function rehydrateOpenTabs(){
  const tabs=await chrome.tabs.query({}).catch(()=>[] as chrome.tabs.Tab[]);
  await Promise.all(tabs.filter(t=>t.id!==undefined&&/^https?:\/\//.test(t.url??'')).map(async tab=>{
    const tabId=tab.id!;
    try{
      await chrome.scripting.executeScript({
        target:{tabId,frameIds:[0]},
        func:()=>{
          document.dispatchEvent(new CustomEvent('si-translate:teardown'));
          document.querySelectorAll('[data-si-owned="video"],[data-si-owned="player"],[data-si-owned="panel"]').forEach(node=>node.remove());
        }
      });
      if(isSupportedPlayerPage(tab.url??'')){
        await chrome.scripting.executeScript({target:{tabId,frameIds:[0]},files:['player-controls.js']});
      }
      if((await selectionState(tab.url??'')).enabled){
        await chrome.scripting.executeScript({target:{tabId,allFrames:true},files:['content.js']});
      }
    }catch{ /* Ignore restricted or discarded tabs. */ }
  }));
}
chrome.runtime.onInstalled.addListener(async details=>{
  await initialized;await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({id:'translate-selection',title:'用思译翻译选中文字',contexts:['selection'],documentUrlPatterns:['http://*/*','https://*/*']});
  await registerSelection();
  await rehydrateOpenTabs();
  if(details.reason==='install')await chrome.storage.local.set({onboardingPending:true});
});
chrome.runtime.onStartup.addListener(()=>{initialized.then(registerSelection).catch(()=>{});});
chrome.runtime.onSuspend?.addListener(()=>{void flushTranscriptNow();void flushCacheNow();});
chrome.permissions.onRemoved.addListener(()=>{initialized.then(registerSelection).catch(()=>{});});
chrome.permissions.onAdded.addListener(()=>{initialized.then(registerSelection).catch(()=>{});});
chrome.tabs.onRemoved.addListener(tabId=>{
  activeTabTranscript.delete(tabId);
  void flushTranscriptNow();
  void initialized.then(async()=>{
    const {budgetsChanged}=pruneTabState(tabId,{videoTabs,taskBudget,cancelledTasks,jobs});
    storageWrites=storageWrites.catch(()=>{}).then(async()=>{
      await chrome.storage.session.remove(`page:${tabId}`);
      if(budgetsChanged)await chrome.storage.session.set({taskBudgets:Object.fromEntries(taskBudget)});
    });
    await storageWrites;
  }).catch(()=>{});
});
chrome.contextMenus.onClicked.addListener(async(info,tab)=>{
  if(info.menuItemId!=='translate-selection'||!tab?.id||!info.selectionText)return;
  try{
    const frameId=info.frameId??0;
    await chrome.scripting.executeScript({target:{tabId:tab.id,frameIds:[frameId]},files:['content.js']});
    await chrome.tabs.sendMessage(tab.id,{type:'selection:open',text:info.selectionText,config:await safeConfig()},{frameId});
    await chrome.action.setBadgeText({tabId:tab.id,text:''});
  }catch{
    try{await inject(tab.id);await chrome.tabs.sendMessage(tab.id,{type:'selection:open',text:info.selectionText,config:await safeConfig()},{frameId:0});}
    catch{await chrome.action.setBadgeText({tabId:tab.id,text:'!'});await chrome.action.setTitle({tabId:tab.id,title:'此页面无法访问。请在普通网页中使用思译。'});}
  }
});
chrome.commands.onCommand.addListener((command,tab)=>{
  const run=async()=>{
    await initialized;
    if(command==='toggle-speech'){
      const target=tab?.id===undefined?await activeTab():tab;
      await speech.controlTab(target.id!,'toggle');return;
    }
    if(command==='translate-page'||command==='restore-page')return tabAction(command==='restore-page'?'restore':'start');
  };
  void run().catch(async(error)=>{const target=tab?.id===undefined?(await chrome.tabs.query({active:true,currentWindow:true}))[0]:tab;if(target?.id){await chrome.action.setBadgeText({tabId:target.id,text:'!'});await chrome.action.setTitle({tabId:target.id,title:errorText(error)});void chrome.tabs.sendMessage(target.id,{type:'player:refresh'},{frameId:0}).catch(()=>{});}});
});
chrome.tabs.onUpdated.addListener((tabId,change)=>{
  if(change.status!=='loading')return;
  activeTabTranscript.delete(tabId);
  void flushTranscriptNow();
  for(const job of jobs.values())if(job.tabId===tabId)job.controller.abort();
  for(const key of taskBudget.keys())if(key.startsWith(`${tabId}:`))taskBudget.delete(key);
  initialized.then(()=>write({taskBudgets:Object.fromEntries(taskBudget)})).catch(()=>{});
  chrome.storage.session.remove(`page:${tabId}`).catch(()=>{});
});
