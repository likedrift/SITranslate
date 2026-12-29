import type { Profile, TranslationInput, TranslationResult, Segment } from './types';
import {isLiveSubtitle} from './live-translate';
export interface CacheEntry { key:string; texts:string[]; bytes:number; time:number }
export class TranslationCache {
  private entries = new Map<string,CacheEntry>();
  private bytes = 0;
  constructor(private limit=4*1024*1024) {}
  load(items:CacheEntry[]) {for(const item of items) if(item && typeof item.key==='string' && Array.isArray(item.texts) && item.texts.every(t=>typeof t==='string'))this.put(item.key,item.texts);}
  get(key:string,input:TranslationInput):TranslationResult|undefined {
    const entry=this.entries.get(key),segments=input.blocks.flatMap(b=>b.segments);
    if(!entry || entry.texts.length!==segments.length)return;
    this.entries.delete(key);this.entries.set(key,entry);
    return {segments:segments.map((s,i)=>({id:s.id,text:entry.texts[i]})),cached:true,usage:{input:0,output:0,estimatedCost:0}};
  }
  put(key:string,texts:string[]) {
    const bytes=new TextEncoder().encode(JSON.stringify({key,texts})).byteLength;
    if(bytes>this.limit)return;
    const old=this.entries.get(key);if(old){this.bytes-=old.bytes;this.entries.delete(key);}
    this.entries.set(key,{key,texts,bytes,time:Date.now()});this.bytes+=bytes;
    while(this.bytes>this.limit){const first=this.entries.keys().next().value!;this.bytes-=this.entries.get(first)!.bytes;this.entries.delete(first);}
  }
  clear(){this.entries.clear();this.bytes=0;}
  snapshot(){return [...this.entries.values()];}
  size(){return {bytes:this.bytes,entries:this.entries.size};}
  lookupBlocks(profile:Profile,input:TranslationInput) {
    const keys=input.blocks.map(block=>cacheKeySync(profile,{...input,blocks:[block]}));
    const segments:Segment[]=[],missing:TranslationInput['blocks']=[];
    input.blocks.forEach((block,i)=>{
      const hit=this.get(keys[i],{...input,blocks:[block]});
      if(hit)segments.push(...hit.segments);else missing.push(block);
    });
    return {keys,segments,missing};
  }
  putBlocks(keys:string[],input:TranslationInput,result:TranslationResult) {
    const output=new Map(result.segments.map(segment=>[segment.id,segment.text]));
    input.blocks.forEach((block,i)=>{
      if(block.segments.every(segment=>output.has(segment.id)))this.put(keys[i],block.segments.map(segment=>output.get(segment.id)!));
    });
  }
}
// Preserve the Promise-based API for callers outside the hot path.
export async function cacheKey(profile:Profile,input:TranslationInput) {
  return cacheKeySync(profile,input);
}
export function cacheKeySync(profile:Profile,input:TranslationInput) {
  const glossary=isLiveSubtitle(input)&&typeof input.glossary==='string'&&input.glossary?input.glossary:undefined;
  const sceneContext=typeof input.sceneContext==='string'&&input.sceneContext.trim()?input.sceneContext.trim():undefined;
  const value=JSON.stringify({version:4,profile:profile.id,type:profile.type,endpoint:profile.baseUrl,model:profile.model,
    json:profile.jsonMode,thinking:profile.disableThinking,target:input.target,kind:input.kind,
    ...(isLiveSubtitle(input)?{live:2,stream:profile.stream}:{}),
    ...(glossary?{glossary}:{}),
    ...(sceneContext?{sceneContext}:{}),
    blocks:input.blocks.map(b=>({context:b.context,texts:b.segments.map(s=>s.text)}))});
  // Four mixed 32-bit lanes for an ephemeral cache fingerprint, never for authentication.
  let a=0x9e3779b9,b=0x243f6a88,c=0xb7e15162,d=0x85a308d3;
  for(let i=0;i<value.length;i++){
    const x=value.charCodeAt(i);
    a=b^Math.imul(a^x,0x85ebca77);
    b=c^Math.imul(b^x,0xc2b2ae3d);
    c=d^Math.imul(c^x,0x27d4eb2f);
    d=a^Math.imul(d^x,0x165667b1);
  }
  return [a,b,c,d].map(x=>(x>>>0).toString(16).padStart(8,'0')).join('');
}
