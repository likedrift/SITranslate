import {clamp,resolveCaption,validCustomFont,type CaptionLayout,type CaptionTextEdge} from './caption-layout';

export const CAPTION_FONT_STACKS={
  system:{name:'系统默认',css:'"PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", "Hiragino Sans GB", "Segoe UI", -apple-system, BlinkMacSystemFont, "Noto Sans CJK SC", system-ui, sans-serif'},
  sans:{name:'现代黑体',css:'"HarmonyOS Sans SC", "MiSans", "Source Han Sans SC", "Noto Sans CJK SC", "Noto Sans SC", "PingFang SC", "Microsoft YaHei UI", "Helvetica Neue", Arial, sans-serif'},
  rounded:{name:'柔和圆体',css:'"YouYuan", "Hiragino Maru Gothic ProN", "PingFang SC", "SF Pro Rounded", "Arial Rounded MT Bold", "Microsoft YaHei UI", ui-rounded, sans-serif'},
  serif:{name:'电影衬线',css:'"Source Han Serif SC", "Noto Serif CJK SC", "Songti SC", "STSong", "SimSun", "Yu Mincho", Georgia, "Times New Roman", serif'},
  kai:{name:'温润楷体',css:'"LXGW WenKai", "Kaiti SC", "STKaiti", "KaiTi", "FangSong", "Hiragino Mincho ProN", serif'},
  mono:{name:'清晰等宽',css:'"JetBrains Mono", "Cascadia Mono", "SFMono-Regular", Consolas, Menlo, "PingFang SC", "Microsoft YaHei UI", monospace'}
};
export function resolveCaptionFontFamily({fontFamily='system',customFont}:CaptionLayout){
  const fallback=CAPTION_FONT_STACKS.system.css;
  if(fontFamily!=='custom')return CAPTION_FONT_STACKS[fontFamily]?.css??fallback;
  if(!validCustomFont(customFont)||!customFont.trim())return fallback;
  return [...customFont.split(',').map(name=>'"'+name.trim()+'"'),fallback].join(', ');
}

export const CAPTION_PRESETS:{id:string;name:string;description:string;patch:Partial<CaptionLayout>}[]=[
  {id:'cinema-glass',name:'通透磨砂',description:'默认 · 轻磨砂与细描边',patch:{
    style:'glass',bgShape:'fit',bgColor:'#101114',opacity:.78,textColor:'#f8fafc',sourceColor:'#d4d9e2',textEdge:'outline',edgeColor:'#000000',fontFamily:'system',fontWeight:600,sourceScale:.78,lineHeight:1.48}},
  {id:'netflix-outline',name:'无框描边',description:'影院风 · 金黄字幕与深色重描边',patch:{
    style:'minimal',bgShape:'fit',textColor:'#ffd54f',sourceColor:'#f8fafc',textEdge:'heavy-outline',edgeColor:'#000000',fontFamily:'sans',fontWeight:700,sourceScale:.78,lineHeight:1.45}},
  {id:'youtube-classic',name:'经典黑底',description:'逐行 · 每行文字独立铺底',patch:{
    style:'solid',bgShape:'line',bgColor:'#000000',opacity:.84,textColor:'#ffffff',sourceColor:'#d1d5db',textEdge:'shadow',edgeColor:'#000000',fontFamily:'sans',fontWeight:600,sourceScale:.8,lineHeight:1.5}},
  {id:'bilingual-focus',name:'双语分色',description:'学习 · 浅蓝原文与白色译文',patch:{
    style:'solid',bgShape:'fit',bgColor:'#0f172a',opacity:.86,textColor:'#ffffff',sourceColor:'#93c5fd',textEdge:'outline',edgeColor:'#020617',fontFamily:'system',fontWeight:600,sourceScale:.86,lineHeight:1.52}},
  {id:'high-contrast',name:'高对比',description:'无障碍 · 黑色通栏与亮黄粗体',patch:{
    style:'solid',bgShape:'bar',bgColor:'#000000',opacity:.94,textColor:'#ffe55c',sourceColor:'#ffffff',textEdge:'outline',edgeColor:'#000000',fontFamily:'sans',fontWeight:700,sourceScale:.84,lineHeight:1.5}}
];
export function matchCaptionPreset(layout:CaptionLayout){
  const current=resolveCaption(layout);
  return CAPTION_PRESETS.find(({patch})=>Object.entries(patch).every(([key,value])=>current[key as keyof CaptionLayout]===value))?.id;
}
export const CAPTION_TEXT_COLORS=['#ffffff','#f8fafc','#ffd54f','#fde68a','#93c5fd','#6ee7b7','#f9a8d4','#111827'];
export const CAPTION_BG_COLORS=['#000000','#101114','#0f172a','#1c1917','#06281e','#f8fafc'];
export const CAPTION_EDGE_COLORS=['#000000','#0f172a','#ffffff','#1f2937'];

function rgb(hex:string){return [1,3,5].map(i=>parseInt(hex.slice(i,i+2),16));}
function luminance(channels:number[]){
  const [r,g,b]=channels.map(n=>n/255).map(c=>c<=.04045?c/12.92:((c+.055)/1.055)**2.4);
  return .2126*r+.7152*g+.0722*b;
}
function edgeEffect(edge:CaptionTextEdge,color:string){
  const ink=(alpha:number)=>`rgba(${rgb(color).join(',')},${alpha})`;
  let webkitTextStroke='0px transparent',textShadow='none';
  switch(edge){
    case 'outline':
      webkitTextStroke=`max(1.6px, 0.09em) ${color}`;
      textShadow=`0 2px 4px ${ink(.58)}`;
      break;
    case 'heavy-outline':
      webkitTextStroke=`max(2.8px, 0.15em) ${color}`;
      textShadow=`-1px 0 1px ${color}, 1px 0 1px ${color}, 0 -1px 1px ${color}, 0 1px 1px ${color}, 0 3px 6px ${ink(.8)}`;
      break;
    case 'shadow':textShadow=`0 1px 2px ${ink(.9)}, 0 2px 8px ${ink(.65)}`;break;
    case 'raised':textShadow=`0 -1px 0 rgba(255,255,255,.45), 0 1px 0 ${color}, 0 2px 0 ${color}, 0 3px 4px ${ink(.7)}`;break;
  }
  return {webkitTextStroke,textShadow};
}

export function computeCaptionPresentation(layout:CaptionLayout){
  const s=resolveCaption(layout);
  const {fontSize,fontWeight,sourceScale,lineHeight,textColor,sourceColor,edgeColor,textEdge,bilingualOrder,textAlign,bgShape,style}=s;
  const op=clamp(s.opacity,.1,1),channels=rgb(s.bgColor),light=luminance(channels)>.45;
  const glass=style==='glass',minimal=style==='minimal';
  const blur=Math.round(18*(1-op**3));
  const border=light?'0,0,0':'255,255,255';
  return {
    fontFamily:resolveCaptionFontFamily(s),fontSizePx:fontSize,fontWeight,sourceWeight:Math.max(400,fontWeight-200),
    sourceScale,lineHeight,textColor,sourceColor,edgeColor,textEdge,...edgeEffect(textEdge,edgeColor),
    background:minimal?'transparent':`rgba(${channels.join(',')},${op})`,
    backdropFilter:glass&&blur>0?`blur(${blur}px) saturate(1.15)`:'none',
    borderColor:glass?`rgba(${border},${(.06+op*.1).toFixed(2)})`:'transparent',
    boxShadow:glass?`0 6px 20px rgba(0,0,0,${(op*(light?.22:.42)).toFixed(2)})`:'none',
    bilingualOrder,textAlign,bgShape,style
  };
}

export function evaluateCaptionReadability(layout:CaptionLayout){
  const s=resolveCaption(layout),fg=luminance(rgb(s.textColor));
  const contrast=(bg:number)=>(Math.max(fg,bg)+.05)/(Math.min(fg,bg)+.05);
  const outlined=s.textEdge==='outline'||s.textEdge==='heavy-outline';
  let ratio:number;
  if(s.style==='minimal'){
    // Only a continuous stroke provides a known adjacent color on unbounded video.
    ratio=outlined?contrast(luminance(rgb(s.edgeColor))):1;
  }else{
    const bg=rgb(s.bgColor);
    const mixed=(video:number)=>luminance(bg.map(n=>n*s.opacity+video*(1-s.opacity)));
    const dark=mixed(0),light=mixed(255);
    // An intermediate frame may match the foreground exactly.
    ratio=contrast(clamp(fg,dark,light));
  }
  const level=ratio>=7?'AAA':ratio>=4.5?'AA':'low';
  const summary=level==='low'?'对比度偏低':s.style==='minimal'?'描边增强可读':level==='AAA'?'极佳':'良好';
  return {ratio,level,summary} as const;
}
