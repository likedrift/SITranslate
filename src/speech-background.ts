import {DEFAULT_SPEECH,IDLE_SPEECH,isSpeechStatus,clipSpeechContextForModel,normalizeSpeech,speechAuthRule,speechStatusOrIdle,vadSilenceMs,type SpeechStatus,type SpeechSettings} from './core/speech';
import {normalizeGlossaries,type GlossaryStore} from './core/glossary';
import {liveInterruptHint} from './core/live-hints';
import type {PublicConfig,TranslationInput,TranslationResult,TranslationObserver} from './core/types';
import {Utterances,SemanticThoughtBuffer,endsSpokenSentence,pieceItemId,enqueuePiece,containsInsertion,withoutPiecePart,replacePiecePart,LIVE_QUEUE_LIMIT,pieceParts,pieceTraceIds,type SpeechPiece} from './core/utterances';
import {timedWords,timeSpeechPiece,type LiveTiming} from './core/live-timing';
import {SpeechDiagnostics,diagnosticSettings,type SpeechTrace} from './core/speech-diagnostics';
import {LiveDialogueMemory,liveGlossary,liveRequestContext,isLiveContextLeak} from './core/live-translate';
import {RateLimitError} from './core/provider';
import {rateLimitBackoffMs} from './core/rate-limit';
const SKIP_AFTER_MS=12000,EXPIRE_AFTER_MS=15000,TRANSLATION_TIMEOUT_MS=12000;
const REVISION_COALESCE_MS=120;
const LATEST_LIMIT=128,SOURCE_META_LIMIT=32,FINAL_ITEM_LIMIT=64,MAX_LIVE_PIPELINE=3;
const NO_SOUND='未检测到声音，请播放直播并检查播放器是否静音。';
const LONG_SILENCE='持续静音中（暂停或静音仍在计费，不用时请停止）。';
const LISTENING='正在识别并翻译标签页声音。';
/** Health, finals and paint share one full snapshot. Lifecycle and failures flush immediately. */
export const SPEECH_PERSIST_INTERVAL_MS=15_000;
interface InflightJob{
  controller:AbortController;running?:boolean;debouncing?:boolean;
  item:SpeechPiece;parts:SpeechPiece[];traceId:string;traceIds:string[];version:string;
  started:number;queueMs:number;networkAt:number;firstTextAt:number;latestPartial?:string;
  settled?:{ok:boolean;translation?:string;doneAt:number;cached?:boolean;rateLimited?:boolean;timedOut?:boolean;expired?:boolean;stale?:boolean};
}
export function createSpeechController(deps:{ready:Promise<unknown>;config:(profileId?:string)=>Promise<PublicConfig>;translate:(input:TranslationInput,tabId:number,observer:TranslationObserver|undefined,controller:AbortController,pageUrl?:string)=>Promise<TranslationResult>;cancel:(taskId:string)=>void;onTabAttach?:(tabId:number,url?:string,documentId?:string)=>void|Promise<void>;onTabDetach?:(tabId:number)=>Promise<void>;onTranscript?:(entry:{sessionId:string;tabId:number;url?:string;title?:string;id:string;startMs:number;endMs?:number;source:string;translation:string})=>void;serializeGlossary?:<T>(operation:()=>Promise<T>)=>Promise<T>;onGlossarySync?:(store:GlossaryStore)=>void;speechTermsForTab?:(url?:string)=>string|undefined;pipelineConcurrency?:number}){
  const maxPipeline=Math.max(1,Math.min(MAX_LIVE_PIPELINE,deps.pipelineConcurrency??MAX_LIVE_PIPELINE));
  let state:SpeechStatus={...IDLE_SPEECH},config:PublicConfig,queue:SpeechPiece[]=[],epoch=0,shownOrder=-1,previewOrder=-1;
  let inflightJobs:InflightJob[]=[],pipelineLimit=maxPipeline,cleanStreak=0,rateLimitUntil=0,draining=false;
  const thought=new SemanticThoughtBuffer(),dialogue=new LiveDialogueMemory();
  const utterances=new Utterances('paragraph',id=>!!thought.pending(id)||inflightJobs.some(job=>job.parts.some(part=>part.id===id))||
    queue.some(item=>pieceParts(item).some(part=>part.id===id)));
  const latest=new Map<string,string>(),translatedPieces=new Map<string,string>(),finalItems=new Set<string>();
  const diagnostics=new SpeechDiagnostics(),sourceMeta=new Map<string,LiveTiming>();
  let counters={asrEvents:0,asrIntermediate:0,asrStableIntermediate:0};
  let lastPreview:{source:string;fixed:string;draft:string;itemId:string;at:number}|undefined;
  let tailTimer:ReturnType<typeof setTimeout>|undefined,rateLimitTimer:ReturnType<typeof setTimeout>|undefined;
  function clearTailTimer(){if(tailTimer!==undefined){clearTimeout(tailTimer);tailTimer=undefined;}}
  function clearRateLimitTimer(){if(rateLimitTimer!==undefined){clearTimeout(rateLimitTimer);rateLimitTimer=undefined;}}
  function scheduleTailFlush(now=Date.now()){
    clearTailTimer();
    if(!['connecting','active'].includes(state.state))return;
    const due=Math.min(utterances.nextTailFlushAt()??Infinity,thought.nextFlushAt()??Infinity);
    if(!Number.isFinite(due))return;
    const run=epoch,sessionId=state.sessionId;
    tailTimer=setTimeout(()=>{
      tailTimer=undefined;
      if(run!==epoch||sessionId!==state.sessionId||!['connecting','active'].includes(state.state))return;
      accept(utterances.flush());scheduleTailFlush();
    },Math.max(0,due-now));
  }
  function accept(pieces:SpeechPiece[],event?:{itemId:string;final:boolean;active:boolean;stableText:string}){
    const fresh:SpeechPiece[]=[];
    for(const piece of pieces){
      if(piece.removed){
        thought.remove(piece.id);
        const queued=queue.findIndex(p=>pieceParts(p).some(part=>part.id===piece.id));
        if(queued>=0){
          const group=queue[queued],part=pieceParts(group).find(p=>p.id===piece.id)!;
          diagnostics.update(part.traceId!,{outcome:'stale'});
          const rest=withoutPiecePart(group,piece.id);
          queue.splice(queued,1,...(rest?[rest]:[]));
        }
        const job=inflightJobs.find(j=>j.parts.some(p=>p.id===piece.id));
        if(job)reviseJob(job,piece);
        latest.delete(piece.id);
        continue;
      }
      if(translatedPieces.get(piece.id)===piece.text)continue;
      const meta=sourceMeta.get(pieceItemId(piece));
      const revision=latest.has(piece.id);
      const job=inflightJobs.find(j=>revision?j.parts.some(part=>part.id===piece.id):containsInsertion(j.item,piece));
      const scheduled=revision?(job?.parts??queue.flatMap(pieceParts)).find(part=>part.id===piece.id):undefined;
      const previous=scheduled??(revision?thought.pending(piece.id):undefined);
      if(previous&&piece.order< (meta?.cursor?.order??-1)){
        piece.startMs=previous.startMs;piece.endMs=previous.endMs;piece.sourceEndAt=previous.sourceEndAt;
      }else timeSpeechPiece(piece,meta,Math.floor(state.seconds*1000),state.timeOffsetMs??0,revision);
      piece.traceId=crypto.randomUUID();
      latest.delete(piece.id);latest.set(piece.id,piece.text);
      if(job){reviseJob(job,piece);continue;}
      if(scheduled||queue.some(group=>containsInsertion(group,piece))){enqueue([piece]);continue;}
      if(piece.order<shownOrder){piece.late=true;enqueue([piece]);continue;}
      fresh.push(piece);
    }
    const activity=event?{...event,order:utterances.itemOrder(event.itemId)}:undefined;
    enqueue(utterances.mode==='paragraph'?thought.update(fresh,Date.now(),activity):fresh);
  }
  function tracePiece(part:SpeechPiece){
    const meta=sourceMeta.get(pieceItemId(part));
    part.queuedAt=Date.now();
    diagnostics.add({id:part.traceId!,createdAt:part.at,sourceChars:part.text.length,
      ...(meta?{commitMs:Math.max(0,part.queuedAt-meta.receivedAt)}:{}),
      ...(meta&&part.sourceEndAt!==undefined?{asrMs:Math.max(0,meta.receivedAt-part.sourceEndAt)}:{})});
  }
  // The ordering buffer includes finished replies. Only active work uses a network slot.
  const activeCount=()=>inflightJobs.filter(job=>job.running&&!job.settled).length;
  function pruneVersions(){
    if(latest.size<=LATEST_LIMIT)return;
    const pending=new Set([...queue.flatMap(pieceParts),...inflightJobs.flatMap(j=>j.parts)].map(p=>p.id));
    for(const id of latest.keys()){
      if(latest.size<=LATEST_LIMIT)break;
      if(pending.has(id)||thought.pending(id))continue;
      latest.delete(id);translatedPieces.delete(id);
    }
  }
  function enqueue(pieces:SpeechPiece[]){
    // Do not discard the first sentences of a single large final before pump()
    // has had the chance to fill its immediately available network slots.
    const free=Date.now()<rateLimitUntil?0:Math.max(0,Math.min(pipelineLimit-activeCount(),LIVE_QUEUE_LIMIT+maxPipeline-inflightJobs.length));
    for(const piece of pieces){
      for(const part of pieceParts(piece))tracePiece(part);
      const prior=queue;
      queue=enqueuePiece(queue,piece,LIVE_QUEUE_LIMIT+free);
      if(prior.length){
        const retained=new Set(queue.flatMap(pieceTraceIds));
        for(const old of [...prior,piece])for(const part of pieceParts(old)){
          if(part.traceId&&!retained.has(part.traceId))diagnostics.update(part.traceId,{outcome:old!==piece&&part.id===piece.id?'stale':'skipped'});
        }
      }
    }
    pruneVersions();
    if(inflightJobs[0]?.settled)void drainCompleted(epoch);
    void pump();
  }
  function applyReadingMode(readingMode:unknown){
    const mode=readingMode==='balanced'||readingMode==='live'?'streaming':'paragraph';
    if(utterances.mode===mode)return;
    utterances.mode=mode;
    if(mode==='streaming'){
      if(lastPreview&&Date.now()-lastPreview.at<10000)void caption({...lastPreview,preview:true});
      enqueue(thought.flush());
      accept(utterances.flush());
    }
    thought.reset();
    scheduleTailFlush();
  }
  chrome.storage.onChanged?.addListener((changes,area)=>{
    if(area==='local'&&changes.captionLayout)applyReadingMode(changes.captionLayout.newValue?.readingMode);
  });
  let lock=Promise.resolve<unknown>(undefined),testing=false,stopping=false,rateLimitStreak=0,speechGlossary='',recognitionContext='';
  function effectiveTerms(saved:SpeechSettings,url?:string){
    const terms=deps.speechTermsForTab?.(url);
    return terms===undefined?saved.context:clipSpeechContextForModel(terms,saved.model);
  }
  function useContext(context:string){
    recognitionContext=context;
    speechGlossary=liveGlossary(context);
  }
  async function currentTerms(){
    const saved=await chrome.storage.local.get('speechSettings');
    return effectiveTerms(saved.speechSettings??DEFAULT_SPEECH,state.pageUrl);
  }
  async function refreshGlossary(){
    await loaded;
    return serial(async()=>{
      if(!running())return;
      const context=await currentTerms();
      if(context===recognitionContext)return;
      useContext(context);
      // The existing ASR handshake is immutable. Do not resend stale terms on automatic reconnect.
      try{await command({action:'context',sessionId:state.sessionId,context});}
      catch{await stop('音频处理页无法同步术语，请重新开始实时语音。',true);}
    });
  }
  const loaded=deps.ready.then(async()=>{const data=await chrome.storage.session.get(['speechState','speechConfig','speechDiagnostics']);if(isSpeechStatus(data.speechState))state=data.speechState;if(data.speechConfig)config=data.speechConfig;if(data.speechDiagnostics){diagnostics.load(data.speechDiagnostics.rows);counters={...counters,...data.speechDiagnostics.counters};}
    applyReadingMode((await chrome.storage.local.get('captionLayout')).captionLayout?.readingMode);
    if(!running())return;
    const contexts=await chrome.runtime.getContexts({contextTypes:[chrome.runtime.ContextType.OFFSCREEN_DOCUMENT]});
    testing=state.tabId<0;
    if(!contexts.length||!config){await stop('上次音频会话已中断，请重新开启。');return;}
    // Older session snapshots may lack page metadata. Recover it once so both
    // attribution and scene context survive a worker restart.
    if(!testing&&!state.pageUrl){
      try{
        const tab=await chrome.tabs.get(state.tabId);
        state.pageUrl=tab.url;state.pageTitle=tab.title?.slice(0,160);
      }catch{/* If the tab is not ready the request path can retry the lookup. */}
    }
    useContext(await currentTerms());
    for(const row of diagnostics.rows)if(!row.outcome)row.outcome='cancelled';
    await caption({resetProvisional:true});
  });
  let writes=Promise.resolve(),lastPersistAt=0;
  const persist=(force=false)=>{
    if(!force&&Date.now()-lastPersistAt<SPEECH_PERSIST_INTERVAL_MS)return writes;
    lastPersistAt=Date.now();
    const snapshot={speechState:{...state},speechDiagnostics:{rows:diagnostics.rows.map(r=>({...r})),counters:{...counters}},...(config?{speechConfig:{...config}}:{})};
    writes=writes.catch(()=>{}).then(()=>chrome.storage.session.set(snapshot));
    if(force&&state.tabId>=0)void chrome.tabs.sendMessage(state.tabId,{type:'player:refresh'},{frameId:0}).catch(()=>{});
    return writes;
  };
  const serial=<T>(fn:()=>Promise<T>):Promise<T>=>{const next=lock.catch(()=>{}).then(fn);lock=next;return next;};
  const command=async(extra:Record<string,unknown>)=>{
    const response=await chrome.runtime.sendMessage({target:'speech-offscreen',...extra});
    if(response?.ok!==true)throw new Error('音频处理页未响应。');
  };
  const caption=(data:Record<string,unknown>)=>state.tabId<0?Promise.resolve():chrome.tabs.sendMessage(state.tabId,{type:'video:live-caption',sessionId:state.sessionId,recognitionId:state.recognitionId,...data},{frameId:0}).catch(()=>{});
  const running=()=>['active','connecting'].includes(state.state);
  const samePage=(url:string)=>!!state.pageUrl&&url.split('#')[0]===state.pageUrl.split('#')[0];
  function resetPipeline(){
    clearTailTimer();clearRateLimitTimer();thought.reset();
    for(const job of inflightJobs)job.controller.abort();
    inflightJobs=[];queue=[];rateLimitStreak=0;rateLimitUntil=0;pipelineLimit=maxPipeline;cleanStreak=0;draining=false;
  }
  function resetRecognition(){
    resetPipeline();utterances.reset();sourceMeta.clear();latest.clear();translatedPieces.clear();
    finalItems.clear();dialogue.reset();shownOrder=-1;previewOrder=-1;lastPreview=undefined;
  }
  // Streaming timestamps restart at zero on each socket, while the capture clock continues.
  function advanceTimeBase(){
    state.timeOffsetMs=Math.max(state.timeOffsetMs??0,Math.floor(state.seconds*1000),
      state.sourceTime?.endMs??0,(state.sourceTime?.beginMs??-1)+1);
    state.sourceTime=undefined;
  }
  async function suspendRecognition(){
    if(!running()||state.resumePending)return;
    advanceTimeBase();
    epoch++;deps.cancel(`subtitle-live-${state.sessionId}`);
    for(const row of diagnostics.rows)if(!row.outcome)row.outcome='cancelled';
    resetRecognition();
    state={...state,state:'connecting',recognitionId:crypto.randomUUID(),resumePending:true,lastSource:'',lastTranslation:'',sourceTime:undefined,timing:undefined,message:'正在同步播放位置，随后自动继续翻译…'};
    await command({action:'suspend',sessionId:state.sessionId,recognitionId:state.recognitionId});
    await caption({reset:true});await persist(true);
  }
  async function resumeRecognition(){
    if(!running()||!state.resumePending)return;
    state.resumePending=false;await persist(true);
    await command({action:'resume',sessionId:state.sessionId,recognitionId:state.recognitionId});
  }
  async function attachCaption(){
    const injected=await chrome.scripting.executeScript({target:{tabId:state.tabId},files:['video.js']});
    await deps.onTabAttach?.(state.tabId,state.pageUrl,injected?.[0]?.documentId);
    const attached=await chrome.tabs.sendMessage(state.tabId,{type:'video:live-start',sessionId:state.sessionId,recognitionId:state.recognitionId},{frameId:0});
    if(attached===false)throw new Error('字幕恢复失败。');
  }
  async function stop(message='实时语音翻译已停止。',error=false,hint=''){
    stopping=true;
    epoch++;useContext('');for(const row of diagnostics.rows)if(!row.outcome)row.outcome='cancelled';resetRecognition();deps.cancel(`subtitle-live-${state.sessionId}`);
    // A missing message receiver must not leave the offscreen capture running.
    const contexts=await chrome.runtime.getContexts({contextTypes:[chrome.runtime.ContextType.OFFSCREEN_DOCUMENT]}).catch(()=>undefined);
    if(contexts?.length!==0){
      await command({action:'stop'}).catch(()=>{});
      await chrome.offscreen.closeDocument().catch(()=>{ /* May already be closed. */ });
    }
    await chrome.declarativeNetRequest.updateSessionRules({removeRuleIds:[891]});
    if(running()&&state.tabId>=0)await deps.onTabDetach?.(state.tabId);
    await caption(hint?{stop:true,hint:hint.slice(0,200)}:{stop:true});state={...state,state:error?'error':'stopped',resumePending:false,message};await chrome.action.setBadgeText({tabId:state.tabId>=0?state.tabId:undefined,text:''}).catch(()=>{});await persist(true);return state;
  }
  const jobUnchanged=(job:InflightJob)=>job.parts.every(part=>latest.get(part.id)===part.text);
  function backoff(){
    if(Date.now()<rateLimitUntil)return;
    pipelineLimit=1;cleanStreak=0;
    const delay=rateLimitBackoffMs(rateLimitStreak++);
    rateLimitUntil=Math.max(rateLimitUntil,Date.now()+delay);
    clearRateLimitTimer();
    const run=epoch;
    rateLimitTimer=setTimeout(()=>{rateLimitTimer=undefined;if(run===epoch)void pump();},rateLimitUntil-Date.now());
  }
  async function drainCompleted(run:number){
    if(draining||run!==epoch)return;
    draining=true;
    try{
      while(run===epoch&&inflightJobs[0]?.settled){
        const head=inflightJobs.shift()!,s=head.settled!;
        const note=(patch:Partial<SpeechTrace>)=>{for(const id of head.traceIds)diagnostics.update(id,patch);};
        if(!s.ok){
          note({outcome:'failed'});
          cleanStreak=0;
          if(s.timedOut){
            state.message='文字翻译超时，已跳过，继续识别。';
            void caption({failed:true,pieceId:head.item.id,version:head.version});
            void persist(true);
            continue;
          }
          await caption({failed:true,pieceId:head.item.id,version:head.version});
          if(run!==epoch)return;
          if(s.rateLimited){
            state.message='请求过于频繁，稍候继续识别。';
            await persist(true);
          }else{
            rateLimitStreak=0;
            state.message='文字翻译失败，语音识别仍在继续。请检查翻译模型、Key 或余额。';
            await persist(true);
          }
          continue;
        }
        if(s.expired){
          note({outcome:'stale'});
          void caption({failed:true,pieceId:head.item.id,version:head.version});
          state.message='翻译跟不上语速，已跳过过期片段。';
          void persist();
          continue;
        }
        if(s.stale||state.state!=='active'||!jobUnchanged(head)){
          note({outcome:'stale'});
          void caption({failed:true,pieceId:head.item.id,version:head.version});
          continue;
        }
        for(const part of head.parts){
          translatedPieces.set(part.id,part.text);
          utterances.confirm(part.id,part.text);
        }
        // A draft may not have reserved a slot before a newer final committed.
        // Backfill the timeline and reader without moving the live cursor backwards.
        const late=head.item.order<shownOrder;
        shownOrder=Math.max(shownOrder,head.item.order);
        if(head.started>=rateLimitUntil&&!s.cached){
          rateLimitStreak=0;
          if(++cleanStreak>=4)pipelineLimit=maxPipeline;
        }
        const translation=s.translation!;
        if(!late)state.lastTranslation=translation;
        state.completed++;if(Date.now()>=rateLimitUntil)state.message=LISTENING;
        note({outcome:'completed',translationMs:s.doneAt-head.networkAt,cache:s.cached,...(!head.firstTextAt?{firstTextMs:s.doneAt-head.networkAt}:{})});
        diagnostics.update(head.traceId,{targetChars:translation.length});
        state.timing={queueMs:head.queueMs,translationMs:s.doneAt-head.networkAt,textToCaptionMs:s.doneAt-head.item.at};
        const {startMs,endMs,id,text}=head.item;
        if(!late)dialogue.add(text,translation);
        const entryId=state.timeOffsetMs?state.timeOffsetMs+'-'+id:id;
        deps.onTranscript?.({sessionId:state.sessionId,tabId:state.tabId,url:state.pageUrl,title:state.pageTitle,id:entryId,startMs:startMs!,endMs,source:text,translation});
        // A coalesced request uses the first id even if it spans several ASR items.
        // A late full stop may exist only in the next piece's source prefix.
        const first=head.parts[0];
        const mixedItems=head.parts.some(part=>pieceItemId(part)!==pieceItemId(first));
        await caption({source:text,translation,order:head.item.order,late,pieceId:id,version:head.version,
          traceId:head.traceId,sourceEndAt:head.item.sourceEndAt,mixedItems,startsSentence:endsSpokenSentence(first.context??'')});
        await persist();
      }
    }finally{
      if(run===epoch){
        draining=false;pruneVersions();
        if(inflightJobs[0]?.settled)void drainCompleted(run);
        else void pump();
      }
    }
  }
  function reviseJob(job:InflightJob,revision:SpeechPiece){
    // Reserve the original position while the ASR settles. Re-enqueuing at the
    // tail lets a fast second reply overtake the correction and loses siblings.
    const old=job.parts.find(part=>part.id===revision.id);
    if(old)diagnostics.update(old.traceId!,{outcome:'stale'});
    if(!revision.removed)tracePiece(revision);
    const replacement=revision.removed?withoutPiecePart(job.item,revision.id):replacePiecePart(job.item,revision);
    job.controller.abort();
    if(job.latestPartial)void caption({failed:true,pieceId:job.item.id,version:job.version});
    const index=inflightJobs.indexOf(job);
    if(!replacement){inflightJobs.splice(index,1);return;}
    const next=makeJob(replacement);
    next.debouncing=true;
    inflightJobs[index]=next;
    inflightJobs.sort((a,b)=>a.item.order-b.item.order);
    const run=epoch;
    const timer=setTimeout(()=>{
      if(run!==epoch||next.controller.signal.aborted)return;
      next.debouncing=false;
      void pump();
    },REVISION_COALESCE_MS);
    next.controller.signal.addEventListener('abort',()=>clearTimeout(timer),{once:true});
  }
  function makeJob(item:SpeechPiece):InflightJob{
    return {controller:new AbortController(),item,parts:pieceParts(item),traceId:item.traceId!,traceIds:pieceTraceIds(item),
      version:crypto.randomUUID(),started:0,queueMs:0,networkAt:0,firstTextAt:0};
  }
  function startJob(job:InflightJob){
    job.running=true;
    job.started=job.networkAt=Date.now();
    job.queueMs=job.started-job.item.at;
    for(const part of job.parts)if(part.traceId)diagnostics.update(part.traceId,{groupId:job.traceId,queueMs:Math.max(0,job.started-(part.queuedAt??part.at))});
    void runJob(job,epoch,state.sessionId,state.tabId);
  }
  async function runJob(job:InflightJob,run:number,sessionId:string,tabId:number){
    const note=(patch:Partial<SpeechTrace>)=>{for(const id of job.traceIds)diagnostics.update(id,patch);};
    const isHead=()=>inflightJobs[0]===job;
    const {controller}=job;
    const valid=()=>run===epoch&&!controller.signal.aborted&&state.state==='active'&&jobUnchanged(job);
    const i=inflightJobs.indexOf(job);
    const preceding=i>0?inflightJobs[i-1]:undefined;
    const priorSource=preceding&&preceding.item.final&&jobUnchanged(preceding)&&
      !job.item.context&&!preceding.settled?.stale&&!preceding.settled?.expired&&preceding.settled?.ok!==false
      ?preceding.item.text:'';
    const reqContext=job.item.order<shownOrder?'':liveRequestContext(dialogue.context(job.item.context),job.item.text,priorSource);
    const timeout=setTimeout(()=>{
      if(run===epoch&&!job.settled){
        // One slow sentence must not discard a completed sibling or newer queued speech.
        job.settled={ok:false,timedOut:true,doneAt:Date.now()};
        controller.abort();
        queue=queue.filter(piece=>{
          if(Date.now()-piece.at<SKIP_AFTER_MS)return true;
          for(const id of pieceTraceIds(piece))diagnostics.update(id,{outcome:'skipped'});
          return false;
        });
        void drainCompleted(run);
      }
    },TRANSLATION_TIMEOUT_MS);
    controller.signal.addEventListener('abort',()=>clearTimeout(timeout),{once:true});
    try{
      let result=await deps.translate({kind:'subtitle',taskId:`subtitle-live-${sessionId}`,requestId:job.version,profileId:config.profileId,target:config.target,blocks:[{id:'live',context:reqContext,segments:[{id:'live',text:job.item.text}]}],...(speechGlossary?{glossary:speechGlossary}:{})},tabId,{
        start:streaming=>{job.networkAt=Date.now();note({schedulerMs:job.networkAt-job.started,streaming});},
        token:()=>note({firstTokenMs:Date.now()-job.networkAt})
      },controller,state.pageUrl);
      if(run!==epoch||controller.signal.aborted||job.settled||state.state!=='active')return;
      if(valid()&&isLiveContextLeak(job.item.text,result.segments[0].text,reqContext,config.target)){
        // Model echoed prior block.context into segments[].text; withdraw provisional text and retry cleanly without context.
        if(isHead())void caption({failed:true,pieceId:job.item.id,version:job.version});
        job.latestPartial=undefined;
        const retryRequestId=crypto.randomUUID();
        job.version=retryRequestId;
        result=await deps.translate({kind:'subtitle',taskId:`subtitle-live-${sessionId}`,requestId:retryRequestId,profileId:config.profileId,target:config.target,blocks:[{id:'live',context:'',segments:[{id:'live',text:job.item.text}]}],...(speechGlossary?{glossary:speechGlossary}:{})},tabId,undefined,controller,state.pageUrl);
        if(run!==epoch||controller.signal.aborted||job.settled||state.state!=='active')return;
      }
      const doneAt=Date.now();
      job.settled={ok:true,translation:result.segments[0].text,doneAt,cached:result.cached,expired:doneAt-job.item.at>EXPIRE_AFTER_MS,stale:!valid()};
    }catch(error){
      if(run!==epoch||controller.signal.aborted||job.settled)return;
      if(error instanceof RateLimitError)backoff();
      job.settled={ok:false,doneAt:Date.now(),rateLimited:error instanceof RateLimitError};
    }finally{
      clearTimeout(timeout);
      if(run===epoch&&!controller.signal.aborted){
        if(draining)void pump();
        else void drainCompleted(run);
      }
    }
  }
  async function pump(){
    if(state.state!=='active'||testing)return;
    const now=Date.now();
    if(now<rateLimitUntil){
      if(!rateLimitTimer){
        const timerRun=epoch;
        rateLimitTimer=setTimeout(()=>{rateLimitTimer=undefined;if(timerRun===epoch)void pump();},Math.max(0,rateLimitUntil-now));
      }
      return;
    }
    while(activeCount()<pipelineLimit&&state.state==='active'&&!testing){
      const revision=inflightJobs.find(j=>!j.running&&!j.settled&&!j.debouncing);
      if(revision){
        if(Date.now()-revision.item.at>=SKIP_AFTER_MS){
          revision.settled={ok:true,expired:true,doneAt:Date.now()};
          void drainCompleted(epoch);
        }else startJob(revision);
        continue;
      }
      if(!queue.length||inflightJobs.length>=LIVE_QUEUE_LIMIT+maxPipeline)break;
      const next=queue[0],parts=pieceParts(next);
      // Do not launch a revision concurrently with an already in-flight version of the same piece ID.
      if(inflightJobs.some(j=>j.item.id===next.id||j.parts.some(p=>parts.some(q=>q.id===p.id))))break;
      queue.shift();
      const traces=pieceTraceIds(next);
      if(Date.now()-next.at>=SKIP_AFTER_MS){for(const id of traces)diagnostics.update(id,{outcome:'skipped'});state.message='翻译跟不上语速，已跳过过期片段。';void persist();continue;}
      if(parts.every(part=>translatedPieces.get(part.id)===part.text))continue;
      const job=makeJob(next);
      inflightJobs.push(job);
      inflightJobs.sort((a,b)=>a.item.order-b.item.order);
      startJob(job);
    }
  }
  async function start(test=false,targetTabId?:number){
    await stop();const saved=await chrome.storage.local.get('speechSettings');const baseSettings=normalizeSpeech(saved.speechSettings??DEFAULT_SPEECH);
    if(!baseSettings.apiKey.trim())throw new Error('请先在设置的「实时语音」中填写百炼 API Key。');
    config=await deps.config(baseSettings.profileId);if(!test&&!config.ready)throw new Error('请先配置文字翻译模型。');
    const tab=targetTabId===undefined?(await chrome.tabs.query({active:true,currentWindow:true}))[0]:await chrome.tabs.get(targetTabId);if(!test&&(tab?.id===undefined||!/^https?:\/\//.test(tab.url??'')))throw new Error('请在要翻译的视频网页中开始。');
    const settings:SpeechSettings={...baseSettings,context:effectiveTerms(baseSettings,test?undefined:tab.url)};
    useContext(settings.context);
    stopping=false;testing=test;state={...IDLE_SPEECH,state:'connecting',sessionId:crypto.randomUUID(),recognitionId:crypto.randomUUID(),pageUrl:test?undefined:tab.url,pageTitle:test?undefined:tab.title?.slice(0,160),tabId:test?-1:tab.id!,message:test?'正在测试语音连接…':'正在连接语音服务…'};await persist(true);
    try{
      if(!test)await attachCaption();
      await chrome.declarativeNetRequest.updateSessionRules({removeRuleIds:[891],addRules:[speechAuthRule(settings.endpoint,settings.model,settings.apiKey,chrome.runtime.id)]});
      let streamId:string|undefined;if(!test)streamId=await new Promise<string>((resolve,reject)=>chrome.tabCapture.getMediaStreamId({targetTabId:tab.id!},id=>{if(chrome.runtime.lastError)reject(new Error(chrome.runtime.lastError.message));else resolve(id);}));
      await chrome.offscreen.createDocument({url:'offscreen.html',reasons:[chrome.offscreen.Reason.USER_MEDIA],justification:'用户开启的标签页音频识别与实时字幕；保留原声播放。'});
      await command({action:'start',sessionId:state.sessionId,recognitionId:state.recognitionId,settings:{...settings,apiKey:''},streamId,testing:test});
      if(!test){await chrome.action.setBadgeBackgroundColor({color:'#b43543'});await chrome.action.setBadgeText({tabId:tab.id!,text:'音'});}
      return {...state};
    }catch(error){
      state.needsActivation=/not been invoked|activeTab|not been granted/i.test(error instanceof Error?error.message:String(error));
      await stop(state.needsActivation?'当前标签页尚未授权音频采集。请按实时语音快捷键，或点击浏览器工具栏中的思译后开始。':'无法启动实时翻译，请重新加载扩展、刷新直播页并检查语音配置和浏览器权限。',true);return {...state};
    }
  }
  async function route(m:any,sender:chrome.runtime.MessageSender){
    if(sender.id!==chrome.runtime.id)throw new Error('无效扩展来源。');
    await loaded;const offscreen=sender.url===chrome.runtime.getURL('offscreen.html'),ui=!!sender.url?.startsWith(chrome.runtime.getURL(''))&&!offscreen;
    if(m.type==='speech:paint'){
      if(sender.tab?.id!==state.tabId||m.sessionId!==state.sessionId||!['connecting','active'].includes(state.state))return;
      const now=Date.now(),at=Number.isFinite(m.at)&&Math.abs(now-m.at)<10000?m.at:now;
      for(const row of diagnostics.group(m.traceId)){
        if(m.skipped){
          if(!['failed','stale','cancelled'].includes(row.outcome??''))diagnostics.update(row.id,{outcome:'skipped'});
        }else if(row.firstPaintMs===undefined){
          const sourceEndAt=Number.isFinite(m.sourceEndAt)?m.sourceEndAt:undefined;
          diagnostics.update(row.id,{firstRow:m.history?'history':'main',firstPaintMs:Math.max(0,at-row.createdAt),
            displayWaitMs:Math.max(0,at-Number(m.arrivedAt??at)),
            ...(sourceEndAt!==undefined&&sourceEndAt<=at?{audioToPaintMs:at-sourceEndAt}:{})});
        }
      }
      await persist();return;
    }
    if(['speech:health','speech:ready','speech:transcript','speech:failed','speech:warning'].includes(m.type)){
      if(!offscreen)throw new Error('语音事件只允许来自音频处理页。');
      if(stopping||m.sessionId!==state.sessionId||m.recognitionId!==state.recognitionId||!['connecting','active'].includes(state.state))return;
      if(m.type==='speech:failed')return serial(()=>m.sessionId===state.sessionId&&m.recognitionId===state.recognitionId?stop(String(m.message??'音频连接失败。').slice(0,300),true):Promise.resolve(state));
      if(m.type==='speech:ready'){
        if(testing)return serial(()=>m.sessionId===state.sessionId?stop('语音连接成功，可以开始直播翻译。'):Promise.resolve(state));
        if(state.resumePending||state.state==='active')return;
        if(Number.isSafeInteger(m.captureOffsetMs)&&m.captureOffsetMs>0)state.timeOffsetMs=Math.max(state.timeOffsetMs??0,m.captureOffsetMs);
        state.state='active';state.message='已连接，等待标签页声音。';await caption({resumed:true});await persist(true);return;
      }
      if(m.type==='speech:warning'){if(m.reconnecting){advanceTimeBase();for(const active of inflightJobs)for(const id of active.traceIds)diagnostics.update(id,{outcome:'cancelled'});if(inflightJobs[0])void caption({failed:true,pieceId:inflightJobs[0].item.id,version:inflightJobs[0].version});for(const p of queue)for(const id of pieceTraceIds(p))diagnostics.update(id,{outcome:'cancelled'});epoch++;resetRecognition();deps.cancel(`subtitle-live-${state.sessionId}`);state.state='connecting';}state.message=String(m.message).slice(0,300);await persist(true);return;}
      if(m.type==='speech:health'){
        state.seconds=Math.max(0,Number(m.seconds)||0);state.sentBytes=Math.max(0,Number(m.sentBytes)||0);state.hasAudio=!!m.hasAudio;
        if(m.asrUsage&&['inputTokens','outputTokens','totalTokens'].every(k=>Number.isSafeInteger(m.asrUsage[k])&&m.asrUsage[k]>=0&&m.asrUsage[k]<=2e12))state.asrUsage={inputTokens:m.asrUsage.inputTokens,outputTokens:m.asrUsage.outputTokens,totalTokens:m.asrUsage.totalTokens};
        if(state.state==='active'){
          if(state.hasAudio){
            if(state.message===NO_SOUND||state.message===LONG_SILENCE)state.message=LISTENING;
          }else if(!/失败|过于频繁/.test(state.message)){
            if(m.silentSeconds>=20&&state.completed>0)state.message=LONG_SILENCE;
            else if(state.seconds>8)state.message=NO_SOUND;
          }
          accept(utterances.flush());scheduleTailFlush();
        }
        await persist();return;
      }
      if(state.resumePending||state.state!=='active')return;
      const raw=typeof m.text==='string'?m.text:'';
      const text=raw.trim().slice(0,2000).replace(/[\uD800-\uDBFF]$/,'');
      const preview=typeof m.preview==='string'&&!m.final?m.preview.slice(0,Math.min(500,2000-text.length)).replace(/[\uD800-\uDBFF]$/,''):'';
      const itemId=String(m.itemId??'unknown').slice(0,100);
      if(!m.final&&finalItems.has(itemId))return;
      const pieces=utterances.update(itemId,text,!!m.final);
      const order=utterances.itemOrder(itemId)!;
      // A late correction still belongs in the translation pipeline. It must
      // not pull the live Japanese preview back to an earlier utterance.
      if(order>=previewOrder){
        // Preserve the ASR word boundary without changing the trimmed translation input.
        const gap=text&&preview&&/\s$/u.test(raw)&&!/^\s/u.test(preview)?' ':'';
        const fixed=m.final&&!text?utterances.stableText(itemId):text+gap;
        state.lastSource=fixed+preview;
        previewOrder=order;
        const snapshot={source:state.lastSource,fixed,draft:preview,itemId,at:Date.now()};
        lastPreview=snapshot;
        if(utterances.mode==='streaming')void caption({...snapshot,preview:true});
      }
      const receivedAt=Number.isFinite(m.receivedAt)&&Math.abs(Date.now()-m.receivedAt)<10000?m.receivedAt:Date.now(),previous=sourceMeta.get(itemId);counters.asrEvents++;if(!m.final){counters.asrIntermediate++;if(text)counters.asrStableIntermediate++;}
      const incomingEnd=Number.isFinite(m.sourceEndAt)&&m.sourceEndAt<=receivedAt&&m.sourceEndAt>receivedAt-60000?m.sourceEndAt:undefined,carriedEnd=previous?.sourceEndAt!==undefined&&previous.sourceEndAt<=receivedAt&&previous.sourceEndAt>receivedAt-60000?previous.sourceEndAt:undefined,sourceEndAt=incomingEnd??carriedEnd;
      const offset=state.timeOffsetMs??0;
      const startMs=Number.isSafeInteger(m.beginMs)&&m.beginMs>=0?offset+m.beginMs:previous?.startMs;
      const endMs=Number.isSafeInteger(m.endMs)&&offset+m.endMs>=(startMs??offset)?offset+m.endMs:
        previous?.cursor&&text.length>previous.cursor.chars?undefined:previous?.endMs;
      if(startMs!==undefined&&(endMs??startMs)>=(state.sourceTime?.endMs??state.sourceTime?.beginMs??0)){
        state.sourceTime={beginMs:startMs,endMs};
      }
      const wordEnds=timedWords(m.wordEnds,raw.length-raw.trimStart().length,text.length,offset);
      sourceMeta.set(itemId,{startMs,endMs,receivedAt,sourceEndAt,cursor:previous?.cursor,
        length:text.length||previous?.length||0,wordEnds:wordEnds??(!text?previous?.wordEnds:undefined)});
      while(sourceMeta.size>SOURCE_META_LIMIT)sourceMeta.delete(sourceMeta.keys().next().value!);
      accept(pieces,{itemId,final:!!m.final,active:!!(text||preview.trim())&&order>=previewOrder,stableText:text});
      if(m.final&&!finalItems.has(itemId)){finalItems.add(itemId);if(finalItems.size>FINAL_ITEM_LIMIT)finalItems.delete(finalItems.values().next().value!);}
      scheduleTailFlush();
      if(m.final)await persist();return;
    }
    if(m.type==='speech:resync'&&!ui){
      if(sender.tab?.id!==state.tabId||sender.frameId!==0||m.sessionId!==state.sessionId||!['begin','end'].includes(m.phase))throw new Error('无权同步其他标签页音频。');
      return serial(async()=>{if(m.sessionId!==state.sessionId||!running())return;try{if(m.phase==='begin')await suspendRecognition();else await resumeRecognition();}catch{await stop('无法恢复语音连接，请重新点击开始。',true);}});
    }
    if(m.type==='speech:stop'&&!ui){if(sender.tab?.id!==state.tabId||m.sessionId!==state.sessionId)throw new Error('无权停止其他标签页音频。');const hint=liveInterruptHint(m.cause);return serial(()=>m.sessionId===state.sessionId?stop(hint,false,hint):Promise.resolve(state));}
    if(!ui)throw new Error('此操作仅允许在扩展界面中执行。');
    if(m.type==='speech:diagnostics'){
      const local=await chrome.storage.local.get(['speechSettings','settings','captionLayout']);
      const speech:SpeechSettings=local.speechSettings??DEFAULT_SPEECH;
      const profiles=local.settings?.profiles??[];
      const profile=profiles.find((item:{id:string})=>item.id===speech.profileId)
        ??profiles.find((item:{id:string})=>item.id===local.settings?.activeProfileId);
      const target=config?.target??local.settings?.target;
      return {
        extensionVersion:chrome.runtime.getManifest().version,...diagnostics.report(),counters:{...counters},
        settings:diagnosticSettings({asrModel:speech.model,language:speech.language,textModel:profile?.model,
          textStream:profile?.stream,readingMode:local.captionLayout?.readingMode??'sentence',target,terms:liveGlossary(effectiveTerms(speech,running()?state.pageUrl:undefined)).length>0}),
        policy:{maxQueue:LIVE_QUEUE_LIMIT,skipAfterMs:SKIP_AFTER_MS,expireAfterMs:EXPIRE_AFTER_MS,
          translationTimeoutMs:TRANSLATION_TIMEOUT_MS,silenceDurationMs:vadSilenceMs(speech.silenceDurationMs)}
      };
    }
    if(m.type==='speech:diagnostics-clear'){diagnostics.clear();counters={asrEvents:0,asrIntermediate:0,asrStableIntermediate:0};await persist(true);return true;}
    if(m.type==='speech:settings-get')return (await chrome.storage.local.get('speechSettings')).speechSettings??DEFAULT_SPEECH;
    if(m.type==='speech:settings-save'){
      const save=async()=>{
        const raw:SpeechSettings=m.settings;
        if(typeof raw?.context!=='string'||raw.context.length>2000)throw new Error('语音识别配置无效。');
        const {glossaryStore,speechSettings,settings}=await chrome.storage.local.get(['glossaryStore','speechSettings','settings']);
        const store=normalizeGlossaries(glossaryStore,raw.context);
        const current=store.profiles.find(p=>p.id===store.activeId)!;
        // Saving unrelated voice preferences must preserve the unabridged glossary.
        const previous=clipSpeechContextForModel(current.terms,speechSettings?.model??raw.model);
        if(raw.context!==previous&&raw.context!==clipSpeechContextForModel(current.terms,raw.model)){
          current.terms=raw.context;current.updatedAt=Date.now();
        }
        const next=normalizeSpeech({...raw,context:clipSpeechContextForModel(current.terms,raw.model)});
        if(next.profileId&&settings?.profiles&&!settings.profiles.some((p:{id:string})=>p.id===next.profileId))delete next.profileId;
        if(running())await serial(()=>stop('语音配置已修改，请重新开始。'));
        await chrome.storage.local.set({speechSettings:next,glossaryStore:store});
        deps.onGlossarySync?.(store);
        return true;
      };
      return deps.serializeGlossary?deps.serializeGlossary(save):save();
    }
    if(m.type==='speech:status')return speechStatusOrIdle(state);
    if(m.type==='speech:start')return serial(()=>start());
    if(m.type==='speech:test')return serial(()=>start(true));
    if(m.type==='speech:stop')return serial(()=>stop());
    throw new Error('不支持的语音操作。');
  }
  chrome.tabs.onRemoved.addListener(id=>{void loaded.then(()=>{if(id===state.tabId&&['active','connecting'].includes(state.state))return serial(()=>stop('直播标签页已关闭。'));}).catch(()=>{});});
  chrome.tabs.onUpdated.addListener((id,change)=>{
    if(change.title!==undefined&&id===state.tabId&&running())state.pageTitle=change.title.slice(0,160);
    if(!change.status&&!change.url)return;
    void loaded.then(()=>{const sessionId=state.sessionId;return serial(async()=>{
      if(id!==state.tabId||sessionId!==state.sessionId||!running())return;
      try{
        const url=change.url??(await chrome.tabs.get(id)).url??'';
        if(!samePage(url)){await stop(liveInterruptHint('leave'),false,liveInterruptHint('leave'));return;}
        if(change.status==='loading'&&change.url===undefined)await suspendRecognition();
        if(change.status==='complete'&&state.resumePending){await attachCaption();await resumeRecognition();}
      }catch{await stop('页面字幕恢复失败，请重新点击开始。',true);}
    });}).catch(()=>{});
  });
  const footprint=()=>({diagnostics:diagnostics.rows.length,sourceMeta:sourceMeta.size,latest:latest.size,translatedPieces:translatedPieces.size,finalItems:finalItems.size,utterances:utterances.size,utteranceEmitted:utterances.emittedCount,queue:queue.length,contextChars:dialogue.context().length});
  async function statusForTab(tabId:number){await loaded;const own=state.tabId===tabId;return {state:own?state.state:'idle',message:own?state.message:IDLE_SPEECH.message,needsActivation:own&&state.needsActivation===true};}
  async function controlTab(tabId:number,action:'start'|'stop'|'toggle'){
    await loaded;return serial(async()=>{
      // A page control must never stop or expose another tab's audio session.
      if(running()&&state.tabId!==tabId)throw new Error('其他标签页正在实时翻译，请先在该标签页停止。');
      if(action==='stop'||(action==='toggle'&&running())){if(state.tabId===tabId)await stop();return;}
      if(!running())await start(false,tabId);
    });
  }
  return {ready:loaded,route,footprint,statusForTab,controlTab,refreshGlossary,stopIfRunning:async(msg:string)=>{await loaded;if(running())await serial(()=>stop(msg));},activeTabId:()=>running()?state.tabId:-1,activeProfileId:()=>running()?config?.profileId:undefined};
}
