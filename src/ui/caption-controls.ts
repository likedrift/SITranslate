import {resolveCaption,type CaptionLayout} from '../core/caption-layout';
import {CAPTION_FONT_STACKS,CAPTION_PRESETS,matchCaptionPreset} from '../core/caption-style';
import {el} from './client';

export function captionControls(prefix:string,save:(patch:Partial<CaptionLayout>)=>void){
  const presets=el(prefix+'presets');
  const buttons=CAPTION_PRESETS.map(preset=>{
    const button=document.createElement('button');
    button.type='button';
    button.className='preset-chip';
    button.dataset.captionPreset=preset.id;
    button.textContent=preset.name;
    button.title=preset.description;
    button.addEventListener('click',()=>save(preset.patch));
    presets.append(button);
    return button;
  });
  const fields=[
    ['font-family','fontFamily',{...Object.fromEntries(Object.entries(CAPTION_FONT_STACKS).map(([key,font])=>[key,font.name])),custom:'自定义本地字体'}],
    ['bg-shape','bgShape',{fit:'贴字自适应',line:'逐行贴字',bar:'通栏卡片'}],
    ['edge','textEdge',{none:'无',shadow:'柔和阴影',outline:'清晰描边','heavy-outline':'重度描边',raised:'立体浮雕'}]
  ] as const;
  for(const [id,key,items] of fields){
    const select=el<HTMLSelectElement>(prefix+id);
    for(const [value,label] of Object.entries(items))select.add(new Option(label,value));
    select.addEventListener('change',()=>save({[key]:select.value}));
  }
  return (layout:CaptionLayout)=>{
    const current=resolveCaption(layout),match=matchCaptionPreset(current);
    for(const button of buttons)button.setAttribute('aria-pressed',String(match===button.dataset.captionPreset));
    for(const [id,key] of fields)el<HTMLSelectElement>(prefix+id).value=current[key];
  };
}
