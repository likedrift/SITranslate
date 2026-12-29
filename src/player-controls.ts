import {extractPageMetadata} from './core/page-metadata';
import {computeAdaptiveControlLayout,detectPlayerSite,isYouTubeControlBar,PLAYER_CONTROL_BARS,YOUTUBE_DELHI_BAR,type ControlSiblingSample,type PlayerState} from './core/player';
import {CAPTION_FONT_MIN,CAPTION_FONT_MAX,type CaptionStyle} from './core/caption-layout';

// Only supported top-level documents load this entry point. Mounting never starts a task.
const scope=globalThis as typeof globalThis&{__siPlayerControls?:boolean};
if(!scope.__siPlayerControls){scope.__siPlayerControls=true;boot();}
function boot(){
  const site=detectPlayerSite(location.href);
  if(!site)return;
  const barSelector=PLAYER_CONTROL_BARS[site];
  const STYLE_ORDER:CaptionStyle[]=['glass','minimal','solid'];
  const STYLE_LABELS:Record<CaptionStyle,string>={glass:'轻磨砂',minimal:'无框描边',solid:'深色高对比'};
  const host=document.createElement('div');host.id='si-player-controls';host.dataset.siOwned='player';host.className='ytp-button';
  host.style.cssText='position:relative;display:inline-block;width:48px;height:100%;vertical-align:top;overflow:visible;';
  const root=host.attachShadow({mode:'open'});
  root.innerHTML=`<style>
    :host{all:initial;display:block;width:100%;height:100%;font-family:"Segoe UI",-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif;color:#ededef;text-align:left;line-height:1.4;font-size:13px;-webkit-font-smoothing:antialiased}
    *{box-sizing:border-box}
    button{all:unset;box-sizing:border-box;font:inherit;color:inherit;cursor:pointer;transition:background-color .15s ease,border-color .15s ease,color .15s ease,opacity .15s ease}
    button:focus-visible{outline:2px solid #6b94f2;outline-offset:-2px}
    button:disabled{opacity:.42;cursor:default}
    [hidden]{display:none!important}
    #toggle{position:relative;display:grid;place-items:center;width:100%;height:100%;background:transparent;color:rgba(255,255,255,.92)}
    #toggle:hover{color:#fff}
    #toggle svg{display:block;pointer-events:none;filter:drop-shadow(0 1px 2px rgba(0,0,0,.45))}
    #toggle[data-active=true]{color:#6b94f2}
    #toggle[data-active=true]::after{content:"";display:block;position:absolute;bottom:2px;left:50%;transform:translateX(-50%);width:16px;height:2px;background:#34d399;border-radius:999px}
    #toggle[data-active=true][data-compact=true]::after{bottom:-3px;width:14px}
    #panel{position:fixed;inset:auto;margin:0;width:256px;max-width:calc(100vw - 20px);overflow:auto;padding:8px;background:rgba(20,21,24,.94);backdrop-filter:blur(20px) saturate(1.1);-webkit-backdrop-filter:blur(20px) saturate(1.1);color:#ededef;box-shadow:0 14px 36px rgba(0,0,0,.58),0 2px 8px rgba(0,0,0,.32),inset 0 1px 0 rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.09);border-radius:12px;white-space:normal;text-shadow:none;line-height:1.4;font-size:13px}
    .panel-head{display:flex;align-items:center;gap:8px;height:36px;padding:0 4px 8px 8px;margin-bottom:4px;border-bottom:1px solid rgba(255,255,255,.07)}
    .mini-mark{display:grid;place-items:center;width:18px;height:18px;border-radius:5px;background:#3b6ad4;color:#fff;flex-shrink:0}
    .mini-mark svg{display:block}
    h2{font-size:14px;font-weight:600;margin:0;line-height:1.2;letter-spacing:-0.01em;color:#ededef}
    .status-pill{margin-left:auto;display:inline-flex;align-items:center;gap:5px;font-size:12px;color:#9a9fa8;line-height:1;white-space:nowrap}
    .status-pill::before{content:"";width:6px;height:6px;border-radius:50%;background:#686d76;flex-shrink:0;transition:background-color .15s ease,box-shadow .15s ease}
    .status-pill[data-live=true]{color:#6ee7b7}
    .status-pill[data-live=true]::before{background:#34d399;box-shadow:0 0 0 3px rgba(52,211,153,.18)}
    #settings{display:grid;place-items:center;width:26px;height:26px;border-radius:6px;color:#9a9fa8;flex-shrink:0}
    #settings:hover{background:rgba(255,255,255,.08);color:#ededef}
    #settings svg{display:block}
    .group{display:flex;flex-direction:column;gap:2px}
    .divider{height:1px;margin:6px 8px;background:rgba(255,255,255,.07)}
    .menu-row{display:flex;align-items:center;gap:10px;width:100%;height:36px;padding:0 8px;border-radius:8px;font-size:13px;font-weight:400;color:#ededef;line-height:1.2}
    button.menu-row:hover:not(:disabled){background:rgba(255,255,255,.06)}
    button.menu-row:active:not(:disabled){background:rgba(255,255,255,.09)}
    .row-icon{display:grid;place-items:center;width:16px;height:16px;color:#9a9fa8;flex-shrink:0;transition:color .15s ease}
    .row-icon svg{display:block}
    button.menu-row[aria-checked=true] .row-icon{color:#6b94f2}
    .row-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .switch-track{position:relative;width:34px;height:18px;border-radius:999px;background:rgba(255,255,255,.18);flex-shrink:0;transition:background-color .16s ease}
    .switch-track::after{content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.28);transition:transform .16s cubic-bezier(.22,1,.36,1)}
    .menu-row[aria-checked=true] .switch-track{background:#3b6ad4}
    .menu-row[aria-checked=true] .switch-track::after{transform:translateX(16px)}
    .row-value{font-size:12px;color:#9a9fa8;margin-left:auto;white-space:nowrap}
    .chevron{display:block;color:#686d76;flex-shrink:0;margin-left:-4px}
    button.menu-row:hover .row-value{color:#d4d7de}
    .stepper{display:inline-flex;align-items:center;gap:2px;margin-left:auto;background:rgba(255,255,255,.06);border-radius:6px;padding:2px}
    .step-btn{display:grid;place-items:center;width:22px;height:22px;border-radius:5px;font-size:13px;font-weight:500;color:#cbd5e1;line-height:1}
    .step-btn:hover:not(:disabled){background:rgba(255,255,255,.12);color:#fff}
    .step-val{min-width:34px;text-align:center;font-size:12px;font-weight:500;color:#d4d7de;font-variant-numeric:tabular-nums}
    #feedback{margin:6px 4px 2px;padding:7px 10px;border-radius:8px;font-size:12px;line-height:1.45;overflow-wrap:anywhere;background:rgba(255,255,255,.05);color:#cbd5e1}
    #feedback[data-tone=warn]{background:rgba(251,191,36,.12);color:#fde68a}
    #feedback[data-tone=error]{background:rgba(248,113,113,.13);color:#fecaca}
    #feedback:empty{display:none}
    .links{display:flex;align-items:center;gap:12px;margin-top:4px;padding:0 6px}
    .links:not(:has(button:not([hidden]))){display:none}
    #shortcuts,#reload-page{font-size:12px;padding:3px 0;color:#6b94f2;line-height:1.3}
    #shortcuts:hover,#reload-page:hover{color:#93b4f7;text-decoration:underline}
    @media(prefers-reduced-motion:reduce){*{transition:none!important}}
  </style>
  <button id="toggle" type="button" aria-label="思译翻译" title="思译翻译" aria-haspopup="dialog" aria-expanded="false" aria-controls="panel">
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/>
      <path d="m22 22-5-10-5 10"/><path d="M14 18h6"/>
    </svg>
  </button>
  <section id="panel" role="dialog" aria-label="思译翻译" popover="manual" hidden>
    <div class="panel-head">
      <span class="mini-mark" aria-hidden="true"><svg width="11" height="11" viewBox="0 0 32 32" fill="none"><rect x="4" y="4" width="16" height="16" rx="4" fill="white" fill-opacity="0.34"/><rect x="12" y="12" width="16" height="16" rx="4" fill="white"/><path d="M20 14.5V17M16 17H24M22 17.8L16.5 24M19 19L23.5 24" stroke="#2b5ce0" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
      <h2>思译</h2>
      <span id="status-pill" class="status-pill" data-live="false">未开启</span>
      <button id="settings" type="button" title="翻译设置" aria-label="翻译设置">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
      </button>
    </div>
    <div class="group">
      <button id="speech" class="menu-row" type="button" role="switch" aria-checked="false" title="识别视频声音，无需网站字幕">
        <span class="row-icon" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18"/><path d="M8 8v8"/><path d="M16 8v8"/><path d="M4 11v2"/><path d="M20 11v2"/></svg></span>
        <span class="row-label">实时语音翻译</span>
        <span class="switch-track" aria-hidden="true"></span>
      </button>
      <button id="captions" class="menu-row" type="button" role="switch" aria-checked="false" title="需先开启播放器自带字幕">
        <span class="row-icon" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2.5"/><path d="M7 13h4"/><path d="M14 13h3"/><path d="M7 10h2"/><path d="M12 10h5"/></svg></span>
        <span class="row-label">网站字幕翻译</span>
        <span class="switch-track" aria-hidden="true"></span>
      </button>
    </div>
    <div class="divider"></div>
    <div class="group">
      <button id="bilingual" class="menu-row" type="button" role="switch" aria-checked="true">
        <span class="row-icon" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M4 12h12"/><path d="M4 17h9"/></svg></span>
        <span class="row-label">同时显示原文</span>
        <span class="switch-track" aria-hidden="true"></span>
      </button>
      <button id="caption-style" class="menu-row" type="button" title="点击切换字幕背景风格">
        <span class="row-icon" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" stroke="none"/></svg></span>
        <span class="row-label">字幕风格</span>
        <span id="caption-style-val" class="row-value">轻磨砂</span>
        <svg class="chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
      </button>
      <div class="menu-row" role="group" aria-label="字体大小">
        <span class="row-icon" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19 9 6l5 13"/><path d="M5.8 14.5h6.4"/><path d="M16 19v-7"/><path d="M19.5 19v-7"/><path d="M16 15.5h3.5"/></svg></span>
        <span class="row-label">字体大小</span>
        <span class="stepper">
          <button id="font-dec" class="step-btn" type="button" aria-label="减小字号">−</button>
          <span id="font-size-val" class="step-val">22px</span>
          <button id="font-inc" class="step-btn" type="button" aria-label="增大字号">+</button>
        </span>
      </div>
      <button id="caption-customize" class="menu-row" type="button">
        <span class="row-icon" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16M12 5v14M9 19h6"/><circle cx="19" cy="16" r="3"/></svg></span>
        <span class="row-label">自定义字体与颜色</span>
        <span class="row-value">外观</span>
        <svg class="chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
      </button>
      <button id="scene-context" class="menu-row" type="button" title="点击切换或关闭翻译场景背景">
        <span class="row-icon" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/></svg></span>
        <span class="row-label">场景背景</span>
        <span id="scene-context-val" class="row-value">未配置</span>
        <svg class="chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
      </button>
      <button id="context-ai" class="menu-row" type="button" title="读取当前视频标题与简介，用你的模型自动生成背景与专词表">
        <span class="row-icon" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/></svg></span>
        <span class="row-label">AI 识别本片背景</span>
        <span id="context-ai-val" class="row-value">一键提炼</span>
        <svg class="chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
      </button>
      <button id="open-sidepanel" class="menu-row" type="button" title="打开双语字幕时间轴与导出侧边栏">
        <span class="row-icon" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></svg></span>
        <span class="row-label">双语时间轴</span>
        <span class="row-value">侧边栏</span>
        <svg class="chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
      </button>
    </div>
    <p id="feedback" role="status" aria-live="polite"></p>
    <div class="links"><button id="shortcuts" type="button" hidden>设置快捷键</button><button id="reload-page" type="button" hidden>刷新当前页面</button></div>
  </section>`;
  const get=<T extends HTMLElement>(id:string)=>root.getElementById(id) as T;
  const toggle=get<HTMLButtonElement>('toggle'),toggleSvg=toggle.querySelector('svg') as SVGSVGElement,panel=get<HTMLElement>('panel'),statusPill=get<HTMLElement>('status-pill');
  const speech=get<HTMLButtonElement>('speech'),captions=get<HTMLButtonElement>('captions'),bilingual=get<HTMLButtonElement>('bilingual');
  const styleBtn=get<HTMLButtonElement>('caption-style'),styleVal=get<HTMLElement>('caption-style-val');
  const fontDec=get<HTMLButtonElement>('font-dec'),fontInc=get<HTMLButtonElement>('font-inc'),fontVal=get<HTMLElement>('font-size-val');
  const ctxBtn=get<HTMLButtonElement>('scene-context'),ctxVal=get<HTMLElement>('scene-context-val');
  const ctxAiBtn=get<HTMLButtonElement>('context-ai'),ctxAiVal=get<HTMLElement>('context-ai-val');
  const feedback=get<HTMLElement>('feedback');
  const reloadBtn=get<HTMLButtonElement>('reload-page');
  // A failed capture can outlive the menu that requested it, even across reloads.
  let speechStartRequested=false;
  let captionPatchEpoch=0,captionPatchPending=0;
  let state:PlayerState|undefined,busy=false,aiBusy=false,invalidated=false,opened=false,refreshing=false,again=false,frame=0,notice='',noticeTone:'info'|'warn'|'error'='error',poll:ReturnType<typeof setInterval>|undefined;
  const INVALIDATED_NOTICE='扩展已更新或重新加载，原实时翻译已自动停止。请刷新当前页面以恢复控制。';
  const active=(value:string|undefined)=>value==='active'||value==='connecting'||value==='loading';
  function isContextInvalidated(error:unknown){
    const msg=error instanceof Error?error.message:String(error??'');
    return !chrome.runtime?.id||/Extension context invalidated/i.test(msg);
  }
  function handleInvalidated(){
    invalidated=true;state=undefined;busy=false;aiBusy=false;
    if(poll){clearInterval(poll);poll=undefined;}
    // Immediately retire any orphaned caption overlay left behind by the previous extension context.
    document.dispatchEvent(new CustomEvent('si-translate:teardown-video'));
    document.querySelectorAll('[data-si-owned="video"]').forEach(node=>node.remove());
    noticeTone='warn';notice=INVALIDATED_NOTICE;
    render();
  }
  async function rpc<T=unknown>(message:{type:string;[key:string]:unknown}):Promise<T>{
    if(invalidated||!chrome.runtime?.id){handleInvalidated();throw new Error(INVALIDATED_NOTICE);}
    let r:any;
    try{r=await chrome.runtime.sendMessage(message);}
    catch(error){
      if(isContextInvalidated(error)){handleInvalidated();throw new Error(INVALIDATED_NOTICE);}
      throw new Error('扩展连接中断，请刷新网页后重试。');
    }
    if(!r?.ok)throw new Error(r?.error??'扩展已更新，请刷新网页。');
    return r.data;
  }
  function positionPanel(){
    if(!opened)return;const anchor=toggle.getBoundingClientRect();
    const spaceAbove=anchor.top-20,spaceBelow=innerHeight-anchor.bottom-20;
    const openBelow=spaceAbove<240&&spaceBelow>spaceAbove;
    panel.style.maxHeight=`${Math.max(120,openBelow?spaceBelow:spaceAbove)}px`;
    panel.style.left=`${Math.max(8,Math.min(anchor.right-panel.offsetWidth,innerWidth-panel.offsetWidth-8))}px`;
    panel.style.top=openBelow?`${Math.min(innerHeight-panel.offsetHeight-8,anchor.bottom+10)}px`:`${Math.max(8,anchor.top-panel.offsetHeight-12)}px`;
  }
  function render(){
    const voiceOn=!invalidated&&active(state?.speech.state),captionsOn=!invalidated&&active(state?.captions.state),isLive=voiceOn||captionsOn;
    toggle.dataset.active=String(isLive);
    toggle.title=invalidated?'思译：扩展已重载，请刷新页面恢复':voiceOn?'思译：实时语音翻译中':captionsOn?'思译：网站字幕翻译中':'思译翻译';
    statusPill.dataset.live=String(isLive);
    statusPill.textContent=invalidated?'需刷新恢复':voiceOn?(state?.speech.state==='connecting'?'语音连接中':'语音运行中'):captionsOn?(state?.captions.state==='loading'?'字幕读取中':'字幕运行中'):'未开启';
    speech.setAttribute('aria-checked',String(voiceOn));
    captions.setAttribute('aria-checked',String(captionsOn));
    bilingual.setAttribute('aria-checked',String(state?.showOriginal!==false));
    const currentStyle:CaptionStyle=state?.captionStyle??'glass';
    styleVal.textContent=STYLE_LABELS[currentStyle]??'轻磨砂';
    const currentFont=state?.fontSize??22;
    fontVal.textContent=`${currentFont}px`;
    const sc=state?.sceneContext;
    ctxVal.textContent=!sc?'未配置':!sc.enabled?(sc.hasContent?'已关闭':'未配置'):sc.scope==='page'?`本片·${sc.activeName.slice(0,6)}`:sc.activeName.slice(0,8);
    ctxBtn.title=sc?.scope==='page'?'当前为本片临时背景（仅此视频有效），点击开关':'点击切换或关闭翻译场景背景';
    ctxBtn.setAttribute('aria-checked',String(!!(sc?.enabled&&sc.hasContent)));
    ctxAiVal.textContent=aiBusy?'提炼中…':'一键提炼';
    const disabled=invalidated||busy||!state;
    speech.disabled=captions.disabled=bilingual.disabled=styleBtn.disabled=ctxBtn.disabled=disabled;
    ctxAiBtn.disabled=disabled||aiBusy;
    get<HTMLButtonElement>('open-sidepanel').disabled=invalidated;
    get<HTMLButtonElement>('settings').disabled=get<HTMLButtonElement>('caption-customize').disabled=invalidated;
    fontDec.disabled=disabled||currentFont<=CAPTION_FONT_MIN;
    fontInc.disabled=disabled||currentFont>=CAPTION_FONT_MAX;
    const activation=speechStartRequested&&!busy&&!notice&&state?.speech.needsActivation
      ?(state.shortcut?`按 ${state.shortcut} 授权并开始实时翻译。`:'请从工具栏的「思译」授权并启动，或先设置快捷键。'):'';
    const errMsg=[state?.speech.needsActivation?undefined:state?.speech,state?.captions].find(s=>s?.state==='error')?.message||'';
    const infoMsg=captionsOn&&state?.captions.message&&/开启字幕|等待播放器/.test(state.captions.message)?state.captions.message:'';
    feedback.textContent=invalidated?INVALIDATED_NOTICE:(notice||activation||errMsg||infoMsg||'');
    feedback.dataset.tone=invalidated?'warn':notice?noticeTone:activation?'warn':errMsg?'error':'info';
    get('shortcuts').hidden=!activation;
    reloadBtn.hidden=!invalidated;
    positionPanel();
  }
  async function refresh(){
    if(invalidated){render();return;}
    if(refreshing){again=true;return;}refreshing=true;
    try{do{again=false;const beforeEpoch=captionPatchEpoch;const next=await rpc<PlayerState>({type:'player:status'});if((!active(state?.speech.state)&&active(next.speech.state))||(!active(state?.captions.state)&&active(next.captions.state)))notice='';if(state&&(captionPatchPending>0||beforeEpoch!==captionPatchEpoch)){state={...next,showOriginal:state.showOriginal,captionStyle:state.captionStyle,fontSize:state.fontSize};}else state=next;render();}while(again&&!invalidated);}catch(error){if(!invalidated){noticeTone='error';notice=error instanceof Error?error.message:'无法读取翻译状态。';render();}}finally{refreshing=false;}
  }
  function open(value:boolean){
    opened=value;panel.hidden=!value;toggle.setAttribute('aria-expanded',String(value));
    if(!value&&speechStartRequested){speechStartRequested=false;render();}
    // The browser top layer keeps this menu above draggable captions and outside player clipping.
    if(value){
      if(panel.isConnected&&!panel.matches(':popover-open')){try{panel.showPopover();}catch{}}
      positionPanel();
    }else if(panel.isConnected&&panel.matches(':popover-open')){
      try{panel.hidePopover();}catch{}
    }
    if(poll)clearInterval(poll);poll=undefined;
    if(value){
      if(invalidated||!chrome.runtime?.id){handleInvalidated();return;}
      void refresh();
      poll=setInterval(()=>{if(document.visibilityState==='visible'&&!invalidated)void refresh();},1000);
    }
  }
  toggle.addEventListener('click',event=>{if(event.isTrusted)open(!opened);});
  async function action(mode:'speech'|'captions'){
    if(busy||!state)return;
    const operation=active(state[mode].state)?'stop':'start';
    speechStartRequested=mode==='speech'&&operation==='start';
    busy=true;notice='';noticeTone='error';render();
    try{
      state=await rpc<PlayerState>({type:'player:action',mode,action:operation});
      speechStartRequested&&=!!state.speech.needsActivation;
      if(state[mode].state==='error'&&!(mode==='speech'&&state.speech.needsActivation))notice=state[mode].message;
    }
    catch(error){speechStartRequested=false;noticeTone='error';notice=error instanceof Error?error.message:'无法切换翻译。';}
    finally{busy=false;render();void refresh();}
  }
  function patchCaption(patch:Record<string,unknown>,errText:string){
    if(!state)return;
    notice='';noticeTone='error';
    const epoch=++captionPatchEpoch;
    captionPatchPending++;
    state={...state,...('showOriginal' in patch?{showOriginal:Boolean(patch.showOriginal)}:{}),...('style' in patch?{captionStyle:patch.style as CaptionStyle}:{}),...('fontSize' in patch?{fontSize:Number(patch.fontSize)}:{})};
    render();
    void rpc<PlayerState>({type:'player:caption',patch})
      .then(updated=>{if(epoch===captionPatchEpoch){state=updated;render();}})
      .catch(error=>{if(epoch===captionPatchEpoch){noticeTone='error';notice=error instanceof Error?error.message:errText;render();void refresh();}})
      .finally(()=>{captionPatchPending=Math.max(0,captionPatchPending-1);});
  }
  speech.addEventListener('click',event=>{if(event.isTrusted)void action('speech');});
  captions.addEventListener('click',event=>{if(event.isTrusted)void action('captions');});
  bilingual.addEventListener('click',event=>{
    if(!event.isTrusted||!state)return;
    patchCaption({showOriginal:state.showOriginal===false},'无法切换双语显示。');
  });
  styleBtn.addEventListener('click',event=>{
    if(!event.isTrusted||!state)return;
    const idx=STYLE_ORDER.indexOf(state.captionStyle??'glass');
    const next=STYLE_ORDER[(idx+1)%STYLE_ORDER.length];
    patchCaption({style:next},'无法切换字幕风格。');
  });
  fontDec.addEventListener('click',event=>{
    if(!event.isTrusted||!state)return;
    patchCaption({fontSize:Math.max(CAPTION_FONT_MIN,(state.fontSize??22)-2)},'无法调整字号。');
  });
  fontInc.addEventListener('click',event=>{
    if(!event.isTrusted||!state)return;
    patchCaption({fontSize:Math.min(CAPTION_FONT_MAX,(state.fontSize??22)+2)},'无法调整字号。');
  });
  get('caption-customize').addEventListener('click',event=>{
    if(event.isTrusted)void rpc({type:'player:settings',hash:'captions'}).catch(error=>{noticeTone='error';notice=String(error.message);render();});
  });
  for(const id of ['settings','shortcuts'])get(id).addEventListener('click',event=>{if(event.isTrusted)void rpc({type:`player:${id}`}).catch(error=>{noticeTone='error';notice=String(error.message);render();});});
  ctxBtn.addEventListener('click',event=>{
    if(!event.isTrusted||!state)return;
    notice='';
    void rpc<PlayerState>({type:'player:context-cycle'})
      .then(updated=>{state=updated;render();})
      .catch(error=>{noticeTone='error';notice=error instanceof Error?error.message:'无法切换场景背景。';render();});
  });
  ctxAiBtn.addEventListener('click',async event=>{
    if(!event.isTrusted||!state||aiBusy)return;
    aiBusy=true;noticeTone='info';notice='正在提炼本片背景（仅基于真实线索/维基百科）…';render();
    try{
      const res=await rpc<{state:PlayerState;draft:{name:string};wiki?:{title:string;lang:string};wikiStatus?:string}>({
        type:'player:context-generate',
        ...extractPageMetadata()
      });
      state=res.state;noticeTone='info';
      notice=res.wiki?.title
        ?`已参考维基百科《${res.wiki.title}》，仅对本视频生效。`
        :res.wikiStatus==='unreachable'
          ?`维基百科暂不可达，已仅对本视频启用「${res.draft.name}」。`
          :`已仅对本视频启用「${res.draft.name}」（不影响其他页面）。`;
    }catch(error){
      noticeTone='error';notice=error instanceof Error?error.message:'提炼本片背景失败。';
    }finally{
      aiBusy=false;render();
    }
  });
  reloadBtn.addEventListener('click',event=>{if(event.isTrusted)location.reload();});
  get('open-sidepanel').addEventListener('click',event=>{if(event.isTrusted)void rpc({type:'player:sidepanel'}).then(()=>open(false)).catch(error=>{if(!invalidated){noticeTone='error';notice=String(error.message);render();}});});
  for(const name of ['click','mousedown','mouseup','pointerdown','pointerup','keyup'])root.addEventListener(name,event=>event.stopPropagation());
  root.addEventListener('keydown',event=>{event.stopPropagation();if((event as KeyboardEvent).key==='Escape'){event.preventDefault();open(false);toggle.focus();}});
  const onDocPointerDown=(event:Event)=>{if(opened&&!event.composedPath().includes(host))open(false);};
  const onDocKeyDown=(event:KeyboardEvent)=>{if(opened&&event.key==='Escape'){event.preventDefault();event.stopPropagation();open(false);toggle.focus();}};
  document.addEventListener('pointerdown',onDocPointerDown,{capture:true});
  document.addEventListener('keydown',onDocKeyDown,{capture:true});
  panel.addEventListener('toggle',()=>{if(opened&&!panel.matches(':popover-open'))open(false);});
  window.addEventListener('resize',positionPanel);document.addEventListener('scroll',positionPanel,{capture:true,passive:true});
  let lastUrl=location.href,tornDown=false,syncing=false,observedBar:Element|undefined,syncFrame=0;
  function findVisibleBar(){
    const list=[...document.querySelectorAll(barSelector)];
    const visible=list.filter(el=>{const r=el.getBoundingClientRect();return r.width>0&&r.height>0;});
    const candidates=visible.length?visible:list;
    // Delhi nests the preferred group inside the classic bar, which appears first in DOM order.
    return candidates.find(el=>el.matches(YOUTUBE_DELHI_BAR))??candidates[0];
  }
  function findPrimaryIconRect(el:Element):DOMRect|undefined{
    const hostRect=el.getBoundingClientRect();
    if(hostRect.width<=0||hostRect.height<=0)return undefined;
    for(const svg of el.querySelectorAll('svg')){
      const st=getComputedStyle(svg);
      if(st.display==='none'||st.visibility==='hidden'||parseFloat(st.opacity)<=0.05)continue;
      const r=svg.getBoundingClientRect();
      if(r.width<12||r.height<12||r.width>36||r.height>36)continue;
      const cx=r.left+r.width/2,cy=r.top+r.height/2;
      if(cx>=hostRect.left-4&&cx<=hostRect.right+4&&cy>=hostRect.top-4&&cy<=hostRect.bottom+4)return r;
    }
    return undefined;
  }
  function applyAdaptiveLayout(bar:Element,forceMove=false){
    if(tornDown)return;
    const isYT=isYouTubeControlBar(bar);
    syncing=true;
    try{
      if(isYT){
        host.className='ytp-button';
        host.style.cssText='position:relative;display:inline-block;width:48px;height:100%;vertical-align:top;overflow:visible;';
        toggleSvg.setAttribute('width','22');toggleSvg.setAttribute('height','22');
        toggle.dataset.compact='false';toggle.style.transform='';
        if(host.parentElement!==bar)bar.prepend(host);
        return;
      }
      const siblings=[...bar.children].filter(el=>el!==host&&!el.hasAttribute('data-si-owned'));
      const samples:ControlSiblingSample[]=siblings.map((el,index)=>{
        const r=el.getBoundingClientRect(),st=getComputedStyle(el),icon=findPrimaryIconRect(el);
        return {
          index,
          width:st.display==='none'||st.visibility==='hidden'?0:r.width,
          height:st.display==='none'||st.visibility==='hidden'?0:r.height,
          top:r.top,
          left:r.left,
          marginLeft:parseFloat(st.marginLeft)||0,
          marginRight:parseFloat(st.marginRight)||0,
          marginTop:parseFloat(st.marginTop)||0,
          marginBottom:parseFloat(st.marginBottom)||0,
          hasIcon:Boolean(icon),
          ...(icon?{iconWidth:icon.width,iconHeight:icon.height,iconCenterY:icon.top+icon.height/2}:{})
        };
      });
      const layout=computeAdaptiveControlLayout(samples);
      const refEl=layout.refIndex>=0?siblings[layout.refIndex]:undefined;
      const refAlign=refEl?getComputedStyle(refEl).alignSelf:'';
      const alignSelf=refAlign&&refAlign!=='auto'?refAlign:'center';
      host.className='si-player-btn';
      host.style.cssText=`position:relative;display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;box-sizing:border-box;width:${layout.width}px;height:${layout.height}px;margin:${layout.marginTop}px ${layout.marginRight}px ${layout.marginBottom}px ${layout.marginLeft}px;padding:0;vertical-align:middle;align-self:${alignSelf};overflow:visible;`;
      toggleSvg.setAttribute('width',String(layout.iconSize));
      toggleSvg.setAttribute('height',String(layout.iconSize));
      toggle.dataset.compact=String(layout.compact);
      if(host.parentElement!==bar||(forceMove&&!opened&&refEl&&host.nextElementSibling!==refEl)){
        if(refEl)bar.insertBefore(host,refEl);
        else bar.prepend(host);
      }
      const hostRect=host.getBoundingClientRect();
      if(hostRect.width>0&&hostRect.height>0){
        if(refEl){
          const refRect=refEl.getBoundingClientRect();
          const refIcon=findPrimaryIconRect(refEl);
          const refCenterY=refIcon?(refIcon.top+refIcon.height/2):(refRect.top+refRect.height/2);
          const hostCenterY=hostRect.top+hostRect.height/2;
          const dy=Math.max(-12,Math.min(12,Math.round(refCenterY-hostCenterY)));
          toggle.style.transform=dy?`translateY(${dy}px)`:'';
        }else toggle.style.transform='';
        const prev=host.previousElementSibling;
        if(prev&&prev!==host){
          const prevRect=prev.getBoundingClientRect();
          if(prevRect.width>0&&prevRect.height>0&&prevRect.right>hostRect.left+1){
            const extra=Math.min(24,Math.ceil(prevRect.right-hostRect.left+6));
            host.style.marginLeft=`${layout.marginLeft+extra}px`;
          }
        }
      }
    }finally{syncing=false;}
  }
  const ro=typeof ResizeObserver==='function'?new ResizeObserver(()=>{if(!tornDown&&!syncing&&host.parentElement)scheduleSync();}):undefined;
  function scheduleSync(){
    if(tornDown||syncFrame)return;
    syncFrame=requestAnimationFrame(()=>{
      syncFrame=0;
      if(tornDown)return;
      if(!observedBar||!host.isConnected||host.parentElement!==observedBar){schedule();return;}
      applyAdaptiveLayout(observedBar,true);
      positionPanel();
    });
  }
  function checkNav(){
    if(tornDown||location.href===lastUrl)return;
    lastUrl=location.href;open(false);notice='';schedule();void refresh();
  }
  function mount(){
    frame=0;if(tornDown)return;const bar=findVisibleBar();
    if(bar&&observedBar===bar&&host.parentElement===bar)return;
    mo.disconnect();ro?.disconnect();observedBar=bar;
    if(opened)open(false);
    if(!bar){
      host.remove();
      // Discovery is the only phase that needs document-wide observation.
      mo.observe(document.documentElement,{childList:true,subtree:true});
      return;
    }
    applyAdaptiveLayout(bar,true);
    // Delhi can arrive inside an existing classic bar. Never subscribe to
    // unrelated descendants of the player, live chat or the rest of the page.
    mo.observe(bar,{childList:true,subtree:site==='youtube'&&!bar.matches(YOUTUBE_DELHI_BAR)});
    const parent=bar.parentElement;
    if(parent&&parent!==document.body&&parent!==document.documentElement)mo.observe(parent,{childList:true});
    ro?.observe(bar);
    void refresh();
  }
  const schedule=()=>{if(!tornDown&&!frame)frame=requestAnimationFrame(mount);};
  const mo=new MutationObserver(mutations=>{
    if(tornDown||syncing)return;
    const bar=observedBar;
    if(!bar){
      if(!frame&&mutations.some(m=>[...m.addedNodes].some(n=>n instanceof Element&&(n.matches(barSelector)||n.querySelector(barSelector)))))schedule();
      return;
    }
    if(!host.isConnected||host.parentElement!==bar||!bar.matches(barSelector)){schedule();return;}
    if(site==='youtube'){
      if(!bar.matches(YOUTUBE_DELHI_BAR)&&bar.querySelector(YOUTUBE_DELHI_BAR))schedule();
    }else if(mutations.some(m=>m.target===bar))scheduleSync();
  });
  const navigation=(window as Window&{navigation?:EventTarget}).navigation;
  // A zero-size player can detach without a resize, and a replacement can
  // acquire its class after insertion. Only rediscover if missing or detached.
  const health=setInterval(()=>{
    if(tornDown||document.visibilityState!=='visible')return;
    if(!navigation)checkNav();
    if(!observedBar||!host.isConnected||host.parentElement!==observedBar||!observedBar.matches(barSelector))schedule();
  },2000);
  const onYtNav=()=>{if(tornDown)return;lastUrl=location.href;open(false);notice='';schedule();void refresh();};
  const onVis=()=>{if(!tornDown&&document.visibilityState==='visible'){schedule();void refresh();}};
  const onMsg=(message:any,sender:chrome.runtime.MessageSender)=>{if(!tornDown&&sender.id===chrome.runtime.id&&message?.type==='player:refresh')void refresh();};
  window.addEventListener('popstate',checkNav);
  navigation?.addEventListener('currententrychange',checkNav);
  window.addEventListener('resize',scheduleSync,{passive:true});
  document.addEventListener('fullscreenchange',scheduleSync);
  document.addEventListener('yt-navigate-finish',onYtNav);
  document.addEventListener('visibilitychange',onVis);
  chrome.runtime.onMessage.addListener(onMsg);
  function teardown(){
    if(tornDown)return;tornDown=true;
    if(poll){clearInterval(poll);poll=undefined;}
    if(frame){cancelAnimationFrame(frame);frame=0;}
    if(syncFrame){cancelAnimationFrame(syncFrame);syncFrame=0;}
    clearInterval(health);
    mo.disconnect();ro?.disconnect();observedBar=undefined;
    document.removeEventListener('pointerdown',onDocPointerDown,{capture:true});
    document.removeEventListener('keydown',onDocKeyDown,{capture:true});
    window.removeEventListener('resize',positionPanel);
    window.removeEventListener('resize',scheduleSync);
    document.removeEventListener('fullscreenchange',scheduleSync);
    document.removeEventListener('scroll',positionPanel,{capture:true});
    window.removeEventListener('popstate',checkNav);
    navigation?.removeEventListener('currententrychange',checkNav);
    document.removeEventListener('yt-navigate-finish',onYtNav);
    document.removeEventListener('visibilitychange',onVis);
    try{chrome.runtime.onMessage.removeListener(onMsg);}catch{}
    try{if(opened)panel.hidePopover();}catch{}
    host.remove();
    scope.__siPlayerControls=false;
  }
  document.addEventListener('si-translate:teardown',teardown,{once:true});
  render();mount();
}
