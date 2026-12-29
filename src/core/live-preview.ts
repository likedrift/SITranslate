export interface LivePreview {itemId:string;fixed:string;draft:string}
interface PreviewPacket {itemId?:unknown;source?:unknown;fixed?:unknown;draft?:unknown}

const clip=(value:unknown,limit:number)=>typeof value==='string'?value.slice(0,limit).replace(/[\uD800-\uDBFF]$/,''):'';
// A draft is a snapshot, not a delta. Keep the last Latin word pending
// until ASR adds a separator or confirms it. Fixed text bypasses this rule.
const wordChar=/[\p{Script=Latin}\p{M}\d'’‐-]/u;
function completeWords(draft:string){
  if(/[\p{Script=Latin}\p{M}\d'’‐-]$/u.test(draft)){
    const chars=Array.from(draft);
    let start=chars.length,latin=false;
    while(start&&wordChar.test(chars[start-1])){
      start--;
      latin||=/\p{Script=Latin}/u.test(chars[start]);
    }
    // Don't flash "don'" or "well-" while the rest of a word is arriving.
    const quoted=chars.at(-1)==="'"&&chars[start]==="'"||chars.at(-1)==='’'&&chars[start-1]==='‘';
    if(latin&&!quoted)draft=chars.slice(0,start).join('');
  }
  return draft.trimEnd();
}

export function updateLivePreview(previous:LivePreview|undefined,packet:PreviewPacket):LivePreview|undefined{
  const itemId=clip(packet.itemId,100);
  const split=typeof packet.fixed==='string';
  let fixed=clip(split?packet.fixed:packet.source,2000);
  let draft=split||!fixed?clip(packet.draft,Math.min(500,2000-fixed.length)):'';
  const snapshot=fixed+draft;
  if(!snapshot.trim())return previous;
  // An incomplete first word still belongs to the new utterance. Only
  // protect the stable prefix against transient regressions of the same item.
  if(itemId&&previous?.itemId===itemId&&previous.fixed.length>fixed.length){
    if(previous.fixed.startsWith(snapshot))return previous;
    if(snapshot.startsWith(previous.fixed)){
      fixed=previous.fixed;
      draft=snapshot.slice(fixed.length);
    }
  }
  draft=completeWords(draft);
  if(!fixed&&!draft&&itemId&&previous?.itemId===itemId)return previous;
  return {itemId,fixed,draft};
}

const boundary=/[。！？!?…，、,；;.\s]/u;

// Measure from the newest word backwards using captionPages' em estimates.
// An extra character should slide the window, never create a fresh page.
export function livePreviewWindow(preview:LivePreview,columns:number,rows:number){
  const chars=Array.from((preview.fixed+preview.draft).trimEnd());
  let start=chars.length;
  const lines=Math.max(1,Math.min(2,rows));
  for(let line=0;line<lines&&start;line++){
    const end=start;
    let width=0;
    while(start&&chars[start-1]!=='\n'){
      width+=chars[start-1].charCodeAt(0)<128 ? .58 : 1;
      if(width>columns)break;
      start--;
    }
    if(!start)break;
    if(chars[start-1]==='\n'){
      if(line+1<lines)start--;
      continue;
    }
    // Move a word crossing the wrap to the preceding row. Exceptionally
    // long unbroken words can still wrap within themselves.
    if(wordChar.test(chars[start-1])&&wordChar.test(chars[start])){
      let i=start;
      while(i<end&&wordChar.test(chars[i]))i++;
      if(i<end&&i-start<=(chars.length-start)/2)start=i;
    }
    if(line+1===lines&&!boundary.test(chars[start-1])&&!wordChar.test(chars[start])){
      // Prefer a nearby phrase boundary, without throwing away the context.
      const limit=start+Math.floor((chars.length-start)/4);
      for(let i=start;i<limit;i++)if(boundary.test(chars[i])){start=i+1;break;}
    }
    while(start<end&&/\s/.test(chars[start]))start++;
  }
  while(start<chars.length&&/\s/.test(chars[start]))start++;
  return {source:chars.slice(start).join(''),draft:Math.min(chars.length-start,Array.from(preview.draft.trimEnd()).length)};
}
