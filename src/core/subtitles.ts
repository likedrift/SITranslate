export interface SubtitleCue {id:string;start:number;end:number;text:string;context:string}
export function cueIndex(cues:ArrayLike<{startTime:number}>,time:number) {
  let low=0,high=cues.length;while(low<high){const mid=(low+high)>>>1;if(cues[mid].startTime<time)low=mid+1;else high=mid;}return low;
}
// Active speakers may predate the prefetch window. Restore track order,
// including ties, before building contexts, painting and sending the batch.
export function nativeCueIndices<T extends {startTime:number;endTime:number}>(cues:ArrayLike<T>,active:ArrayLike<T>|null,time:number,horizon:number){
  const remaining=new Set(Array.from(active??[])),indices:number[]=[];
  const first=Math.max(0,cueIndex(cues,time)-1);
  for(let i=first;i<cues.length&&i<first+12;i++){
    const cue=cues[i];
    if(cue.startTime>horizon&&!remaining.has(cue))break;
    if(remaining.delete(cue)||cue.endTime>time)indices.push(i);
  }
  for(const cue of remaining){
    let i=cueIndex(cues,cue.startTime);
    while(i<cues.length&&cues[i]!==cue&&cues[i].startTime===cue.startTime)i++;
    if(cues[i]===cue)indices.push(i);
  }
  return remaining.size?indices.sort((a,b)=>a-b):indices;
}
export function activeSubtitle(cues:SubtitleCue[],time:number) {
  return cues.filter(c=>c.start<=time&&time<c.end);
}
export function subtitleText(text:string){
  return text.replace(/\s+/g,' ').trim().slice(0,2000).replace(/[\uD800-\uDBFF]$/,'');
}

// A cue and its two neighbours are read every 200 ms. Reparse markup only when
// the underlying cue text changes (some players update cues in place).
export class NativeCaptionText {
  private cache=new Map<VTTCue,{raw:string;text:string}>();
  read(cue:VTTCue){
    const raw=cue.text;
    const cached=this.cache.get(cue);
    if(cached?.raw===raw)return cached.text;
    const text=subtitleText(cue.getCueAsHTML().textContent??'');
    this.cache.set(cue,{raw,text});
    if(this.cache.size>240)this.cache.delete(this.cache.keys().next().value!);
    return text;
  }
  clear(){this.cache.clear();}
}

export interface YouTubePendingLine {text:string;context:string}

const YT_STABLE_MS = 300;
const YT_SENTENCE_MS = 150;
const YT_MAX_WAIT_MS = 750;
const YT_FRAGMENT_MS = 1100;
const YT_END = /[.!?。！？…」』"']\s*$/;
const YT_MAX_CACHE = 240;

function rollingPrefix(prefix:string,text:string){
  if(!text.startsWith(prefix))return false;
  // "No more" extends "No", whereas "Now" is a different word.
  const word=/[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\d]/u;
  return !word.test(prefix.slice(-1))||!word.test(text.charAt(prefix.length));
}
function hasTextOverlap(a:string,b:string){
  if(!a||!b)return false;
  if(a===b||rollingPrefix(a,b)||rollingPrefix(b,a))return true;
  const short=a.length<=b.length?a:b,long=a.length<=b.length?b:a;
  if(long.startsWith(short))return false; // rejected inside a word
  if(short.length>=4&&long.includes(short)){
    const start=long.indexOf(short);
    if(!/[a-z0-9]/i.test(long[start-1]??'')&&rollingPrefix(short,long.slice(start)))return true;
  }
  // Rolling captions often drop leading words while appending new ones.
  const maxCheck=Math.min(a.length,b.length),minOverlap=Math.max(4,Math.floor(short.length*0.35));
  for(let len=maxCheck;len>=minOverlap;len--){
    if(a.endsWith(b.slice(0,len))||b.endsWith(a.slice(0,len)))return true;
  }
  return false;
}

/**
 * Tracks visible YouTube caption lines across rolling/word-by-word updates.
 * Prevents debounce starvation, reuses cached translations per line, and keeps
 * overlapping in-flight translations visible instead of dropping them on drift.
 */
interface Occurrence {id:string;startMs:number;revision:number}
interface QueuedLine extends YouTubePendingLine,Occurrence {}
export class YouTubeCaptionTracker {
  private lines:string[]=[];
  private translations=new Map<string,{text:string;lastVisibleMs:number}>();
  private mediaMs=0;
  private afterSeek=false;
  private failed=new Set<string>();
  private previousLines:string[]=[];
  private visibleSince=new Map<string,number>();
  private mediaStarts=new Map<string,number>();
  private rolling:string[]=[];
  private snapshot?:{source:string;translation:string};
  private sequence=0;
  private occurrences=new Map<string,Occurrence>();
  private backlog=new Map<string,QueuedLine>();
  private requests=new Map<string,QueuedLine[]>();
  private recorded=new Map<string,number>();
  private firstPendingAt:number|undefined;
  private pendingSignature='';

  reset(){
    this.seek();this.translations.clear();this.failed.clear();
  }

  // A seek may reuse exact cached translations, but never the previous
  // playhead's context, overlapping fragments or in-flight preview.
  seek(){
    this.lines=[];this.rolling=[];this.snapshot=undefined;this.mediaStarts.clear();
    this.occurrences.clear();this.requests.clear();this.backlog.clear();this.failed.clear();this.recorded.clear();
    this.afterSeek=true;
    this.previousLines=[];this.visibleSince.clear();this.firstPendingAt=undefined;this.pendingSignature='';
  }

  retry(now:number){
    this.failed.clear();
    if(this.untranslated().length){
      this.firstPendingAt=now-YT_MAX_WAIT_MS;
      for(const line of this.lines)this.visibleSince.set(line,now-YT_FRAGMENT_MS);
    }
  }

  get hasContent(){return this.lines.length>0;}
  get running(){return this.requests.size;}
  mediaStart(text:string){return this.mediaStarts.get(text);}

  update(rawLines:string[],now:number,mediaMs=0,onRepeat?:(source:string,translation:string,startMs:number)=>void){
    const next:string[]=[];
    for(const raw of rawLines){
      const clean=subtitleText(raw);
      if(clean&&next.at(-1)!==clean)next.push(clean);
    }
    // A later occurrence needs a timeline row without another model request.
    // Keep a high-water mark through rewinds and ignore redraws within the
    // transcript recorder's four-second rolling-caption merge window.
    this.mediaMs=mediaMs;
    for(const line of next){
      const cached=this.translations.get(line);
      if(!cached)continue;
      if(!this.afterSeek&&!this.mediaStarts.has(line)&&mediaMs-cached.lastVisibleMs>4000)onRepeat?.(line,cached.text,mediaMs);
      cached.lastVisibleMs=Math.max(cached.lastVisibleMs,mediaMs);
    }
    if(next.length)this.afterSeek=false;
    if(next.length===this.lines.length&&next.every((line,i)=>line===this.lines[i]))return;
    this.snapshot=undefined;
    const matchesVisible=(source:string)=>next.some(line=>hasTextOverlap(line,source));
    const exact=next.filter(line=>this.translations.has(line));
    this.rolling=[...new Set([...exact,...this.rolling.filter(matchesVisible)])].slice(0,6);
    const occurrences=new Map<string,Occurrence>();
    const extended=new Set<string>();
    for(const line of next){
      const prev=this.lines.find(old=>!next.includes(old)&&!extended.has(old)&&rollingPrefix(old,line));
      const prior=prev&&this.occurrences.get(prev);
      if(prev)extended.add(prev);
      occurrences.set(line,this.occurrences.get(line)??(prior?{...prior,revision:prior.revision+1}:
        {id:'dom-'+(++this.sequence),startMs:mediaMs,revision:0}));
      this.backlog.delete(line);
    }
    // Keep independent lines even if both requests are busy. A growing
    // caption supersedes its unsubmitted prefix; never enqueue every redraw.
    for(const line of this.untranslated()){
      if(occurrences.has(line)||extended.has(line))continue;
      const age=now-this.visibleSince.get(line)!;
      if(age<YT_SENTENCE_MS&&!YT_END.test(line))continue;
      this.backlog.set(line,{...this.pendingLine(line),...this.occurrences.get(line)!});
      if(this.backlog.size>YT_MAX_CACHE)this.backlog.delete(this.backlog.keys().next().value!);
    }
    this.occurrences=occurrences;
    for(const prev of this.lines){
      if(this.translations.has(prev)&&!next.some(line=>rollingPrefix(prev,line))&&this.previousLines.at(-1)!==prev){
        this.previousLines.push(prev);
        if(this.previousLines.length>2)this.previousLines.shift();
      }
    }
    this.visibleSince=new Map(next.map(line=>[line,this.visibleSince.get(line)??now]));
    this.mediaStarts=new Map(next.map(line=>[line,this.mediaStarts.get(line)??mediaMs]));
    this.lines=next;
    const missing=this.untranslated();
    const sig=missing.join('\n');
    if(!sig){
      this.pendingSignature='';this.firstPendingAt=undefined;return;
    }
    if(sig!==this.pendingSignature){
      if(!this.pendingSignature||this.firstPendingAt===undefined)this.firstPendingAt=now;
      this.pendingSignature=sig;
    }
  }

  readyToTranslate(now:number):YouTubePendingLine[]{
    const missing=this.untranslated();
    if(!missing.length)return [];
    const maxWait=this.firstPendingAt!==undefined&&now-this.firstPendingAt>=YT_MAX_WAIT_MS;
    return missing.filter(text=>{
      const age=now-this.visibleSince.get(text)!;
      if(YT_END.test(text))return age>=YT_SENTENCE_MS;
      if(age<YT_FRAGMENT_MS){
        // Probe just the last five code points, independent of the size of the translation cache.
        const chars=Array.from(text);
        for(let n=1;n<=5&&n<chars.length;n++){
          const prefix=chars.slice(0,-n).join('');
          if(this.translations.has(prefix)&&rollingPrefix(prefix,text))return false;
        }
      }
      return age>=YT_STABLE_MS||maxWait;
    }).slice(0,6).map(text=>this.pendingLine(text));
  }
  private pendingLine(text:string){
    const idx=this.lines.indexOf(text);
    const prior=[...this.previousLines,...this.lines.slice(0,idx).filter(line=>this.translations.has(line))];
    return {text,context:prior.filter(line=>!rollingPrefix(line,text)).slice(-2).join('\n').slice(-800)};
  }
  dispatch(requestId:string,now:number){
    if(this.running>=2||this.requests.has(requestId))return [];
    const batch:QueuedLine[]=this.readyToTranslate(now).map(line=>({...line,...this.occurrences.get(line.text)!}));
    if(batch.length)this.firstPendingAt=undefined;
    for(const [text,line] of this.backlog){
      if(batch.length>=6)break;
      this.backlog.delete(text);
      batch.push(line);
    }
    if(batch.length)this.requests.set(requestId,batch);
    return batch;
  }
  finish(requestId:string,translations:(string|undefined)[],now:number){
    const batch=this.requests.get(requestId);
    if(!batch)return [];
    this.requests.delete(requestId);
    const resolved=[],failed:string[]=[];
    for(const [i,line] of batch.entries()){
      const translation=translations[i];
      if(!translation){failed.push(line.text);continue;}
      if((this.recorded.get(line.id)??-1)>line.revision)continue;
      this.recorded.set(line.id,line.revision);
      if(this.recorded.size>YT_MAX_CACHE)this.recorded.delete(this.recorded.keys().next().value!);
      resolved.push({...line,source:line.text,translation});
    }
    if(resolved.length)this.applyTranslations(resolved,now);
    if(failed.length)this.markFailed(failed);
    return resolved;
  }

  applyTranslations(items:Array<{source:string;translation:string;id?:string}>,now:number){
    this.snapshot=undefined;
    for(const {source,translation,id} of items){
      if(!source||!translation)continue;
      this.backlog.delete(source);this.failed.delete(source);
      this.translations.delete(source);
      this.translations.set(source,{text:translation,lastVisibleMs:this.mediaMs});
      if(this.lines.some(line=>(!id||this.occurrences.get(line)?.id===id)&&hasTextOverlap(line,source))){
        this.rolling=[source,...this.rolling.filter(line=>line!==source)].slice(0,6);
      }
      while(this.translations.size>YT_MAX_CACHE){
        const oldest=this.translations.keys().next().value!;
        this.translations.delete(oldest);
      }
    }
    const missing=this.untranslated();
    const sig=missing.join('\n');
    this.pendingSignature=sig;
    if(sig&&this.firstPendingAt===undefined)this.firstPendingAt=now;
  }

  markFailed(sources:string[]){
    for(const source of sources)if(source){
      this.failed.add(source);
      if(this.failed.size>YT_MAX_CACHE)this.failed.delete(this.failed.values().next().value!);
    }
    this.pendingSignature=this.untranslated().join('\n');
    if(!this.pendingSignature)this.firstPendingAt=undefined;
  }

  display():{source:string;translation:string}{
    if(this.snapshot)return this.snapshot;
    const source=this.lines.join('\n');
    const out:string[]=[];
    for(const line of this.lines){
      const exact=this.translations.get(line);
      if(exact){out.push(exact.text);continue;}
      const match=this.rolling.find(src=>hasTextOverlap(line,src));
      const fallback=match&&this.translations.get(match)?.text;
      if(fallback&&out.at(-1)!==fallback)out.push(fallback);
    }
    return this.snapshot={source,translation:out.join('\n')};
  }

  private untranslated(){
    const busy=new Set([...this.requests.values()].flatMap(batch=>batch.map(p=>p.text)));
    return [...new Set(this.lines)].filter(line=>!busy.has(line)&&!this.translations.has(line)&&!this.failed.has(line));
  }
}
