export interface LiveCaption {id:string;version:string;source:string;text:string;final:boolean;streamed?:boolean;traceId?:string;sourceEndAt?:number;arrivedAt:number}
export const readingMs=(text:string)=>Math.min(6000,Math.max(1800,1100+Array.from(text).length*95));
export function sentenceHoldMs(text:string):number{
  return Math.min(5200,Math.max(1200,900+Array.from(text).length*75));
}
export const LIVE_IDLE_MS=10_000;
const STALE_QUEUE_MS=4500;
// Both lines must fit even the smallest single page (16 target / 20 source).
// Include pure-Kanji Japanese replies (e.g. 大丈夫？ / 了解。) while keeping
// non-CJK captions on the standard single-row hold.
function shortJapanese(cue:LiveCaption|undefined){
  return cue?.final&&Array.from(cue.source).length<=18&&Array.from(cue.text).length<=10&&
    !/[\r\n]/.test(cue.source)&&!/[\r\n]/.test(cue.text)&&
    /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(cue.source)&&
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(cue.text);
}
export function livePageMs(text:string,pages:number,mode:string){
  const hold=mode==='sentence'?sentenceHoldMs(text):readingMs(text);
  return Math.max(1400,Math.min(3000,Math.floor(hold/Math.max(1,pages))));
}

// Bounded reading buffer; the page owns the clock and timers.
export class LiveReader {
  private confirmed=new Map<string,LiveCaption>();
  private receivedAt=new Map<string,number>();
  private mode='balanced';
  private previousUntil=0;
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
  get visiblePrevious(){
    const previous=this.previous;
    if(previous&&(this.paused||this.sharingPrevious||this.shownAt-previous.arrivedAt<LIVE_IDLE_MS))return previous;
  }
  get sharingPrevious(){return this.previousUntil>this.shownAt;}
  // Hide idle captions without losing the history needed for manual review.
  visible(now:number,interacting=false,pages=1){
    const cue=this.current;
    if(!cue||this.paused||interacting)return cue;
    const refreshed=cue.final?this.finalAt:this.receivedAt.get(cue.id)??this.shownAt;
    const hold=Math.min(30000,Math.max(LIVE_IDLE_MS,pages*3000));
    return now-Math.max(this.shownAt,refreshed)<hold?cue:undefined;
  }
  reset(){this.items=[];this.confirmed.clear();this.receivedAt.clear();this.currentId='';this.paused=false;this.shownAt=0;this.finalAt=0;this.previousUntil=0;this.dropped=[];}
  receive(cue:LiveCaption,now:number,mode='balanced'){
    const old=this.items.find(c=>c.id===cue.id);
    if(old?.version===cue.version&&old.final&&!cue.final)return;
    cue={...cue,streamed:!cue.final||old?.version===cue.version&&old.streamed===true};
    this.receivedAt.set(cue.id,now);
    if(old){
      if(cue.id===this.currentId&&cue.final&&(!old.final||old.version!==cue.version)){
        this.finalAt=now;
        if(mode==='sentence')this.shownAt=now;
      }
      const arrivedAt=old.version===cue.version?old.arrivedAt:cue.arrivedAt;
      Object.assign(old,cue,{arrivedAt});
    }else this.items.push(cue);
    const newFinal=cue.final&&!this.confirmed.has(cue.id);
    if(cue.final)this.confirmed.set(cue.id,{...cue});
    // Advance a due caption before enforcing the queue cap. A new provisional
    // delta or a revision must never evict a waiting completed translation.
    this.tick(now,mode);
    if(newFinal){
      const completed=this.waiting().filter(c=>this.confirmed.has(c.id));
      // The newest cue's own reading time is not part of the wait to show it.
      // A long follow-up must not evict a short turn just as another advances.
      if(completed.length>3){
        const burst=mode==='sentence'&&!this.paused&&shortJapanese(this.current)&&completed.slice(0,-1).every(shortJapanese);
        if(!burst||completed.length>5)this.remove(completed[0].id,true);
      }
    }
    while(this.items.length>8){
      const history=this.index>0?this.items[0]:undefined;
      const oldest=history&&history.id!==this.previous?.id?history:
        this.items.find(c=>c.id!==this.currentId&&!this.confirmed.has(c.id))??history;
      if(!oldest)break;
      this.remove(oldest.id,oldest!==history);
    }
  }
  private sentenceDeadline(current:LiveCaption,next:LiveCaption,backlog:boolean){
    const hold=sentenceHoldMs(current.text);
    if(shortJapanese(current)&&shortJapanese(next)){
      // Share reading time across two visible rows. A third cue may only
      // displace the first once it has had its full reading interval.
      return Math.max(this.previousUntil,this.shownAt+Math.max(650,Math.ceil(hold/2)));
    }
    // An old arrival time must not erase the reading floor after a backlog or pause.
    return backlog
      ?Math.max(this.shownAt+1150,Math.min(this.shownAt+Math.round(hold*.52),next.arrivedAt+1300))
      :Math.max(this.shownAt+Math.min(hold,2500),Math.min(this.shownAt+hold,next.arrivedAt+2200));
  }
  get nextSwitchAt(){
    if(this.mode!=='sentence'||this.paused||!this.current)return;
    const pending=this.waiting();
    if(pending.length)return this.sentenceDeadline(this.current,pending[0],pending.length>1);
  }
  tick(now:number,mode='balanced'){
    if(mode!==this.mode)this.previousUntil=0;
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
    // A slow stream can have a very old first token but a brand-new final.
    // Only skip stale waiting text if a newer complete replacement exists.
    while(pending.length>1&&pending.slice(1).some(c=>c.final)){
      const head=pending[0];
      if(now-(this.receivedAt.get(head.id)??head.arrivedAt)<=STALE_QUEUE_MS)break;
      this.remove(pending.shift()!.id,true);
    }
    const next=pending[0];if(!next)return;
    if(mode==='live'){this.show(next,now);return;}
    if(mode==='sentence'){
      // Hold steady on the complete current sentence until the next complete sentence is ready.
      if(!next.final)return;
      if(now<this.sentenceDeadline(current,next,pending.length>1))return;
      const keepUntil=shortJapanese(current)&&shortJapanese(next)?this.shownAt+sentenceHoldMs(current.text):0;
      this.show(next,now,keepUntil);return;
    }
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
    this.confirmed.delete(id);this.receivedAt.delete(id);
  }
  private show(cue:LiveCaption,now:number,previousUntil=0){
    this.currentId=cue.id;this.shownAt=now;this.finalAt=cue.final?now:0;this.previousUntil=previousUntil;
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
