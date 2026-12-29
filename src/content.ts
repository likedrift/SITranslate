import {EMPTY_STATUS, LANGUAGES, type PublicConfig, type PageStatus, type TextBlock, type TranslationResult, type DisplayMode} from './core/types';
import {estimateOutputTokens, randomId} from './core/text';
import {SmoothTextPacer} from './core/live-pacer';

// Isolated-world singleton: repeated injection must not add listeners or lose restore records.
const scope=globalThis as typeof globalThis & {__siTranslate?:boolean};
if(!scope.__siTranslate){scope.__siTranslate=true;boot();}

function boot(){
  const blocked='script,style,noscript,code,pre,kbd,samp,textarea,input,select,option,svg,math,canvas,video,audio,track,.ytp-caption-window-container,.bpx-player-subtitle-panel-wrap,.bili-subtitle-x-subtitle-panel,[data-a-target="player-captions-container"],.player-captions-container,[contenteditable]:not([contenteditable="false"]),[translate="no"],[hidden],[aria-hidden="true"],[data-si-owned]';
  const selectionBlocked='input,textarea,select,[contenteditable]:not([contenteditable="false"]),[data-si-owned]';
  const blockSelector='p,h1,h2,h3,h4,h5,h6,li,td,th,dt,dd,button,label,figcaption,blockquote,summary,caption';
  interface Record {node:Text;source:string;applied:string;parts:TextBlock['segments'];texts:Map<string,string>;annotation?:HTMLElement;display?:DisplayMode}
  interface Work {block:TextBlock;records:Record[];order:number;priority:number;failures:number;tokens:number}
  let config:PublicConfig|undefined,taskId='',generation=0,startToken=0,sequence=0,active=false,processing=false;
  let status:PageStatus={...EMPTY_STATUS},observer:MutationObserver|undefined;
  const records=new Map<Text,Record>();let pending:Work[]=[];const failed:Work[]=[];
  let mutationTimer:ReturnType<typeof setTimeout>|undefined,statusTimer:ReturnType<typeof setTimeout>|undefined;
  let observedShadows=new WeakSet<ShadowRoot>();
  const observeOptions:MutationObserverInit={childList:true,characterData:true,subtree:true,attributes:true,attributeFilter:['hidden','open','aria-hidden','class','style','translate','contenteditable']};
  let panelHost:HTMLElement|undefined,panelRoot:ShadowRoot|undefined,selectionText='',selectionContext:string|undefined,selectionTask='',selectionRequest='',selectionAnchor:DOMRect|undefined;
  let selectionRange:Range|undefined,selectionRoots:ShadowRoot[]=[],selectionPoint:{x:number;y:number}|undefined,selectionBackward=false;
  let selectionTimer:ReturnType<typeof setTimeout>|undefined,selectionPhase:'button'|'loading'|'result'='button';
  let selectionEnabled=false,panelDragged=false,panelPinned=false,selectionTarget='',copyResetTimer:ReturnType<typeof setTimeout>|undefined;
  const selectionPacer=new SmoothTextPacer();let selectionSmoothFrame=0;
  const reducedMotion=()=>typeof matchMedia==='function'&&matchMedia('(prefers-reduced-motion: reduce)').matches;
  function stopSelectionSmooth(){if(selectionSmoothFrame){cancelAnimationFrame(selectionSmoothFrame);selectionSmoothFrame=0;}}
  function ensureSelectionSmooth(){
    if(selectionSmoothFrame||!selectionPacer.hasPending())return;
    selectionSmoothFrame=requestAnimationFrame(()=>{
      selectionSmoothFrame=0;
      if(!panelRoot||selectionPhase!=='loading')return;
      const step=selectionPacer.step(performance.now());
      showResult(step.text,false,true);
      if(!step.done)ensureSelectionSmooth();
    });
  }
  let selectionRevision=0;
  async function refreshSelection(){
    const revision=++selectionRevision;
    const state=await message<{enabled:boolean}>({type:'selection:state'}).catch(()=>({enabled:false}));
    if(revision!==selectionRevision||signal.aborted)return;
    selectionEnabled=state.enabled;if(!selectionEnabled)closePanel();
  }

  async function message<T=unknown>(value:{type:string;[key:string]:unknown}):Promise<T>{
    if(!chrome.runtime?.id)throw new Error('扩展已更新或重新加载，请刷新网页后重试。');
    let response;
    try{response=await chrome.runtime.sendMessage(value);}
    catch(error){
      const msg=error instanceof Error?error.message:String(error??'');
      if(!chrome.runtime?.id||/Extension context invalidated/i.test(msg))throw new Error('扩展已更新或重新加载，请刷新网页后重试。');
      throw new Error('扩展连接中断，请重新打开页面或点击重试。');
    }
    if(!response?.ok)throw new Error(response?.error??'翻译连接中断，请重试。');return response.data as T;
  }
  const listeners=new AbortController(),signal=listeners.signal;
  function publish(immediate=false){
    if(statusTimer)clearTimeout(statusTimer);
    const send=()=>{statusTimer=undefined;message({type:'page:status',status}).catch(()=>{});};
    if(immediate)send();else statusTimer=setTimeout(send,180);
  }
  const yieldThread=()=>new Promise<void>(resolve=>setTimeout(resolve,0));
  function isBlocked(element:Element,selector:string){let current:Element|undefined=element;while(current){if(current.closest(selector))return true;const root=current.getRootNode();current=root instanceof ShadowRoot?root.host:undefined;}return false;}
  function visibleText(parent:Element,node:Text){
    const style=getComputedStyle(parent);
    if(style.visibility!=='visible'||style.display==='none')return false;
    if(parent.getClientRects().length)return true;
    if(style.display!=='contents')return false;
    const range=document.createRange();range.selectNode(node);return range.getClientRects().length>0;
  }
  // Identity also distinguishes a node that was reused by the site between two requests.
  function current(record:Record){
    const node=record.node;
    if(records.get(node)!==record)return false;
    if(node.isConnected&&node.ownerDocument===document&&node.data===record.applied&&node.parentElement&&!isBlocked(node.parentElement,blocked))return true;
    // Completed results can be rendered locally if the site later reveals this node.
    if(record.texts.size!==record.parts.length)records.delete(node);
    return false;
  }
  function split(text:string,max=1000){const pieces:string[]=[];let remaining=text;while(remaining.length>max){let cut=Math.max(remaining.lastIndexOf(' ',max),remaining.lastIndexOf('\n',max));if(cut<max*.6)cut=max;if(/[\uD800-\uDBFF]/.test(remaining.charAt(cut-1)))cut--;pieces.push(remaining.slice(0,cut));remaining=remaining.slice(cut);}if(remaining)pieces.push(remaining);return pieces;}
  function translatedValue(record:Record){
    return record.parts.map(({id,text:source})=>{
      const text=(record.texts.get(id)??'').trim();
      if(!text)return source.trim()?'':source;
      return (source.match(/^\s*/)?.[0]??'')+text+(source.match(/\s*$/)?.[0]??'');
    }).join('');
  }
  const bilingualBlockTags=new Set(['P','H1','H2','H3','H4','H5','H6','LI','BLOCKQUOTE','FIGCAPTION','DT','DD','TD','TH']);
  function isStandaloneBlockText(node:Text){
    const parent=node.parentElement;
    if(!parent||!bilingualBlockTags.has(parent.tagName))return false;
    for(const sibling of parent.childNodes){
      if(sibling===node)continue;
      if(sibling instanceof Element&&sibling.hasAttribute('data-si-owned'))continue;
      if(sibling.nodeType===Node.TEXT_NODE&&!sibling.textContent?.trim())continue;
      return false;
    }
    return true;
  }
  function renderRecord(record:Record,display:DisplayMode){
    if(record.texts.size!==record.parts.length||!current(record))return;
    const translation=translatedValue(record);
    record.annotation?.remove();record.annotation=undefined;
    record.applied=display==='replace'?translation:record.source;
    if(record.node.data!==record.applied)record.node.data=record.applied;
    if(display==='bilingual'&&translation.trim()){
      const block=isStandaloneBlockText(record.node);
      const span=document.createElement('span');span.dataset.siOwned='translation';span.lang=config?.target??'zh-Hans';
      if(block){
        span.textContent=translation.trim();
        span.style.cssText='display:block;margin-top:.32em;padding:.1em 0 .1em .65em;border-inline-start:2px solid color-mix(in srgb,currentColor 26%,transparent);color:inherit;opacity:.82;font-size:.93em;line-height:1.55;font-weight:400;overflow-wrap:anywhere;';
      }else{
        span.textContent=` ${translation.trim()}`;
        span.style.cssText='color:inherit;opacity:.78;margin-inline-start:.3em;font-size:.93em;overflow-wrap:anywhere;';
      }
      record.node.after(span);record.annotation=span;
    }
    record.display=display;
  }
  async function collect(root:Node,run:number){
    const shadowRoots:ShadowRoot[]=[];
    function discover(element:Element){if(element.shadowRoot&&!isBlocked(element,blocked)){shadowRoots.push(element.shadowRoot);if(observer&&!observedShadows.has(element.shadowRoot)){observer.observe(element.shadowRoot,observeOptions);observedShadows.add(element.shadowRoot);}}}
    if(run!==generation||!active||!root.isConnected)return;
    if(root instanceof Element){if(isBlocked(root,blocked))return;discover(root);}
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT|NodeFilter.SHOW_ELEMENT,
      node=>node instanceof Element&&node.matches(blocked)?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT);
    let candidate:Node|null=root.nodeType===Node.TEXT_NODE?root:walker.nextNode();
    const groups=new Map<Element,Record[]>(),visibility=new Map<Element,boolean>();let sliceStart=performance.now();
    while(candidate){
      if(run!==generation||!active)return;
      if(candidate instanceof Element){discover(candidate);candidate=walker.nextNode();if(performance.now()-sliceStart>6){await yieldThread();sliceStart=performance.now();}continue;}
      const node=candidate as Text,parent=node.parentElement,existing=records.get(node);
      if(existing&&existing.display!==status.display)renderRecord(existing,status.display);
      if(parent&&!existing&&/\p{L}/u.test(node.data)&&!isBlocked(parent,blocked)){
        const container=parent.closest(blockSelector)??parent;
        let visible=visibility.get(parent);
        if(visible===undefined){visible=visibleText(parent,node);visibility.set(parent,visible);}
        if(visible){
          if(status.chars+node.data.length>config!.maxPageChars){status.limited=true;}
          else {
            const id=++sequence,parts=split(node.data).map((text,i)=>({id:`s${id}_${i}`,text}));
            const record:Record={node,source:node.data,applied:node.data,parts,texts:new Map()};
            records.set(node,record);status.chars+=node.data.length;
            if(!groups.has(container))groups.set(container,[]);groups.get(container)!.push(record);
          }
        }
      }
      candidate=walker.nextNode();
      if(performance.now()-sliceStart>6){await yieldThread();sliceStart=performance.now();}
    }
    for(const [container,list] of groups){
      if(run!==generation||!active)return;
      const rect=container.getBoundingClientRect();const priority=rect.bottom>=0&&rect.top<=innerHeight?0:Math.abs(rect.top)+1000;
      let segments:TextBlock['segments']=[],used:Record[]=[];let chars=0,tokens=0;
      const flush=()=>{
        if(!segments.length)return;
        const order=++sequence,context=segments.map(s=>s.text).join('').slice(0,2500);
        pending.push({block:{id:`b${order}`,context,segments},records:[...new Set(used)],order,priority,failures:0,tokens});
        status.total++;segments=[];used=[];chars=0;tokens=0;
      };
      for(const record of list){for(const part of record.parts){
        // Keep long indentation and blank lines in place without sending invalid empty segments.
        if(!part.text.trim()){record.texts.set(part.id,'');continue;}
        const estimated=estimateOutputTokens(part.text);
        if(chars+part.text.length>6000||segments.length>=64||tokens+estimated>1800)flush();
        segments.push(part);used.push(record);chars+=part.text.length;tokens+=estimated;
      }}flush();
      if(performance.now()-sliceStart>6){await yieldThread();sliceStart=performance.now();}
    }
    for(const shadow of shadowRoots)await collect(shadow,run);
  }
  function pruneWork(item:Work){
    const valid=item.records.filter(current);
    if(!valid.length){status.total--;return false;}
    if(valid.length!==item.records.length){
      const kept=new Set(valid.flatMap(r=>r.parts));
      item.records=valid;
      item.block.segments=item.block.segments.filter(s=>kept.has(s));
      item.block.context=item.block.segments.map(s=>s.text).join('').slice(0,2500);
    }
    return true;
  }
  async function requestBatch(work:Work[],run:number){
    const thisTask=taskId;
    const keepalive=setInterval(()=>message({type:'task:heartbeat'}).catch(()=>{}),15000);
    try{
      const requestId=randomId();
      const result=await message<TranslationResult>({type:'translate',input:{kind:'page',requestId,taskId:thisTask,profileId:config!.profileId,target:config!.target,blocks:work.map(w=>w.block)}});
      if(run!==generation||!active)return;
      const output=new Map(result.segments.map(s=>[s.id,s.text]));let start=performance.now();
      for(const item of work){
        for(const record of item.records){
          for(const {id} of record.parts){const text=output.get(id);if(text!==undefined)record.texts.set(id,text);}
          renderRecord(record,status.display);
          if(performance.now()-start>6){await yieldThread();start=performance.now();if(run!==generation||!active)return;}
        }
        status.completed++;
      }
    }catch(error){
      if(run!==generation||!active)return;
      for(const w of work)if(pruneWork(w)){w.failures++;failed.push(w);status.failed++;}
      if(status.failed)status.message=error instanceof Error?error.message:'部分内容翻译失败。';
    }finally{clearInterval(keepalive);if(run===generation)publish();}
  }
  async function drain(run:number){
    if(run!==generation||!active)return;
    // Sort once per scan, then pop in viewport and document order.
    pending.sort((a,b)=>b.priority-a.priority||b.order-a.order);
    if(processing)return;processing=true;status.state='translating';publish();
    const worker=async()=>{while(active&&run===generation&&pending.length){
      const batch:Work[]=[];let chars=0,contexts=0,count=0,tokens=0,maxBlocks=64,maxTokens=1800;
      while(pending.length){const next=pending.at(-1)!,size=next.block.segments.reduce((n,s)=>n+s.text.length,0);
        const nextMaxBlocks=next.failures>=2?1:next.failures===1?4:64,nextMaxTokens=next.failures>=1?600:1800;
        const limitBlocks=Math.min(maxBlocks,nextMaxBlocks),limitTokens=Math.min(maxTokens,nextMaxTokens);
        if(batch.length&&(chars+size>9000||contexts+next.block.context.length>10000||count+next.block.segments.length>192||batch.length>=limitBlocks||tokens+next.tokens>limitTokens))break;
        pending.pop();if(!pruneWork(next))continue;
        batch.push(next);chars+=size;contexts+=next.block.context.length;count+=next.block.segments.length;tokens+=next.tokens;maxBlocks=limitBlocks;maxTokens=limitTokens;
      }
      if(batch.length)await requestBatch(batch,run);else await yieldThread();
    }};
    try{await Promise.all([worker(),worker(),worker()]);}
    catch(error){if(run===generation&&active)status.message=error instanceof Error?error.message:'翻译执行异常，请重试。';}
    finally{if(run===generation){processing=false;status.state=active&&config?.dynamic?'watching':active?'done':'stopped';publish(true);}}
    if(run===generation&&pending.length&&active)void drain(run);
  }
  async function processChanges(nodes:Set<Node>,removed:boolean,run:number){
    const before=sequence,limited=status.limited;
    let cleanupStart=performance.now();
    // Text and attribute updates need no sweep of unrelated restore records.
    if(removed)for(const [node,record] of records){
      // The site may have changed text while detached, outside the observer's subtree.
      if(!node.isConnected||node.ownerDocument!==document||node.data!==record.applied){record.annotation?.remove();records.delete(node);}
      if(performance.now()-cleanupStart>6){await yieldThread();cleanupStart=performance.now();if(run!==generation||!active)return;}
    }
    for(const node of nodes){
      if(node instanceof Text){
        const record=records.get(node);
        if(record&&node.data!==record.applied){record.annotation?.remove();records.delete(node);}
      }
      if(performance.now()-cleanupStart>6){await yieldThread();cleanupStart=performance.now();if(run!==generation||!active)return;}
    }
    // Skip descendants if a changed ancestor is already scheduled.
    if(!nodes.size)return;
    roots: for(const node of nodes){
      if(performance.now()-cleanupStart>6){await yieldThread();cleanupStart=performance.now();if(run!==generation||!active)return;}
      if(!node.isConnected||node.parentElement?.closest('[data-si-owned]'))continue;
      for(let parent=node.parentNode;parent;parent=parent.parentNode)if(nodes.has(parent))continue roots;
      await collect(node,run);
      if(run!==generation||!active)return;
    }
    if(sequence!==before)void drain(run);
    else if(status.limited!==limited)publish();
  }
  // A style-only change cannot reveal untranslated children on a completed leaf.
  // Check the exact DOM shape without querying layout. Containers (including shadow
  // hosts) and records awaiting a display change still take the normal scan path.
  function settledLeaf(element:Element){
    if(element.shadowRoot)return false;
    const node=element.firstChild;
    if(!node)return true;
    if(!(node instanceof Text))return false;
    const record=records.get(node);
    if(!record||record.display!==status.display||record.applied!==node.data)return false;
    return record.annotation?node.nextSibling===record.annotation&&!record.annotation.nextSibling:!node.nextSibling;
  }
  function watch(){
    const run=generation;
    let changed=new Set<Node>(),removed=false;
    // A continuously changing clock or progress bar must not starve other dynamic content.
    // Coalesce mutations while scanning and never overlap two asynchronous walks.
    function schedule(){
      if(mutationTimer||(!changed.size&&!removed))return;
      mutationTimer=setTimeout(async()=>{
        if(run!==generation||!active)return;
        try{
          if(status.state==='scanning')return;
          const nodes=changed,cleanup=removed;changed=new Set();removed=false;
          await processChanges(nodes,cleanup,run);
        }finally{if(run===generation){mutationTimer=undefined;schedule();}}
      },350);
    }
    observedShadows=new WeakSet();
    observer=new MutationObserver(events=>{
      if(!active||run!==generation)return;
      for(const event of events){
        if(event.target instanceof Element&&event.target.closest('[data-si-owned]'))continue;
        if(!removed)for(const node of event.removedNodes){
          if(!(node instanceof Element&&node.hasAttribute('data-si-owned'))){removed=true;break;}
        }
        if(event.type==='attributes'){
          if(changed.has(event.target))continue;
          if((event.attributeName==='class'||event.attributeName==='style')&&event.target instanceof Element&&settledLeaf(event.target))continue;
          changed.add(event.target);
        }
        else if(event.type==='characterData'){const record=records.get(event.target as Text);if(record&&event.target.textContent===record.applied)continue;changed.add(event.target);}
        else for(const node of event.addedNodes)if(!(node instanceof Element&&node.hasAttribute('data-si-owned')))changed.add(node);
      }
      schedule();
    });observer.observe(document.body,observeOptions);
  }
  function stop(invalidateStart=true,publishStatus=true){
    if(invalidateStart)startToken++;
    const oldTask=taskId;active=false;generation++;processing=false;observer?.disconnect();observer=undefined;
    if(mutationTimer)clearTimeout(mutationTimer);mutationTimer=undefined;pending=[];
    if(oldTask)message({type:'task:cancel',taskId:oldTask}).catch(()=>{});
    status.state='stopped';if(publishStatus)publish(true);
  }
  async function restore(invalidateStart=true){
    stop(invalidateStart);const run=generation;let start=performance.now();
    for(const record of records.values()){
      if(run!==generation)return;
      if(record.node.isConnected&&record.node.ownerDocument===document&&record.node.data===record.applied&&record.applied!==record.source)record.node.data=record.source;
      record.annotation?.remove();
      // A concurrent display change must not repaint nodes that have already been restored.
      records.delete(record.node);
      if(performance.now()-start>6){await yieldThread();start=performance.now();}
    }
    if(run!==generation)return;
    failed.length=0;status={...EMPTY_STATUS,display:config?.display??'replace'};publish(true);
  }
  async function start(next:PublicConfig,id:string){
    const token=++startToken;await restore(false);if(token!==startToken)return;
    config=next;taskId=id;active=true;const run=++generation;
    status={...EMPTY_STATUS,state:'scanning',display:next.display};publish(true);
    if(!document.body){status.message='页面尚未加载完成，请稍后重试。';stop();return;}
    // Observe before scanning to catch content added while the initial walk yields.
    if(next.dynamic)watch();
    await collect(document.body,run);if(run===generation&&active)void drain(run);
  }
  async function display(mode:DisplayMode){
    const run=generation;
    status.display=mode;let start=performance.now();
    for(const record of records.values()){
      if(run!==generation||status.display!==mode)return;
      if(record.display!==mode)renderRecord(record,mode);
      if(performance.now()-start>6){await yieldThread();start=performance.now();}
    }
    publish(true);
  }
  function retry(id:string){
    if(!taskId||!config||!failed.length)return;
    taskId=id;
    if(!active){active=true;generation++;processing=false;if(config.dynamic)watch();}
    for(const work of failed)pending.push(work);
    failed.length=0;status.failed=0;status.message='';void drain(generation);
  }

  const panelCss=`:host{all:initial;color-scheme:light dark;position:fixed;z-index:2147483647;font-family:"Segoe UI",-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif;font-size:13px;color:#141518;line-height:1.5;-webkit-font-smoothing:antialiased}
    *{box-sizing:border-box}
    @keyframes si-pop{from{opacity:0;transform:translateY(3px) scale(.985)}to{opacity:1;transform:none}}
    @keyframes si-pulse{0%,80%,100%{opacity:.28;transform:scale(.85)}40%{opacity:1;transform:scale(1)}}
    button{font:inherit;cursor:pointer;border:1px solid transparent;border-radius:7px;height:28px;padding:0 10px;background:#f2f3f5;color:#141518;font-size:12px;font-weight:500;display:inline-flex;align-items:center;justify-content:center;gap:4px;transition:background-color .15s ease,border-color .15s ease,color .15s ease,transform .1s ease}
    button:hover{background:#e8eaee;color:#141518}
    button:active{transform:scale(.97)}
    button:focus-visible{outline:2px solid #2b5ce0;outline-offset:1px}
    .trigger{border-radius:9px;width:34px;height:34px;padding:0;background:#2b5ce0;color:#fff;box-shadow:0 4px 12px rgba(17,18,20,.22),0 1px 2px rgba(17,18,20,.14),inset 0 1px 0 rgba(255,255,255,.18);border:1px solid rgba(255,255,255,.14);display:grid;place-items:center;transition:background-color .15s ease,transform .15s ease,box-shadow .15s ease}
    .trigger:hover{background:#2149c4;color:#fff;transform:scale(1.06);box-shadow:0 6px 16px rgba(17,18,20,.26),0 2px 4px rgba(17,18,20,.14)}
    .trigger:active{transform:scale(.95)}
    .trigger svg{display:block;pointer-events:none}
    .card{width:min(352px,calc(100vw - 24px));background:rgba(255,255,255,.97);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);border:1px solid rgba(17,18,20,.09);box-shadow:0 14px 36px -8px rgba(17,18,20,.16),0 3px 10px -2px rgba(17,18,20,.07);border-radius:12px;padding:12px 14px}
    .card.enter{animation:si-pop .14s ease-out}
    header{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:-4px -4px 8px;padding:4px;border-radius:8px;font-size:12px;font-weight:600;color:#5c606b;cursor:grab;user-select:none;touch-action:none}
    header.dragging{cursor:grabbing}
    .title-wrap{display:flex;align-items:center;gap:6px;min-width:0}
    .head-tools{display:flex;align-items:center;gap:4px;flex-shrink:0}
    .lang-select{appearance:none;-webkit-appearance:none;font:inherit;font-size:12px;font-weight:500;color:#5c606b;background:#f2f3f5 url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%235c606b' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'><polyline points='6 9 12 15 18 9'/></svg>") no-repeat right 6px center / 12px 12px;border:0;border-radius:6px;padding:0 22px 0 8px;height:24px;max-width:96px;cursor:pointer;transition:background-color .15s ease,color .15s ease}
    .lang-select:hover{background-color:#e8eaee;color:#141518}
    .lang-select:focus-visible{outline:2px solid #2b5ce0;outline-offset:1px}
    .pin,.close{padding:0;width:24px;height:24px;border:0;background:transparent;border-radius:6px;color:#8b909a;display:grid;place-items:center;flex-shrink:0}
    .pin:hover,.close:hover{background:rgba(17,18,20,.06);color:#141518}
    .pin[aria-pressed=true]{background:rgba(43,92,224,.12);color:#2b5ce0}
    .mini-mark{display:grid;place-items:center;width:16px;height:16px;border-radius:4px;background:#2b5ce0;color:#fff;flex-shrink:0}
    .mini-mark svg{display:block}
    .loading-dots{display:inline-flex;align-items:center;gap:3px;margin-left:2px}
    .loading-dots i{width:4px;height:4px;border-radius:50%;background:#2b5ce0;display:block;animation:si-pulse 1.1s infinite ease-in-out}
    .loading-dots i:nth-child(2){animation-delay:.16s}
    .loading-dots i:nth-child(3){animation-delay:.32s}
    .actions{display:flex;align-items:center;gap:6px;margin-top:10px;padding-top:10px;border-top:1px solid rgba(17,18,20,.07);flex-wrap:wrap}
    .actions .copied{background:rgba(22,163,74,.11);color:#15803d}
    .result{white-space:pre-wrap;overflow-wrap:anywhere;max-height:min(320px,60vh);overflow-y:auto;user-select:text;font-size:13.5px;line-height:1.62;color:#141518;scrollbar-width:thin;scrollbar-color:#cfd4dd transparent}
    .result::-webkit-scrollbar{width:5px}
    .result::-webkit-scrollbar-thumb{background:#cfd4dd;border-radius:999px}
    .error{color:#dc2626}
    .close{font-size:16px}
    .hint{font-size:12px;color:#5c606b;margin-top:6px}
    .hint:empty{display:none}
    .sr{position:absolute;width:1px;height:1px;clip-path:inset(50%)}
    @media(prefers-reduced-motion:reduce){.card,.loading-dots i{animation:none!important}*{transition:none!important}}
    @media(prefers-color-scheme:dark){
      :host{color:#ededef}
      .trigger{background:#3b6ad4;box-shadow:0 4px 12px rgba(0,0,0,.44),inset 0 1px 0 rgba(255,255,255,.18)}
      .trigger:hover{background:#4a78df}
      .card{background:rgba(23,24,27,.96);border-color:rgba(255,255,255,.09);box-shadow:0 18px 44px -8px rgba(0,0,0,.62),0 4px 14px rgba(0,0,0,.38)}
      header{color:#9a9fa8}
      .mini-mark{background:#3b6ad4}
      .loading-dots i{background:#6b94f2}
      .result{color:#ededef;scrollbar-color:#32363e transparent}
      .result::-webkit-scrollbar-thumb{background:#32363e}
      .actions{border-top-color:rgba(255,255,255,.07)}
      .actions .copied{background:rgba(52,211,153,.14);color:#6ee7b7}
      button{background:#1f2126;color:#ededef}
      button:hover{background:#282b31;color:#fff}
      .pin,.close{background:transparent;color:#9a9fa8}
      .pin:hover,.close:hover{background:rgba(255,255,255,.08);color:#ededef}
      .pin[aria-pressed=true]{background:rgba(91,135,232,.18);color:#b9cffa}
      .lang-select{background-color:#1f2126;background-image:url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%239a9fa8' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'><polyline points='6 9 12 15 18 9'/></svg>");color:#9a9fa8}
      .lang-select:hover{background-color:#282b31;color:#ededef}
      .hint{color:#9a9fa8}
      .error{color:#f87171}
    }`;
  function clampPanelPosition(x:number,y:number){
    if(!panelHost)return;
    const rect=panelHost.getBoundingClientRect();
    const width=rect.width||(selectionPhase==='button'?34:Math.min(352,innerWidth-24));
    const height=rect.height||34;
    panelHost.style.left=`${Math.max(12,Math.min(innerWidth-width-12,x))}px`;
    panelHost.style.top=`${Math.max(12,Math.min(innerHeight-height-12,y))}px`;
  }
  function positionPanel(){
    if(!panelHost||!selectionAnchor)return;
    if(panelDragged&&selectionPhase!=='button'){
      const rect=panelHost.getBoundingClientRect();
      clampPanelPosition(rect.left,rect.top);
      return;
    }
    if(selectionRange){const rect=selectionRect(selectionRange);if(rect)selectionAnchor=rect;else if(selectionPhase==='button'){closePanel();return;}}
    const width=selectionPhase==='button'?34:Math.min(352,innerWidth-24);
    const height=panelHost.getBoundingClientRect().height||34;
    let x=selectionAnchor.left,y=selectionAnchor.bottom+8;
    if(selectionPhase==='button'){
      x=selectionAnchor.right+8;y=selectionAnchor.top+(selectionAnchor.height-height)/2;
      if(x+width>innerWidth-12){
        if(selectionAnchor.left-width-8>=12)x=selectionAnchor.left-width-8;
        else {x=selectionAnchor.right-width;y=selectionAnchor.bottom+8;}
      }
    }
    if(y+height>innerHeight-12)y=selectionAnchor.top-height-8;
    panelHost.style.left=`${Math.max(12,Math.min(innerWidth-width-12,x))}px`;
    panelHost.style.top=`${Math.max(12,Math.min(innerHeight-height-12,y))}px`;
  }
  function closePanel(){
    stopSelectionSmooth();selectionPacer.reset();
    if(selectionTimer){clearTimeout(selectionTimer);selectionTimer=undefined;}
    selectionText='';selectionContext=undefined;selectionRange=undefined;selectionAnchor=undefined;selectionRoots=[];selectionPoint=undefined;
    if(copyResetTimer){clearTimeout(copyResetTimer);copyResetTimer=undefined;}
    if(selectionTask)message({type:'task:cancel',taskId:selectionTask}).catch(()=>{});
    selectionTask='';selectionRequest='';selectionPhase='button';panelDragged=false;panelPinned=false;selectionTarget='';panelHost?.remove();panelHost=undefined;panelRoot=undefined;
  }
  function createPanel(){
    panelHost?.remove();panelDragged=false;panelPinned=false;panelHost=document.createElement('div');panelHost.dataset.siOwned='panel';
    panelRoot=panelHost.attachShadow({mode:'closed'});const style=document.createElement('style');style.textContent=panelCss;panelRoot.append(style);
    document.documentElement.append(panelHost);
    panelHost.addEventListener('pointerdown',event=>event.stopPropagation());
  }
  function button(label:string,fn:(e:MouseEvent)=>void,className=''){const b=document.createElement('button');b.type='button';b.textContent=label;b.className=className;b.addEventListener('click',fn);return b;}
  function bindCardDrag(header:HTMLElement){
    let dragging:{pointerId:number;startX:number;startY:number;left:number;top:number}|undefined;
    header.addEventListener('pointerdown',event=>{
      if(event.button!==0||!panelHost||(event.target instanceof Element&&event.target.closest('button,select')))return;
      event.preventDefault();
      const rect=panelHost.getBoundingClientRect();
      dragging={pointerId:event.pointerId,startX:event.clientX,startY:event.clientY,left:rect.left,top:rect.top};
      header.classList.add('dragging');header.setPointerCapture(event.pointerId);
    });
    header.addEventListener('pointermove',event=>{
      if(!dragging||event.pointerId!==dragging.pointerId)return;
      panelDragged=true;
      clampPanelPosition(dragging.left+event.clientX-dragging.startX,dragging.top+event.clientY-dragging.startY);
    });
    const end=(event:PointerEvent)=>{
      if(!dragging||event.pointerId!==dragging.pointerId)return;
      if(header.hasPointerCapture(event.pointerId))header.releasePointerCapture(event.pointerId);
      header.classList.remove('dragging');dragging=undefined;
    };
    header.addEventListener('pointerup',end);header.addEventListener('pointercancel',end);
  }
  function brandMiniSvg(){
    return `<span class="mini-mark" aria-hidden="true"><svg width="11" height="11" viewBox="0 0 32 32" fill="none"><rect x="4" y="4" width="16" height="16" rx="4" fill="white" fill-opacity="0.34"/><rect x="12" y="12" width="16" height="16" rx="4" fill="white"/><path d="M20 14.5V17M16 17H24M22 17.8L16.5 24M19 19L23.5 24" stroke="#2b5ce0" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`;
  }
  function trigger(){
    selectionPhase='button';createPanel();
    const b=document.createElement('button');b.type='button';b.className='trigger';
    b.setAttribute('aria-label','翻译选中文字');b.title='翻译选中文字（思译）';
    b.innerHTML=`<svg width="18" height="18" viewBox="0 0 32 32" fill="none" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="4" fill="white" fill-opacity="0.32"/><path d="M9 17L12 9L15 17M10 14.5H14" stroke="white" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/><rect x="12" y="12" width="16" height="16" rx="4" fill="white"/><path d="M20 14.5V17M16 17H24M22 17.8L16.5 24M19 19L23.5 24" stroke="#2b5ce0" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    b.addEventListener('click',()=>void translateSelection());
    b.addEventListener('pointerdown',event=>event.preventDefault());panelRoot!.append(b);positionPanel();
  }
  async function copyText(text:string){
    if(navigator.clipboard&&typeof navigator.clipboard.writeText==='function'){
      await navigator.clipboard.writeText(text);
      return;
    }
    const ta=document.createElement('textarea');
    ta.value=text;ta.setAttribute('readonly','');ta.dataset.siOwned='panel';
    ta.style.cssText='position:fixed;top:-9999px;left:-9999px;opacity:0;';
    document.body.append(ta);
    ta.select();
    const ok=document.execCommand('copy');
    ta.remove();
    if(!ok)throw new Error('copy failed');
  }
  function showResult(text:string,error=false,loading=false){
    if(!panelRoot)return;
    const focused=!!panelRoot.activeElement,existing=panelRoot.querySelector('.card');
    if(loading&&existing){
      existing.querySelector('.result')!.textContent=text;
      existing.querySelector('.result')!.className='result';
      const title=existing.querySelector('.title-text');if(title)title.textContent='思译 · 正在翻译';
      if(!existing.querySelector('.loading-dots')){const dots=document.createElement('span');dots.className='loading-dots';dots.setAttribute('aria-hidden','true');dots.innerHTML='<i></i><i></i><i></i>';existing.querySelector('.title-wrap')?.append(dots);}
      existing.querySelector('.actions')?.remove();existing.querySelector('.hint')?.remove();positionPanel();return;
    }
    for(const child of [...panelRoot.children])if(child.tagName!=='STYLE')child.remove();
    const card=document.createElement('section');card.className=existing?'card':'card enter';card.setAttribute('role','dialog');card.setAttribute('aria-label','选中文字翻译');
    const header=document.createElement('header');header.title='拖动标题栏可移动 · Esc 关闭';
    const titleWrap=document.createElement('span');titleWrap.className='title-wrap';titleWrap.innerHTML=brandMiniSvg();
    const label=document.createElement('span');label.className='title-text';label.textContent=loading?'思译 · 正在翻译':'思译 · 选中文字';titleWrap.append(label);
    if(loading){const dots=document.createElement('span');dots.className='loading-dots';dots.setAttribute('aria-hidden','true');dots.innerHTML='<i></i><i></i><i></i>';titleWrap.append(dots);}
    const closeBtn=button('×',closePanel,'close');closeBtn.setAttribute('aria-label','关闭翻译');
    const pinBtn=document.createElement('button');pinBtn.type='button';pinBtn.className='pin';pinBtn.title=panelPinned?'取消钉住':'钉住窗口';pinBtn.setAttribute('aria-label',panelPinned?'取消钉住':'钉住窗口');pinBtn.setAttribute('aria-pressed',String(panelPinned));
    pinBtn.innerHTML=`<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>`;
    pinBtn.addEventListener('click',()=>{panelPinned=!panelPinned;pinBtn.setAttribute('aria-pressed',String(panelPinned));pinBtn.title=panelPinned?'取消钉住':'钉住窗口';pinBtn.setAttribute('aria-label',pinBtn.title);});
    const langSelect=document.createElement('select');langSelect.className='lang-select';langSelect.setAttribute('aria-label','临时切换目标语言');
    for(const [id,name] of LANGUAGES){const opt=document.createElement('option');opt.value=id;opt.textContent=name;langSelect.append(opt);}
    langSelect.value=selectionTarget||config?.target||'zh-Hans';
    langSelect.addEventListener('change',()=>{selectionTarget=langSelect.value;void translateSelection();});
    const tools=document.createElement('div');tools.className='head-tools';tools.append(langSelect,pinBtn,closeBtn);
    header.append(titleWrap,tools);bindCardDrag(header);
    const result=document.createElement('div');result.className=`result${error?' error':''}`;result.textContent=text;result.setAttribute('aria-live','polite');
    card.append(header,result);
    if(!loading){const actions=document.createElement('div');actions.className='actions';
      if(!error){
        const copyBtn=button('复制',()=>{
          copyText(text).then(()=>{
            copyBtn.textContent='已复制 ✓';copyBtn.classList.add('copied');
            const hint=card.querySelector('.hint');if(hint)hint.textContent='已复制到剪贴板';
            if(copyResetTimer)clearTimeout(copyResetTimer);
            copyResetTimer=setTimeout(()=>{copyBtn.textContent='复制';copyBtn.classList.remove('copied');},1800);
          }).catch(()=>{const hint=card.querySelector('.hint');if(hint)hint.textContent='浏览器未允许复制，请选中译文手动复制。';});
        });
        actions.append(copyBtn);
        const term=selectionText;
        let saved=false,saveBusy=false,saveOp=0;
        const saveBtn=button('☆ 收藏',()=>{
          if(saveBusy)return;
          saveBusy=true;saveBtn.disabled=true;
          const op=++saveOp,removing=saved;
          const req=removing
            ?message<{removed:boolean}>({type:'vocab:remove-term',term})
            :message({type:'vocab:add',term,translation:text,context:paragraphContext(),sourceUrl:location.href,sourceTitle:document.title});
          void req.then(()=>{
            if(!saveBtn.isConnected||op!==saveOp)return;
            paintSave(!removing);
            const hint=card.querySelector('.hint');
            if(hint)hint.textContent=removing?'已从思译生词本移除':'已加入思译生词本';
          }).catch(()=>{
            if(!saveBtn.isConnected||op!==saveOp)return;
            const hint=card.querySelector('.hint');
            if(hint)hint.textContent=removing?'取消收藏失败，请重试。':'收藏失败，请重试。';
          }).finally(()=>{
            saveBusy=false;
            if(saveBtn.isConnected)saveBtn.disabled=false;
          });
        });
        const paintSave=(next:boolean)=>{
          saved=next;
          saveBtn.textContent=next?'★ 已收藏':'☆ 收藏';
          saveBtn.classList.toggle('copied',next);
          saveBtn.setAttribute('aria-pressed',String(next));
          saveBtn.title=next?'点击取消收藏':'收藏到思译生词本';
        };
        paintSave(false);
        actions.append(saveBtn);
        const initOp=saveOp;
        void message<boolean>({type:'vocab:has',term}).then(exists=>{if(exists&&saveBtn.isConnected&&initOp===saveOp)paintSave(true);}).catch(()=>{});
      }
      actions.append(button('重试',()=>void translateSelection()));
      if(error)actions.append(button('打开设置',event=>{if(event.isTrusted)void message({type:'selection:settings'}).catch(()=>{});}));
      card.append(actions);
      const hint=document.createElement('div');hint.className='hint';hint.textContent=error?'原文未改动 · 可前往扩展设置检查配置':'';card.append(hint);
    }
    panelRoot.append(card);positionPanel();if(focused)closeBtn.focus({preventScroll:true});
  }
  // Read only on explicit translation with context enabled, or when saving vocabulary.
  function paragraphContext(){
    if(selectionContext!==undefined)return selectionContext;
    const start=selectionRange?.startContainer,element=start instanceof Element?start:start?.parentElement;
    if(!element?.isConnected||selectionRange?.collapsed)return '';
    const walker=document.createTreeWalker(element.closest(blockSelector)??element,NodeFilter.SHOW_TEXT);
    let text='';
    for(let count=0;count<256&&text.length<2500;count++){
      const node=walker.nextNode() as Text|null;if(!node)break;
      const parent=node.parentElement;
      if(parent&&!isBlocked(parent,blocked)&&visibleText(parent,node))text+=node.data.slice(0,2500-text.length);
    }
    return selectionContext=text;
  }
  async function translateSelection(next?:PublicConfig){
    if(selectionTask)message({type:'task:cancel',taskId:selectionTask}).catch(()=>{});
    stopSelectionSmooth();selectionPacer.reset();
    const localTask=`selection-${randomId()}`,requestId=randomId();selectionTask=localTask;selectionRequest=requestId;selectionPhase='loading';
    if(!panelRoot)createPanel();showResult('正在连接模型…',false,true);
    let heartbeat:ReturnType<typeof setInterval>|undefined;
    try{
      const c=next??await message<PublicConfig>({type:'page:config'});
      if(selectionTask!==localTask)return;
      if(!c.ready)throw new Error('请先打开扩展设置，填写 API Key 和模型。');
      if(selectionText.length>5000)throw new Error('选中文字超过 5,000 字符，请缩小选区，或使用整页翻译。');
      const target=selectionTarget||c.target;selectionTarget=target;
      const select=panelRoot?.querySelector<HTMLSelectElement>('.lang-select');if(select)select.value=target;
      heartbeat=setInterval(()=>message({type:'task:heartbeat'}).catch(()=>{}),15000);
      const response=await message<TranslationResult>({type:'translate',input:{kind:'selection',taskId:localTask,requestId,profileId:c.profileId,target,
        blocks:[{id:'selection',context:c.includeContext?paragraphContext():'',segments:[{id:'selection-text',text:selectionText}]}]}});
      if(selectionTask!==localTask)return;stopSelectionSmooth();selectionPacer.reset();selectionPhase='result';showResult(response.segments[0].text);
    }catch(error){if(selectionTask===localTask){stopSelectionSmooth();selectionPacer.reset();selectionPhase='result';showResult(error instanceof Error?error.message:'翻译失败，请重试。',true);}}
    finally{if(heartbeat)clearInterval(heartbeat);}
  }
  function selectionRect(range:Range){
    const rects=[...range.getClientRects()].filter(rect=>rect.width>0&&rect.height>0&&rect.bottom>0&&rect.top<innerHeight&&rect.right>0&&rect.left<innerWidth);
    return selectionBackward?rects[0]:rects.at(-1);
  }
  function selectionElement(node:Node|null|undefined){
    if(node instanceof Element)return node;
    if(node instanceof ShadowRoot)return node.host;
    return node?.parentElement??(node?.parentNode instanceof ShadowRoot?node.parentNode.host:undefined);
  }
  // A selection spanning open roots can have an empty *or partial* native string.
  // Follow the rendered children only between the two exposed boundary points.
  function composedRangeText(composed:StaticRange){
    const skip='script,style,noscript,template,[hidden],[aria-hidden="true"],'+selectionBlocked;
    const assigned=new Map<HTMLSlotElement,Node[]>();
    function slotNodes(slot:HTMLSlotElement){
      if(!assigned.has(slot))assigned.set(slot,slot.assignedNodes());
      return assigned.get(slot)!;
    }
    function parent(node:Node):Node|null{
      if((node instanceof Element||node instanceof Text)&&node.assignedSlot)return node.assignedSlot;
      return node instanceof ShadowRoot?node.host:node.parentNode;
    }
    function path(node:Node){
      const nodes:Node[]=[];
      for(let n:Node|null=node;n;n=parent(n))nodes.push(n);
      return nodes;
    }
    let {startContainer:start,startOffset:from,endContainer:end,endOffset:to}=composed;
    const left=path(start),right=path(end);
    let bound:Node|undefined;
    while(left.length&&left.at(-1)===right.at(-1)){bound=left.pop();right.pop();}
    if(!bound)return;
    // Chromium can report slotted endpoints in DOM order instead of visual order.
    const a=left.at(-1),b=right.at(-1);
    if(a&&b&&start instanceof Text&&end instanceof Text){
      const siblings=bound instanceof HTMLSlotElement?slotNodes(bound):[];
      const reversed=siblings.length?siblings.indexOf(a)>siblings.indexOf(b):
        a.compareDocumentPosition(b)&Node.DOCUMENT_POSITION_PRECEDING;
      if(reversed){[start,end]=[end,start];[from,to]=[to,from];selectionBackward=!selectionBackward;}
    }
    const stop=end instanceof Text||to===0?end:end.childNodes[to]??end;
    const after=stop===end&&!(end instanceof Text)&&to>0;
    const endPath=new Set(path(stop));
    let reached=false;
    function next(node:Node):Node|null{
      for(let n:Node|null=node;n;n=parent(n)){
        if(after&&n===stop){reached=true;return null;}
        if(n===bound)return null;
        const slot:HTMLSlotElement|null=(n instanceof Element||n instanceof Text)?n.assignedSlot:null;
        if(slot){
          const children=slotNodes(slot),sibling=children[children.indexOf(n)+1];
          if(sibling)return sibling;
        }else if(n.nextSibling)return n.nextSibling;
      }
      return null;
    }
    let cur:Node|null=start instanceof Text||from===0?start:start.childNodes[from]??next(start);
    let text='',lineBreak=false,first:Range|undefined,last:Range|undefined;
    for(let steps=0;cur&&steps<2048;steps++){
      if(cur===stop&&!after&&!(end instanceof Text)){reached=true;break;}
      if(cur instanceof Text){
        const element=selectionElement(cur),lo=cur===start?from:0,hi=cur===end?to:cur.length;
        if(hi>lo&&element&&!isBlocked(element,skip)){
          const style=getComputedStyle(element);
          if(style.userSelect!=='none'&&style.visibility==='visible'){
            const part=document.createRange();
            part.setStart(cur,lo);part.setEnd(cur,hi);
            if(part.getClientRects().length){
              if(lineBreak&&text)text+='\n';
              lineBreak=false;
              const value=cur.data.slice(lo,hi);
              text+=value;
              if(value.trim()){first??=part;last=part;}
            }
          }
        }
        if(cur===end){reached=true;break;}
        cur=next(cur);
      }else if(cur instanceof Element){
        const style=getComputedStyle(cur);
        if(cur.matches(skip)||style.userSelect==='none'||style.display==='none'){
          if(endPath.has(cur)){reached=true;break;}
          cur=next(cur);
          continue;
        }
        if(cur.tagName==='BR'||style.display==='block')lineBreak=true;
        const child:Node|null|undefined=cur instanceof HTMLSlotElement?slotNodes(cur)[0]:cur.shadowRoot;
        cur=child??cur.firstChild??next(cur);
      }else cur=(cur instanceof ShadowRoot?cur.firstChild:null)??next(cur);
      if(text.length>5000)break;
    }
    // An unreachable endpoint or an exhausted walk must never produce a
    // seemingly valid substring. Oversize text only reaches the size warning.
    text=text.trim();
    if((!reached&&text.length<=5000)||!first||!last)return;
    return {text,range:selectionBackward?first:last,start:first.startContainer,end:last.endContainer};
  }
  function readSelection(selection:Selection){
    // Chromium's getComposedRanges rescopes a collapsed Caret inside an unpassed open ShadowRoot
    // to [before host, after host] with collapsed=false. Reject non-Range selections up front.
    if(selection.type!=='Range')return;
    // Discover only roots on the interaction/selection path, never scan the page for shadow trees.
    for(const node of [selection.anchorNode,selection.focusNode]){
      let root=node?.getRootNode();while(root instanceof ShadowRoot&&root.mode==='open'){if(!selectionRoots.includes(root))selectionRoots.push(root);root=root.host.getRootNode();}
    }
    let composed:StaticRange|undefined;
    if(typeof selection.getComposedRanges==='function'){
      try{
        const first=selection.getComposedRanges({shadowRoots:selectionRoots})[0];
        if(first&&!first.collapsed)composed=first;
      }catch{/* Older implementations may not support the options form. */}
    }
    let range:Range|undefined;
    let text=selection.toString().trim();
    if(composed){
      const {startContainer:start,startOffset:from,endContainer:end,endOffset:to}=composed;
      const crossRoot=start.getRootNode()!==end.getRootNode();
      // Inaccessible roots are exposed as one host. Neither its light DOM nor
      // its parent paragraph represents the actual text selected inside it.
      const hostOnly=start===end&&to===from+1&&start.childNodes[from] instanceof Element&&
        selection.rangeCount&&selection.getRangeAt(0).collapsed;
      if(hostOnly)return text?{text,range:undefined,start:start.childNodes[from],end:undefined}:undefined;
      if(crossRoot||!text||(selectionRoots.length&&start!==end)){
        return composedRangeText(composed);
      }
      range=document.createRange();
      range.setStart(start,from);range.setEnd(end,to);
    }else{
      // Chromium before getComposedRanges exposes the actual range through the open root.
      for(const root of selectionRoots){
        const local=(root as ShadowRoot&{getSelection?:()=>Selection|null}).getSelection?.();
        if(!local?.rangeCount)continue;
        const candidate=local.getRangeAt(0);
        if(candidate.collapsed)continue;
        selectionBackward=local.direction==='backward'||(local.focusNode===candidate.startContainer&&local.focusOffset===candidate.startOffset);
        if(!text)return composedRangeText(candidate);
        range=candidate.cloneRange();break;
      }
    }
    if(!composed&&!range&&selection.rangeCount){
      const candidate=selection.getRangeAt(0);
      if(!candidate.collapsed&&text){range=candidate.cloneRange();}
    }
    if(!text)return;
    const start=composed?.startContainer??range?.startContainer??selection.anchorNode;
    const end=composed?(composed.endOffset>0?composed.endContainer:undefined):(range&&range.endOffset>0?range.endContainer:undefined);
    return {text,range,start,end};
  }
  function openRoots(event:Event){
    return event.composedPath().filter((target):target is ShadowRoot=>target instanceof ShadowRoot&&target.mode==='open');
  }
  function detectSelection(){
    if(!selectionEnabled||panelPinned||selectionPhase==='loading')return;
    const selection=getSelection();
    if(!selection){if(selectionPhase==='button')closePanel();return;}
    selectionBackward=selection.direction==='backward';
    const resolved=readSelection(selection);
    if(!resolved){
      // A following Shift-click may start from this caret in a different open root.
      if(selectionPhase==='button'&&(panelHost||selection.type!=='Caret'))closePanel();
      return;
    }
    const {text,range,start,end}=resolved;
    const element=selectionElement(start),endElement=selectionElement(end);
    let focused=document.activeElement;while(focused?.shadowRoot?.activeElement)focused=focused.shadowRoot.activeElement;
    if(!element||isBlocked(element,selectionBlocked)||(endElement&&isBlocked(endElement,selectionBlocked))||(focused&&isBlocked(focused,selectionBlocked))){if(selectionPhase==='button')closePanel();return;}
    // Inaccessible roots can use this pointer release; an unknown/zero range must never anchor at (0, 0).
    const anchor=range?selectionRect(range):selectionPoint?new DOMRect(selectionPoint.x,selectionPoint.y,0,0):undefined;
    if(!anchor){if(selectionPhase==='button')closePanel();return;}
    // Keyboard extension of the same selection may not expose the original open shadow path.
    const roots=selectionRoots;closePanel();selectionRoots=roots;
    selectionText=text;selectionRange=range;selectionAnchor=anchor;trigger();
  }
  // Native selection gestures replace the document Range, even when its
  // public endpoints are collapsed onto a shadow host. An earlier gesture's
  // asynchronous selectionchange can arrive after the next pointerdown.
  // Keep the reference only, without reading any text or forcing a layout.
  function currentRange(){
    const selection=getSelection();
    return selection?.rangeCount?selection.getRangeAt(0):undefined;
  }
  interface SelectionGesture {id:number;previous?:Range;roots:ShadowRoot[]}
  let pointer:SelectionGesture|undefined;
  function scheduleSelection(event:Event,delay:number,down?:SelectionGesture){
    if(!selectionEnabled||panelPinned||(panelHost&&event.composedPath().includes(panelHost)))return;
    const roots=openRoots(event);
    if(event instanceof PointerEvent){
      selectionRoots=[...new Set([...roots,...(down?.roots??[])])];
      selectionPoint=event.clientX||event.clientY?{x:event.clientX,y:event.clientY}:undefined;
    }else{
      if(roots.length)selectionRoots=roots;
      selectionPoint=undefined;
    }
    if(selectionTimer)clearTimeout(selectionTimer);
    selectionTimer=setTimeout(()=>{
      selectionTimer=undefined;
      // A click or drag on unselectable content can leave a previous Range intact.
      if(down?.previous&&down.previous===currentRange()){closePanel();return;}
      detectSelection();
    },delay);
  }
  document.addEventListener('pointerdown',event=>{
    if(panelPinned||(panelHost&&event.composedPath().includes(panelHost)))return;
    const prior=event.shiftKey?selectionRoots:[];
    if(panelHost||selectionTimer)closePanel();
    pointer=undefined;
    if(!selectionEnabled||event.button!==0||(event.isTrusted&&!event.isPrimary))return;
    pointer={id:event.pointerId,previous:currentRange(),roots:[...prior,...openRoots(event)]};
  },{signal,passive:true,capture:true});
  document.addEventListener('pointercancel',event=>{
    if(pointer?.id===event.pointerId)pointer=undefined;
  },{signal,passive:true,capture:true});
  window.addEventListener('blur',()=>{pointer=undefined;},{signal});
  document.addEventListener('pointerup',event=>{
    const down=pointer;
    if(down&&event.pointerId!==down.id)return;
    pointer=undefined;
    if(event.button!==0||(!down&&event.pointerType))return;
    scheduleSelection(event,90,down);
  },{signal,passive:true,capture:true});
  document.addEventListener('keyup',event=>{
    if(event.key==='Escape'){pointer=undefined;closePanel();return;}
    if(!pointer&&(event.shiftKey||event.key.startsWith('Arrow')))scheduleSelection(event,100);
  },{signal});
  document.addEventListener('scroll',()=>{if(selectionPhase==='button'&&(panelHost||selectionTimer))closePanel();},{signal,passive:true,capture:true});
  window.addEventListener('resize',positionPanel,{signal,passive:true});
  window.addEventListener('pagehide',()=>{
    stop(true,false);closePanel();
    if(statusTimer)clearTimeout(statusTimer);
  },{signal});
  const onMessage:Parameters<typeof chrome.runtime.onMessage.addListener>[0]=(value,_sender,respond)=>{
    if(value?.type==='selection:refresh'){void refreshSelection();respond(true);return;}
    if(value?.type==='selection:progress'&&value.requestId===selectionRequest&&selectionPhase==='loading'){const displayed=selectionPacer.setTarget(selectionRequest,value.text,performance.now(),{snap:reducedMotion()});showResult(displayed,false,true);if(selectionPacer.hasPending())ensureSelectionSmooth();respond(true);return;}
    if(value?.type==='selection:open'){
      closePanel();selectionText=String(value.text??'');selectionContext='';selectionAnchor=new DOMRect(Math.max(12,innerWidth-390),80,1,1);createPanel();void translateSelection(value.config);respond(true);return;
    }
    if(!value?.type?.startsWith('page:'))return;
    const operation=async()=>{switch(value.type){
      case 'page:start':void start(value.config,value.taskId);return true;
      case 'page:stop':stop();return true;
      case 'page:restore':await restore();return true;
      case 'page:retry':retry(value.taskId);return true;
      case 'page:display':await display(value.display);return true;
      case 'page:get-status':return status;
    }};
    operation().then(respond,()=>respond(false));return true;
  };
  chrome.runtime.onMessage.addListener(onMessage);
  document.addEventListener('si-translate:teardown',()=>{
    listeners.abort();stop();closePanel();
    if(selectionTimer)clearTimeout(selectionTimer);
    if(statusTimer)clearTimeout(statusTimer);
    selectionEnabled=false;scope.__siTranslate=false;
    chrome.runtime?.onMessage?.removeListener(onMessage);
  },{signal});
  void refreshSelection();
}
