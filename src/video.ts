import {EMPTY_VIDEO_STATUS,NO_VIDEO_CAPTION_MESSAGE,type PublicConfig,type TranslationResult,type VideoStatus} from './core/types';
import {randomId} from './core/text';
import {detectPlayerSite,playerVideoKey,readSiteCaptionLines,seekVideo,YOUTUBE_PLAYER,CAPTION_SELECTORS,type PlayerSite} from './core/player';
import {nativeCueIndices,activeSubtitle,NativeCaptionText,YouTubeCaptionTracker,type SubtitleCue} from './core/subtitles';
import {enrichYouTubeTracks,readTimedText,parseYouTubeTimedText,selectYouTubeTrack,timelineWindow,withJson3Format,withVttFormat,type YouTubeActiveTrack,type YouTubeTrackInfo} from './core/youtube-subtitles';
import {computeCaptionPresentation} from './core/caption-style';
import {createCaptionView,applyCaptionPresentation} from './caption-view';
import {CAPTION_APPEARANCE_KEYS,CAPTION_FONT_MIN,CAPTION_FONT_MAX,DEFAULT_CAPTION,normalizeCaption,captionBounds,captionChrome,captionGestureLayout,captionPlan,captionParagraph,clamp,type CaptionLayout,type CaptionBox,type CaptionCorner} from './core/caption-layout';
import {LiveReader,LIVE_IDLE_MS,livePageMs} from './core/live-reader';
import {SmoothTextPacer} from './core/live-pacer';
import {PAUSE_SCROLL_NOTE,liveInterruptHint} from './core/live-hints';
import {LiveSeekGuard} from './core/live-seek';

// Loaded only after an explicit video action; ordinary pages do not load this module.
const scope=globalThis as typeof globalThis&{__siVideoTranslate?:boolean};
if(!scope.__siVideoTranslate){scope.__siVideoTranslate=true;boot();}
function boot(){
  interface Entry {cue:SubtitleCue;state:'pending'|'running'|'done'|'failed';text?:string}
  let status:VideoStatus={...EMPTY_VIDEO_STATUS};
  let video:HTMLVideoElement|undefined,track:TextTrack|undefined,originalMode:TextTrackMode|undefined;
  let config:PublicConfig|undefined,host:HTMLDivElement|undefined,original:HTMLDivElement|undefined,translated:HTMLDivElement|undefined;
  let timelineRequest:AbortController|undefined;
  let task='',generation=0,timer:ReturnType<typeof setInterval>|undefined,loadingTimer:ReturnType<typeof setTimeout>|undefined;
  let entries=new Map<string,Entry>(),nearby:Entry[]=[],current:SubtitleCue[]=[],timelineCues:SubtitleCue[]=[],ytTimelineActive=false,ytHideStyle:HTMLStyleElement|undefined,working=false;
  let youtube=false,siteMode:PlayerSite|undefined,videoId='',mediaSource='',lastTime=0,lastError='',transcriptSessionId='';
  const ytTracker=new YouTubeCaptionTracker(),nativeText=new NativeCaptionText();
  let liveSession='',livePreviewAt=0,endedSession='',restartHint='',ending=false,restartTimer:ReturnType<typeof setTimeout>|undefined;
  let recognitionId:string|undefined,resyncing=false,seekPaused=false,seekTimer:ReturnType<typeof setTimeout>|undefined;
  const reader=new LiveReader(),sourcePacer=new SmoothTextPacer();let smoothFrame=0,livePreview='',livePreviewFixed='',livePreviewDraft='',livePreviewItem='',olderLine:HTMLDivElement|undefined,previousLine:HTMLDivElement|undefined,liveTools:HTMLDivElement|undefined,holdButton:HTMLButtonElement|undefined,liveHint:HTMLSpanElement|undefined;
  const reducedMotion=()=>typeof matchMedia==='function'&&matchMedia('(prefers-reduced-motion: reduce)').matches;
  function stopSmoothLoop(){if(smoothFrame){cancelAnimationFrame(smoothFrame);smoothFrame=0;}}
  // Keep the slow player/idle poll. Only wake separately for a queued final.
  let switchTimer:ReturnType<typeof setTimeout>|undefined,switchAt:number|undefined;
  function scheduleSwitch(at?:number){
    if(at===switchAt)return;
    clearTimeout(switchTimer);
    switchAt=at;
    if(at===undefined)return;
    switchTimer=setTimeout(()=>{
      switchAt=undefined;switchTimer=undefined;
      if(liveSession&&!ending)render();
    },Math.max(0,at-Date.now()));
  }
  function ensureSmoothLoop(){
    if(smoothFrame||!sourcePacer.hasPending())return;
    smoothFrame=requestAnimationFrame(()=>{
      smoothFrame=0;
      if(!host||!translated)return;
      render();
    });
  }
  const painted=new Set<string>(),paintScheduled=new Map<string,string>();
  let layout:CaptionLayout=structuredClone(DEFAULT_CAPTION),layoutEpoch=0,card:HTMLDivElement|undefined,pager:HTMLDivElement|undefined;
  let menu:HTMLDivElement|undefined,menuToggle:HTMLButtonElement|undefined,menuOpen=false,menuHideTimer:ReturnType<typeof setTimeout>|undefined,hoveringOverlay=false;
  let quickOriginalBtn:HTMLButtonElement|undefined,quickLockBtn:HTMLButtonElement|undefined;
  let content:HTMLDivElement|undefined,pendingLayout:CaptionLayout|undefined;
  let planCache:{layout:CaptionLayout;width:number;height:number;plan:ReturnType<typeof captionPlan>}|undefined;
  const visibleTraces=new Map<string,string>();
  let pageIndex=0,pageKey='',pageAt=0,pageCount=1;
  let drag:{x:number;y:number;pointerId:number;box:CaptionBox;area:CaptionBox;before:CaptionLayout;full:boolean;corner?:CaptionCorner;minHeight:number;moved:boolean}|undefined;
  const disposers:(()=>void)[]=[];
  function isContextInvalidated(error:unknown){
    const msg=error instanceof Error?error.message:String(error??'');
    return !chrome.runtime?.id||/Extension context invalidated/i.test(msg);
  }
  async function rpc<T=unknown>(value:{type:string;[key:string]:unknown}):Promise<T>{
    if(!chrome.runtime?.id){stop('扩展已更新或重新加载，请刷新页面后重试。');throw new Error('扩展已更新或重新加载，请刷新页面后重试。');}
    let r:any;
    try{r=await chrome.runtime.sendMessage(value);}
    catch(error){
      if(isContextInvalidated(error)){stop('扩展已更新或重新加载，请刷新页面后重试。');throw new Error('扩展已更新或重新加载，请刷新页面后重试。');}
      throw new Error('扩展连接中断。');
    }
    if(!r?.ok)throw new Error(r?.error??'扩展连接中断。');
    return r.data;
  }
  const notifyPlayer=()=>{if(chrome.runtime?.id)void rpc({type:'player:changed'}).catch(()=>{});};
  const domRequests=new Map<string,ReturnType<typeof setTimeout>>();
  function cancelDOM(requestId:string){
    clearTimeout(domRequests.get(requestId));
    domRequests.delete(requestId);
    if(chrome.runtime?.id)void rpc({type:'task:cancel',taskId:'subtitle-'+requestId}).catch(()=>{});
  }
  function cancel(){
    for(const id of domRequests.keys())cancelDOM(id);
    if(task&&chrome.runtime?.id)void rpc({type:'task:cancel',taskId:task}).catch(()=>{});task=`subtitle-${randomId()}`;generation++;working=false;for(const e of entries.values())if(e.state==='running')e.state='pending';}
  function listen(target:EventTarget,event:string,fn:()=>void){target.addEventListener(event,fn);disposers.push(()=>target.removeEventListener(event,fn));}
  function hideNativeYouTubeCaptions(hide:boolean){
    if(hide){
      if(!ytHideStyle){
        ytHideStyle=document.createElement('style');
        ytHideStyle.dataset.siOwned='video-hide-yt';
        ytHideStyle.textContent='.ytp-caption-window-container{opacity:0!important;pointer-events:none!important}';
        (document.head??document.documentElement).append(ytHideStyle);
      }
    }else{ytHideStyle?.remove();ytHideStyle=undefined;}
  }
  function stop(message='字幕翻译已停止。'){
    scheduleSwitch();
    timelineRequest?.abort();timelineRequest=undefined;
    if(seekTimer)clearTimeout(seekTimer);seekTimer=undefined;resyncing=false;seekPaused=false;recognitionId=undefined;
    liveSession='';endedSession='';restartHint='';ending=false;if(restartTimer)clearTimeout(restartTimer);restartTimer=undefined;
    reader.reset();sourcePacer.reset();stopSmoothLoop();painted.clear();clearPreview();olderLine=previousLine=undefined;liveTools=undefined;paintScheduled.clear();visibleTraces.clear();planCache=undefined;
    surface=undefined;controls=undefined;position=undefined;
    cancel();if(timer)clearInterval(timer);if(loadingTimer)clearTimeout(loadingTimer);timer=undefined;loadingTimer=undefined;
    for(const dispose of disposers.splice(0))dispose();
    if(track&&originalMode&&track.mode==='hidden')track.mode=originalMode;
    originalMode=undefined;
    hideNativeYouTubeCaptions(false);timelineCues=[];ytTimelineActive=false;
    if(menuHideTimer){clearTimeout(menuHideTimer);menuHideTimer=undefined;}hoveringOverlay=false;
    host?.remove();host=undefined;original=undefined;translated=undefined;card=undefined;menu=undefined;menuToggle=undefined;menuOpen=false;quickOriginalBtn=undefined;quickLockBtn=undefined;pager=undefined;content=undefined;drag=undefined;pendingLayout=undefined;pageKey='';video=undefined;track=undefined;entries.clear();nearby=[];current=[];ytTracker.reset();nativeText.clear();siteMode=undefined;transcriptSessionId='';
    lastError='';status={...status,state:'stopped',message};
    notifyPlayer();
  }
  function findVideo(){
    const videos=[...document.querySelectorAll('video')].filter(v=>{const r=v.getBoundingClientRect();return r.width>40&&r.height>30;});
    return videos.sort((a,b)=>{const x=a.getBoundingClientRect(),y=b.getBoundingClientRect();return y.width*y.height-x.width*x.height;})[0];
  }
  function scheduleMenuAutoHide(){
    if(menuHideTimer){clearTimeout(menuHideTimer);menuHideTimer=undefined;}
    if(!menuOpen||hoveringOverlay||drag)return;
    menuHideTimer=setTimeout(()=>{
      menuHideTimer=undefined;
      if(menuOpen&&!hoveringOverlay&&!drag&&!card?.matches(':has(:focus-visible)')){menuOpen=false;render();}
    },3200);
  }
  function blurMouseClick(event:MouseEvent){
    if(event.detail>0&&event.currentTarget instanceof HTMLElement)event.currentTarget.blur();
  }
  function quickPatch(patch:Partial<CaptionLayout>){
    const run=generation,epoch=++layoutEpoch;
    useLayout({...layout,...patch});
    render();
    void rpc<CaptionLayout>({type:'caption:quick',patch}).then(s=>{if(run===generation&&epoch===layoutEpoch&&!drag){useLayout(s);render();}}).catch(()=>{});
  }
  // Text, absolutely positioned controls and placement can each change independently.
  interface CaptionText {
    source:string;draft:number;target:string;paragraph:boolean;previous?:string;older?:string;hidden:boolean;
  }
  let surface:(CaptionText&{layout:CaptionLayout;width:number;minHeight:number;areaHeight:number;
    full:Element|null;height:number;historyCount:number})|undefined;
  let controls:{locked:boolean;original:boolean;moving:boolean;menu:boolean;page:number;pages:number;
    paused:boolean;hint:string;restart:boolean}|undefined;
  let position:{left:number;top:number}|undefined;
  function appearanceChanged(previous:CaptionLayout|undefined){
    return !previous||previous!==layout&&(previous.fontSize!==layout.fontSize||previous.opacity!==layout.opacity||
      previous.style!==layout.style||CAPTION_APPEARANCE_KEYS.some(key=>previous[key]!==layout[key]));
  }
  function overlay(){
    host=document.createElement('div');host.dataset.siOwned='video';host.style.cssText='position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;';
    const shadow=host.attachShadow({mode:'closed'}),style=document.createElement('style');
    for(const type of ['click','keydown','pointerdown'])shadow.addEventListener(type,e=>e.stopPropagation());
    style.textContent=':host{all:initial;pointer-events:none;font-family:"Segoe UI",-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif;-webkit-font-smoothing:antialiased}:host([hidden]){display:none!important}[hidden]{display:none!important}.caption:hover,.caption.moving,.caption:has(:focus-visible){border-color:rgba(255,255,255,.22)!important}.caption:focus-visible{outline:2px solid #6b94f2;outline-offset:2px}.target[data-streaming=true]::after{content:"";display:inline-block;width:5px;height:5px;margin-left:5px;border-radius:50%;background:#6b94f2;vertical-align:middle;opacity:.85;animation:si-live-dot 1s ease-in-out infinite}@keyframes si-live-dot{0%,100%{opacity:.25;transform:scale(.85)}50%{opacity:1;transform:scale(1)}}button{pointer-events:auto;font:500 12px/1 "Segoe UI",-apple-system,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;color:#d4d7de;background:transparent;border:1px solid transparent;border-radius:6px;height:26px;padding:0 8px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;transition:background-color .15s ease,border-color .15s ease,opacity .18s ease,color .15s ease}button:hover{background:rgba(255,255,255,.10);color:#ffffff}button:focus-visible{outline:2px solid #6b94f2;outline-offset:1px}button[aria-pressed=true]{background:rgba(91,135,232,.22);color:#b9cffa}.menu-toggle{position:absolute;right:0;bottom:calc(100% + 4px);z-index:2;opacity:0;height:22px;padding:0 8px;background:rgba(20,21,24,.84);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);border:1px solid rgba(255,255,255,.1);border-radius:7px;color:#d4d7de}.menu-toggle:hover{background:rgba(32,34,40,.94);border-color:rgba(255,255,255,.18);color:#fff}.caption:hover .menu-toggle,.caption:has(:focus-visible) .menu-toggle,.menu-toggle:hover,.menu-toggle:focus-visible,.menu-toggle[aria-expanded=true]{opacity:1}.menu{position:absolute;left:0;right:0;bottom:calc(100% + 30px);z-index:2;display:flex;flex-direction:column;gap:4px;padding:6px 8px;border-radius:10px;background:rgba(20,21,24,.92);backdrop-filter:blur(18px) saturate(1.1);-webkit-backdrop-filter:blur(18px) saturate(1.1);border:1px solid rgba(255,255,255,.09);box-shadow:0 12px 32px rgba(0,0,0,.52),inset 0 1px 0 rgba(255,255,255,.06);pointer-events:auto;text-shadow:none}.caption.menu-below .menu-toggle{bottom:auto;top:calc(100% + 4px)}.caption.menu-below .menu{bottom:auto;top:calc(100% + 30px)}.pages{font:12px/1.3 "Segoe UI",-apple-system,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;margin-top:0;display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:4px 6px;color:#9a9fa8}.pages:not([hidden]) ~ .pages:not([hidden]){padding-top:5px;border-top:1px solid rgba(255,255,255,.07)}.note{font-weight:400;color:#8b909a;font-size:11px;padding:0 4px}.caption:not(.locked){pointer-events:auto;cursor:grab;touch-action:none;user-select:none}.caption.moving{cursor:grabbing}.resize{position:absolute;width:18px;height:18px;padding:0;border:0;background:transparent;touch-action:none;opacity:0;transition:opacity .18s ease,background-color .15s ease}.resize:after{content:"";position:absolute;inset:4px;border:solid rgba(237,237,239,.82);border-width:0 2px 2px 0;border-radius:1px}.caption:hover .resize,.caption:has(:focus-visible) .resize,.caption.moving .resize{opacity:.78}.resize:hover,.resize:focus-visible{opacity:1!important;background:rgba(255,255,255,.12)}.nw{top:0;left:0;cursor:nwse-resize}.ne{top:0;right:0;cursor:nesw-resize}.sw{bottom:0;left:0;cursor:nesw-resize}.se{bottom:0;right:0;cursor:nwse-resize}.nw:after{transform:rotate(180deg)}.ne:after{transform:rotate(270deg)}.sw:after{transform:rotate(90deg)}.locked .resize{display:none}@media(prefers-reduced-motion:reduce){*{transition:none!important}}';
    const view=createCaptionView();
    card=view.card;original=view.source;translated=view.target;olderLine=view.older;previousLine=view.previous;content=view.content;
    translated.dataset.streaming='false';
    liveTools=document.createElement('div');liveTools.className='pages';liveTools.hidden=true;
    const back=document.createElement('button'),forward=document.createElement('button'),latestButton=document.createElement('button');holdButton=document.createElement('button');liveHint=document.createElement('span');
    back.textContent='‹';back.setAttribute('aria-label','上一条译文');back.onclick=e=>{blurMouseClick(e);reader.back(Date.now());pageKey='';render();scheduleMenuAutoHide();};
    forward.textContent='›';forward.setAttribute('aria-label','下一条译文');forward.onclick=e=>{blurMouseClick(e);reader.forward(Date.now());pageKey='';render();scheduleMenuAutoHide();};
    holdButton.onclick=e=>{blurMouseClick(e);reader.paused=!reader.paused;render();scheduleMenuAutoHide();};
    const pauseNote=document.createElement('span');pauseNote.className='note';pauseNote.textContent=PAUSE_SCROLL_NOTE;
    latestButton.textContent='回到最新';latestButton.onclick=e=>{blurMouseClick(e);reader.latest(Date.now());pageKey='';render();scheduleMenuAutoHide();};
    liveTools.append(back,holdButton,pauseNote,forward,latestButton,liveHint);
    menuToggle=document.createElement('button');menuToggle.className='menu-toggle';menuToggle.type='button';menuToggle.hidden=true;menuToggle.textContent='⋯';menuToggle.title='字幕操作';menuToggle.setAttribute('aria-label','字幕操作');menuToggle.setAttribute('aria-haspopup','true');menuToggle.setAttribute('aria-expanded','false');
    menu=document.createElement('div');menu.className='menu';menu.hidden=true;menu.setAttribute('role','group');menu.setAttribute('aria-label','字幕操作');
    pager=document.createElement('div');pager.className='pages';
    const previous=document.createElement('button'),next=document.createElement('button'),count=document.createElement('span');previous.textContent='‹';next.textContent='›';previous.setAttribute('aria-label','上一页字幕');next.setAttribute('aria-label','下一页字幕');
    const turn=(delta:number)=>{pageIndex=(pageIndex+delta+pageCount)%pageCount;pageAt=Date.now();render();scheduleMenuAutoHide();};
    previous.onclick=e=>{blurMouseClick(e);turn(-1);};next.onclick=e=>{blurMouseClick(e);turn(1);};pager.append(previous,count,next);
    const quickBar=document.createElement('div');quickBar.className='pages';
    quickOriginalBtn=document.createElement('button');quickOriginalBtn.type='button';quickOriginalBtn.textContent='原文';quickOriginalBtn.title='切换同时显示原文';
    quickOriginalBtn.onclick=e=>{blurMouseClick(e);quickPatch({showOriginal:!layout.showOriginal});scheduleMenuAutoHide();};
    const fontDown=document.createElement('button'),fontUp=document.createElement('button');
    fontDown.type='button';fontDown.textContent='A-';fontDown.setAttribute('aria-label','减小字号');fontDown.onclick=e=>{blurMouseClick(e);quickPatch({fontSize:clamp(layout.fontSize-2,CAPTION_FONT_MIN,CAPTION_FONT_MAX)});scheduleMenuAutoHide();};
    fontUp.type='button';fontUp.textContent='A+';fontUp.setAttribute('aria-label','增大字号');fontUp.onclick=e=>{blurMouseClick(e);quickPatch({fontSize:clamp(layout.fontSize+2,CAPTION_FONT_MIN,CAPTION_FONT_MAX)});scheduleMenuAutoHide();};
    quickLockBtn=document.createElement('button');quickLockBtn.type='button';quickLockBtn.textContent='锁定';quickLockBtn.title='锁定位置和尺寸';
    quickLockBtn.onclick=e=>{blurMouseClick(e);quickPatch({locked:!layout.locked});scheduleMenuAutoHide();};
    quickBar.append(quickOriginalBtn,fontDown,fontUp,quickLockBtn);
    menu.append(pager,liveTools,quickBar);
    menuToggle.onclick=e=>{blurMouseClick(e);menuOpen=!menuOpen;render();if(menuOpen)scheduleMenuAutoHide();else if(menuHideTimer){clearTimeout(menuHideTimer);menuHideTimer=undefined;}};
    card.addEventListener('pointerenter',()=>{hoveringOverlay=true;if(menuHideTimer){clearTimeout(menuHideTimer);menuHideTimer=undefined;}});
    card.addEventListener('pointerleave',()=>{hoveringOverlay=false;scheduleMenuAutoHide();});
    const outsideClose=(e:PointerEvent)=>{if(menuOpen&&host&&!e.composedPath().includes(host)){menuOpen=false;if(menuHideTimer){clearTimeout(menuHideTimer);menuHideTimer=undefined;}render();}};
    document.addEventListener('pointerdown',outsideClose,{capture:true,passive:true});
    disposers.push(()=>document.removeEventListener('pointerdown',outsideClose,{capture:true}));
    card.onpointerdown=e=>{if(!(e.target instanceof Element)||e.target.closest('button,a,input,select,textarea,.menu'))return;beginGesture(e);};
    card.onpointermove=e=>moveGesture(e);card.onpointerup=e=>{if(e.pointerId===drag?.pointerId)finishGesture();};card.onpointercancel=e=>{if(e.pointerId===drag?.pointerId)finishGesture(true);};
    card.onlostpointercapture=()=>finishGesture(true);
    const escapeGesture=(e:KeyboardEvent)=>{if(e.key!=='Escape')return;if(drag){e.preventDefault();e.stopPropagation();finishGesture(true);return;}if(menuOpen){e.preventDefault();e.stopPropagation();menuOpen=false;render();}};
    window.addEventListener('keydown',escapeGesture,true);disposers.push(()=>window.removeEventListener('keydown',escapeGesture,true));
    card.tabIndex=0;card.setAttribute('role','group');card.setAttribute('aria-label','字幕，方向键可移动');
    card.onkeydown=e=>{const moves:Record<string,[number,number]>={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};if(!moves[e.key]||layout.locked||e.target!==card)return;e.preventDefault();e.stopPropagation();const full=!!document.fullscreenElement,key=full?'fullscreen':'normal',p=layout[key]??{x:.5,y:.85},d=e.shiftKey ? .08 : .02;layout[key]={x:clamp(p.x+moves[e.key][0]*d,0,1),y:clamp(p.y+moves[e.key][1]*d,0,1)};render();savePosition(full);};
    card.prepend(menuToggle,menu);
    for(const [corner,label] of [['nw','左上角'],['ne','右上角'],['sw','左下角'],['se','右下角']] as const){
      const grip=document.createElement('button');grip.className='resize '+corner;grip.setAttribute('aria-label',label+'缩放字幕');grip.title=label+'缩放字幕（方向键微调）';grip.onpointerdown=e=>beginGesture(e,corner);
      grip.onkeydown=e=>{const moves:Record<string,[number,number]>={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};if(!moves[e.key]||layout.locked)return;e.preventDefault();e.stopPropagation();beginGesture(new PointerEvent('pointerdown',{button:0,pointerId:-1,clientX:0,clientY:0}),corner);if(drag){const step=e.shiftKey?24:8;moveGesture(new PointerEvent('pointermove',{pointerId:-1,clientX:moves[e.key][0]*step,clientY:moves[e.key][1]*step}));finishGesture();}};
      card.append(grip);
    }
    shadow.append(view.style,style,card);document.documentElement.append(host);
    // Catch late font metric changes without reading the overlay's height on every poll.
    const sizes=new ResizeObserver(([entry])=>{
      if(!surface||surface.hidden||entry.target!==host||Math.abs(entry.contentRect.height-surface.height)<1)return;
      surface=undefined;
      render();
    });
    sizes.observe(host);
    disposers.push(()=>sizes.disconnect());
    listen(window,'resize',()=>{finishGesture(true);render();});
  }
  function beginGesture(e:PointerEvent,corner?:CaptionCorner){
    if(layout.locked||e.button!==0||drag||!host||!card)return;e.preventDefault();e.stopPropagation();
    const box=host.getBoundingClientRect(),full=!!document.fullscreenElement,r=video?.getBoundingClientRect()??new DOMRect(0,0,innerWidth,innerHeight),b=captionBounds(r,innerWidth,innerHeight,layout,box.height,full);
    drag={x:e.clientX,y:e.clientY,pointerId:e.pointerId,box:{left:box.left,top:box.top,width:box.width,height:box.height},area:{left:b.originX,top:b.originY,width:b.areaWidth,height:b.areaHeight},before:structuredClone(layout),full,corner,minHeight:(content?.getBoundingClientRect().height??32)+16,moved:false};
    if(e.pointerId>=0)card.setPointerCapture(e.pointerId);
  }
  function moveGesture(e:PointerEvent){
    if(!drag||!host||e.pointerId!==drag.pointerId)return;e.preventDefault();
    const d=drag,dx=e.clientX-d.x,dy=e.clientY-d.y;if(!d.moved&&Math.hypot(dx,dy)<3)return;d.moved=true;
    layout=captionGestureLayout(d.before,{full:d.full,corner:d.corner,box:d.box,area:d.area,dx,dy,minHeight:d.minHeight});
    render();
  }
  function finishGesture(cancelled=false){
    if(!drag)return;const d=drag;drag=undefined;
    if(card?.hasPointerCapture(d.pointerId))card.releasePointerCapture(d.pointerId);
    if(cancelled)layout=d.before;
    const key=d.full?'fullscreen':'normal',position=layout[key],size=layout[d.full?'fullscreenSize':'normalSize'],fontSize=d.corner?layout.fontSize:undefined;
    if(pendingLayout){layout=pendingLayout;pendingLayout=undefined;}status.bilingual=layout.showOriginal;render();
    if(cancelled||!d.moved)return;
    const run=generation,epoch=layoutEpoch;void rpc<CaptionLayout>({type:'caption:geometry',context:key,position,size,...(fontSize!==undefined?{fontSize}:{})}).then(s=>{if(run===generation&&epoch===layoutEpoch&&!drag){useLayout(s);render();}}).catch(()=>{});
  }
  function useLayout(next:CaptionLayout){layout=next;status.bilingual=layout.showOriginal;}
  async function ensureLayout(){const run=generation,epoch=layoutEpoch;try{const stored=await rpc<CaptionLayout>({type:'caption:get'});if(run!==generation||epoch!==layoutEpoch)return;useLayout(normalizeCaption(stored));}catch{status.bilingual=layout.showOriginal;}}
  function savePosition(full:boolean){void rpc({type:'caption:position',context:full?'fullscreen':'normal',position:layout[full?'fullscreen':'normal']}).catch(()=>{});}
  function videoSourceChanged(){
    if(!video)return false;
    if(mediaSource&&video.currentSrc&&video.currentSrc!==mediaSource)return true;
    return !!siteMode&&playerVideoKey(siteMode,location.href)!==videoId;
  }
  function checkSubtitleSource(){
    if(video?.isConnected&&!videoSourceChanged())return true;
    stop('视频已切换，请重新开启字幕翻译。');
    return false;
  }
  function paintControls(hint:string){
    if(!card||!menu||!menuToggle||!pager||!liveTools||!translated)return;
    const locked=layout.locked,original=layout.showOriginal,moving=!!drag?.moved,paused=reader.paused,restart=!!restartHint;
    if(controls&&controls.locked===locked&&controls.original===original&&controls.moving===moving&&
        controls.menu===menuOpen&&controls.page===pageIndex&&controls.pages===pageCount&&
        controls.paused===paused&&controls.hint===hint&&controls.restart===restart)return;
    card.classList.toggle('locked',locked);card.classList.toggle('moving',moving);card.tabIndex=locked?-1:0;
    quickOriginalBtn?.setAttribute('aria-pressed',String(original));
    if(quickLockBtn){quickLockBtn.setAttribute('aria-pressed',String(locked));setText(quickLockBtn,locked?'已锁定':'锁定');}
    if(restart)translated.setAttribute('aria-live','polite');
    else translated.removeAttribute('aria-live');
    const chrome=captionChrome(menuOpen,!restart&&!!liveSession,restart?1:pageCount);
    menuOpen=chrome.menu;
    menuToggle.hidden=!chrome.toggle;menuToggle.setAttribute('aria-expanded',String(menuOpen));
    menu.hidden=!menuOpen;pager.hidden=!chrome.pager;liveTools.hidden=!chrome.tools;
    setText(pager.children[1],`${pageIndex+1} / ${pageCount}`);
    if(liveSession){
      setText(holdButton!,paused?'继续字幕':'暂停字幕滚动');
      setText(liveHint!,hint);
    }
    controls={locked,original,moving,menu:menuOpen,page:pageIndex,pages:pageCount,paused,hint,restart};
  }
  function paintSurface(text:CaptionText,rect:DOMRect,full:Element|null,bounds:ReturnType<typeof captionBounds>){
    if(!host||!card||!translated||!previousLine||!olderLine||!content)return 0;
    const {width,areaHeight}=bounds,minHeight=Math.min(bounds.height,areaHeight);
    const restyle=appearanceChanged(surface?.layout);
    if(!surface||restyle||surface.full!==full||surface.width!==width||surface.minHeight!==minHeight||
        surface.areaHeight!==areaHeight||surface.hidden!==text.hidden||surface.paragraph!==text.paragraph||
        surface.source!==text.source||surface.draft!==text.draft||surface.target!==text.target||
        surface.previous!==text.previous||surface.older!==text.older){
      if(surface?.width!==width)host.style.width=`${width}px`;
      if(surface?.minHeight!==minHeight)card.style.minHeight=minHeight?`${minHeight}px`:'';
      if(restyle)applyCaptionPresentation(card,computeCaptionPresentation(layout));
      if(surface?.paragraph!==text.paragraph)card.dataset.paragraph=String(text.paragraph);
      paintOriginalSource(text.source,text.draft);
      setText(translated.firstElementChild!,text.target);
      const lines=[previousLine,olderLine];
      for(const [i,value] of [text.previous,text.older].entries()){
        if(lines[i].hidden!==!value)lines[i].hidden=!value;
        setText(lines[i].firstElementChild!,value??'');
      }
      if(host.hidden!==text.hidden)host.hidden=text.hidden;
      // Batch all geometry reads before hiding any overflowing history rows.
      // The controls are absolute, and the content column has a fixed gap.
      let height=text.hidden?0:host.getBoundingClientRect().height;
      let historyCount=text.older?2:text.previous?1:0;
      if(historyCount&&height>areaHeight+1){
        const gap=parseFloat(getComputedStyle(content).rowGap)||0;
        const heights=lines.map(line=>line.getBoundingClientRect().height+gap);
        while(historyCount&&height>areaHeight+1){
          historyCount--;
          height=Math.max(minHeight,height-heights[historyCount]);
          lines[historyCount].hidden=true;
        }
      }
      surface={...text,layout,width,minHeight,areaHeight,full,height,historyCount};
    }
    if(text.hidden)return 0;
    const {left,top}=captionBounds(rect,innerWidth,innerHeight,layout,surface.height,!!full);
    if(position?.left!==left||position.top!==top){
      host.style.transform=`translate3d(${left}px,${top}px,0)`;
      card.classList.toggle('menu-below',top<120);
      position={left,top};
    }
    return surface.historyCount;
  }
  function armRestartHint(text:string){
    scheduleSwitch();
    restartHint=text.slice(0,200);ending=true;status={...status,state:'stopped',message:restartHint};render();
    if(restartTimer)clearTimeout(restartTimer);
    restartTimer=setTimeout(()=>{restartHint='';stop('实时语音字幕已停止。');},7000);
  }
  function adoptHint(text:string){
    endedSession=liveSession||endedSession;liveSession='';if(timer)clearInterval(timer);timer=undefined;
    for(const dispose of disposers.splice(0))dispose();armRestartHint(text);
  }
  function interrupt(cause:'seek'|'video'){
    if(!liveSession||ending)return;ending=true;endedSession=liveSession;const sessionId=liveSession;
    armRestartHint(liveInterruptHint(cause));void rpc({type:'speech:stop',sessionId,cause}).catch(()=>{});
  }
  function clearPreview(){livePreview='';livePreviewFixed='';livePreviewDraft='';livePreviewItem='';livePreviewAt=0;}
  function resetLiveText(){reader.reset();sourcePacer.reset();stopSmoothLoop();painted.clear();paintScheduled.clear();visibleTraces.clear();planCache=undefined;clearPreview();entries.clear();current=[];pageKey='';render();}
  function setText(node:Element,text:string){
    if(node.textContent!==text)node.textContent=text;
  }
  function paintOriginalSource(text:string,draftChars=0){
    const chip=original?.firstElementChild;
    if(!chip)return;
    if(draftChars<=0||!text){
      if(chip.childElementCount)chip.textContent=text;else setText(chip,text);
      return;
    }
    const chars=Array.from(text),cut=Math.max(0,chars.length-draftChars);
    const stablePart=chars.slice(0,cut).join(''),draftPart=chars.slice(cut).join('');
    if(chip.lastElementChild?.textContent===draftPart&&chip.textContent===text)return;
    chip.replaceChildren();
    if(stablePart)chip.append(document.createTextNode(stablePart));
    if(draftPart){const span=document.createElement('span');span.className='draft';span.textContent=draftPart;chip.append(span);}
  }
  function render(){
    status.bilingual=layout.showOriginal;
    if(!host||(!video&&!liveSession&&!restartHint))return;
    const full=document.fullscreenElement,parent=full&&video?.isConnected&&full.contains(video)&&full.tagName!=='VIDEO'?full:document.documentElement;
    if(drag&&drag.full!==!!full){finishGesture(true);return;}
    if(host.parentElement!==parent)parent.append(host);
    const rect=video?.isConnected?video.getBoundingClientRect():new DOMRect(0,0,innerWidth,innerHeight);
    const bounds=captionBounds(rect,innerWidth,innerHeight,layout,0,!!full);
    if(restartHint){
      paintControls('');
      paintSurface({source:'',draft:0,target:restartHint,paragraph:false,hidden:false},rect,full,bounds);
      return;
    }
    if(!planCache||planCache.layout!==layout||planCache.width!==bounds.width||planCache.height!==bounds.areaHeight){
      planCache={layout,width:bounds.width,height:bounds.areaHeight,plan:captionPlan(layout,bounds.width,bounds.areaHeight)};
    }
    const {plan}=planCache;
    reader.historyCapacity=plan.capacity;
    reader.pageCount=plan.count;
    const readingMode=layout.readingMode??'sentence';
    const sentenceMode=readingMode==='sentence';
    const now=Date.now();
    if(liveSession){
      reader.tick(now,readingMode);
      scheduleSwitch(reader.nextSwitchAt);
    }
    const active=reader.visible(now,!!drag||menuOpen,pageCount);
    // Only live mode intentionally runs the ASR source ahead of the translation.
    // Balanced mode can preview before the first caption, then keeps the pair together.
    const useLiveSource=Boolean(liveSession&&!sentenceMode&&(readingMode==='live'||!active)&&
      !reader.paused&&layout.showOriginal&&livePreview&&now-livePreviewAt<LIVE_IDLE_MS);
    if(liveSession&&host.hidden&&!active&&!useLiveSource&&!reader.dropped.length&&!sourcePacer.hasPending())return;
    const ytDisplay=!liveSession&&youtube?ytTracker.display():undefined;
    const source=liveSession?(useLiveSource?livePreview:active?.source??''):ytDisplay?ytDisplay.source:current.map(c=>c.text).join('\n');
    let texts='';
    let liveSourceText='';
    const nowPerf=performance.now();
    if(liveSession){
      // Translations always appear as complete whole lines; only the ASR source track may stream live.
      texts=active?.text??'';
      if(useLiveSource){
        const srcKey=`src:${livePreviewItem||'live'}`;
        liveSourceText=sourcePacer.setTarget(srcKey,livePreview,nowPerf,{snap:reducedMotion(),urgent:true});
        if(sourcePacer.hasPending())liveSourceText=sourcePacer.step(nowPerf).text;
      }else{sourcePacer.reset();}
      if(sourcePacer.hasPending())ensureSmoothLoop();else stopSmoothLoop();
    }else{
      sourcePacer.reset();stopSmoothLoop();
      texts=ytDisplay?ytDisplay.translation:current.map(c=>entries.get(c.id)?.text??'').filter(Boolean).join('\n');
    }
    const limit=plan.columns*plan.rows;
    const targets=plan.target(texts);
    const sources=useLiveSource?['']:plan.source(layout.showOriginal||(!liveSession&&!texts)?source:'');
    pageCount=useLiveSource?Math.max(1,targets.length):Math.max(targets.length,sources.length);
    const key=(liveSession?active?active.id+'@'+active.version:'preview':source+'\0'+texts)+'\0'+plan.columns+'\0'+plan.rows+'\0'+layout.showOriginal;
    const changed=key!==pageKey;
    if(changed){pageKey=key;pageIndex=0;pageAt=now;}
    if(liveSession&&active&&!active.final&&!reader.paused&&!drag){pageIndex=pageCount-1;pageAt=now;}
    else if(!drag&&(!liveSession||!reader.paused)&&pageCount>1){
      const delay=liveSession&&active?livePageMs(active.text,pageCount,readingMode):Math.max(2500,Math.min(6000,limit*90));
      if(now-pageAt>=delay){pageIndex=liveSession?Math.min(pageIndex+1,pageCount-1):(pageIndex+1)%pageCount;pageAt=sentenceMode&&liveSession?Math.max(pageAt+delay,now-250):now;}
    }
    pageIndex=Math.min(pageIndex,pageCount-1);
    let shownSource=sources[Math.min(sources.length-1,Math.floor(pageIndex*sources.length/pageCount))]??'',draft=0;
    if(useLiveSource){
      shownSource=plan.source(liveSourceText).at(-1)??'';
      const fixedLen=Array.from(livePreviewFixed).length,shownLen=Array.from(liveSourceText).length;
      if(livePreviewDraft&&shownLen>fixedLen)draft=Math.min(Array.from(shownSource).length,shownLen-fixedLen);
    }
    const shownTarget=targets[Math.min(targets.length-1,Math.floor(pageIndex*targets.length/pageCount))];
    const paragraph=captionParagraph(liveSession&&active&&!active.final?'':texts);
    const history=liveSession&&active?reader.history:[];
    const unsupported=full?.tagName==='VIDEO'||document.pictureInPictureElement===video;
    const hidden=(!source&&!texts)||(layout.mode==='video'&&(rect.bottom<0||rect.top>innerHeight||rect.width<40))||unsupported;
    if(unsupported)status.message='原生视频全屏和画中画暂不支持叠加字幕，请使用网页播放器全屏。';
    paintControls(liveSession?[active&&!active.final?'生成中':'',reader.paused?'已暂停':reader.pending?`待显示 ${reader.pending}`:''].filter(Boolean).join(' · '):'');
    history.length=paintSurface({source:shownSource,draft,target:shownTarget,paragraph,hidden,
      previous:history[0]?.text,older:history[1]?.text},rect,full,bounds);
    // Identical text can still be a new trace. Do not skip paint acknowledgements.
    if(liveSession){
      for(const cue of reader.dropped.splice(0))if(cue.traceId&&!painted.has(cue.traceId))
        void rpc({type:'speech:paint',sessionId:liveSession,traceId:cue.traceId,skipped:true}).catch(()=>{});
      visibleTraces.clear();
      if(!active||!shownTarget||host.hidden||document.visibilityState!=='visible')return;
      for(const cue of [active,...history]){
        const {traceId,version,arrivedAt,sourceEndAt}=cue;
        if(!traceId)continue;
        visibleTraces.set(traceId,version);
        if(painted.has(traceId)||paintScheduled.get(traceId)===version)continue;
        const run=generation;
        paintScheduled.set(traceId,version);
        requestAnimationFrame(()=>requestAnimationFrame(()=>{
          if(run!==generation||paintScheduled.get(traceId)!==version)return;
          paintScheduled.delete(traceId);
          if(host?.hidden||document.visibilityState!=='visible'||ending||visibleTraces.get(traceId)!==version)return;
          const row=[reader.current,...reader.history].findIndex(c=>c?.traceId===traceId&&c.version===version);
          if(row<0)return;
          painted.add(traceId);if(painted.size>100)painted.delete(painted.values().next().value!);
          void rpc({type:'speech:paint',sessionId:liveSession,traceId,history:row>0,at:Date.now(),arrivedAt,sourceEndAt}).catch(()=>{});
        }));
      }
    }
  }
  function nativeCue(cue:TextTrackCue,index:number):SubtitleCue|undefined{
    if(!(cue instanceof VTTCue)||!track)return;
    const text=nativeText.read(cue);if(!text)return;
    const previous:string[]=[];for(let i=Math.max(0,index-2);i<index;i++){const c=track.cues?.[i];if(c instanceof VTTCue)previous.push(nativeText.read(c));}
    return {id:`track-${index}-${cue.startTime}-${cue.endTime}-${text}`,start:cue.startTime,end:cue.endTime,text,context:previous.join(' ').slice(-800)};
  }
  function remember(cue:SubtitleCue){
    const entry:Entry=entries.get(cue.id)??{cue,state:'pending'};
    if(entry.state==='pending')entry.cue=cue;
    entries.delete(cue.id);
    entries.set(cue.id,entry);
    // Timeline data stays in the browser track; only a bounded working set retains translations.
    while(entries.size>240){const oldest=entries.keys().next().value!;entries.delete(oldest);}
    return entry;
  }
  function recordVisible(source:string,translation:string,startMs:number,entryId?:string){
    void rpc({type:'transcript:record',sessionId:transcriptSessionId,sourceType:'youtube',title:document.title,startMs,source,translation,entryId:entryId??'repeat-'+randomId()}).catch(()=>{});
  }
  // Capture short-lived lines between the normal 200 ms polls. Scope
  // observation to the player captions, never to the whole document.
  let captionRoot:Element|undefined,releaseCaptions:(()=>void)|undefined;
  function watchCaptions(site:PlayerSite,root:ParentNode){
    if(captionRoot?.isConnected)return;
    releaseCaptions?.();
    const node=root.querySelector(site==='youtube'?'.ytp-caption-window-container':CAPTION_SELECTORS[site]);
    if(!node)return;
    captionRoot=node;
    const observer=new MutationObserver(()=>{
      if(!frame)frame=requestAnimationFrame(()=>{frame=0;tick();});
    });
    let frame=0;
    observer.observe(node,{childList:true,characterData:true,subtree:true});
    releaseCaptions=()=>{
      observer.disconnect();
      if(frame)cancelAnimationFrame(frame);
      captionRoot=undefined;releaseCaptions=undefined;
    };
  }
  function tick(){
    if(liveSession){render();return;}
    if(!video||status.state!=='active')return;
    if(!checkSubtitleSource()||video.seeking)return;
    const time=video.currentTime;
    if(Math.abs(time-lastTime)>3){cancel();current=[];if(youtube)ytTracker.seek();}lastTime=time;
    if(youtube){
      const root=siteMode==='youtube'?video.closest(YOUTUBE_PLAYER):document;
      if(siteMode&&root)watchCaptions(siteMode,root);
      const lines=siteMode&&root?readSiteCaptionLines(siteMode,root):[];
      ytTracker.update(lines,Date.now(),Math.max(0,Math.floor(time*1000)),recordVisible);
      if(!lines.length&&!lastError)status.message=siteMode==='youtube'?'等待播放器字幕。请在 YouTube 中开启字幕。':'等待播放器 CC 字幕；若无字幕，请直接开启「实时语音翻译」。';
    }else if(ytTimelineActive){
      const available=timelineWindow(timelineCues,time,time+Math.min(90,30*Math.max(1,video.playbackRate)));
      nearby=available.map(remember);
      current=activeSubtitle(available,time);
      if(!lastError)status.message='已加载完整字幕轴，提前预译中（播放时双语同步显示）。';
    }else if(track){
      const cues=track.cues;
      if(!cues?.length){if(!lastError)status.message='等待字幕轨道加载；若没有字幕，请先在播放器开启字幕。';current=[];nearby=[];render();return;}
      const available:SubtitleCue[]=[],horizon=time+Math.min(90,30*Math.max(1,video.playbackRate));
      for(const i of nativeCueIndices(cues,track.activeCues,time,horizon)){
        const cue=nativeCue(cues[i],i);
        if(cue)available.push(cue);
      }
      nearby=available.map(remember);
      current=activeSubtitle(available,time);if(!lastError)status.message='按播放进度显示译文，已加载字幕可提前翻译。';
    }
    render();void pump();
  }
  async function pump(){
    if(working||!config||!video||video.seeking||status.state!=='active')return;
    if(youtube){
      while(ytTracker.running<2){
        const requestId=randomId(),pending=ytTracker.dispatch(requestId,Date.now());
        if(!pending.length)break;
        const run=generation;
        const fail=(message:string)=>{
          if(run!==generation||!domRequests.has(requestId))return;
          cancelDOM(requestId);
          ytTracker.finish(requestId,[],Date.now());
          lastError=status.message=message+' 可点击重试，原文仍保留。';
          render();void pump();
        };
        domRequests.set(requestId,setTimeout(()=>fail('字幕翻译超时。'),15000));
        void rpc<TranslationResult>({type:'translate',input:{kind:'subtitle',taskId:'subtitle-'+requestId,requestId,
          profileId:config.profileId,target:config.target,blocks:pending.map((p,i)=>({id:'yt-'+i,context:p.context,
            segments:[{id:'yt-seg-'+i,text:p.text}]}))}}).then(result=>{
          if(run!==generation||!domRequests.has(requestId)||status.state!=='active'||!checkSubtitleSource())return;
          const output=new Map(result.segments.map(s=>[s.id,s.text]));
          const results=ytTracker.finish(requestId,pending.map((_,i)=>output.get('yt-seg-'+i)),Date.now());
          clearTimeout(domRequests.get(requestId));domRequests.delete(requestId);
          for(const row of results){status.completed++;recordVisible(row.source,row.translation,row.startMs,row.id);}
          if(!lastError)status.message='正在翻译播放器显示的字幕。';
          render();void pump();
        }).catch(error=>fail(error instanceof Error?error.message:'字幕翻译失败。'));
      }
      return;
    }
    const now=video.currentTime,horizon=now+Math.min(90,30*Math.max(1,video.playbackRate));
    const selected=nearby.filter(e=>e.state==='pending'&&e.cue.end>now&&e.cue.start<=horizon).slice(0,6);
    if(!selected.length)return;
    working=true;const run=generation,thisTask=task;selected.forEach(e=>e.state='running');
    const requestId=randomId(),timeout=setTimeout(()=>{if(run===generation){cancel();selected.forEach(e=>e.state='failed');lastError=status.message='字幕翻译超时，保留原文。可点击重试。';render();}},15000);
    try{
      const result=await rpc<TranslationResult>({type:'translate',input:{kind:'subtitle',taskId:thisTask,requestId,profileId:config.profileId,target:config.target,
        blocks:selected.map((e,i)=>({id:`cue-${i}`,context:e.cue.context,segments:[{id:`caption-${i}`,text:e.cue.text}]}))}});
      if(run!==generation||status.state!=='active'||!checkSubtitleSource())return;
      const output=new Map(result.segments.map(s=>[s.id,s.text]));
      selected.forEach((e,i)=>{e.text=output.get(`caption-${i}`);e.state=e.text?'done':'failed';if(e.text){status.completed++;void rpc({type:'transcript:record',sessionId:transcriptSessionId,sourceType:'track',title:document.title,entryId:e.cue.id,startMs:Math.max(0,Math.floor(e.cue.start*1000)),endMs:Math.max(0,Math.floor(e.cue.end*1000)),source:e.cue.text,translation:e.text}).catch(()=>{});}});
      lastError='';status.message='已提前翻译附近字幕。';render();
    }catch(error){if(run===generation){selected.forEach(e=>e.state='failed');lastError=status.message=(error instanceof Error?error.message:'字幕翻译失败。')+' 可点击重试，原文仍保留。';render();}}
    finally{clearTimeout(timeout);if(run===generation){working=false;void pump();}}
  }
  async function loadYouTubeTimeline(targetLang:string):Promise<{cues:SubtitleCue[];label:string}|undefined>{
    const request=new AbortController();
    timelineRequest=request;
    const signal=AbortSignal.any([request.signal,AbortSignal.timeout(4500)]);
    try{
      const info=await rpc<{videoId?:string;activeTrack?:YouTubeActiveTrack;tracks?:YouTubeTrackInfo[];observedUrls?:string[]}>({type:'video:youtube-tracks'});
      if(signal.aborted||!video?.isConnected||videoSourceChanged())return;
      const expectedId=videoId.startsWith('/')?info?.videoId:videoId;
      const tracks=enrichYouTubeTracks(info?.tracks??[],info?.observedUrls??[],expectedId);
      const chosen=selectYouTubeTrack(tracks,info?.activeTrack,targetLang,expectedId);
      if(!chosen)return undefined;
      const options={isAuto:chosen.kind==='asr',trackId:chosen.vssId||chosen.languageCode};
      const trackLabel=chosen.name||chosen.languageCode;
      for(const url of new Set([withJson3Format(chosen.baseUrl),chosen.baseUrl,withVttFormat(chosen.baseUrl)])){
        if(signal.aborted||!video.isConnected||videoSourceChanged())break;
        try{
          const res=await fetch(url,{credentials:'include',redirect:'error',signal});
          if(!res.ok||!res.body){void res.body?.cancel().catch(()=>{});continue;}
          const cues=parseYouTubeTimedText(await readTimedText(res.body,signal),options);
          if(cues.length)return {cues,label:options.isAuto?`YouTube 自动字幕（${trackLabel}）`:`YouTube 字幕（${trackLabel}）`};
        }catch{/* A single format can fail independently. All attempts share the same deadline. */}
      }
    }catch{return undefined;}
    finally{if(timelineRequest===request)timelineRequest=undefined;}
  }
  async function start(next:PublicConfig){
    stop();
    const run=generation,detected=detectPlayerSite(location.href);
    siteMode=detected;videoId=playerVideoKey(siteMode,location.href);
    video=findVideo();mediaSource=video?.currentSrc??'';
    await ensureLayout();if(run!==generation)return;
    status={state:'loading',source:'',completed:0,message:'正在寻找视频字幕…',bilingual:layout.showOriginal};config=next;
    if(!video){status.state='error';status.message='没有找到当前页面可访问的视频；嵌入其他网站的播放器暂不支持。';return;}
    if(!checkSubtitleSource())return;
    const domSite=detected==='youtube'?(video.closest(YOUTUBE_PLAYER)?'youtube':undefined):detected;
    const tracks=Array.from(video.textTracks).filter(t=>['subtitles','captions'].includes(t.kind));
    const candidateTrack=tracks.find(t=>t.mode==='showing')??tracks[0];
    // On DOM-caption sites (YouTube/Bilibili/Twitch), ignore empty/unloaded TextTracks so visible captions stay active.
    track=domSite&&(!candidateTrack?.cues||candidateTrack.cues.length===0)?undefined:candidateTrack;
    if(!track&&!domSite){video=undefined;status.state='error';status.message=NO_VIDEO_CAPTION_MESSAGE;return;}
    let loadedYtTimeline:{cues:SubtitleCue[];label:string}|undefined;
    if(!track&&domSite==='youtube'){
      loadedYtTimeline=await loadYouTubeTimeline(next.target);
      if(run!==generation||!checkSubtitleSource())return;
    }
    ytTimelineActive=Boolean(loadedYtTimeline);
    timelineCues=loadedYtTimeline?.cues??[];
    youtube=!track&&Boolean(domSite)&&!ytTimelineActive;
    transcriptSessionId=`video-${randomId()}`;
    originalMode=track?.mode;
    if(track){track.mode='hidden';status.source=track.label||track.language||'视频字幕轨道';}
    else if(loadedYtTimeline){hideNativeYouTubeCaptions(true);status.source=loadedYtTimeline.label;}
    else status.source=siteMode==='bilibili'?'B 站当前字幕':siteMode==='twitch'?'Twitch 当前字幕':'YouTube 当前字幕';
    mediaSource=video.currentSrc;lastTime=video.currentTime;ytTracker.reset();
    if(youtube)disposers.push(()=>releaseCaptions?.());
    overlay();status.state='active';
    status.message=loadedYtTimeline?'已加载完整字幕轴，提前预译中（播放时双语同步显示）。':siteMode==='youtube'?'未发现可用字幕轴；请在 YouTube 中开启字幕，或直接开启「实时语音翻译」。':siteMode?'请在播放器中开启 CC 字幕；如无字幕，请直接开启「实时语音翻译」。':'正在读取字幕…';
    const resync=()=>{cancel();current=[];nearby=[];ytTracker.seek();lastTime=video?.currentTime??0;render();tick();};
    listen(video,'seeking',resync);listen(video,'seeked',tick);listen(video,'ratechange',tick);listen(video,'pause',tick);listen(video,'play',tick);
    listen(video,'emptied',()=>stop('视频已更换，请重新开启字幕翻译。'));listen(document,'fullscreenchange',render);
    if(track){
      listen(track,'cuechange',tick);
      const checkTrack=()=>{
        if(!track||!video)return;
        const tracks=Array.from(video.textTracks);
        if(!tracks.includes(track)||track.mode==='disabled'||tracks.some(t=>t!==track&&t.mode==='showing'&&['subtitles','captions'].includes(t.kind))){
          if(originalMode==='showing')originalMode=undefined;
          stop('字幕轨道已切换，请重新开启字幕翻译。');
        }
      };
      listen(video.textTracks,'change',checkTrack);listen(video.textTracks,'removetrack',checkTrack);
    }
    timer=setInterval(tick,200);tick();
    loadingTimer=setTimeout(()=>{if(status.state==='active'&&!lastError&&!ytTimelineActive&&!entries.size&&!ytTracker.hasContent)status.message='未读到字幕。请开启播放器字幕，或检查轨道是否加载成功。';},6000);
  }
  const onMessage:Parameters<typeof chrome.runtime.onMessage.addListener>[0]=(m,sender,respond)=>{
    if(sender.id!==chrome.runtime.id||!m?.type?.startsWith('video:'))return;
    if(m.type==='video:layout'){layoutEpoch++;if(drag){pendingLayout=m.layout;if(m.layout.locked)finishGesture(true);}else{useLayout(m.layout);render();}respond(true);return;}
    if(m.type==='video:seek'){
      const moved=(!m.expectedUrl||m.expectedUrl===location.href.split('#')[0])&&status.state==='active'&&!videoSourceChanged()&&seekVideo(video,m.timeSec);
      respond(moved);return;
    }
    if(m.type==='video:get-status'){status.bilingual=layout.showOriginal;respond(status);return;}
    if(m.type==='video:player-status'){respond({state:liveSession?'stopped':status.state,message:liveSession?'':status.message});return;}
    if(m.type==='video:live-start'){
      const sessionId=String(m.sessionId??'');stop();liveSession=sessionId;recognitionId=m.recognitionId;video=findVideo();const run=generation;
      void (async()=>{
        await ensureLayout();if(run!==generation||liveSession!==sessionId){respond(true);return;}
        status={state:'active',source:'标签页音频',message:'实时语音字幕已开启。',completed:0,bilingual:layout.showOriginal};overlay();
        siteMode=detectPlayerSite(location.href);
        youtube=siteMode==='youtube'&&!!video&&!!video.closest(YOUTUBE_PLAYER);
        mediaSource=video?.currentSrc??'';videoId=playerVideoKey(siteMode,location.href);
        const seekGuard=new LiveSeekGuard();
        const bindVideo=()=>{if(video){
          seekGuard.note(video.currentTime,video.seeking);
          const remember=()=>{if(video)seekGuard.note(video.currentTime,video.seeking);};
          listen(video,'timeupdate',remember);
          listen(video,'seeking',()=>{
            if(!video||!liveSession||ending)return;
            if(seekTimer)clearTimeout(seekTimer);seekTimer=undefined;
            if(seekPaused||!seekGuard.onSeeking(video.duration,video.currentTime))return;
            seekPaused=true;resyncing=true;resetLiveText();void rpc({type:'speech:resync',sessionId,phase:'begin'}).catch(()=>{});
          });
          listen(video,'seeked',()=>{
            if(!resyncing||!liveSession||ending)return;
            if(seekTimer)clearTimeout(seekTimer);
            seekTimer=setTimeout(()=>{seekTimer=undefined;seekPaused=false;if(liveSession===sessionId)void rpc({type:'speech:resync',sessionId,phase:'end'}).catch(()=>{});},200);
          });
          // A refreshed SPA may attach its first media source after document load.
          listen(video,'loadedmetadata',()=>{if(!mediaSource)mediaSource=video?.currentSrc??'';});
          listen(video,'emptied',()=>{if(mediaSource)interrupt('video');});
        }};bindVideo();
        listen(document,'fullscreenchange',render);
        timer=setInterval(()=>{if(ending){render();return;}if(!video){video=findVideo();if(video){mediaSource=video.currentSrc;bindVideo();}}if(liveSession&&video&&(!video.isConnected||videoSourceChanged()))interrupt('video');else{if(video)seekGuard.note(video.currentTime,video.seeking);render();}},250);render();respond(true);
      })().catch(()=>{try{respond(false);}catch{}});
      return true;
    }
    if(m.type==='video:live-caption'){
      if(m.sessionId!==liveSession&&m.sessionId!==endedSession){respond(false);return;}
      if(m.stop){if(typeof m.hint==='string'&&m.hint)adoptHint(m.hint);else stop();respond(true);return;}
      if(ending){respond(true);return;}
      if(m.reset){recognitionId=m.recognitionId;resyncing=true;resetLiveText();respond(true);return;}
      if(m.recognitionId!==recognitionId){respond(false);return;}
      if(m.resumed){if(!seekPaused)resyncing=false;respond(true);return;}
      if(resyncing){respond(true);return;}
      if(m.resetProvisional){clearPreview();for(const cue of [...reader.items])if(!cue.final)reader.withdraw(cue.id,cue.version,Date.now());render();respond(true);return;}
      if(m.preview){
        const nextPreview=String(m.source??'').slice(0,2000);
        if(nextPreview){
          livePreview=nextPreview;
          livePreviewFixed=typeof m.fixed==='string'?m.fixed.slice(0,2000):livePreview;
          livePreviewDraft=typeof m.draft==='string'?m.draft.slice(0,500):'';
          if(typeof m.itemId==='string'&&m.itemId)livePreviewItem=m.itemId;
          livePreviewAt=Date.now();
        }else clearPreview();
        if((layout.readingMode??'sentence')!=='sentence'&&layout.showOriginal&&!reader.paused)render();
        respond(true);return;
      }
      if(m.failed){reader.withdraw(String(m.pieceId??'live'),String(m.version??''),Date.now());render();respond(true);return;}
      if(m.partial){respond(true);return;}
      const now=Date.now(),mode=layout.readingMode??'sentence';
      reader.receive({late:m.late===true,order:m.order,id:String(m.pieceId??'live'),version:String(m.version??''),source:String(m.source??'').slice(0,2000),text:String(m.translation??'').slice(0,6000),final:true,traceId:m.traceId,sourceEndAt:m.sourceEndAt,arrivedAt:now},now,mode);
      status.completed++;
      render();
      respond(true);return;
    }
    if(m.type==='video:stop'){stop();respond(status);return;}
    if(m.type==='video:display'){layoutEpoch++;const showOriginal=m.bilingual!==false;useLayout({...layout,showOriginal});if(pendingLayout)pendingLayout={...pendingLayout,showOriginal};render();respond(status);return;}
    if(m.type==='video:retry'){lastError='';for(const e of entries.values())if(e.state==='failed')e.state='pending';if(youtube)ytTracker.retry(Date.now());tick();respond(status);return;}
    if(m.type==='video:start'){void start(m.config).then(()=>{notifyPlayer();respond(status);},error=>{stop();status.state='error';status.message=error instanceof Error?error.message:'无法开启字幕翻译。';notifyPlayer();respond(status);});return true;}
  };
  chrome.runtime.onMessage.addListener(onMessage);
  const onPageHide=()=>stop();
  window.addEventListener('pagehide',onPageHide);
  const onTeardown=()=>{
    stop('扩展已更新或重新加载，字幕翻译已停止。');
    window.removeEventListener('pagehide',onPageHide);
    document.removeEventListener('si-translate:teardown',onTeardown);
    document.removeEventListener('si-translate:teardown-video',onTeardown);
    scope.__siVideoTranslate=false;
    chrome.runtime?.onMessage?.removeListener(onMessage);
  };
  document.addEventListener('si-translate:teardown',onTeardown);
  document.addEventListener('si-translate:teardown-video',onTeardown);
}
