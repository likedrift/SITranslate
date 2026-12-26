// Decode only the expected first segment's text, never JSON scaffolding or reasoning.
export function streamSegment(raw:string,id:string,max=6000):string|undefined{
  const match=raw.match(/^\s*(?:```(?:json)?\s*)?\{\s*"segments"\s*:\s*\[\s*\{/);if(!match)return;
  let offset=match[0].length,foundId:string|undefined,foundText:string|undefined;const seen=new Set<string>();
  const space=()=>{while(/\s/.test(raw[offset]??'')&&offset<raw.length)offset++;};
  function string(){if(raw[offset++]!=='"')return;let value='';
    while(offset<raw.length){let c=raw[offset++];if(c==='"')return {value,complete:true};if(c<' ')return;
      if(c==='\\'){const escape=raw[offset++];if(!escape)break;if(escape==='u'){const hex=raw.slice(offset,offset+4);if(hex.length<4)break;if(!/^[0-9a-f]{4}$/i.test(hex))return;c=String.fromCharCode(parseInt(hex,16));offset+=4;}else{const escapes:Record<string,string>={'"':'"','\\':'\\','/':'/','b':'\b','f':'\f','n':'\n','r':'\r','t':'\t'};if(!(escape in escapes))return;c=escapes[escape];}}
      value+=c;if(value.length>max)return;
    }return {value:value.replace(/[\uD800-\uDBFF]$/,''),complete:false};
  }
  while(offset<raw.length){space();const key=string();if(!key?.complete||!['id','text'].includes(key.value)||seen.has(key.value))return;seen.add(key.value);space();if(raw[offset++]!==':')return;space();const v=string();if(!v)return;
    if(key.value==='id'){if(!v.complete)return;foundId=v.value;}else foundText=v.value;
    if(foundId===id&&foundText!==undefined)return foundText;if(foundId!==undefined&&foundId!==id)return;if(!v.complete)return;
    space();if(raw[offset++]!==',')return;
  }
}

/** Strip optional leaked <think>...</think> blocks from streaming/plain model outputs. */
function stripThinkBlocks(raw:string,allowUnclosed:boolean):string|undefined{
  let s=raw;
  while(true){
    const start=s.search(/<think>/i);
    if(start<0)break;
    const closing=/<\/think>/ig;
    closing.lastIndex=start+7;
    const end=closing.exec(s)?.index??-1;
    if(end<0){
      if(!allowUnclosed)return s.slice(0,start);
      // Still inside an unclosed reasoning block: suppress until </think> closes.
      const before=s.slice(0,start).trim();
      return before?before:undefined;
    }
    s=s.slice(0,start)+s.slice(end+8);
  }
  return s;
}

/** Strip reasoning before choosing between plain text and structured fallback.
 * A chunk ending halfway through an opening tag is never displayable text. */
export function liveResponseBody(raw:string,partial=false){
  const cleaned=stripThinkBlocks(raw,true)?.trimStart()??'';
  return partial?cleaned.replace(/<t(?:h(?:i(?:n(?:k)?)?)?)?$|<$|(?<!`)`{1,2}$/i,''):cleaned;
}

/**
 * Stream a single live subtitle segment.
 * Supports both zero-scaffolding plain text (first token = first visible char) and JSON fallback
 * (when a model or fixture still returns {"segments":[{"id":"live","text":"..."}]}).
 */
export function streamLiveText(raw:string,id:string,max=6000,allowPlain=false):string|undefined{
  const trimmed=liveResponseBody(raw,true);
  if(!trimmed)return;
  if(!allowPlain||trimmed.startsWith('{')||/^```(?:json)?\s*\{/i.test(trimmed)){
    return streamSegment(trimmed,id,max);
  }
  if(/^```/.test(trimmed)){
    const nl=trimmed.indexOf('\n');
    if(nl<0)return;
  }
  const text=trimmed.replace(/^```(?:[a-z]+)?\s*/i,'').replace(/\s*```$/,'').replace(/^\s+/,'');
  if(!text||text.length>max)return;
  return text.replace(/[\uD800-\uDBFF]$/,'');
}

/** Parse final single-segment plain live translation (rejects empty/oversized/JSON scaffolding). */
export function parseLivePlainText(raw:string,max=6000):string{
  const stripped=stripThinkBlocks(raw,false)??'';
  let text=stripped.trim().replace(/^```(?:[a-z]+)?\s*/i,'').replace(/\s*```$/,'').trim();
  // Unwrap accidental single pair of surrounding quotes added by chatty models.
  if(text.length>=2&&((text.startsWith('"')&&text.endsWith('"'))||(text.startsWith('“')&&text.endsWith('”')))){
    const inner=text.slice(1,-1).trim();
    if(inner&&!inner.includes('"'))text=inner;
  }
  if(!text)throw new Error('模型没有返回有效译文。');
  if(text.length>max)throw new Error('译文片段校验失败，原文已保留。');
  return text;
}
