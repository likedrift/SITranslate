import {captionParagraph,CAPTION_APPEARANCE_KEYS,DEFAULT_CAPTION,normalizeCaption,resolveCaption,validateCaption,type CaptionLayout} from '../core/caption-layout';
import {CAPTION_BG_COLORS,CAPTION_EDGE_COLORS,CAPTION_TEXT_COLORS,computeCaptionPresentation,evaluateCaptionReadability} from '../core/caption-style';
import {applyCaptionPresentation,createCaptionView} from '../caption-view';
import {captionControls} from './caption-controls';
import {el,rpc} from './client';

export function initCaptionStudio(status:(id:string,text:string,state?:string)=>void){
  const stage=el('caption-stage'),view=createCaptionView(),badge=el('caption-readability');
  const prefix='opt-caption-',input=(name:string)=>el<HTMLInputElement>(prefix+name);
  const select=(name:string)=>el<HTMLSelectElement>(prefix+name);
  const custom=input('custom-font'),height=select('line-height');
  const paintControls=captionControls(prefix,save);
  view.source.firstElementChild!.textContent='今日は新しい字幕スタイルを試してみましょう。';
  view.source.lang='ja';
  const sample='今天我们来试试全新的字幕外观样式，看看长句换行后的对齐效果。';
  view.target.firstElementChild!.textContent=sample;
  view.card.dataset.paragraph=String(captionParagraph(sample));
  stage.append(view.style,view.card);
  // Avoid covering the controls at large font sizes or very narrow line widths.
  new ResizeObserver(([entry])=>{
    stage.parentElement!.classList.toggle('tall',entry.contentRect.height>280);
  }).observe(stage.parentElement!);
  const scenes=document.querySelectorAll<HTMLButtonElement>('.caption-scenes button');
  for(const button of scenes)button.addEventListener('click',()=>{
    stage.dataset.scene=button.dataset.scene;
    for(const other of scenes)other.setAttribute('aria-pressed',String(other===button));
  });

  const selects=[
    ['font-weight','fontWeight'],['line-height','lineHeight'],['order','bilingualOrder'],
    ['align','textAlign'],['style','style'],['mode','mode']
  ] as const;
  const sliders=[
    ['font-size','fontSize',1,'px'],['source-scale','sourceScale',100,'%'],
    ['opacity','opacity',100,'%'],['width','width',1,'%']
  ] as const;
  const switches=[
    [input('show-original'),'showOriginal'],[el<HTMLInputElement>('caption-original'),'showOriginal'],[input('locked'),'locked']
  ] as const;
  const colors=[
    ['text-color','textColor',CAPTION_TEXT_COLORS],['source-color','sourceColor',CAPTION_TEXT_COLORS],
    ['edge-color','edgeColor',CAPTION_EDGE_COLORS],['bg-color','bgColor',CAPTION_BG_COLORS]
  ] as const;
  for(const [id,key,palette] of colors){
    const picker=input(id),group=picker.parentElement!;
    for(const color of palette){
      const button=document.createElement('button');
      button.type='button';
      button.style.backgroundColor=color;
      button.dataset.color=color;
      button.title=picker.labels![0].textContent+' '+color;
      button.setAttribute('aria-label',button.title);
      button.addEventListener('click',()=>save({[key]:color}));
      group.append(button);
    }
    picker.addEventListener('input',()=>save({[key]:picker.value}));
  }
  for(const [id,key] of selects)select(id).addEventListener('change',()=>{
    const value=select(id).value;
    save({[key]:key==='fontWeight'||key==='lineHeight'?Number(value):value});
  });
  for(const [id,key,scale] of sliders)input(id).addEventListener('input',()=>save({[key]:Number(input(id).value)/scale}));
  for(const [node,key] of switches)node.addEventListener('change',()=>save({[key]:node.checked},node.id==='caption-original'?'reading-feedback':'caption-feedback'));
  custom.addEventListener('input',event=>{
    if(!(event as InputEvent).isComposing)save({customFont:custom.value});
  });
  custom.addEventListener('compositionend',()=>save({customFont:custom.value}));
  el(prefix+'reset').addEventListener('click',()=>{
    const keys=[...CAPTION_APPEARANCE_KEYS,'fontSize','style','opacity'] as const;
    save(Object.fromEntries(keys.map(key=>[key,DEFAULT_CAPTION[key]])));
  });

  function paint(layout:CaptionLayout){
    const s=resolveCaption(layout);
    applyCaptionPresentation(view.card,computeCaptionPresentation(s));
    view.card.style.width=s.width+'%';
    view.source.hidden=!s.showOriginal;
    const {ratio,level,summary}=evaluateCaptionReadability(s);
    badge.textContent=`对比度 ${ratio.toFixed(1)}:1 · ${summary}`;
    badge.dataset.level=level;
    paintControls(s);
    el('caption-transparent').hidden=s.style!=='minimal';
    el('caption-custom-row').hidden=s.fontFamily!=='custom';
    if(document.activeElement!==custom&&!custom.hasAttribute('aria-invalid')&&custom.value!==s.customFont)custom.value=s.customFont;
    // Presets and backups can have exact values outside the three quick choices.
    const value=String(s.lineHeight);
    const extra=height.querySelector<HTMLOptionElement>('[data-extra]');
    if(extra?.value!==value){
      extra?.remove();
      if(!Array.from(height.options).some(o=>o.value===value)){
        const option=new Option('自定 '+value,value);
        option.dataset.extra='';
        height.add(option);
      }
    }
    for(const [id,key] of selects)select(id).value=String(s[key]);
    for(const [node,key] of switches)node.checked=s[key];
    for(const [id,key,scale,unit] of sliders){
      const n=Math.round(s[key]*scale);
      input(id).value=String(n);
      el(prefix+id+'-label').textContent=n+unit;
    }
    for(const [id,key] of colors){
      const picker=input(id),group=picker.parentElement!,color=s[key].toLowerCase();
      picker.value=color;
      group.querySelector('output')!.textContent=color;
      for(const button of group.querySelectorAll('button'))button.setAttribute('aria-pressed',String(button.dataset.color===color));
    }
  }

  // Keep the live preview ahead of storage echoes while dragging a slider. Only send
  // the edited keys, merging further input while the previous broadcast is in flight.
  let stored:CaptionLayout=DEFAULT_CAPTION,inFlight:Partial<CaptionLayout>|undefined;
  let pending:Partial<CaptionLayout>={},feedback='caption-feedback',loaded=false;
  function refresh(){paint({...stored,...inFlight,...pending});}
  function save(patch:Partial<CaptionLayout>,id='caption-feedback'){
    try{validateCaption({...stored,...inFlight,...pending,...patch});}
    catch(error){
      if('customFont' in patch)custom.setAttribute('aria-invalid','true');
      status(id,(error as Error).message,'error');
      return;
    }
    if('customFont' in patch||'fontFamily' in patch)custom.removeAttribute('aria-invalid');
    Object.assign(pending,patch);
    feedback=id;
    refresh();
    void flush();
  }
  async function flush(){
    if(inFlight||!Object.keys(pending).length)return;
    inFlight=pending;pending={};
    const id=feedback;
    try{
      stored=await rpc<CaptionLayout>('caption:save',{patch:inFlight});
      loaded=true;
      if(!custom.hasAttribute('aria-invalid'))status(id,id==='reading-feedback'?'字幕原文显示已更新。':'已保存，已同步至视频字幕。','success');
    }catch(error){status(id,(error as Error).message,'error');}
    finally{inFlight=undefined;refresh();void flush();}
  }
  chrome.storage.onChanged.addListener((changes,area)=>{
    if(area!=='local'||!changes.captionLayout)return;
    loaded=true;
    stored=normalizeCaption(changes.captionLayout.newValue);
    refresh();
  });
  refresh();
  void rpc<CaptionLayout>('caption:get').then(layout=>{
    if(!loaded){stored=layout;refresh();}
  }).catch(error=>status('caption-feedback',error.message,'error'));
}
