import type {computeCaptionPresentation} from './core/caption-style';

// Static rules only. Both the isolated video overlay and the settings stage mount this same view.
const captionCSS=`
.caption{position:relative;display:flex;align-items:center;justify-content:center;box-sizing:border-box;min-width:0;
  border:1px solid transparent;border-radius:12px;text-align:center;text-wrap:balance;white-space:pre-line;overflow-wrap:anywhere}
.caption:is([data-align=left],[data-align=auto][data-paragraph=true]){text-align:left;justify-content:flex-start;text-wrap:pretty}
.caption .surface{box-sizing:border-box;min-width:0;width:100%;max-width:100%}
.caption[data-bg-shape=bar]{padding:10px 16px}
.caption[data-bg-shape=fit] .surface{display:inline-block;width:fit-content;padding:10px 18px;border-radius:12px;border:1px solid transparent}
.caption[data-bg-shape=line]{padding:10px 4px}
.caption[data-bg-shape=line] .line-chip{display:inline;box-decoration-break:clone;-webkit-box-decoration-break:clone;
  padding:2px 10px;border-radius:6px;background:var(--caption-bg);backdrop-filter:var(--caption-blur)}
.caption .content{display:flex;flex-direction:column;gap:4px;min-width:0}
.caption :is(.prev-line,.source,.target){paint-order:stroke fill;-webkit-text-stroke:var(--caption-stroke);text-shadow:var(--caption-shadow)}
.caption :is(.prev-line,.source){font-size:var(--source-size);font-weight:var(--source-weight);color:var(--source-color)}
.caption .prev-line{opacity:.6}
.caption .prev-line.shared{opacity:.9;font-size:.88em;font-weight:500}
.caption .source .draft{opacity:.62}
.caption :is(.source,.target):has(> .line-chip:empty){display:none}
.caption[data-order=target-first] .source{order:1}
.caption[data-bg-shape=bar],.caption[data-bg-shape=fit] .surface{
  background:var(--caption-bg);backdrop-filter:var(--caption-blur);border-color:var(--caption-border);box-shadow:var(--caption-box-shadow)}
`;

export function createCaptionView(){
  const style=document.createElement('style');
  style.textContent=captionCSS;
  function div(name:string){
    const node=document.createElement('div');
    node.className=name;
    return node;
  }
  function line(name:string){
    const row=div(name),chip=document.createElement('span');
    chip.className='line-chip';
    row.append(chip);
    return row;
  }
  const card=div('caption'),surface=div('surface'),content=div('content');
  const previous=line('prev-line'),source=line('source'),target=line('target');
  previous.hidden=true;
  content.append(previous,source,target);
  surface.append(content);
  card.append(surface);
  return {style,card,content,previous,source,target};
}

// Shadow DOM also sees @font-face registrations from the enclosing site. A matching
// name could start a network request even though our stack contains no URLs.
function localFontStack(stack:string){
  if(!document.fonts?.size)return stack;
  const name=(family:string)=>family.trim().replace(/^["']|["']$/g,'').replace(/ +/g,' ').toLowerCase();
  const registered=new Set<string>();
  document.fonts.forEach(face=>registered.add(name(face.family)));
  // Only controlled stacks and validated, individually quoted names reach this point.
  return stack.split(', ').filter(family=>!registered.has(name(family))).join(', ')||'system-ui';
}

export function applyCaptionPresentation(card:HTMLElement,p:ReturnType<typeof computeCaptionPresentation>){
  Object.assign(card.dataset,{bgShape:p.bgShape,style:p.style,order:p.bilingualOrder,align:p.textAlign,edge:p.textEdge});
  Object.assign(card.style,{fontFamily:localFontStack(p.fontFamily),fontSize:p.fontSizePx+'px',fontWeight:String(p.fontWeight),
    lineHeight:String(p.lineHeight),color:p.textColor});
  const vars={
    '--source-size':p.sourceScale+'em','--source-weight':String(p.sourceWeight),'--source-color':p.sourceColor,
    '--caption-stroke':p.webkitTextStroke,'--caption-shadow':p.textShadow,'--caption-bg':p.background,
    '--caption-blur':p.backdropFilter,'--caption-border':p.borderColor,'--caption-box-shadow':p.boxShadow
  };
  for(const [name,value] of Object.entries(vars))card.style.setProperty(name,value);
}
