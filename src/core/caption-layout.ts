export interface CaptionPosition {x:number;y:number}
export interface CaptionSize {width:number;height:number}
export interface CaptionBox {left:number;top:number;width:number;height:number}
export type CaptionCorner='nw'|'ne'|'sw'|'se';
export type CaptionStyle='glass'|'minimal'|'solid';
export type CaptionReadingMode='sentence'|'balanced'|'live';
export type CaptionFontFamily='system'|'sans'|'rounded'|'serif'|'kai'|'mono'|'custom';
export type CaptionFontWeight=400|500|600|700;
export type CaptionTextEdge='none'|'shadow'|'outline'|'heavy-outline'|'raised';
export type CaptionBgShape='fit'|'bar'|'line';
export type CaptionBilingualOrder='source-first'|'target-first';
export type CaptionTextAlign='auto'|'center'|'left';

export interface CaptionLayout {
  fontSize:number;width:number;opacity:number;mode:'video'|'screen';locked:boolean;showOriginal:boolean;
  readingMode?:CaptionReadingMode;style?:CaptionStyle;
  normal?:CaptionPosition;fullscreen?:CaptionPosition;normalSize?:CaptionSize;fullscreenSize?:CaptionSize;
  fontFamily?:CaptionFontFamily;customFont?:string;sourceScale?:number;fontWeight?:CaptionFontWeight;
  textColor?:string;sourceColor?:string;textEdge?:CaptionTextEdge;edgeColor?:string;
  bgShape?:CaptionBgShape;bgColor?:string;bilingualOrder?:CaptionBilingualOrder;textAlign?:CaptionTextAlign;lineHeight?:number;
}
export const CAPTION_APPEARANCE_KEYS=[
  'fontFamily','customFont','sourceScale','fontWeight','textColor','sourceColor','textEdge','edgeColor',
  'bgShape','bgColor','bilingualOrder','textAlign','lineHeight'
] as const satisfies readonly (keyof CaptionLayout)[];
type ResolvedCaption=CaptionLayout & Required<Pick<CaptionLayout,typeof CAPTION_APPEARANCE_KEYS[number]|'style'|'readingMode'>>;
export const DEFAULT_CAPTION:ResolvedCaption={
  fontSize:22,width:68,opacity:.78,mode:'video',locked:false,showOriginal:true,readingMode:'sentence',style:'glass',
  fontFamily:'system',customFont:'',sourceScale:.84,fontWeight:600,textColor:'#ffffff',sourceColor:'#f1f5f9',
  textEdge:'outline',edgeColor:'#000000',bgShape:'fit',bgColor:'#101114',bilingualOrder:'source-first',textAlign:'center',lineHeight:1.48
};
export const CAPTION_FONT_MIN=14,CAPTION_FONT_MAX=48;

// Resolve legacy and explicitly undefined optional fields without rewriting storage.
export function resolveCaption(layout:CaptionLayout):ResolvedCaption{
  const result={...DEFAULT_CAPTION,...layout};
  for(const key of [...CAPTION_APPEARANCE_KEYS,'style','readingMode'] as const){
    if(layout[key]===undefined)Object.assign(result,{[key]:DEFAULT_CAPTION[key]});
  }
  return result;
}
export function validCustomFont(value:unknown):value is string{
  return typeof value==='string'&&value.length<=80&&(value===''||value.split(',').every(name=>
    name.trim().length>0&&/^[\p{L}\p{Nd}〇 _-]+$/u.test(name)));
}
// Old captionLayout rows may omit showOriginal or store the overlay flag as bilingual. Map once; leave unrelated invalid rows untouched.
export function migrateCaption(raw:unknown):CaptionLayout|undefined{
  if(!raw||typeof raw!=='object')return;
  const record=raw as Record<string,unknown>;
  if(!('bilingual' in record)&&typeof record.showOriginal==='boolean')return;
  const bilingual=record.bilingual;
  const showOriginal=typeof record.showOriginal==='boolean'?record.showOriginal:typeof bilingual==='boolean'?bilingual:DEFAULT_CAPTION.showOriginal;
  const next={...record,showOriginal} as CaptionLayout&{bilingual?:unknown};
  delete next.bilingual;
  try{validateCaption(next);return next;}catch{return;}
}
export function normalizeCaption(raw:unknown):CaptionLayout{
  const migrated=migrateCaption(raw);
  if(migrated)return migrated;
  try{validateCaption(raw as CaptionLayout);return raw as CaptionLayout;}catch{return structuredClone(DEFAULT_CAPTION);}
}
export function validateCaption(s:CaptionLayout){
  if(s?.readingMode!==undefined&&!['sentence','balanced','live'].includes(s.readingMode))throw new Error('字幕阅读模式无效。');
  if(s?.style!==undefined&&!['glass','minimal','solid'].includes(s.style))throw new Error('字幕外观风格无效。');
  if(s?.fontFamily!==undefined&&!['system','sans','rounded','serif','kai','mono','custom'].includes(s.fontFamily))throw new Error('字幕字体无效。');
  if(s?.customFont!==undefined&&!validCustomFont(s.customFont))throw new Error('请用英文逗号分隔本地字体名，仅支持文字、数字、空格、连字符和下划线，最多 80 个字符。');
  if(s?.fontWeight!==undefined&&![400,500,600,700].includes(s.fontWeight))throw new Error('字幕字重无效。');
  if(s?.sourceScale!==undefined&&(!Number.isFinite(s.sourceScale)||s.sourceScale<.6||s.sourceScale>1))throw new Error('字幕原文比例无效。');
  if(s?.lineHeight!==undefined&&(!Number.isFinite(s.lineHeight)||s.lineHeight<1.2||s.lineHeight>1.8))throw new Error('字幕行距无效。');
  if(s?.textEdge!==undefined&&!['none','shadow','outline','heavy-outline','raised'].includes(s.textEdge))throw new Error('字幕描边无效。');
  if(s?.bgShape!==undefined&&!['fit','bar','line'].includes(s.bgShape))throw new Error('字幕背景形态无效。');
  if(s?.bilingualOrder!==undefined&&!['source-first','target-first'].includes(s.bilingualOrder))throw new Error('字幕双语顺序无效。');
  if(s?.textAlign!==undefined&&!['auto','center','left'].includes(s.textAlign))throw new Error('字幕对齐方式无效。');
  for(const color of [s?.textColor,s?.sourceColor,s?.edgeColor,s?.bgColor]){
    if(color!==undefined&&(typeof color!=='string'||!/^#[0-9a-fA-F]{6}$/.test(color)))throw new Error('字幕颜色必须是六位十六进制色值。');
  }
  if(!s||!Number.isFinite(s.fontSize)||s.fontSize<CAPTION_FONT_MIN||s.fontSize>CAPTION_FONT_MAX||!Number.isFinite(s.width)||s.width<35||s.width>95||!Number.isFinite(s.opacity)||s.opacity<.1||s.opacity>1||!['video','screen'].includes(s.mode)||typeof s.locked!=='boolean'||typeof s.showOriginal!=='boolean')throw new Error('字幕显示设置无效。');
  for(const p of [s.normal,s.fullscreen])if(p!==undefined&&(!p||!Number.isFinite(p.x)||!Number.isFinite(p.y)||p.x<0||p.x>1||p.y<0||p.y>1))throw new Error('字幕位置无效。');
  for(const size of [s.normalSize,s.fullscreenSize])if(size!==undefined&&(!size||!Number.isFinite(size.width)||!Number.isFinite(size.height)||size.width<=0||size.width>1||size.height<=0||size.height>1))throw new Error('字幕尺寸无效。');
}
export const clamp=(n:number,min:number,max:number)=>Math.max(min,Math.min(max,n));
export function captionBounds(rect:{left:number;top:number;right:number;bottom:number;width:number;height:number},vw:number,vh:number,layout:CaptionLayout,height:number,full=false){
  const screen=layout.mode==='screen',left=screen?8:clamp(rect.left+8,8,Math.max(8,vw-40)),right=screen?vw-8:clamp(rect.right-8,left+24,vw-8);
  const top=screen?32:clamp(rect.top+28,32,Math.max(32,vh-height-8)),bottom=screen?vh-8:clamp(rect.bottom-8,Math.min(vh-8,top+height),vh-8);
  const areaWidth=Math.max(1,right-left),areaHeight=Math.max(1,bottom-top),size=full?layout.fullscreenSize:layout.normalSize;
  const width=clamp(size?areaWidth*size.width:(screen?vw:rect.width)*layout.width/100,Math.min(240,areaWidth),areaWidth),rangeX=Math.max(0,areaWidth-width),rangeY=Math.max(0,areaHeight-height);
  const p=full?layout.fullscreen:layout.normal;
  return {width,height:size?areaHeight*size.height:0,left:left+rangeX*(p?.x??.5),top:top+rangeY*(p?.y??.85),originX:left,originY:top,areaWidth,areaHeight,rangeX,rangeY};
}
// Keep the opposite corner fixed, clamp to the available area, and never crop content.
export function resizeCaptionBox(box:CaptionBox,area:CaptionBox,corner:CaptionCorner,dx:number,dy:number,minWidth=240,minHeight=48):CaptionBox{
  const right=box.left+box.width,bottom=box.top+box.height,west=corner.includes('w'),north=corner.includes('n');
  const left=west?clamp(box.left+dx,area.left,right-Math.min(minWidth,box.width)):box.left;
  const top=north?clamp(box.top+dy,area.top,bottom-Math.min(minHeight,box.height)):box.top;
  const endX=west?right:clamp(right+dx,box.left+Math.min(minWidth,box.width),area.left+area.width);
  const endY=north?bottom:clamp(bottom+dy,box.top+Math.min(minHeight,box.height),area.top+area.height);
  return {left,top,width:endX-left,height:endY-top};
}
// Width is the committed box size. Height stays min-height padding so a taller box does not crop or reflow the opposite corner.
export function scaleCaptionFont(baseFont:number,baseWidth:number,nextWidth:number){
  const scale=Number.isFinite(nextWidth)&&nextWidth>0?nextWidth/Math.max(1,baseWidth):1;
  return clamp(Math.round(baseFont*(Number.isFinite(scale)&&scale>0?scale:1)),CAPTION_FONT_MIN,CAPTION_FONT_MAX);
}
export function captionGestureLayout(layout:CaptionLayout,drag:{full:boolean;corner?:CaptionCorner;box:CaptionBox;area:CaptionBox;dx:number;dy:number;minWidth?:number;minHeight:number}):CaptionLayout{
  const minWidth=drag.minWidth??240,b=drag.corner?resizeCaptionBox(drag.box,drag.area,drag.corner,drag.dx,drag.dy,minWidth,drag.minHeight):{...drag.box,left:clamp(drag.box.left+drag.dx,drag.area.left,drag.area.left+Math.max(0,drag.area.width-drag.box.width)),top:clamp(drag.box.top+drag.dy,drag.area.top,drag.area.top+Math.max(0,drag.area.height-drag.box.height))};
  const key=drag.full?'fullscreen':'normal';
  const next:CaptionLayout={...layout,[key]:{x:clamp((b.left-drag.area.left)/Math.max(1,drag.area.width-b.width),0,1),y:clamp((b.top-drag.area.top)/Math.max(1,drag.area.height-b.height),0,1)}};
  if(!drag.corner)return next;
  next[drag.full?'fullscreenSize':'normalSize']={width:clamp(b.width/drag.area.width,.001,1),height:clamp(b.height/drag.area.height,.001,1)};
  next.fontSize=scaleCaptionFont(layout.fontSize,drag.box.width,b.width);
  return next;
}
export function captionGeometryPatch(context:string,position:CaptionPosition|undefined,size:CaptionSize|undefined,fontSize?:number):Partial<CaptionLayout>{
  if(context!=='normal'&&context!=='fullscreen')throw new Error('字幕位置类型无效。');
  const patch:Partial<CaptionLayout>=context==='fullscreen'?{fullscreen:position,fullscreenSize:size}:{normal:position,normalSize:size};
  if(fontSize!==undefined)patch.fontSize=fontSize;
  return patch;
}
// Live tools and page controls stay mounted, but the panel itself is closed until the corner menu is opened.
export function captionChrome(open:boolean,live:boolean,pageCount:number){
  const pager=pageCount>1,tools=live,toggle=pager||tools;
  return {toggle,menu:open&&toggle,pager,tools};
}
export const captionParagraph=(text:string)=>text.includes('\n')||Array.from(text).length>24;
// Estimate wrapped rows in ems. Explicit line breaks consume a whole row.
// Keep original text boundaries, so manual review can always reach the end.
export function captionPages(text:string,columns=44,rows=1){
  columns=Math.max(1,Math.floor(columns));
  const chars=Array.from(text.trim()),pages:string[]=[];
  let start=0;
  while(start<chars.length){
    let end=start,used=0,line=1,stop=-1;
    for(;end<chars.length;end++){
      const c=chars[end],width=/^[\x00-\x7f]$/.test(c) ? .58 : 1;
      if(c==='\n'||used+width>columns){
        if(line===rows)break;
        line++;used=0;
      }
      if(c!=='\n')used+=width;
      if(line===rows&&used>=columns*.5&&/[。！？!?、，,；;\s]/.test(c))stop=end+1;
    }
    if(end<chars.length&&stop>start)end=stop;
    const page=chars.slice(start,end).join('').trim();
    if(page)pages.push(page);
    start=end;
    while(start<chars.length&&/\s/.test(chars[start]))start++;
  }
  return pages.length?pages:[''];
}
export function captionPlan(layout:CaptionLayout,width:number,height:number){
  const {fontSize,sourceScale,showOriginal,lineHeight,bgShape}=resolveCaption(layout);
  const inset=bgShape==='bar'?34:bgShape==='line'?30:40;
  const columns=Math.max(1,Math.floor((width-inset)/fontSize));
  const sourceColumns=Math.max(1,Math.floor((width-inset)/(fontSize*sourceScale)));
  const row=fontSize*lineHeight;
  const rows=clamp(Math.floor((height-32)/(row*(showOriginal?1+sourceScale:1))),1,4);
  // Reuse line breaks for the current cue and its neighbours between paints.
  const cache=new Map<string,string[]>();
  const pages=(text:string,cols:number,height:number)=>{
    const key=cols+'-'+height+'-'+text;
    const known=cache.get(key);
    if(known)return known;
    const split=captionPages(text,cols,height);
    cache.set(key,split);
    if(cache.size>24)cache.delete(cache.keys().next().value!);
    return split;
  };
  const target=(text:string)=>pages(text,columns,rows);
  const source=(text:string)=>pages(text,sourceColumns,rows);
  type Cue={source:string;text:string};
  const count=(cue:Cue)=>Math.max(target(cue.text).length,showOriginal?source(cue.source).length:1);
  const capacity=(main:Cue,older:Cue[])=>{
    const lines=(text:string,cols:number)=>Math.min(rows,pages(text,cols,1).length);
    let used=24+row*lines(main.text,columns);
    if(showOriginal)used+=4+row*sourceScale*lines(main.source,sourceColumns);
    const historyColumns=Math.max(1,Math.floor((width-inset)/(fontSize*.84)));
    let n=0;
    for(const cue of older){
      if(count(cue)>1)break;
      const extra=pages(cue.text,historyColumns,1).length;
      if(extra>2||used+4+extra*row*.84>height)break;
      used+=4+extra*row*.84;n++;
    }
    return n;
  };
  return {columns,sourceColumns,rows,target,source,count,capacity};
}
