/** Conservative batching heuristic, not a billing tokenizer. Reserve room for IDs and expanded translations. */
export function estimateOutputTokens(text:string){
  const nonAscii=text.replace(/[\x00-\x7f]/g,'').length;
  return Math.ceil((text.length-nonAscii)/3+nonAscii*1.5)+16;
}

/** UUID v4 generator that works in both secure (HTTPS/extension) and non-secure (HTTP) page contexts. */
export function randomId():string{
  const c=globalThis.crypto;
  if(c&&typeof c.randomUUID==='function')return c.randomUUID();
  if(c&&typeof c.getRandomValues==='function'){
    const bytes=new Uint8Array(16);
    c.getRandomValues(bytes);
    bytes[6]=(bytes[6]&0x0f)|0x40;
    bytes[8]=(bytes[8]&0x3f)|0x80;
    const hex=[...bytes].map(b=>b.toString(16).padStart(2,'0')).join('');
    return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2,10)}-${Math.random().toString(36).slice(2,10)}`;
}
