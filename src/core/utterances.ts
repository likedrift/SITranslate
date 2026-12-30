import {LIVE_CONTEXT_CHARS} from './live-translate';
export interface SpeechPiece {id:string;order:number;text:string;final:boolean;at:number;queuedAt?:number;context?:string;traceId?:string;sourceEndAt?:number;sourceEnd?:number;startMs?:number;endMs?:number;parts?:SpeechPiece[];stitched?:boolean;removed?:boolean;late?:boolean}
interface Emitted {index:number;order:number;text:string;end:number;confirmed:boolean}
interface Item {next:number;text:string;final:boolean;lastAt:number;emitted:Emitted[];base:number}
interface Chunk {text:string;complete:boolean;end:number}
// Confirmed prefixes only. Draft suffixes never trigger translation.
export const UTTERANCE_CHUNK_CHARS=36;
export const UTTERANCE_TAIL_CHARS=12;
export const UTTERANCE_TAIL_HOLD_MS=850;
export const UTTERANCE_ITEM_LIMIT=32;
export const PARAGRAPH_CHUNK_CHARS=44;
const PARAGRAPH_TAIL_CHARS=22,PARAGRAPH_TAIL_HOLD_MS=750;
export const CLAUSE_STITCH_HOLD_MS=600;
const CLOSED_CONTINUATION_MS=180;
export const MAX_THOUGHT_CHARS=48;
export const MAX_THOUGHT_SPAN_MS=1500;
export const THOUGHT_SOFT_MS=1000;

const POLITE_END=/(?:です|ます|でした|ました|ません(?:でした)?|でしょう|ましょう|ください)(?:か|よね|ね|よ)?$/;
const NEXT_SENTENCE=/^\s*(?:次は|次に|続いて|それでは|では次|じゃあ|ところで|ちなみに|改めて|皆さん|みなさん|今日は|本日は|明日は|今から)/;
const CLAUSE_END=/(?:けれども?|けど|から|ので)$/;
const QUOTE_FOLLOW=/^\s*(?:っ(?:て|$)|と(?:$|言|い[うっわ]|聞|思|答|書|話|呼|伝|教|叫|感じ|申|おっしゃ))/;
const UNFINISHED_AUXILIARY=/(?:では|じゃ|なくては|ないと|なければ|かもしれ|(?:では|じゃ)ありま?|(?:し|き|り)たく)$/;
const NEGATED_DESIRE=/(?:し|き|り)たく(?:な(?:い|く|かった)|ありません(?:でした)?)/g;
// Do not separate an auxiliary from its negation or the quoted clause it modifies.
const LINKED_PHRASE=/(?:わけ)?(?:では|じゃ)(?:ありません(?:でした)?|な(?:い|く|かった))|(?:なければ|なくては|ないと)(?:いけ|なら)(?:ない|ません)|ないで(?:ください|ほしい)|かもしれ(?:ない|ません)|ませんでした|(?:です|ます|でした|ました)(?:けれども?|けど|[かよねが])|[「『][^」』]{1,24}[」』](?:(?:って|と)[言聞思答叫い][ぁ-ん]{0,6})?/g;
const DANGLE_PARTICLES=/[のをにがはとでへやも]$/;
const LATIN_WORD=/[A-Za-z0-9]/;
const SOFT_PUNCT=/[、，,；;：:]/;
const PUNCT_LOOKBACK=12; // weighted characters behind the last usable space
const DANGLING_ENGLISH=/\b(?:and|but|or|so|because|since|although|while|when|if|that|which|who|where|to|for|of|with|about|the|a|an)$/i;
// Only avoid these words at a local split. They can legitimately end an ASR final.
const ENGLISH_CUT_ONLY=/^(?:on|in|at|by|from|into|onto|over|under|across|through|between|against|as|than|just|very|really|like|my|your|his|her|its|our|their|this|these|those)$/i;

function charWeight(c:string){return c.charCodeAt(0)<128?0.5:1;}
function weightedLength(chars:string[],from=0,to=chars.length){
  let sum=0;for(let i=from;i<to;i++)sum+=charWeight(chars[i]);return sum;
}
function danglingWordStart(chars:string[],start:number,end:number){
  while(end>start&&/\s/.test(chars[end-1]))end--;
  if(end===start||!/[a-z]/i.test(chars[end-1]))return -1;
  let word=end;
  while(word>start&&LATIN_WORD.test(chars[word-1]))word--;
  if(word>start&&/[-_’']/.test(chars[word-1]))return -1;
  const token=chars.slice(word,end).join('');
  return DANGLING_ENGLISH.test(token)||ENGLISH_CUT_ONLY.test(token)?word:-1;
}
function safeCut(chars:string[],start:number,cut:number,minWeighted:number,phrases=LINKED_PHRASE){
  if(cut===chars.length)return cut;
  const from=Math.max(start,cut-32),left=chars.slice(from,cut).join('');
  const window=left+chars.slice(cut,cut+32).join('');
  for(const match of window.matchAll(phrases)){
    if(match.index>=left.length||match.index+match[0].length<=left.length)continue;
    const boundary=from+Array.from(left.slice(0,match.index)).length;
    if(weightedLength(chars,start,boundary)>=minWeighted)return boundary;
  }
  return cut;
}
function trimIncompleteTail(chars:string[],start:number,end:number,minWeighted:number){
  let cut=end;
  // Never split inside an ASCII/English word.
  if(cut<chars.length&&LATIN_WORD.test(chars[cut-1])&&LATIN_WORD.test(chars[cut])){
    let back=cut;
    while(back>start&&LATIN_WORD.test(chars[back-1]))back--;
    if(weightedLength(chars,start,back)>=minWeighted)cut=back;
  }
  // A word-boundary fallback may itself end in a chain such as "for just".
  while(cut>start){
    let back=danglingWordStart(chars,start,cut);
    if(back<0)break;
    while(back>start&&/\s/.test(chars[back-1]))back--;
    if(weightedLength(chars,start,back)<minWeighted)break;
    cut=back;
  }
  // Avoid leaving a dangling Japanese particle at the cut boundary.
  while(cut>start&&DANGLE_PARTICLES.test(chars[cut-1])&&weightedLength(chars,start,cut-1)>=minWeighted)cut--;
  return safeCut(chars,start,cut,minWeighted);
}
function findNaturalBreak(chars:string[],start:number,end:number,minWeighted:number){
  let weight=weightedLength(chars,start,end),clause=-1,space=-1,spaceWeight=0;
  for(let i=end;i>start&&weight>=minWeighted;i--){
    if(space>start&&spaceWeight-weight>PUNCT_LOOKBACK)break;
    weight-=charWeight(chars[i-1]);
    const punct=SOFT_PUNCT.test(chars[i-1]);
    if(punct&&i>start+1&&i<chars.length&&/\d/.test(chars[i-2])&&/\d/.test(chars[i]))continue;
    if(!punct&&space>start)continue;
    const gap=/\s/.test(chars[i-1]);
    if(!punct&&!gap&&(clause>0||!/[すたんういかねよどもらで]/.test(chars[i-1])))continue;
    const next=chars.slice(i,i+10).join('').trimStart();
    if(QUOTE_FOLLOW.test(next)||/^(?:ない|なかった|なく|ません|ありません)/.test(next))continue;
    if(punct)return safeCut(chars,start,i,minWeighted);
    if(gap){
      if(weight>=minWeighted&&!/\s/.test(chars[i-2])&&danglingWordStart(chars,start,i-1)<0){
        space=i;spaceWeight=weight;
      }
      continue;
    }
    const prefix=chars.slice(Math.max(start,i-10),i).join('').trimEnd();
    if(POLITE_END.test(prefix)&&!/^(?:[かよねっがのしと]|けど|けれど|から|ので|もの|でし)/.test(next))clause=i;
    else if(CLAUSE_END.test(prefix)&&!/^(?:[もんず]|な[いかくけ])/.test(next))clause=i;
  }
  const cut=space>start?space:clause;
  return cut<0?-1:safeCut(chars,start,cut,minWeighted);
}

// The timer and the actual flush must agree or an unsafe tail would spin the worker.
function streamingTailCut(chars:string[],start:number,end:number){
  while(start<end&&/\s/.test(chars[start]))start++;
  const text=chars.slice(start,end).join('');
  if(weightedLength(chars,start,end)<UTTERANCE_TAIL_CHARS||UNFINISHED_AUXILIARY.test(text)||
    /(?:[「『][^」』]*|[」』](?:っ(?:て)?|と)?)$/.test(text))return -1;
  const natural=findNaturalBreak(chars,start,end,10);
  const cut=natural>start?natural:trimIncompleteTail(chars,start,end,10);
  return danglingWordStart(chars,start,cut)<0&&hasWords(chars.slice(start,cut).join(''))?cut:-1;
}

// Return the outermost unmatched opener, in code points like the ASR cut offsets.
function openQuoteAt(chars:string[],start=0,end=chars.length){
  const closers:string[]=[];
  let opening=-1;
  for(let i=start;i<end;i++){
    const c=chars[i];
    if(c==='「'||c==='『'||c==='“'){
      if(!closers.length)opening=i;
      closers.push(c==='「'?'」':c==='『'?'』':'”');
    }else if(c===closers.at(-1))closers.pop();
  }
  return closers.length?opening:-1;
}

// The smaller paragraph limit can fall inside a long quote or a word near the start.
function paragraphBoundary(chars:string[],start:number,cut:number){
  const opening=openQuoteAt(chars,start,cut);
  if(opening>=0)cut=opening;
  if(cut<chars.length&&LATIN_WORD.test(chars[cut])){
    while(cut>start&&LATIN_WORD.test(chars[cut-1]))cut--;
  }
  // Check separately since したくない can overlap ないといけない.
  return safeCut(chars,start,cut,18,NEGATED_DESIRE);
}

// Prefer a clause boundary. Only a full chunk may force a punctuation-free cut.
function paragraphCut(chars:string[],start:number){
  let end=start,weight=0;
  while(end<chars.length&&weight+charWeight(chars[end])<=PARAGRAPH_CHUNK_CHARS)weight+=charWeight(chars[end++]);
  if(weight<=PARAGRAPH_TAIL_CHARS)return -1;
  let cut=findNaturalBreak(chars,start,end,14);
  if(cut<0&&(weight>=PARAGRAPH_CHUNK_CHARS||end<chars.length)){
    cut=trimIncompleteTail(chars,start,end,18);
    // When the snapshot ends at the limit, safeCut may have no lookahead yet.
    const aux=chars.slice(Math.max(start,end-8),end).join('').match(UNFINISHED_AUXILIARY);
    if(aux)cut=Math.min(cut,end-aux[0].length);
  }
  if(cut<=start)return -1;
  cut=paragraphBoundary(chars,start,cut);
  return cut>start&&hasWords(chars.slice(start,cut).join(''))?cut:-1;
}

export class Utterances {
  constructor(public mode:'streaming'|'paragraph'='streaming',private isPending?:(id:string)=>boolean){}
  private items=new Map<string,Item>();private order=0;
  reset(){this.items.clear();this.order=0;}
  itemOrder(id:string){return this.items.get(id)?.base;}
  stableText(id:string){return this.items.get(id)?.text??'';}
  get size(){return this.items.size;}
  get emittedCount(){let n=0;for(const item of this.items.values())n+=item.emitted.length;return n;}
  confirm(pieceId:string,text:string){
    const cut=pieceId.lastIndexOf(':'),item=this.items.get(pieceId.slice(0,cut)),piece=item?.emitted.find(p=>p.index===Number(pieceId.slice(cut+1)));
    if(piece?.text===text)piece.confirmed=true;
  }
  update(id:string,text:string,final:boolean,now=Date.now()):SpeechPiece[]{
    id=id||'unknown';text=text.trim();let item=this.items.get(id);
    if(!item){item={next:0,text:'',final:false,lastAt:now,emitted:[],base:this.order++*10000};this.items.set(id,item);while(this.items.size>UTTERANCE_ITEM_LIMIT)this.items.delete(this.items.keys().next().value!);}
    if(item.final&&!final)return [];
    // An empty completion can follow fixed words. Only this item's stable snapshot is eligible.
    if(final&&!text)text=item.text;
    if(item.text===text&&item.final===final)return this.pieces(id,item,now);
    // Some intermediate snapshots omit fixed words or briefly repeat a shorter prefix.
    // They must not move the consumed boundary backwards and replay it on the next event.
    if(!final&&item.text.startsWith(text))return [];
    // ASR returns cumulative snapshots. Never recut the already emitted prefix.
    // On a correction, move its boundaries with the edit instead of reusing chunk indices.
    const corrected=item.emitted.length>0&&!text.startsWith(item.text);
    if(corrected){
      const revised=this.reconcileSentences(id,item,text,final,now);
      if(revised)return revised;
      const positions=alignBoundaries(item.text,text);
      for(const part of item.emitted)part.end=positions[part.end];
    }
    item.text=text;item.final=final;return this.pieces(id,item,now,corrected);
  }
  flush(now=Date.now()){const result:SpeechPiece[]=[];for(const [id,item] of this.items)if(!item.final)result.push(...this.pieces(id,item,now));return result;}
  // Absolute time when a long-enough unfinished tail may flush. Later partials do not move it.
  nextTailFlushAt():number|undefined{
    let due:number|undefined;
    for(const item of this.items.values()){
      if(item.final)continue;
      const at=this.tailHoldUntil(item);if(at===undefined)continue;
      due=due===undefined?at:Math.min(due,at);
    }
    return due;
  }
  private tailHoldUntil(item:Item){
    const chars=Array.from(item.text),offset=afterPunctuation(chars,item.emitted.at(-1)?.end??0);
    if(this.mode==='paragraph'){
      return paragraphCut(chars,offset)>offset?item.lastAt+PARAGRAPH_TAIL_HOLD_MS:undefined;
    }
    let start=offset;
    for(const c of this.chunks(chars.slice(offset).join(''),false)){
      if(!c.complete&&streamingTailCut(chars,start,offset+c.end)>start)return item.lastAt+UTTERANCE_TAIL_HOLD_MS;
      start=offset+c.end;
    }
    return undefined;
  }
  private chunks(text:string,final=true){
    const chars=Array.from(text),chunks:Chunk[]=[];let start=0;
    const paragraph=this.mode==='paragraph',limit=paragraph?PARAGRAPH_CHUNK_CHARS:UTTERANCE_CHUNK_CHARS;
    while(start<chars.length){
      let end=start,weight=0,complete=false,quoted=0;
      while(end<chars.length&&weight+charWeight(chars[end])<=limit){
        const c=chars[end++];weight+=charWeight(c);
        if(/[「『“]/.test(c))quoted++;
        if(/[」』”]/.test(c)&&quoted)quoted--;
        // In a punctuation-free stable prefix require evidence of a new sentence.
        // A bare です can still become ですけど or ですか on the next ASR update.
        if(!quoted&&weight>=4&&/[すたんういかねよ]/.test(c)&&end<chars.length&&
           POLITE_END.test(chars.slice(Math.max(start,end-10),end).join(''))&&NEXT_SENTENCE.test(chars.slice(end,end+10).join(''))){
          complete=true;break;
        }
        if(/[。！？!?]/.test(c)||paragraph&&c==='…'||c==='.'&&(!chars[end]||/[\s"’”]/.test(chars[end]))){
          let closed=false;
          while(end<chars.length&&weight+charWeight(chars[end])<=limit+(paragraph?0:4)&&/[」』）”’"…!?！？]/.test(chars[end])){
            if(/[」』”"]/.test(chars[end])){closed=true;if(quoted)quoted--;}
            weight+=charWeight(chars[end++]);
          }
          if(quoted||closed&&(!final&&end===chars.length||QUOTE_FOLLOW.test(chars.slice(end,end+10).join(''))))continue;
          complete=true;break;
        }
      }
      if(!complete&&end<chars.length){
        if(paragraph&&!final){
          chunks.push({text:chars.slice(start).join('').trim(),complete:false,end:chars.length});
          break;
        }
        const boundary=findNaturalBreak(chars,start,end,16);
        if(boundary>start)end=boundary;
        else end=trimIncompleteTail(chars,start,end,24);
        if(paragraph){
          const safe=paragraphBoundary(chars,start,end);
          if(safe>start)end=safe;
        }
        complete=true;
      }
      chunks.push({text:chars.slice(start,end).join('').trim(),complete,end});start=end;
    }
    return chunks;
  }
  // Prefer whole sentence matches. A shared ending (です。) is not
  // evidence of a shared sentence. Open tails still use character alignment.
  private reconcileSentences(id:string,item:Item,text:string,final:boolean,now:number){
    const old=item.emitted;
    if(!old.every(p=>/[。！？!?]$/.test(p.text)))return;
    const next=this.chunks(text,final).filter(p=>hasWords(p.text));
    if(!next.length||!next[0].complete)return;
    if(spokenText(text).startsWith(spokenText(old.map(p=>p.text).join(''))))return;
    const n=old.length,m=next.length;
    const before=old.map(p=>withoutEnding(p.text)),after=next.map(p=>withoutEnding(p.text));
    const width=m+1,step=n+m+1,d=new Int32Array((n+1)*width);
    for(let i=1;i<=n;i++)d[i*width]=i*step;
    for(let j=1;j<=m;j++)d[j]=j*step;
    for(let i=1;i<=n;i++)for(let j=1;j<=m;j++){
      const k=i*width+j;
      d[k]=Math.min(d[k-1]+step,d[k-width]+step,d[k-width-1]+(before[i-1]===after[j-1]?-1:step));
    }
    let end=0;
    for(let j=1;j<=m;j++)if(d[n*width+j]<=d[n*width+end])end=j;
    const matched=new Map<number,Emitted>(),removed:SpeechPiece[]=[];
    for(let i=n,j=end;i||j;){
      const k=i*width+j;
      if(j&&d[k]===d[k-1]+step){j--;continue;}
      const part=old[--i];
      if(j&&d[k]===d[k-width-1]+(before[i]===after[j-1]?-1:step))matched.set(--j,part);
      else if(!part.confirmed)removed.push({id:id+':'+part.index,order:part.order,text:'',at:now,final:true,removed:true});
    }
    // Keep existing IDs even when inserting a sentence before a queued sibling.
    const rebuilt:Emitted[]=[];
    for(let j=0;j<end;j++){
      let part=matched.get(j);
      if(!part){
        let right=j+1;while(right<end&&!matched.has(right))right++;
        const lo=rebuilt.at(-1)?.order??item.base-1,hi=matched.get(right)?.order??item.base+item.next;
        part={index:item.next++,order:lo+(hi-lo)/(right-j+1),text:'',end:0,confirmed:false};
      }
      part.end=next[j].end;
      rebuilt.push(part);
    }
    item.emitted=rebuilt;item.text=text;item.final=final;
    return [...removed,...this.pieces(id,item,now,true)];
  }
  private pieces(id:string,item:Item,now:number,corrected=false){
    const chars=Array.from(item.text),result:SpeechPiece[]=[],last=item.emitted.at(-1);
    const emit=(i:number,text:string,start:number,final:boolean,order=item.base+i)=>{
      const prefix=chars.slice(0,start).join('');
      // Word timestamps index UTF-16 offsets. Chunks use code points and trim edge spaces.
      let sourceEnd=prefix.length+text.length;
      while(start<chars.length&&/\s/.test(chars[start]))sourceEnd+=chars[start++].length;
      result.push({id:`${id}:${i}`,order,text,final,at:now,sourceEnd,context:prefix.slice(-LIVE_CONTEXT_CHARS)});
    };
    // A corrected date or negative may be in the first clause of a merged
    // request. Only inspect earlier boundaries when the snapshot actually changed.
    if(corrected)for(let i=0;i<item.emitted.length;i++){
      const part=item.emitted[i];
      if(part.confirmed||part.text&&part!==last&&!this.isPending?.(id+":"+part.index))continue;
      const start=i?item.emitted[i-1].end:0,text=chars.slice(start,part.end).join('').trim();
      if(hasWords(text)&&withoutEnding(text)!==withoutEnding(part.text)){part.text=text;emit(part.index,text,start,item.final,part.order);}
    }
    const offset=afterPunctuation(chars,last?.end??0);if(last)last.end=offset;let start=offset;
    for(const c of this.chunks(chars.slice(offset).join(''),item.final)){
      // Late punctuation belongs to the old prefix, not a fresh model request.
      if(!hasWords(c.text)){start=offset+c.end;if(last&&item.emitted.at(-1)===last)last.end=start;continue;}
      if(!item.final&&!c.complete){
        let cut:number;
        if(this.mode==='paragraph'){
          if(result.length||now-item.lastAt<PARAGRAPH_TAIL_HOLD_MS)break;
          cut=paragraphCut(chars,start);
          if(cut<=start)break;
        }else{
          if(now-item.lastAt<UTTERANCE_TAIL_HOLD_MS)break;
          cut=streamingTailCut(chars,start,offset+c.end);
          if(cut<=start)break;
        }
        const pieceText=chars.slice(start,cut).join('').trim();
        if(!hasWords(pieceText))break;
        const i=item.next++;emit(i,pieceText,start,false);
        item.emitted.push({index:i,order:item.base+i,text:pieceText,end:cut,confirmed:false});start=cut;
        break;
      }
      const i=item.next++;emit(i,c.text,start,item.final||c.complete);
      item.emitted.push({index:i,order:item.base+i,text:c.text,end:offset+c.end,confirmed:false});start=offset+c.end;
    }
    if(result.length)item.lastAt=now;
    while(this.items.size>UTTERANCE_ITEM_LIMIT)this.items.delete(this.items.keys().next().value!);
    return result;
  }
}
const spokenText=(text:string)=>text.replace(/[\p{P}\p{Z}\s]/gu,'');
const hasWords=(text:string)=>spokenText(text).length>0;
const withoutEnding=(text:string)=>text.replace(/[\s、，,.。！？!?；;：:」』）”’]+$/u,'');
function afterPunctuation(chars:string[],offset:number){
  if(offset)while(offset<chars.length&&/[\s、，,。！？!?；;：:」』）”’]/.test(chars[offset]))offset++;
  return offset;
}

/** Map code-point boundaries through a corrected snapshot. Append-only updates skip this.
 * Align the old snapshot to a prefix of the new one: its appended suffix is free.
 * A shared sentence ending must not anchor old text to a later, newly spoken sentence.
 */
function alignBoundaries(before:string,after:string):number[]{
  const a=Array.from(before),b=Array.from(after),positions=new Array<number>(a.length+1);let head=0;
  while(head<a.length&&head<b.length&&a[head]===b[head]){positions[head]=head;head++;}positions[head]=head;
  const n=a.length-head,m=b.length-head,edit=n+1;
  if(n*m>120_000)return alignBoundariesBanded(a,b,head,n,m,edit,positions);
  const width=m+1,d=new Int32Array((n+1)*width);
  // Minimize edits first, then prefer exact matches (e.g. 甲。 -> 甲乙。 keeps 。).
  for(let i=0;i<=n;i++)d[i*width]=i*edit;for(let j=0;j<=m;j++)d[j]=j*edit;
  for(let i=1;i<=n;i++)for(let j=1;j<=m;j++)d[i*width+j]=Math.min(d[(i-1)*width+j]+edit,d[i*width+j-1]+edit,d[(i-1)*width+j-1]+(a[head+i-1]===b[head+j-1]?-1:edit));
  let i=n,j=0;
  for(let k=1;k<=m;k++)if(d[n*width+k]<d[n*width+j]||d[n*width+k]===d[n*width+j]&&Math.abs(k-n)<Math.abs(j-n))j=k;
  while(i||j){
    const value=d[i*width+j];
    if(j&&value===d[i*width+j-1]+edit){j--;continue;}
    positions[head+i]=head+j;
    if(i&&j&&value===d[(i-1)*width+j-1]+(a[head+i-1]===b[head+j-1]?-1:edit)){i--;j--;}
    else i--;
  }
  return positions;
}
// Bound memory and CPU on long cumulative snapshots (up to 2,000 chars) revised near the start.
function alignBoundariesBanded(a:string[],b:string[],head:number,n:number,m:number,edit:number,positions:number[]){
  const band=Math.min(Math.max(n,m),Math.max(64,n>m?n-m+32:64));
  const stride=band*2+1,inf=(n+m+2)*edit,d=new Int32Array((n+1)*stride).fill(inf);
  for(let j=0;j<=Math.min(m,band);j++)d[j+band]=j*edit;
  for(let i=1;i<=n;i++){
    const lo=Math.max(0,i-band),hi=Math.min(m,i+band),row=i*stride,prev=(i-1)*stride;
    if(lo===0)d[row-i+band]=i*edit;
    for(let j=Math.max(1,lo);j<=hi;j++){
      const offset=j-i+band;
      const diag=d[prev+offset]+(a[head+i-1]===b[head+j-1]?-1:edit);
      const up=j<=i-1+band?d[prev+offset+1]+edit:inf;
      const left=j-1>=i-band?d[row+offset-1]+edit:inf;
      d[row+offset]=Math.min(up,left,diag);
    }
  }
  const endLo=Math.max(0,n-band),endHi=Math.min(m,n+band);
  let i=n,j=endLo,best=d[n*stride+(endLo-n+band)];
  for(let k=endLo+1;k<=endHi;k++){
    const cost=d[n*stride+(k-n+band)];
    if(cost<best||cost===best&&Math.abs(k-n)<Math.abs(j-n)){best=cost;j=k;}
  }
  while(i||j){
    const offset=j-i+band,value=d[i*stride+offset];
    if(j&&j-1>=i-band&&value===d[i*stride+offset-1]+edit){j--;continue;}
    positions[head+i]=head+j;
    if(i&&j&&value===d[(i-1)*stride+offset]+(a[head+i-1]===b[head+j-1]?-1:edit)){i--;j--;}
    else i--;
  }
  return positions;
}
const DANGLING_JAPANESE=/(?:について|に関して|[はがをにへとやも])$/;
const SPOKEN_END=/(?:こんにちは|こんばんは|おはよう|ありがとう|さよ(?:う)?なら|おやすみ|お疲れ(?:様|さま)|初めまして|はじめまして|またね|待って|やめて|頑張って|よろしく|だよね|だね|だよ|だな|でしょ|なんだ|(?:[るたいすうんの]|まで)かな|ない|なかった|[るたいよ]ね|[るたい]よ|(?:わ|分)かった|よかった|聞こえる|見える|聞かれた|[言思]った|と思う|してる|できた|終わった)$/;
const SHORT_REPLY=/^(?:はい|いいえ|ええ|うん|ううん|よし|もしもし|大丈夫|本当|ほんと|なんで|どうして|どうしよう|どうする|なるほど|了解|すごい|やばい|ただいま|おかえり)$/;
export function isThoughtIncomplete(text:string){
  const chars=Array.from(text.trim());
  if(openQuoteAt(chars)>=0)return true;
  const end=text.trimEnd().replace(/[」』）】”’"')]+$/u,'').trimEnd();
  const stem=end.replace(/[。！？!?….、，,；;：:—–-]+$/u,'').trimEnd();
  const spoken=stem.replace(/[ー〜～]+$/u,'');
  if(POLITE_END.test(spoken)||SPOKEN_END.test(spoken)||SHORT_REPLY.test(spoken))return false;
  if(UNFINISHED_AUXILIARY.test(spoken)||DANGLING_ENGLISH.test(stem))return true;
  // A topic particle can end a real question (次は？), even though ASR also inserts false stops.
  if(/[？?][!?！？…。]*$/.test(end))return false;
  if(DANGLING_JAPANESE.test(spoken))return true;
  // 降って、 is a verb at a clause break. A quoted 「…」って still needs its reporting verb.
  if(/って$/.test(spoken)&&(!/[、，,]$/.test(end)||/[」』”]って$/.test(spoken)))return true;
  return stem===end&&weightedLength(chars)<6;
}
export function endsSpokenSentence(source:string){
  return /[。！？!?….]["'”’」』】）》〉)\]]*$/u.test(source.trimEnd());
}
export function joinSpokenClauses(left:string,right:string){
  const a=left.trimEnd(),b=right.trimStart();
  const space=/[\p{Script=Latin}\d가-힣,;:!?."”’)]$/u.test(a)&&/^[\p{Script=Latin}\d가-힣"“‘(]/u.test(b);
  return a+(space?' ':'')+b;
}
export const pieceItemId=(piece:SpeechPiece)=>piece.id.replace(/:\d+$/,'');

interface ThoughtActivity {itemId:string;final:boolean;active:boolean;order?:number;stableText?:string}

/** Owns no timers. The controller schedules the earlier of this deadline and the ASR tail. */
export class SemanticThoughtBuffer {
  private parts:SpeechPiece[]=[];
  private speaking?:ThoughtActivity;
  private closedSince?:number;
  reset(){this.parts=[];this.speaking=undefined;this.closedSince=undefined;}
  pending(id:string){return this.parts.find(part=>part.id===id);}
  remove(id:string){
    this.parts=this.parts.filter(p=>p.id!==id);
    this.closedSince=undefined;
  }
  private continuing(){
    return this.speaking!==undefined&&this.speaking.itemId!==pieceItemId(this.parts[0])&&
      (this.speaking.order===undefined||this.speaking.order>this.parts[0].order);
  }
  private incomplete(){
    return isThoughtIncomplete(this.parts.at(-1)!.text)||
      this.parts.length>1&&openQuoteAt(Array.from(joinPieceText(this.parts)))>=0;
  }
  private closedContinuation(last:SpeechPiece){
    if(!this.speaking?.active||!this.continuing()||this.speaking.itemId!==pieceItemId(last)||!last.final||
       !/[。！？!?]$/.test(last.text)||!this.parts.some(p=>/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(p.text))||
       this.incomplete())return false;
    // The ASR may retract fixed words without moving the consumed boundary.
    // Require the latest fixed text, never a draft, to still contain this exact ending.
    const fixed=this.speaking.stableText;
    if(fixed!==undefined&&(!last.sourceEnd||fixed.slice(last.sourceEnd-last.text.length,last.sourceEnd)!==last.text))return false;
    return true;
  }
  nextFlushAt(){
    if(!this.parts.length)return;
    const limit=this.parts[0].at+MAX_THOUGHT_SPAN_MS;
    if(this.closedSince!==undefined)return Math.min(limit,this.closedSince+CLOSED_CONTINUATION_MS);
    // Never release drafts, dependent clauses or quoted speech at the soft deadline.
    if(this.continuing()){
      const last=this.parts.at(-1)!;
      const fixed=this.speaking?.stableText;
      if(last.final&&!isThoughtIncomplete(last.text)&&!/[「『“]/.test(joinPieceText(this.parts))&&
        this.speaking?.itemId===pieceItemId(last)&&fixed!==undefined&&last.sourceEnd&&
        fixed.slice(last.sourceEnd-last.text.length,last.sourceEnd)===last.text)
        return Math.min(limit,this.parts[0].at+THOUGHT_SOFT_MS);
      return limit;
    }
    return Math.min(limit,this.parts.at(-1)!.at+CLAUSE_STITCH_HOLD_MS);
  }
  flush(){
    const parts=this.parts;
    this.parts=[];this.closedSince=undefined;
    return parts.length>1?[mergeParts(parts,true)]:parts;
  }
  update(pieces:SpeechPiece[],now=Date.now(),event?:ThoughtActivity){
    // Observe expiry before a delayed preview can extend an already silent pause.
    const ready:SpeechPiece[]=[];
    if(now>=(this.nextFlushAt()??Infinity)){
      ready.push(...this.flush());
      this.speaking=undefined;
    }
    if(event?.final){
      // A later final can overtake an earlier ASR preview. That old preview
      // must not hold the following question until the absolute limit.
      if(this.speaking?.itemId===event.itemId||
        (event.order!==undefined&&this.speaking?.order!==undefined&&event.order>this.speaking.order))this.speaking=undefined;
    }else if(event&&(event.active||this.speaking?.itemId===event.itemId))this.speaking=event;
    for(const piece of pieces){
      const prior=this.parts.findIndex(p=>p.id===piece.id);
      const previous=this.parts.at(-1);
      // A continuation was held for the end of the speaking item. A subsequent
      // complete sentence in the same snapshot must not be glued to it.
      if(prior<0&&previous&&piece.order>this.parts[0].order&&piece.order<previous.order){
        this.parts.splice(this.parts.findIndex(p=>p.order>piece.order),0,piece);
      }else if(prior<0){
        if(previous&&(piece.order<=previous.order||!this.incomplete()))ready.push(...this.flush());
        this.parts.push(piece);
      }
      // Re-check the cap on revisions without restarting the absolute span.
      if(prior>=0){
        const held=this.parts[prior];
        // A new stable spelling revises the same boundary, not a timed partial flush.
        if(held===previous)this.closedSince=undefined;
        this.parts[prior]={...piece,at:held.at,final:held.final||piece.final};
      }
      let weight=weightedLength(Array.from(joinPieceText(this.parts)));
      while(weight>MAX_THOUGHT_CHARS&&this.parts.length>1){
        let cut=this.parts.length-1;
        while(cut>1&&weightedLength(Array.from(joinPieceText(this.parts.slice(0,cut))))>MAX_THOUGHT_CHARS)cut--;
        const tail=this.parts.splice(cut);
        ready.push(...this.flush());
        this.parts=tail;
        weight=weightedLength(Array.from(joinPieceText(this.parts)));
      }
      const timedCut=prior<0&&!piece.final;
      if(weight>=MAX_THOUGHT_CHARS||(timedCut||!this.continuing())&&!this.incomplete()){
        ready.push(...this.flush());
      }
    }
    const last=this.parts.at(-1);
    if(last&&this.closedContinuation(last))this.closedSince??=now;
    else this.closedSince=undefined;
    if(last&&((event?.final&&!this.continuing()&&!this.incomplete())||now>=this.nextFlushAt()!))ready.push(...this.flush());
    return ready;
  }
}

export const LIVE_QUEUE_LIMIT=8;
// Fragments already bounded by one utterance chunk can share a request. The queue still keeps
// LIVE_QUEUE_LIMIT entries afterwards. A merged entry is timed from its earliest fragment, and
// fragments more than LIVE_MERGE_SPAN_MS apart stay separate so a fresh line is not expired with an older neighbor.
export const LIVE_MERGE_CHARS=UTTERANCE_CHUNK_CHARS;
export const LIVE_MERGED_CHARS=UTTERANCE_CHUNK_CHARS*2;
export const LIVE_MERGE_SPAN_MS=3000;
export function pieceParts(piece:SpeechPiece):SpeechPiece[]{return piece.parts?.length?piece.parts:[piece];}
export function pieceTraceIds(piece:SpeechPiece):string[]{
  const ids:string[]=[];
  for(const part of pieceParts(piece))if(part.traceId&&!ids.includes(part.traceId))ids.push(part.traceId);
  if(piece.traceId&&!ids.includes(piece.traceId))ids.unshift(piece.traceId);
  return ids;
}
function pieceChars(text:string){return Array.from(text).length;}
function joinPieceText(parts:{text:string}[]){
  return parts.reduce((text,part)=>joinSpokenClauses(text,part.text),'');
}
function flattenPieces(queue:SpeechPiece[]){
  const flat:SpeechPiece[]=[];
  for(const piece of queue){
    if(piece.stitched)flat.push(piece);
    else flat.push(...pieceParts(piece));
  }
  return flat;
}
function mergeParts(parts:SpeechPiece[],stitched=false):SpeechPiece{
  const first=parts[0],last=parts[parts.length-1],sourceEndAt=stitched?last.sourceEndAt:[...parts].reverse().find(part=>part.sourceEndAt!==undefined)?.sourceEndAt;
  // order is the last fragment so a displayed group moves the cursor past every included line.
  return {id:first.id,order:last.order,startMs:first.startMs,endMs:last.endMs,text:joinPieceText(parts),final:parts.every(part=>part.final),at:Math.min(...parts.map(part=>part.at)),context:first.context,traceId:first.traceId,...(sourceEndAt!==undefined?{sourceEndAt}:{}),parts,...(stitched?{stitched}:{})};
}
function canAppend(group:SpeechPiece[],piece:SpeechPiece){
  const last=group[group.length-1],newest=Math.max(piece.at,...group.map(part=>part.at)),oldest=Math.min(piece.at,...group.map(part=>part.at));
  if(Boolean(piece.late)!==Boolean(last.late)||pieceChars(piece.text)>LIVE_MERGE_CHARS||piece.order<=last.order||newest-oldest>LIVE_MERGE_SPAN_MS)return false;
  // A closed continuation belongs with its earlier translation in the reader.
  // Independent closed replies can still share one request under load.
  if(endsSpokenSentence(last.text)){
    if(!endsSpokenSentence(piece.text))return false;
    if(last.context?.trim()&&!endsSpokenSentence(last.context))return false;
  }
  return pieceChars(joinPieceText([...group,piece]))<=LIVE_MERGED_CHARS;
}
export function coalesceShortPieces(pieces:SpeechPiece[]){
  const sorted=[...pieces].sort((a,b)=>a.order-b.order||a.at-b.at),out:SpeechPiece[]=[];let group:SpeechPiece[]=[];
  const flush=()=>{if(group.length===1)out.push(group[0]);else if(group.length>1)out.push(mergeParts(group));group=[];};
  for(const piece of sorted){
    if(piece.stitched){flush();out.push(piece);continue;}
    if(group.length&&!canAppend(group,piece))flush();
    if(pieceChars(piece.text)<=LIVE_MERGE_CHARS)group.push(piece);else{flush();out.push(piece);}
  }
  flush();return out;
}
export function withoutPiecePart(group:SpeechPiece,id:string):SpeechPiece|undefined{
  const parts=pieceParts(group).filter(p=>p.id!==id);
  return parts.length>1?mergeParts(parts,group.stitched):parts[0];
}
export function containsInsertion(group:SpeechPiece,piece:SpeechPiece){
  return !!group.parts&&group.parts[0].order<piece.order&&piece.order<group.order&&
    group.parts.some(part=>pieceItemId(part)===pieceItemId(piece));
}
export function replacePiecePart(group:SpeechPiece,revision:SpeechPiece){
  const parts=pieceParts(group).slice();
  const index=parts.findIndex(part=>part.id===revision.id);
  if(index>=0)parts[index]=revision;
  else if(containsInsertion(group,revision)){
    parts.push(revision);parts.sort((a,b)=>a.order-b.order);
  }
  return parts.length===1?parts[0]:mergeParts(parts,group.stitched);
}
export function enqueuePiece(queue:SpeechPiece[],piece:SpeechPiece,capacity=LIVE_QUEUE_LIMIT){
  const flat=flattenPieces(queue),index=flat.findIndex(item=>pieceParts(item).some(p=>p.id===piece.id)||containsInsertion(item,piece));
  if(index<0)flat.push(piece);
  else if(flat[index].stitched)flat[index]=replacePiecePart(flat[index],piece);
  else flat[index]=piece;
  return coalesceShortPieces(flat).slice(-capacity);
}
