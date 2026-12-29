import {endsSpokenSentence,joinSpokenClauses} from './utterances';

interface CaptionPart {
  id:string;version:string;source:string;text:string;final:boolean;streamed?:boolean;order?:number;
  late?:boolean;traceId?:string;sourceEndAt?:number;arrivedAt:number;
  mixedItems?:boolean;startsSentence?:boolean;
}
export interface LiveCaption extends CaptionPart {parts?:readonly CaptionPart[]}
export const captionParts=(cue:LiveCaption)=>cue.parts??[cue];

export const readingMs=(text:string)=>Math.min(6000,Math.max(1800,1100+Array.from(text).length*95));
export function sentenceHoldMs(text:string):number{
  return Math.min(5200,Math.max(1200,900+Array.from(text).length*75));
}
export const LIVE_IDLE_MS=10_000;
const STALE_QUEUE_MS=4500;
const BURST_MS=650;
const READER_LIMIT=16;
export function livePageMs(text:string,pages:number,mode:string){
  const hold=mode==='sentence'?sentenceHoldMs(text):readingMs(text);
  return Math.max(1400,Math.min(3000,Math.floor(hold/Math.max(1,pages))));
}

const PIECE_ID=/^(.+):(\d+)$/;
const MAX_MERGED_CHARS=90;
function fitsContinuation(base:LiveCaption,next:LiveCaption){
  return !base.mixedItems&&!next.mixedItems&&!next.startsSentence&&!endsSpokenSentence(base.source)&&
    Array.from(joinSpokenClauses(base.text,next.text)).length<=MAX_MERGED_CHARS;
}
export function canMergeContinuation(base:LiveCaption,next:LiveCaption){
  if(!base.final||!next.final||base.late||next.late)return false;
  const elapsed=next.arrivedAt-base.arrivedAt;
  if(elapsed<0||elapsed>LIVE_IDLE_MS)return false;
  const tail=base.parts?.at(-1)??base;
  const a=PIECE_ID.exec(tail.id),b=PIECE_ID.exec(next.id);
  if(!a||!b||a[1]!==b[1]||a[2]===b[2])return false;
  // Reconciled insertions can use fractional orders independent of the numeric suffix.
  const forward=Number(b[2])>Number(a[2])||(tail.order!==undefined&&next.order!==undefined&&next.order>tail.order);
  return forward&&fitsContinuation(base,next);
}

// Bounded reading buffer; the page owns the clock and timers.
export class LiveReader {
  private confirmed=new Map<string,LiveCaption>();
  private receivedAt=new Map<string,number>();
  private mode='balanced';
  private displayedAt=new Map<string,number>();
  // The overlay supplies geometry, tests and non-DOM readers assume two available rows.
  historyCapacity:(main:LiveCaption,older:LiveCaption[])=>number=()=>2;
  pageCount:(cue:LiveCaption)=>number=()=>1;
  items:LiveCaption[]=[];currentId='';paused=false;shownAt=0;finalAt=0;dropped:LiveCaption[]=[];
  private eligible(cue:LiveCaption){return this.mode==='sentence'?this.confirmed.get(cue.id):cue;}
  private get index(){return this.items.findIndex(c=>c.id===this.currentId);}
  private waiting(){
    const cues:LiveCaption[]=[];
    for(let i=this.index+1;i<this.items.length;i++){
      const cue=this.eligible(this.items[i]);
      if(cue)cues.push(cue);
    }
    return cues;
  }
  get current(){return this.mode==='sentence'?this.confirmed.get(this.currentId):this.items[this.index];}
  get previous(){
    for(let i=this.index-1;i>=0;i--){
      const saved=this.confirmed.get(this.items[i].id);
      if(saved)return saved;
    }
  }
  get pending(){
    let count=0;
    for(let i=this.index+1;i<this.items.length;i++)if(this.eligible(this.items[i]))count++;
    return count;
  }
  private historyFor(main:LiveCaption,at:number){
    const older:LiveCaption[]=[];
    for(let i=this.items.findIndex(c=>c.id===main.id)-1;i>=0&&older.length<(this.mode==='sentence'?2:1);i--){
      const cue=this.confirmed.get(this.items[i].id);
      if(!cue)continue;
      if(!this.paused&&at-(this.displayedAt.get(cue.id)??cue.arrivedAt)>=LIVE_IDLE_MS)break;
      older.push(cue);
    }
    return older.slice(0,this.historyCapacity(main,older));
  }
  get history(){return this.current?this.historyFor(this.current,this.shownAt):[];}
  get visiblePrevious(){return this.history[0];}
  // Hide idle captions without losing the history needed for manual review.
  visible(now:number,interacting=false,pages=1){
    const cue=this.current;
    if(!cue||this.paused||interacting)return cue;
    const refreshed=cue.final?this.finalAt:this.receivedAt.get(cue.id)??this.shownAt;
    const hold=Math.min(30000,Math.max(LIVE_IDLE_MS,pages*3000));
    return now-Math.max(this.shownAt,refreshed)<hold?cue:undefined;
  }
  reset(){this.items=[];this.confirmed.clear();this.receivedAt.clear();this.currentId='';this.paused=false;this.shownAt=0;this.finalAt=0;this.displayedAt.clear();this.dropped=[];}
  private join(base:LiveCaption,next:CaptionPart,version:string){
    const group={...base,version,parts:[...captionParts(base),next],
      source:joinSpokenClauses(base.source,next.source),text:joinSpokenClauses(base.text,next.text)};
    return this.pageCount(group)===1?group:undefined;
  }
  private updateGroup(index:number,rows:LiveCaption[],now:number,mode:string){
    this.items.splice(index,1,...rows);
    for(const row of rows){
      this.confirmed.set(row.id,{...row});
      this.receivedAt.set(row.id,now);
      if(row.id===this.currentId){
        this.finalAt=now;
        this.displayedAt.set(row.id,now);
      }
    }
    this.advance(now,mode,rows.length>1);
  }
  receive(cue:LiveCaption,now:number,mode='balanced'){
    const index=this.items.findIndex(c=>c.id===cue.id||c.parts?.some(p=>p.id===cue.id));
    const old=this.items[index];
    if(old?.parts){
      if(!cue.final)return;
      // A correction can close a sentence or exceed the card budget. Reflow only
      // these known siblings, in their original order, even for a late correction.
      const rows:LiveCaption[]=[];
      for(const original of old.parts){
        const part=original.id===cue.id?cue:original,base=rows.at(-1);
        const joined=base&&fitsContinuation(base,part)?this.join(base,part,cue.version):undefined;
        if(joined)rows[rows.length-1]=joined;
        else rows.push(part);
      }
      if(rows[0].parts)rows[0].arrivedAt=old.arrivedAt;
      this.updateGroup(index,rows,now,mode);
      return;
    }
    // Only adjacent finals can join. Never reach across another waiting sentence.
    const tail=this.items.at(-1);
    if(!old&&tail&&canMergeContinuation(tail,cue)){
      const group=this.join(tail,cue,cue.version);
      if(group){
        this.updateGroup(this.items.length-1,[group],now,mode);
        return;
      }
    }
    if(old?.version===cue.version&&old.final&&!cue.final)return;
    cue={...cue,streamed:!cue.final||old?.version===cue.version&&old.streamed===true};
    this.receivedAt.set(cue.id,now);
    if(old){
      if(cue.id===this.currentId&&cue.final&&(!old.final||old.version!==cue.version)){
        this.finalAt=now;
        if(mode==='sentence'){this.shownAt=now;this.displayedAt.set(cue.id,now);}
      }
      const arrivedAt=old.version===cue.version?old.arrivedAt:cue.arrivedAt;
      Object.assign(old,cue,{arrivedAt});
    }else if(cue.late&&cue.order!==undefined){
      const index=this.items.findIndex(other=>other.order!==undefined&&other.order>cue.order!);
      this.items.splice(index<0?this.items.length:index,0,cue);
      this.displayedAt.set(cue.id,now);
    }else this.items.push(cue);
    const newFinal=cue.final&&!this.confirmed.has(cue.id);
    if(cue.final)this.confirmed.set(cue.id,{...cue});
    this.advance(now,mode,newFinal);
  }
  private advance(now:number,mode:string,newFinal:boolean){
    // Advance a due caption before enforcing the queue cap. A new provisional
    // delta or a revision must never evict a waiting completed translation.
    this.tick(now,mode);
    if(newFinal&&mode!=='sentence'){
      const completed=this.waiting().filter(c=>this.confirmed.has(c.id));
      while(completed.length>3)this.remove(completed.shift()!.id,true);
    }
    const limit=mode==='sentence'?READER_LIMIT:8;
    while(this.items.length>limit){
      const draft=this.items.find(c=>c.id!==this.currentId&&!this.confirmed.has(c.id));
      const history=this.index>0?this.items[0]:undefined;
      const oldest=draft??history??this.waiting()[0];
      if(!oldest)break;
      this.remove(oldest.id,oldest!==history);
    }
  }
  private sentenceDeadline(next:LiveCaption){
    const main=this.current!;
    const retained=this.historyFor(next,this.shownAt);
    let deadline=this.shownAt;
    // Protect only rows that would actually leave the screen. Three finals
    // can share one frame, even when they arrived in separate IPC callbacks.
    for(const cue of [main,...this.history]){
      if(retained.some(c=>c.id===cue.id))continue;
      const pages=this.pageCount(cue);
      const hold=pages>1?pages*livePageMs(cue.text,pages,'sentence'):BURST_MS;
      deadline=Math.max(deadline,(this.displayedAt.get(cue.id)??this.shownAt)+hold);
    }
    return deadline;
  }
  get nextSwitchAt(){
    if(this.mode!=='sentence'||this.paused||!this.current)return;
    const next=this.waiting()[0];
    if(next)return this.sentenceDeadline(next);
  }
  tick(now:number,mode='balanced'){
    this.mode=mode;
    const current=this.current;
    if(!current){
      // Switching from streaming to sentence mode retracts the draft even
      // while paused. Retain it internally for finalization or switching back.
      const eligible=this.previous??this.waiting()[0];
      if(eligible)this.show(eligible,now);
      else this.currentId='';
      return;
    }
    if(this.paused||this.index===this.items.length-1)return;
    const pending=this.waiting();
    if(!current.final){
      if(now-(this.receivedAt.get(current.id)??current.arrivedAt)>STALE_QUEUE_MS&&pending.some(c=>c.final)){
        this.withdraw(current.id,current.version,now);
      }
      return;
    }
    if(mode==='sentence'){
      for(const next of pending){
        if(now<this.sentenceDeadline(next))break;
        this.show(next,now);
      }
      return;
    }
    // A slow stream can have a very old first token but a brand-new final.
    // Only skip stale waiting text if a newer complete replacement exists.
    while(pending.length>1&&pending.slice(1).some(c=>c.final)){
      const head=pending[0];
      if(now-(this.receivedAt.get(head.id)??head.arrivedAt)<=STALE_QUEUE_MS)break;
      this.remove(pending.shift()!.id,true);
    }
    const next=pending[0];if(!next)return;
    if(mode==='live'){this.show(next,now);return;}
    // Preserve comfortable reading time in balanced mode instead of cutting off after 200 ms on streamed arrival.
    // Accelerate moderately only when multiple sentences queue up behind the current caption.
    const maxWait=pending.length>=2?1400:2800;
    const deadline=Math.max(this.finalAt+1200,Math.min(this.shownAt+readingMs(current.text),next.arrivedAt+maxWait));
    if(now<deadline)return;
    this.show(next,now);
  }
  private remove(id:string,skipped:boolean){
    const i=this.items.findIndex(c=>c.id===id);
    if(i<0)return;
    const [removed]=this.items.splice(i,1);
    if(skipped)this.dropped.push(removed);
    this.confirmed.delete(id);this.receivedAt.delete(id);this.displayedAt.delete(id);
  }
  private show(cue:LiveCaption,now:number){
    this.currentId=cue.id;this.shownAt=now;this.finalAt=cue.final?now:0;this.displayedAt.set(cue.id,now);
  }
  back(now:number){const cue=this.previous;if(cue){this.paused=true;this.show(cue,now);}}
  forward(now:number){const cue=this.waiting()[0];if(cue){this.paused=true;this.show(cue,now);}}
  latest(now:number){
    this.paused=false;
    const cue=this.waiting().at(-1)??this.current;
    if(cue)this.show(cue,now);
  }
  withdraw(id:string,version:string,now:number){
    const i=this.items.findIndex(c=>c.id===id&&c.version===version&&!c.final);
    if(i<0)return;
    const saved=this.confirmed.get(id);
    if(saved){
      this.dropped.push(this.items[i]);
      this.items[i]={...saved};
      if(this.currentId===id)this.show(saved,now);
    }else{
      const replacement=this.currentId===id?this.waiting()[0]??this.previous:undefined;
      this.remove(id,true);
      if(this.currentId===id){
        this.currentId='';
        if(replacement)this.show(replacement,now);
      }
    }
  }
}
